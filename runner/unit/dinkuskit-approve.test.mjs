import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script, createContext } from "node:vm";
import { CONSENT_HEADING, NO_LONGER_WAITING, consentReading, wrongConsentRefusals } from "../support/connect-dinkuskit.mjs";

const ACCOUNT = "https://dinkuskit.com";
const STORE = "https://store.example";
const ATTEMPT_A = `${ACCOUNT}/account/connect?connection_id=aaa`;
const ATTEMPT_B = `${ACCOUNT}/account/connect?connection_id=bbb`;
const LANDING = "/admin/commerce";
const LANDING_URL = `${STORE}${LANDING}`;
const CONSENT = [
  "Connect this store?",
  "Service: commerce",
  "Commerce gets its own store key.",
  `Site origin: ${STORE}`,
].join("\n");
const USED = `${CONSENT}\nThis connection is no longer waiting for consent.`;

function loadApprove() {
  const source = readFileSync(new URL("../support/dinkuskit-approve.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "")
    .replace(/^export /gm, "");
  return new Script(`${source}\n({ approveAtDinkusKit });`, { filename: "dinkuskit-approve.mjs" }).runInContext(createContext({
    URL,
    CONSENT_HEADING,
    NO_LONGER_WAITING,
    consentReading,
    wrongConsentRefusals,
    config: { account: ACCOUNT, store: STORE, ownerEmail: "", mailCmd: "" },
    mailBaseline() { throw new Error("sign-in was not part of this check"); },
    waitForMail() { throw new Error("sign-in was not part of this check"); },
    note() {},
    filterPage() {},
  }));
}

function harness({ mutateAfterReads = 0, redirectTo = null } = {}) {
  const requested = [];
  const approveClicks = [];
  let href = ATTEMPT_A;
  let reads = 0;

  function makePage({ text, buttons, redirect }) {
    const page = {
      urlValue: `${STORE}/admin`,
      url() { return this.urlValue; },
      async goto(url) {
        requested.push(url);
        this.urlValue = url === "about:blank" ? url : (redirect && redirectTo ? redirectTo : url);
      },
      async waitForLoadState() {},
      async waitForURL(predicate) {
        this.urlValue = LANDING_URL;
        if (!predicate(this.urlValue)) throw new Error("the landing page was refused");
      },
      async close() {},
      locator() {
        return {
          getByRole: (role, opts) => page.getByRole(role, opts),
          async innerText() { return text; },
        };
      },
      getByRole(role, opts = {}) {
        if (role === "link") return {
          async getAttribute() {
            reads += 1;
            const current = href;
            if (mutateAfterReads && reads >= mutateAfterReads) href = ATTEMPT_B;
            return current;
          },
          async click() {
            requested.push(href);
            page.urlValue = redirect && redirectTo ? redirectTo : href;
          },
        };
        if (role === "heading") return { async waitFor() {} };
        if (role === "button") return {
          async count() { return buttons.includes(opts.name) ? 1 : 0; },
          async click() { approveClicks.push(page.url()); },
        };
        throw new Error(`unexpected ${role}`);
      },
    };
    return page;
  }

  const opener = makePage({ text: CONSENT, buttons: ["Approve commerce"], redirect: true });
  const consent = makePage({ text: CONSENT, buttons: ["Approve commerce"], redirect: true });
  const used = makePage({ text: USED, buttons: [], redirect: false });
  let opened = 0;
  opener.context = () => ({
    waitForEvent: () => Promise.resolve(null),
    async newPage() {
      opened += 1;
      return opened === 1 ? consent : used;
    },
  });
  return { opener, requested, approveClicks };
}

async function approve(opener, href) {
  const { approveAtDinkusKit } = loadApprove();
  await approveAtDinkusKit(opener, {
    link: "Approve at DinkusKit.com",
    href,
    service: "commerce",
    landing: LANDING,
    ready: () => ({ async waitFor() {} }),
  });
}

test("a link that changes during activation opens the captured connection", async () => {
  const { opener, requested, approveClicks } = harness({ mutateAfterReads: 2 });
  let error = null;
  try { await approve(opener, ATTEMPT_A); }
  catch (caught) { error = caught; }
  assert.equal(requested.includes(ATTEMPT_B), false, requested.join("\n"));
  assert.deepEqual(requested, [ATTEMPT_A, ATTEMPT_A]);
  assert.deepEqual(approveClicks, [ATTEMPT_A]);
  assert.equal(error, null);
});

test("an approval page for a different connection is refused before Approve", async () => {
  const { opener, requested, approveClicks } = harness({ redirectTo: ATTEMPT_B });
  let error = null;
  try { await approve(opener, ATTEMPT_A); }
  catch (caught) { error = caught; }
  assert.equal(approveClicks.length, 0, approveClicks.join("\n"));
  assert.match(error?.message ?? "", /different connection/);
  assert.equal(requested.includes(ATTEMPT_B), false, requested.join("\n"));
  assert.equal(requested[0], ATTEMPT_A);
});
