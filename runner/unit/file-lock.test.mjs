import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "dinkus-file-lock-"));
const childPath = fileURLToPath(new URL("./fixtures/recover-lock-child.mjs", import.meta.url));
const lockSource = fileURLToPath(new URL("../support/file-lock.mjs", import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
after(() => rmSync(root, { recursive: true, force: true }));

async function exitedPid() {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  return new Promise(resolve => child.on("close", () => resolve(child.pid)));
}

test("two contenders of a dead recovery lock never overlap or rename a live replacement", { timeout: 20_000 }, async () => {
  const dir = join(root, "dead-recover");
  const lock = join(dir, "lock");
  const recover = `${lock}.recover`;
  const paused = join(dir, "paused");
  const live = join(dir, "live");
  const resume = join(dir, "resume");
  const vacated = join(dir, "vacated");
  const hold = role => join(dir, `hold-${role}`);
  const result = role => join(dir, `result-${role}`);
  mkdirSync(dir, { recursive: true });
  const deadPid = await exitedPid();
  writeFileSync(lock, String(deadPid));
  writeFileSync(recover, String(deadPid));
  const original = lstatSync(recover);
  let stderr = "";
  let overlapped = false;

  function spawnRole(role) {
    const proc = spawn(process.execPath, [childPath], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ROLE: role,
        LOCK: lock,
        RECOVER: recover,
        HOLD: hold(role),
        RESULT: result(role),
        PAUSED: paused,
        LIVE: live,
        RESUME: resume,
        VACATED: vacated,
        LOCK_SOURCE: lockSource,
      },
    });
    proc.stderr.on("data", chunk => { stderr += chunk; });
    return proc;
  }

  const procs = [spawnRole("paused"), spawnRole("publisher")];
  const started = Date.now();
  while (procs.some(proc => proc.exitCode === null) && Date.now() - started < 8_000) {
    try {
      if (lstatSync(hold("paused")) && lstatSync(hold("publisher"))) overlapped = true;
    } catch { /* a hold file is absent */ }
    try { lstatSync(vacated); writeFileSync(resume, "go"); } catch { /* the live file is still in place */ }
    await sleep(10);
  }
  writeFileSync(resume, "go");
  const codes = await Promise.all(procs.map(proc => new Promise(resolve => {
    const timer = setTimeout(() => { try { proc.kill("SIGTERM"); } catch { /* already exited */ } }, 2_000);
    if (proc.exitCode !== null) { clearTimeout(timer); resolve(proc.exitCode); return; }
    proc.on("close", code => { clearTimeout(timer); resolve(code); });
  })));
  const pausedResult = readFileSync(result("paused"), "utf8");
  const publisherResult = readFileSync(result("publisher"), "utf8");
  const detail = `paused=${pausedResult} publisher=${publisherResult} overlapped=${overlapped} codes=${codes.join(",")} ${stderr}`;
  let vacatedLive = false;
  try { lstatSync(vacated); vacatedLive = true; } catch { vacatedLive = false; }
  assert.equal(vacatedLive, false, detail);
  assert.equal(overlapped, false, detail);
  assert.match(pausedResult, /stale recovery lock/, detail);
  assert.match(publisherResult, /stale recovery lock/, detail);
  assert.equal(lstatSync(recover).ino, original.ino, detail);
  assert.equal(readFileSync(recover, "utf8"), String(deadPid), detail);
  assert.equal(lstatSync(lock).ino > 0, true);
  assert.equal(readFileSync(lock, "utf8"), String(deadPid), detail);
});
