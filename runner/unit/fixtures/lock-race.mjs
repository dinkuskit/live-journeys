import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./journey-wrapper.mjs";

const childPath = fileURLToPath(new URL("./lock-race-child.mjs", import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function exitedPid() {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  return new Promise(resolve => child.on("close", () => resolve(child.pid)));
}

function lockPath(kind, dir) {
  return join(dir, kind === "checkout" ? ".checkout.lock" : ".report.lock");
}

/**
 * Runs two processes against one dead-owner lock. `legacy` is the previous create-then-unlink
 * takeover. `source` is the module at `sourcePath`. The second process's unlink of the lock path
 * waits until the first process is inside the hold, which is the overlap the previous takeover lost.
 */
export async function raceRecoverers({ kind, mode, sourcePath, dir }) {
  mkdirSync(dir, { recursive: true });
  const lock = lockPath(kind, dir);
  const deadPid = await exitedPid();
  writeFileSync(lock, String(deadPid));
  const prepared = join(dir, "prepared.mjs");
  if (mode === "source") writeFileSync(prepared, withFileLock(readFileSync(sourcePath, "utf8")));
  const gate = join(dir, "gate");
  const hold1 = join(dir, "hold-first");
  const hold2 = join(dir, "hold-second");
  const unlinkLog = join(dir, "unlinked");
  let stderr = "";
  const procs = [];

  function spawnRole(role) {
    const hold = role === "first" ? hold1 : hold2;
    const proc = spawn(process.execPath, [childPath], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        MODE: mode,
        KIND: kind,
        ROLE: role,
        RACE: "1",
        LOCK: lock,
        DEAD: String(deadPid),
        GATE: gate,
        SAW: join(dir, `saw-${role}`),
        HOLD: hold,
        WINNER: hold1,
        UNLINK_LOG: unlinkLog,
        PREPARED: prepared,
        PROFILE: dir,
        RUN_DIR: dir,
        FACT: `owner-${role}`,
        WAIT_MS: kind === "checkout" ? "50" : "20",
        LOCK_ERROR: kind === "checkout"
          ? "Another checkout still holds this browser's cart."
          : "The proof report stayed locked too long.",
        DINKUS_E2E_PROOF_HOLD: kind === "proof" && mode === "source" ? hold : "",
      },
    });
    proc.stderr.on("data", chunk => { stderr += chunk; });
    procs.push(proc);
    return proc;
  }

  spawnRole("first");
  spawnRole("second");

  async function until(fn, label) {
    const started = Date.now();
    while (!fn()) {
      const failed = procs.find(proc => proc.exitCode !== null && proc.exitCode !== 0);
      if (failed) throw new Error(`${label}\n${stderr}`);
      if (Date.now() - started > 8_000) throw new Error(`${label}\n${stderr}`);
      await sleep(20);
    }
  }

  try {
    await until(() => existsSync(join(dir, "saw-first")) && existsSync(join(dir, "saw-second")), "both saw the dead lock");
    writeFileSync(gate, "go");
    await until(() => existsSync(hold1) || existsSync(hold2), "an owner entered");
    let stat = null;
    try { stat = lstatSync(lock); } catch { stat = null; }
    const payloadBefore = existsSync(lock) ? readFileSync(lock, "utf8") : "";
    const inoBefore = stat ? stat.ino : null;
    let overlapped = false;
    const watchMs = mode === "legacy" ? 5_000 : 400;
    const watch = Date.now();
    while (Date.now() - watch < watchMs) {
      if (existsSync(hold1) && existsSync(hold2)) {
        overlapped = true;
        break;
      }
      await sleep(20);
    }
    const after = existsSync(lock) ? lstatSync(lock) : null;
    const payloadAfter = existsSync(lock) ? readFileSync(lock, "utf8") : "";
    const unlinkPayload = existsSync(unlinkLog) ? readFileSync(unlinkLog, "utf8") : null;
    const unlinkPid = Number(String(unlinkPayload ?? "").trim().split(":")[0]);
    const ownerPid = Number(String(payloadBefore).trim().split(":")[0]);
    // Taken while the hold is still in place, before either process is released.
    const unlinkPidAlive = unlinkPayload === null ? null : alive(unlinkPid);
    const ownerAlive = alive(ownerPid);
    const results = await Promise.all(procs.map(proc => new Promise(resolve => {
      let timer;
      let poll;
      let settled = false;
      const finish = code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        resolve(code);
      };
      proc.on("close", finish);
      if (proc.exitCode !== null) finish(proc.exitCode);
      if (settled) return;
      timer = setTimeout(() => { try { proc.kill("SIGTERM"); } catch { /* already exited */ } }, 8_000);
      poll = setInterval(() => {
        rmSync(hold1, { force: true });
        rmSync(hold2, { force: true });
      }, 15);
    })));
    let facts = null;
    const report = join(dir, "report.json");
    if (existsSync(report)) facts = JSON.parse(readFileSync(report, "utf8")).facts ?? {};
    return {
      deadPid,
      overlapped,
      unlinkPayload,
      unlinkPidAlive,
      ownerAlive,
      inoBefore,
      inoAfter: after ? after.ino : null,
      payloadBefore,
      payloadAfter,
      codes: results,
      stderr,
      facts,
    };
  } finally {
    rmSync(hold1, { force: true });
    rmSync(hold2, { force: true });
    for (const proc of procs) if (proc.exitCode === null) {
      try { proc.kill("SIGTERM"); } catch { /* already exited */ }
    }
  }
}

/** One process faces an empty lock that is already older than the grace window. */
export async function recoverEmptyLock({ kind, sourcePath, dir }) {
  mkdirSync(dir, { recursive: true });
  const lock = lockPath(kind, dir);
  writeFileSync(lock, "");
  const past = new Date(Date.now() - 60_000);
  utimesSync(lock, past, past);
  const prepared = join(dir, "prepared.mjs");
  writeFileSync(prepared, withFileLock(readFileSync(sourcePath, "utf8")));
  const done = join(dir, "done");
  let stderr = "";
  const proc = spawn(process.execPath, [childPath], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MODE: "source",
      KIND: kind,
      ROLE: "first",
      RACE: "0",
      LOCK: lock,
      DEAD: "no-such-owner",
      GATE: join(dir, "gate"),
      SAW: join(dir, "saw-first"),
      HOLD: join(dir, "hold-first"),
      WINNER: join(dir, "hold-first"),
      UNLINK_LOG: join(dir, "unlinked"),
      PREPARED: prepared,
      PROFILE: dir,
      RUN_DIR: dir,
      FACT: "recovered",
      DONE: done,
      WAIT_MS: "20",
      LOCK_ERROR: "locked",
    },
  });
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const started = Date.now();
  while (!existsSync(done) && Date.now() - started < 2_000) {
    if (proc.exitCode !== null) break;
    await sleep(20);
  }
  if (proc.exitCode === null) proc.kill("SIGTERM");
  await new Promise(resolve => {
    if (proc.exitCode !== null) resolve();
    else proc.on("close", resolve);
  });
  return {
    done: existsSync(done),
    lockExists: existsSync(lock),
    stderr,
    code: proc.exitCode,
  };
}
