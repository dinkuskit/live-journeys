import { existsSync, linkSync, lstatSync, readFileSync as realRead, renameSync, unlinkSync as realUnlink, writeFileSync as realWrite } from "node:fs";
import { join } from "node:path";
import { Script, createContext } from "node:vm";

const lock = process.env.LOCK;
let noted = false;

function readFileSync(path, encoding) {
  const data = encoding === undefined ? realRead(path) : realRead(path, encoding);
  if (!noted && path === lock && String(data).trim() === process.env.DEAD) {
    noted = true;
    realWrite(process.env.SAW, process.env.ROLE);
    const started = Date.now();
    while (!existsSync(process.env.GATE)) {
      if (Date.now() - started > 8_000) throw new Error("gate never opened");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  return data;
}

function unlinkSync(path) {
  if (process.env.ROLE === "second" && path === lock) {
    const started = Date.now();
    while (!existsSync(process.env.WINNER)) {
      if (Date.now() - started > 8_000) throw new Error("winner never entered");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    let payload = "missing";
    try { payload = String(realRead(path, "utf8")); } catch { /* already gone */ }
    realWrite(process.env.UNLINK_LOG, payload);
  }
  return realUnlink(path);
}

function hold() {
  realWrite(process.env.HOLD, process.env.ROLE);
  const started = Date.now();
  while (existsSync(process.env.HOLD)) {
    if (Date.now() - started > 8_000) throw new Error("hold lasted too long");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function holderGone(id) {
  if (!id) return false;
  try {
    process.kill(id, 0);
    return false;
  } catch (error) {
    return error.code !== "EPERM";
  }
}

// The previous takeover: create the lock in place, and unlink a dead owner's file before trying again.
function legacyAcquire() {
  const started = Date.now();
  const waitMs = Number(process.env.WAIT_MS);
  for (;;) {
    try {
      realWrite(lock, String(process.pid), { flag: "wx" });
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let owner = "";
      try { owner = String(readFileSync(lock, "utf8")).trim(); } catch { continue; }
      if (/^\d+$/.test(owner) && holderGone(Number(owner))) {
        try { unlinkSync(lock); } catch { /* the owner may have released it */ }
        continue;
      }
      if (Date.now() - started > 10 * 60 * 1000) throw new Error(process.env.LOCK_ERROR);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}

function legacyRelease() {
  try {
    if (String(realRead(lock, "utf8")).trim() === String(process.pid)) realUnlink(lock);
  } catch { /* already released */ }
}

if (process.env.MODE === "legacy") {
  legacyAcquire();
  if (process.env.RACE === "1") hold();
  else realWrite(process.env.DONE, "done");
  legacyRelease();
} else if (process.env.KIND === "checkout") {
  const source = realRead(process.env.PREPARED, "utf8");
  const checkout = new Script(`${source}\n({ beginOneCheckout });`).runInContext(createContext({
    console, process, readFileSync, unlinkSync, writeFileSync: realWrite, linkSync, lstatSync, renameSync, join,
    config: { profileDir: process.env.PROFILE },
    newPage() {}, get() {}, expect() {}, openStorePage() {}, settleCheckout() {},
    ADD_TO_CART: "x", cartCount() { return null; }, storeReturnLinks() { return ""; }, storeReturnPage() { return null; },
  }));
  if (process.env.RACE === "1") await checkout.beginOneCheckout(hold);
  else {
    await checkout.beginOneCheckout(async () => {});
    realWrite(process.env.DONE, "done");
  }
} else {
  const source = realRead(process.env.PREPARED, "utf8");
  const proof = new Script(`${source}\n({ note });`).runInContext(createContext({
    console, process, readFileSync, unlinkSync, writeFileSync: realWrite, linkSync, lstatSync, renameSync, join,
    config: {
      runDir: process.env.RUN_DIR,
      runId: "race",
      mode: "full",
      store: "https://store.example",
      ship: "https://ship.dinkuskit.com",
    },
  }));
  proof.note(process.env.FACT, process.env.ROLE);
  if (process.env.RACE !== "1") realWrite(process.env.DONE, "done");
}
