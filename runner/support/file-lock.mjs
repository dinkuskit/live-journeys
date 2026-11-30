import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

// A lock is published by linking a finished payload into its path, so that path is never created
// empty or half-written. A stale lock is removed only while this process holds the lock's ".recover"
// file and the lock's inode and payload are still the stale ones it observed. A replacement is left
// alone. A dead ".recover" file is not taken over: renaming it after its inode was checked can move
// a live replacement off that path. Release removes a lock only when it still belongs to the holder
// that acquired it.

const STALE_LOCK_GRACE_MS = 5_000;
let lockSerial = 0;

function lockHolderPid() {
  const currentProcess = globalThis.process;
  return currentProcess && Number.isInteger(currentProcess.pid) ? currentProcess.pid : 1;
}

/** True when `id` is not a running process. A process we are not allowed to signal still counts as running. */
function lockHolderGone(id) {
  const currentProcess = globalThis.process;
  if (!currentProcess || typeof currentProcess.kill !== "function" || !id) return false;
  try {
    currentProcess.kill(id, 0);
    return false;
  } catch (error) {
    return error.code !== "EPERM";
  }
}

function ownerPayload() {
  lockSerial += 1;
  return `${lockHolderPid()}:${Date.now().toString(36)}:${lockSerial.toString(36)}:${Math.random().toString(16).slice(2)}`;
}

function lockPid(payload) {
  const pid = String(payload ?? "").trim().split(":")[0];
  return /^\d+$/.test(pid) ? Number(pid) : null;
}

function inspectLock(file) {
  if (!file) return null;
  let st;
  try { st = lstatSync(file); } catch { return null; }
  const isFile = st.isFile();
  let payload = "";
  if (isFile) {
    try { payload = readFileSync(file, "utf8"); } catch { payload = ""; }
  }
  let again;
  try { again = lstatSync(file); } catch { return null; }
  if (again.ino !== st.ino || again.dev !== st.dev) return null;
  return { ino: again.ino, dev: again.dev, mtimeMs: Number(again.mtimeMs), payload, file: isFile };
}

function sameLock(left, right) {
  return Boolean(left && right && left.ino === right.ino && left.dev === right.dev && left.payload === right.payload);
}

/** A dead owner's lock is stale immediately. Any other payload, including an empty file, is stale only after the grace window. */
function lockIsStale(observed, now) {
  if (!observed) return false;
  const pid = observed.file === false ? null : lockPid(observed.payload);
  if (pid !== null) return lockHolderGone(pid);
  return now - observed.mtimeMs >= STALE_LOCK_GRACE_MS;
}

function publishLock(file, payload) {
  const tmp = `${file}.${lockHolderPid()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, payload);
    linkSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* the temporary file was not created, or it is already gone */ }
    throw error;
  }
  try { unlinkSync(tmp); } catch { /* the temporary name is already gone */ }
}

function restoreReaped(file, reap) {
  try { linkSync(reap, file); } catch { return; }
  try { unlinkSync(reap); } catch { /* the restored name is the one that matters */ }
}

/** Moves `file` aside and deletes it only when that moved inode is still `observed`. */
function reapIfMatch(file, observed) {
  const current = inspectLock(file);
  if (!sameLock(current, observed)) return false;
  const reap = `${file}.${observed.dev}.${observed.ino}.reap`;
  try { unlinkSync(reap); } catch { /* no earlier reap */ }
  try { renameSync(file, reap); } catch { return false; }
  const moved = inspectLock(reap);
  if (!sameLock(moved, observed)) {
    restoreReaped(file, reap);
    return false;
  }
  try { unlinkSync(reap); } catch { /* the stale name is no longer at the lock path */ }
  return true;
}

function releaseOwned(owned) {
  try {
    if (!owned) return;
    const current = inspectLock(owned.path);
    if (!sameLock(current, owned)) return;
    reapIfMatch(owned.path, current);
  } catch { /* already released */ }
}

function breakStale(file, observed, deadline, waitMs) {
  const again = inspectLock(file);
  if (!sameLock(again, observed) || !lockIsStale(again, Date.now())) return false;
  let owned = null;
  try {
    owned = acquireRecovery(file, ownerPayload(), deadline, waitMs);
    if (!owned) return false;
    const current = inspectLock(file);
    if (!sameLock(current, observed) || !lockIsStale(current, Date.now())) return false;
    return reapIfMatch(file, current);
  } finally {
    if (owned) releaseOwned(owned);
  }
}

// The recovery lock is only created by linking a new name. A dead one stays where it is, so two
// contenders cannot take turns moving it aside and both end up holding it.
function acquireRecovery(file, payload, deadline, waitMs) {
  const recover = `${file}.recover`;
  for (;;) {
    try {
      publishLock(recover, payload);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const observed = inspectLock(recover);
    if (observed && observed.payload === payload) return { path: recover, payload, ino: observed.ino, dev: observed.dev };
    if (observed && lockIsStale(observed, Date.now())) throw new Error("A stale recovery lock is still present.");
    if (Date.now() > deadline) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
}

function acquirePublished(file, payload, deadline, waitMs) {
  for (;;) {
    try {
      publishLock(file, payload);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const observed = inspectLock(file);
    // The publish above may have won, or an earlier attempt did and the inspect raced it.
    if (observed && observed.payload === payload) return { path: file, payload, ino: observed.ino, dev: observed.dev };
    if (observed && lockIsStale(observed, Date.now())) {
      const removed = breakStale(file, observed, deadline, waitMs);
      if (!removed && Date.now() > deadline) return null;
      if (!removed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
      continue;
    }
    if (Date.now() > deadline) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
}

/** Takes `file` for this process. Returns the hold, or null when `timeoutMs` passes. */
export function acquireFileLock(file, { waitMs = 20, timeoutMs = 10 * 60 * 1000 } = {}) {
  return acquirePublished(file, ownerPayload(), Date.now() + timeoutMs, waitMs);
}

/** Removes `held` only when that path still has the inode and payload this holder published. */
export function releaseFileLock(held) {
  releaseOwned(held);
}
