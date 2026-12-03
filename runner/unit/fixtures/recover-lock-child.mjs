import { existsSync, linkSync as realLink, lstatSync, readFileSync, renameSync as realRename, unlinkSync, writeFileSync } from "node:fs";
import { Script, createContext } from "node:vm";

const recover = process.env.RECOVER;
const role = process.env.ROLE;
const source = readFileSync(process.env.LOCK_SOURCE, "utf8")
  .replace(/^import .*$/gm, "")
  .replace(/^export /gm, "");

function waitFor(path, label) {
  const started = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - started > 5_000) throw new Error(`${role} never saw ${label}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

// A contender that has already accepted the stale inode pauses inside the rename. The other
// contender publishes a live replacement into the same path before that rename runs.
function renameSync(from, to) {
  if (from === recover && role === "publisher") waitFor(process.env.PAUSED, "the paused contender");
  if (from === recover && role === "paused") {
    writeFileSync(process.env.PAUSED, role);
    waitFor(process.env.LIVE, "the live replacement");
    const live = lstatSync(recover);
    const result = realRename(from, to);
    let stillThere = false;
    try { stillThere = lstatSync(recover).ino === live.ino; } catch { stillThere = false; }
    if (!stillThere) writeFileSync(process.env.VACATED, String(live.ino));
    return result;
  }
  return realRename(from, to);
}

function linkSync(existing, file) {
  const result = realLink(existing, file);
  if (file === recover && role === "publisher") {
    writeFileSync(process.env.LIVE, String(lstatSync(file).ino));
    waitFor(process.env.RESUME, "resume");
  }
  return result;
}

const locks = new Script(`${source}\n({ acquireFileLock, releaseFileLock });`, { filename: process.env.LOCK_SOURCE })
  .runInContext(createContext({
    Atomics, SharedArrayBuffer, Date, Math, console, process, URL,
    linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync,
  }));

let held = null;
try {
  held = locks.acquireFileLock(process.env.LOCK, { waitMs: 10, timeoutMs: 800 });
  if (held) {
    writeFileSync(process.env.HOLD, String(process.pid));
    const started = Date.now();
    while (Date.now() - started < 200) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    writeFileSync(process.env.RESULT, "acquired");
  } else {
    writeFileSync(process.env.RESULT, "timeout");
  }
} catch (error) {
  writeFileSync(process.env.RESULT, error?.message ?? String(error));
} finally {
  try { if (held) locks.releaseFileLock(held); } catch { /* already released */ }
}
