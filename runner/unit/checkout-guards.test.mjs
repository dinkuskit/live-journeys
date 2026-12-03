import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { Script, createContext } from "node:vm";
import { alive, raceRecoverers, recoverEmptyLock } from "./fixtures/lock-race.mjs";
import { withFileLock } from "./fixtures/journey-wrapper.mjs";

const dir = mkdtempSync(join(tmpdir(), "dinkus-checkout-guards-"));
const profile = join(dir, "profile");
mkdirSync(profile, { recursive: true });
after(() => rmSync(dir, { recursive: true, force: true }));
const sourcePath = process.env.DINKUS_GUARD_BASE
  ? join(process.env.DINKUS_GUARD_BASE, "checkout.mjs")
  : new URL("../support/checkout.mjs", import.meta.url);
const source = readFileSync(sourcePath, "utf8");
const STRIPE = "https://checkout.stripe.com/c/pay/cs_test_session";
const clock = { fake: null };
const RealDate = Date;
const DateShim = function DateShim(...args) { return new RealDate(...args); };
DateShim.now = () => clock.fake ?? RealDate.now();
DateShim.parse = RealDate.parse;
DateShim.UTC = RealDate.UTC;

function expect(received) {
  const api = {
    async toHaveText() {},
    async toHaveAttribute() {},
    async toHaveValue() {},
    async toBeEnabled() {},
    toBe(value) {
      if (received !== value) throw new Error(`expected ${value} but got ${received}`);
    },
  };
  return api;
}
expect.poll = fn => ({
  async toBe(expected) {
    const value = await fn();
    if (value !== expected) throw new Error(`poll ${value} !== ${expected}`);
  },
});

const config = {
  store: "https://store.example",
  ordersAdmin: "https://store.example/_emdash/admin/plugins/r_test/orders",
  productPath: "/products/p1",
  profileDir: profile,
  shopper: { email: "shopper@example.com", name: "Test Shopper", line1: "1 Main", city: "Washington", region: "DC", postalCode: "20500" },
  ownerEmail: "",
  headless: true,
};

const checkoutSource = sourcePath instanceof URL ? fileURLToPath(sourcePath) : sourcePath;

const fileLockSource = fileURLToPath(new URL("../support/file-lock.mjs", import.meta.url));

function loadCheckout(overrides = {}) {
  const stripped = withFileLock(source);
  const names = ["openCheckout", "resumeCheckout", "submitCard", "requireTestMode", "beginOneCheckout", "checkoutResume", "stripeRefusal"]
    .filter(name => new RegExp(`function ${name}\\b`).test(stripped));
  const script = new Script(`${stripped}\n({ ${names.join(", ")} });`);
  return script.runInContext(createContext({
    Date: DateShim,
    URL,
    console,
    process,
    readFileSync,
    unlinkSync,
    writeFileSync,
    linkSync,
    lstatSync,
    renameSync,
    join,
    config,
    ...overrides,
    newPage() { throw new Error("newPage was not part of this check"); },
    get() { throw new Error("get was not part of this check"); },
    expect,
    async openStorePage(page, url) { page.urlValue = url; },
    settleCheckout() { throw new Error("settle was not part of this check"); },
    ADD_TO_CART: "form[data-add-to-cart-form] [data-add-to-cart]",
    cartCount() { return null; },
    storeReturnLinks() { return "a"; },
    storeReturnPage() { return null; },
  }));
}

const checkout = loadCheckout();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function statusPage({ answer, cookies = [{ name: "dk_cart", value: "cart-key" }] } = {}) {
  const cleared = [];
  const gone = [];
  const page = {
    urlValue: `${config.store}/`,
    url() { return this.urlValue; },
    context() {
      return {
        cookies: async () => cookies,
        clearCookies: async ({ name }) => { cleared.push(name); },
      };
    },
    async evaluate() { return answer; },
    async goto(url) { gone.push(url); this.urlValue = url; },
    locator() {
      const box = {
        first() { return box; },
        async waitFor() { throw new Error("stop after the cart decision"); },
        async allInnerTexts() { return []; },
      };
      return box;
    },
  };
  return { page, cleared, gone };
}

function element(state) {
  return {
    async isVisible() { return state.visible !== false; },
    async isEditable() { return state.editable !== false; },
    async isChecked() { return Boolean(state.checked); },
    async inputValue() { return state.value ?? ""; },
    async fill(value) { state.value = value; },
    async selectOption() {},
    async click() { state.clicks = (state.clicks ?? 0) + 1; },
    async press() {},
    async pressSequentially(value) { state.value = value; },
    async uncheck() { state.checked = false; },
  };
}

function box(states) {
  return {
    first() { return box(states.slice(0, 1)); },
    async count() { return states.length; },
    async all() { return states.map(element); },
    async allInnerTexts() { return states.map(state => state.text ?? "").filter(Boolean); },
    async innerText() { return states.map(state => state.text ?? "").join("\n"); },
    async isVisible() { return states.some(state => state.visible !== false); },
    locator() { return box([]); },
  };
}

function payPageReady() {
  const clicks = [];
  const fields = {
    card: { value: "" },
    expiry: { value: "" },
    cvc: { value: "" },
    name: { value: "" },
    country: { value: "" },
    zip: { value: "" },
    pay: {
      value: "",
      click() { clicks.push("pay"); },
    },
  };
  // Rebuild element so a state-level click() is used. The shared element() calls state.clicks++.
  // A custom click on the state object is not invoked there, so patch the returned elements.
  const page = {
    urlValue: STRIPE,
    url() { return this.urlValue; },
    frames() { return [frame]; },
    mainFrame() { return frame; },
    async waitForTimeout(ms) { if (clock.fake !== null) clock.fake += ms; },
    clicks,
  };
  function tracked(state) {
    const one = element(state);
    if (state === fields.pay) one.click = async () => { clicks.push("pay"); };
    return one;
  }
  function trackedBox(states) {
    return {
      first() { return trackedBox(states.slice(0, 1)); },
      async count() { return states.length; },
      async all() { return states.map(tracked); },
      async allInnerTexts() { return states.map(state => state.text ?? "").filter(Boolean); },
      async innerText() { return states.map(state => state.text ?? "").join("\n"); },
      async isVisible() { return states.some(state => state.visible !== false); },
    };
  }
  const frame = {
    url() { return page.urlValue; },
    locator(selector) {
      if (selector.includes("cardNumber")) return trackedBox([fields.card]);
      if (selector.includes("cardExpiry")) return trackedBox([fields.expiry]);
      if (selector.includes("cardCvc")) return trackedBox([fields.cvc]);
      if (selector.includes("billingName")) return trackedBox([fields.name]);
      if (selector.includes("billingCountry")) return trackedBox([fields.country]);
      if (selector.includes("Postal") || selector.includes("postal")) return trackedBox([fields.zip]);
      if (selector.includes("alert") || selector.includes("FieldError")) return trackedBox([{ text: "Your security code is incomplete." }]);
      if (selector === "body") return trackedBox([{ text: "" }]);
      return trackedBox([]);
    },
    getByTestId(id) {
      if (id !== "hosted-payment-submit-button") return trackedBox([]);
      page.urlValue = "https://checkout.stripe.com/c/pay/cs_live_session";
      return trackedBox([fields.pay]);
    },
    getByRole() { return trackedBox([]); },
    getByText() { return trackedBox([]); },
  };
  return page;
}

function sliceBetween(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  return source.slice(from, to);
}

test("an unanswered checkout keeps the saved cart key", async () => {
  const { page, cleared, gone } = statusPage({ answer: null });
  await assert.rejects(checkout.resumeCheckout(page), /saved cart was left in place/);
  assert.deepEqual(cleared, []);
  assert.deepEqual(gone, []);
  await assert.rejects(checkout.openCheckout(page), /saved cart was left in place/);
  assert.deepEqual(cleared, []);
  assert.equal(existsSync(join(profile, ".checkout.lock")), false);
});

const plain = value => JSON.parse(JSON.stringify(value));

test("a pending Stripe checkout is resumed and a finished one is replaced", async () => {
  assert.deepEqual(plain(checkout.checkoutResume({ unanswered: true, attemptId: null })), { action: "keep" });
  assert.deepEqual(plain(checkout.checkoutResume({ attemptId: null })), { action: "replace" });
  assert.deepEqual(plain(checkout.checkoutResume({ checkout: { state: "pending", redirectUrl: "https://example.com/pay" } })), { action: "replace" });
  const resume = "https://checkout.stripe.com/c/pay/cs_test_saved";
  assert.deepEqual(plain(checkout.checkoutResume({ checkout: { state: "pending", redirectUrl: resume, attemptId: "att_1" } })), { action: "resume", url: resume });

  const pending = statusPage({ answer: { checkout: { state: "pending", redirectUrl: resume, attemptId: "att_1" } } });
  const resumed = await checkout.openCheckout(pending.page);
  assert.equal(resumed.resumed, true);
  assert.deepEqual(pending.cleared, []);
  assert.deepEqual(pending.gone, [resume]);

  const replace = statusPage({ answer: { checkout: null } });
  await assert.rejects(checkout.openCheckout(replace.page), /offers no Add to cart/);
  assert.deepEqual(replace.cleared, ["dk_cart", "dk_cart_count"]);
});

test("two runners cannot both pass the checkout check before either creates one", async () => {
  const open = sliceBetween("export async function openCheckout", "async function unitPrice");
  assert.ok(open.includes("return beginOneCheckout(async () =>"));
  assert.ok(open.indexOf("beginOneCheckout") < open.indexOf("clearCookies"));
  assert.equal(sliceBetween("export async function resumeCheckout", "export async function confirmCheckout").includes("beginOneCheckout"), false);

  const log = join(dir, "overlap.log");
  const release = join(dir, "release");
  const childPath = join(dir, "checkout-child.mjs");
  writeFileSync(childPath, `import { appendFileSync, existsSync, linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Script, createContext } from "node:vm";
const strip = text => text.replace(/^import .*$/gm, "").replace(/^export /gm, "");
const source = strip(readFileSync(process.env.FILE_LOCK_SOURCE, "utf8")) + "\\n" + strip(readFileSync(process.env.CHECKOUT_SOURCE, "utf8"));
const checkout = new Script(source + "\\n({ beginOneCheckout });").runInContext(createContext({
  console, process, readFileSync, unlinkSync, writeFileSync, linkSync, lstatSync, renameSync, join,
  config: { profileDir: process.env.PROFILE },
  newPage() { throw new Error("newPage"); },
  get() { throw new Error("get"); },
  expect() { throw new Error("expect"); },
  openStorePage() { throw new Error("openStorePage"); },
  settleCheckout() { throw new Error("settle"); },
  ADD_TO_CART: "x",
  cartCount() { return null; },
  storeReturnLinks() { return ""; },
  storeReturnPage() { return null; },
}));
appendFileSync(process.env.LOG, "started\\n");
await checkout.beginOneCheckout(async () => {
  appendFileSync(process.env.LOG, "enter\\n");
  const started = Date.now();
  while (!existsSync(process.env.RELEASE)) {
    if (Date.now() - started > 8000) throw new Error("release never came");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  appendFileSync(process.env.LOG, "exit\\n");
});
`);
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CHECKOUT_SOURCE: checkoutSource,
    FILE_LOCK_SOURCE: fileLockSource,
    PROFILE: profile,
    LOG: log,
    RELEASE: release,
  };
  const run = () => new Promise(resolve => {
    const proc = spawn(process.execPath, [childPath], { env });
    let stderr = "";
    proc.stderr.on("data", chunk => { stderr += chunk; });
    proc.on("close", code => resolve({ code, stderr }));
  });
  const first = run();
  const started = Date.now();
  while (!existsSync(log) || !readFileSync(log, "utf8").includes("enter")) {
    if (Date.now() - started > 5000) throw new Error("the first runner never entered");
    await sleep(20);
  }
  const second = run();
  const overlap = Date.now();
  while ((readFileSync(log, "utf8").match(/started/g) ?? []).length < 2) {
    if (Date.now() - overlap > 5000) throw new Error(`the second runner never reached the lock:\n${readFileSync(log, "utf8")}`);
    await sleep(20);
  }
  await sleep(200);
  assert.equal((readFileSync(log, "utf8").match(/^enter$/gm) ?? []).length, 1);
  writeFileSync(release, "go");
  const done = await Promise.all([first, second]);
  for (const result of done) assert.equal(result.code, 0, result.stderr);
  assert.match(readFileSync(log, "utf8"), /^started\nenter\nstarted\nexit\nenter\nexit\n$/);
  assert.equal(existsSync(join(profile, ".checkout.lock")), false);
});

test("a lock left by an exited runner is taken over, and a live one is not", async () => {
  const lock = join(profile, ".checkout.lock");
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  const dead = await new Promise(resolve => child.on("close", () => resolve(child.pid)));
  writeFileSync(lock, String(dead));
  let ran = false;
  await checkout.beginOneCheckout(async () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(lock), false);

  writeFileSync(lock, String(process.pid));
  const marker = join(dir, "alive-entered");
  const waiting = spawn(process.execPath, ["-e", `
    import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { Script, createContext } from "node:vm";
    const strip = text => text.replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const source = strip(readFileSync(process.env.FILE_LOCK_SOURCE, "utf8")) + "\\n" + strip(readFileSync(process.env.CHECKOUT_SOURCE, "utf8"));
    const checkout = new Script(source + "\\n({ beginOneCheckout });").runInContext(createContext({
      console, process, readFileSync, unlinkSync, writeFileSync, linkSync, lstatSync, renameSync, join,
      config: { profileDir: process.env.PROFILE },
      newPage() {}, get() {}, expect() {}, openStorePage() {}, settleCheckout() {},
      ADD_TO_CART: "x", cartCount() {}, storeReturnLinks() {}, storeReturnPage() {},
    }));
    await checkout.beginOneCheckout(async () => { writeFileSync(process.env.MARKER, "entered"); });
  `], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CHECKOUT_SOURCE: checkoutSource,
      FILE_LOCK_SOURCE: fileLockSource,
      PROFILE: profile,
      MARKER: marker,
    },
  });
  await sleep(400);
  assert.equal(existsSync(marker), false);
  assert.equal(waiting.exitCode, null);
  waiting.kill("SIGTERM");
  await new Promise(resolve => waiting.on("close", resolve));
  rmSync(lock, { force: true });
});

test("Pay is refused when the session leaves test mode before the press", async () => {
  const page = payPageReady();
  let thrown = null;
  try { await checkout.submitCard(page, "shopper@example.com", "4242424242424242"); }
  catch (error) { thrown = error; }
  assert.deepEqual(page.clicks, []);
  assert.match(thrown?.message ?? "", /not in test mode/);

  clock.fake = 0;
  try {
    const retry = payPageReady();
    let retried = null;
    try { await checkout.stripeRefusal(retry, /declined/); }
    catch (error) { retried = error; }
    assert.deepEqual(retry.clicks, []);
    assert.match(retried?.message ?? "", /not in test mode/);
  } finally {
    clock.fake = null;
  }

  const fill = sliceBetween("async function fillCard", "function payButton");
  assert.ok(fill.includes("await submitPayment(page, pay)"));
  assert.equal(fill.includes("pay.click"), false);
  const refusal = sliceBetween("export async function stripeRefusal", "export async function failBankCheck");
  const clickAt = refusal.indexOf("pay.click");
  assert.ok(clickAt > refusal.lastIndexOf("requireTestMode", clickAt));
});

test("two recoverers of one dead lock: the previous takeover lets both in; this one keeps a single owner", { timeout: 30_000 }, async () => {
  const legacy = await raceRecoverers({ kind: "checkout", mode: "legacy", sourcePath: checkoutSource, dir: join(dir, "race-legacy") });
  assert.equal(legacy.overlapped, true, legacy.stderr);
  assert.deepEqual(legacy.codes, [0, 0], legacy.stderr);
  const stolen = Number(String(legacy.unlinkPayload).trim().split(":")[0]);
  assert.notEqual(stolen, legacy.deadPid);
  assert.equal(legacy.unlinkPidAlive, true, legacy.unlinkPayload);
  assert.equal(alive(legacy.deadPid), false);

  const head = await raceRecoverers({ kind: "checkout", mode: "source", sourcePath: checkoutSource, dir: join(dir, "race-head") });
  assert.equal(head.overlapped, false, head.stderr);
  assert.equal(head.unlinkPayload, null, head.stderr);
  assert.equal(head.inoBefore, head.inoAfter, head.stderr);
  assert.equal(head.payloadBefore, head.payloadAfter, head.stderr);
  assert.deepEqual(head.codes, [0, 0], head.stderr);
  const owner = Number(String(head.payloadBefore).trim().split(":")[0]);
  assert.notEqual(owner, head.deadPid);
  assert.equal(head.ownerAlive, true, head.payloadBefore);
});

test("a lock write that stops leaves no lock file", async () => {
  const folder = join(dir, "nospace");
  mkdirSync(folder);
  const lock = join(folder, ".checkout.lock");
  const previous = config.profileDir;
  config.profileDir = folder;
  const failing = loadCheckout({
    writeFileSync(file, text, options) {
      const base = String(file).slice(String(file).lastIndexOf("/") + 1);
      if (base === ".checkout.lock" || base.endsWith(".tmp")) {
        writeFileSync(file, "");
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return writeFileSync(file, text, options);
    },
  });
  try {
    await assert.rejects(failing.beginOneCheckout(async () => {}), { code: "ENOSPC" });
    assert.equal(existsSync(lock), false);
    assert.equal(readdirSync(folder).some(name => name.endsWith(".tmp") || name === ".checkout.lock"), false);
  } finally {
    config.profileDir = previous;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an empty lock left by a stopped writer is taken over", async () => {
  const recovered = await recoverEmptyLock({ kind: "checkout", sourcePath: checkoutSource, dir: join(dir, "empty-lock") });
  assert.equal(recovered.done, true, recovered.stderr);
  assert.equal(recovered.lockExists, false, recovered.stderr);
});

test("releasing a lock leaves a replacement that reused this process id", async () => {
  const folder = join(dir, "replaced-lock");
  mkdirSync(folder);
  const lock = join(folder, ".checkout.lock");
  const previous = config.profileDir;
  config.profileDir = folder;
  try {
    await checkout.beginOneCheckout(async () => {
      unlinkSync(lock);
      writeFileSync(lock, String(process.pid));
    });
    assert.equal(existsSync(lock), true);
    assert.equal(readFileSync(lock, "utf8"), String(process.pid));
  } finally {
    config.profileDir = previous;
    rmSync(folder, { recursive: true, force: true });
  }
});
