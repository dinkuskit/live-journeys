import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadProof } from "./fixtures/journey-wrapper.mjs";
import { alive, raceRecoverers, recoverEmptyLock } from "./fixtures/lock-race.mjs";

const dir = mkdtempSync(join(tmpdir(), "dinkus-proof-guards-"));
after(() => rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  DINKUS_E2E_ENV_FILE: join(dir, "no-settings"),
  DINKUS_E2E_PROOF: dir,
  DINKUS_E2E_PROFILE: join(dir, "profile"),
  DINKUS_E2E_RUN: "guards",
  DINKUS_E2E_STORE: "https://store.example",
});
delete process.env.DINKUS_E2E_PROOF_HOLD;
delete process.env.DINKUS_E2E_PROOF_SPLIT;

const proof = await import("../support/proof.mjs");
const proofModule = new URL("../support/proof.mjs", import.meta.url).href;
const proofSource = process.env.DINKUS_GUARD_BASE
  ? join(process.env.DINKUS_GUARD_BASE, "proof.mjs")
  : fileURLToPath(new URL("../support/proof.mjs", import.meta.url));
const proofModuleUnderTest = process.env.DINKUS_GUARD_BASE
  ? pathToFileURL(proofSource).href
  : proofModule;
const runFolder = join(dir, "guards");
const reportFile = join(runFolder, "report.json");
const proofFile = join(runFolder, "PROOF.md");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readReport() {
  return JSON.parse(readFileSync(reportFile, "utf8"));
}

function factNames(markdown = readFileSync(proofFile, "utf8")) {
  const facts = markdown.split("## Facts")[1] ?? "";
  return facts.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2).split(":")[0]);
}

function headings(markdown = readFileSync(proofFile, "utf8")) {
  return [...markdown.matchAll(/^## (.+): /gm)].map(match => match[1]);
}

function childEnv(extra) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DINKUS_E2E_ENV_FILE: process.env.DINKUS_E2E_ENV_FILE,
    DINKUS_E2E_PROOF: dir,
    DINKUS_E2E_PROFILE: process.env.DINKUS_E2E_PROFILE,
    DINKUS_E2E_RUN: "guards",
    DINKUS_E2E_STORE: "https://store.example",
    PROOF_MODULE: proofModule,
    ...extra,
  };
}

function runChild(env) {
  const code = `
    import { writeFileSync } from "node:fs";
    const proof = await import(process.env.PROOF_MODULE);
    writeFileSync(process.env.STARTED_FILE, "started");
    proof.note(process.env.FACT_KEY, process.env.FACT_VALUE);
    writeFileSync(process.env.DONE_FILE, "done");
  `;
  return new Promise(resolve => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", code], { env });
    let stderr = "";
    proc.stderr.on("data", chunk => { stderr += chunk; });
    proc.on("close", code => resolve({ code, stderr }));
  });
}

async function until(file, label) {
  const started = Date.now();
  while (!existsSync(file)) {
    if (Date.now() - started > 5000) throw new Error(`${label} never appeared`);
    await sleep(20);
  }
}

test("a later commit on disk survives the next journey and the next step", () => {
  proof.startJourney("Keeper");
  proof.record("kept step", "PASS");
  const saved = readReport();
  saved.journeys.push({ name: "Later", verdict: "PASS" });
  saved.steps.push({ journey: "Later", step: "later step", status: "PASS", detail: "", at: "2026-01-01T00:00:00.000Z" });
  saved.facts.later = "kept";
  writeFileSync(reportFile, JSON.stringify(saved, null, 2));
  proof.startJourney("Next");
  let afterStart = readReport();
  assert.ok(afterStart.journeys.some(entry => entry.name === "Later"));
  assert.ok(afterStart.journeys.some(entry => entry.name === "Keeper"));
  assert.ok(afterStart.steps.some(step => step.step === "later step"));
  assert.equal(afterStart.facts.later, "kept");

  const again = readReport();
  again.facts.diskOnly = "yes";
  writeFileSync(reportFile, JSON.stringify(again));
  proof.record("next step", "PASS");
  const afterRecord = readReport();
  assert.equal(afterRecord.facts.diskOnly, "yes");
  assert.equal(afterRecord.facts.later, "kept");
  assert.ok(afterRecord.steps.some(step => step.step === "next step"));
  assert.deepEqual(headings(), afterRecord.journeys.map(entry => entry.name));
});

test("disjoint fact updates from two runners both stay in the report", async () => {
  const hold = join(dir, "hold");
  const alphaStarted = join(dir, "alpha-started");
  const alphaDone = join(dir, "alpha-done");
  const betaStarted = join(dir, "beta-started");
  const betaDone = join(dir, "beta-done");
  const alpha = runChild(childEnv({
    FACT_KEY: "alpha",
    FACT_VALUE: "one",
    STARTED_FILE: alphaStarted,
    DONE_FILE: alphaDone,
    DINKUS_E2E_PROOF_HOLD: hold,
  }));
  await until(hold, "the first fact's hold");
  const beta = runChild(childEnv({
    FACT_KEY: "beta",
    FACT_VALUE: "two",
    STARTED_FILE: betaStarted,
    DONE_FILE: betaDone,
  }));
  await until(betaStarted, "the second fact's start");
  await sleep(200);
  assert.equal(existsSync(betaDone), false);
  assert.equal(readReport().facts.beta, undefined);
  rmSync(hold, { force: true });
  const done = await Promise.all([alpha, beta]);
  for (const result of done) assert.equal(result.code, 0, result.stderr);
  const report = readReport();
  assert.equal(report.facts.alpha, "one");
  assert.equal(report.facts.beta, "two");
  assert.deepEqual(factNames(), Object.keys(report.facts));
  assert.equal(existsSync(join(runFolder, ".report.lock")), false);
});

test("an interrupted step write leaves the earlier journey in place", () => {
  const folder = join(dir, "atomic");
  mkdirSync(folder, { recursive: true });
  const earlier = {
    run: "atomic",
    mode: "full",
    store: "https://store.example",
    ship: "https://ship.dinkuskit.com",
    verdict: "PASS",
    journeys: [{ name: "Earlier", verdict: "PASS" }],
    facts: { kept: "yes" },
    steps: [{ journey: "Earlier", step: "earlier step", status: "PASS", detail: "", at: "2026-01-01T00:00:00.000Z" }],
  };
  const reportPath = join(folder, "report.json");
  const markdownPath = join(folder, "PROOF.md");
  writeFileSync(reportPath, JSON.stringify(earlier, null, 2));
  writeFileSync(markdownPath, "# DinkusKit live test: PASS\n\n## Earlier: PASS\n\n## Facts\n\n- kept: yes\n");
  const disk = {
    readFileSync, renameSync, unlinkSync, linkSync, lstatSync,
    writeFileSync(file, text, options) {
      const base = file.slice(file.lastIndexOf("/") + 1);
      if (base === "report.json" || base === "PROOF.md") {
        writeFileSync(file, "");
        throw Object.assign(new Error("interrupted write"), { code: "EIO" });
      }
      return writeFileSync(file, text, options);
    },
  };
  const copy = loadProof({
    ...disk,
    join,
    config: { runDir: folder, runId: "atomic", mode: "full", store: "https://store.example", ship: "https://ship.dinkuskit.com" },
  });
  copy.startJourney("Next");
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.ok(report.journeys.some(entry => entry.name === "Earlier"));
  assert.ok(report.steps.some(step => step.step === "earlier step"));
  assert.equal(report.facts.kept, "yes");
  assert.ok(report.journeys.some(entry => entry.name === "Next"));
  assert.match(readFileSync(markdownPath, "utf8"), /## Earlier: PASS/);
  assert.equal(readdirSync(folder).some(name => name.includes(".tmp") || name === ".report.lock"), false);
});

test("two publications leave the same journeys and facts in JSON and Markdown", async () => {
  const split = join(dir, "split");
  const alphaStarted = join(dir, "split-alpha-started");
  const alphaDone = join(dir, "split-alpha-done");
  const betaStarted = join(dir, "split-beta-started");
  const betaDone = join(dir, "split-beta-done");
  const alpha = runChild(childEnv({
    FACT_KEY: "split-alpha",
    FACT_VALUE: "one",
    STARTED_FILE: alphaStarted,
    DONE_FILE: alphaDone,
    DINKUS_E2E_PROOF_SPLIT: split,
  }));
  await until(split, "the gap between the report and PROOF.md");
  const beta = runChild(childEnv({
    FACT_KEY: "split-beta",
    FACT_VALUE: "two",
    STARTED_FILE: betaStarted,
    DONE_FILE: betaDone,
  }));
  await until(betaStarted, "the second publication's start");
  await sleep(200);
  assert.equal(existsSync(betaDone), false);
  assert.equal(readReport().facts["split-beta"], undefined);
  rmSync(split, { force: true });
  const done = await Promise.all([alpha, beta]);
  for (const result of done) assert.equal(result.code, 0, result.stderr);
  const report = readReport();
  const markdown = readFileSync(proofFile, "utf8");
  assert.equal(report.facts["split-alpha"], "one");
  assert.equal(report.facts["split-beta"], "two");
  assert.deepEqual(headings(markdown), report.journeys.map(entry => entry.name));
  assert.deepEqual(factNames(markdown), Object.keys(report.facts));
  assert.equal(existsSync(join(runFolder, ".report.lock")), false);
  assert.equal(readdirSync(runFolder).some(name => name.endsWith(".tmp")), false);
});

test("two recoverers of one dead lock: the previous takeover lets both in; this one keeps a single owner", { timeout: 30_000 }, async () => {
  const legacy = await raceRecoverers({ kind: "proof", mode: "legacy", sourcePath: proofSource, dir: join(dir, "race-legacy") });
  assert.equal(legacy.overlapped, true, legacy.stderr);
  assert.deepEqual(legacy.codes, [0, 0], legacy.stderr);
  const stolen = Number(String(legacy.unlinkPayload).trim().split(":")[0]);
  assert.notEqual(stolen, legacy.deadPid);
  assert.equal(legacy.unlinkPidAlive, true, legacy.unlinkPayload);
  assert.equal(alive(legacy.deadPid), false);

  const head = await raceRecoverers({ kind: "proof", mode: "source", sourcePath: proofSource, dir: join(dir, "race-head") });
  assert.equal(head.overlapped, false, head.stderr);
  assert.equal(head.unlinkPayload, null, head.stderr);
  assert.equal(head.inoBefore, head.inoAfter, head.stderr);
  assert.equal(head.payloadBefore, head.payloadAfter, head.stderr);
  assert.deepEqual(head.codes, [0, 0], head.stderr);
  const owner = Number(String(head.payloadBefore).trim().split(":")[0]);
  assert.notEqual(owner, head.deadPid);
  assert.equal(head.ownerAlive, true, head.payloadBefore);
  assert.equal(head.facts?.["owner-first"], "first");
  assert.equal(head.facts?.["owner-second"], "second");
});

test("a lock that is never finished is not left behind", () => {
  const folder = join(dir, "nospace");
  mkdirSync(folder);
  const lock = join(folder, ".report.lock");
  const copy = loadProof({
    readFileSync, renameSync, unlinkSync, linkSync, lstatSync, join,
    writeFileSync(file, text, options) {
      const base = String(file).slice(String(file).lastIndexOf("/") + 1);
      if (base === ".report.lock" || base.endsWith(".tmp")) {
        writeFileSync(file, "");
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return writeFileSync(file, text, options);
    },
    config: { runDir: folder, runId: "nospace", mode: "full", store: "https://store.example", ship: "https://ship.dinkuskit.com" },
  }, readFileSync(proofSource, "utf8"));
  assert.throws(() => copy.note("space", "none"), { code: "ENOSPC" });
  assert.equal(existsSync(lock), false);
  assert.equal(readdirSync(folder).some(name => name.endsWith(".tmp") || name === ".report.lock"), false);
});

test("an empty lock left by a stopped writer is taken over", async () => {
  const recovered = await recoverEmptyLock({ kind: "proof", sourcePath: proofSource, dir: join(dir, "empty-lock") });
  assert.equal(recovered.done, true, recovered.stderr);
  assert.equal(recovered.lockExists, false, recovered.stderr);
});

test("a replaced lock is kept when this holder lets go", async () => {
  const runId = "replaced-lock";
  const folder = join(dir, runId);
  const lock = join(folder, ".report.lock");
  const hold = join(dir, "replaced-hold");
  const doneFile = join(dir, "replaced-done");
  const code = `
    import { writeFileSync } from "node:fs";
    const proof = await import(process.env.PROOF_MODULE);
    proof.note("replaced", "kept");
    writeFileSync(process.env.DONE_FILE, "done");
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: childEnv({
      PROOF_MODULE: proofModuleUnderTest,
      DINKUS_E2E_RUN: runId,
      DINKUS_E2E_PROOF_HOLD: hold,
      DONE_FILE: doneFile,
    }),
  });
  let stderr = "";
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const closed = new Promise(resolve => proc.on("close", status => resolve(status)));
  try {
    await until(hold, "the replacement hold");
    const owner = readFileSync(lock, "utf8").trim().split(":")[0];
    assert.equal(owner, String(proc.pid));
    unlinkSync(lock);
    writeFileSync(lock, String(proc.pid));
    rmSync(hold, { force: true });
    assert.equal(await closed, 0, stderr);
    assert.equal(existsSync(lock), true);
    assert.equal(readFileSync(lock, "utf8"), String(proc.pid));
  } finally {
    rmSync(hold, { force: true });
    if (proc.exitCode === null) proc.kill("SIGTERM");
  }
});
