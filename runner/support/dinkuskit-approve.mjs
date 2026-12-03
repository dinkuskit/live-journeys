import { CONSENT_HEADING, NO_LONGER_WAITING, consentReading, wrongConsentRefusals } from "./connect-dinkuskit.mjs";
import { config } from "./env.mjs";
import { mailBaseline, waitForMail } from "./mail.mjs";
import { note } from "./proof.mjs";
import { filterPage } from "./request-policy.mjs";

// The approval every DinkusKit Connect ends with. Payments, Commerce and Ship each start a Connect from their
// own page in the store admin, which links the owner to DinkusKit.com's "Connect this store?" page for that
// one connection (dinkuskit/dinkuskit src/pages/account/connect.astro). Its button is "Approve <service>";
// Deny is never pressed. DinkusKit.com then sends the owner back to the plugin's page, whose own load
// finishes the Connect. The connect address is a bearer for that approval, so it is never written down.
// Before Approve, the consent check is also tried as another store and as each other plugin, and must refuse.
// After it, the same address is opened once more and must no longer be waiting for consent.

const CONNECTION_ID = /^[A-Za-z0-9_-]{1,200}$/;
const SECRET = /dk_store_[A-Za-z0-9_-]{20,}|sk_(?:test|live)_[0-9A-Za-z]+|rk_(?:test|live)_[0-9A-Za-z]+|whsec_[0-9A-Za-z]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

/** DinkusKit's connect page for one connection, and nothing else that could carry a token. */
export function authorizeHref(href, account) {
  let url;
  try { url = new URL(href); } catch { return false; }
  if (url.origin !== account || url.username || url.password || url.hash || url.pathname !== "/account/connect") return false;
  const keys = [...url.searchParams.keys()];
  const id = url.searchParams.get("connection_id");
  return keys.length === 1 && keys[0] === "connection_id" && url.searchParams.getAll("connection_id").length === 1 && CONNECTION_ID.test(id ?? "");
}

/** A store key or session token in text the proof might keep. */
export function showsSecret(text) {
  return SECRET.test(String(text ?? ""));
}

/** Proof text with store keys, session tokens and connection ids removed. */
export function redact(text) {
  return String(text ?? "")
    .replace(new RegExp(SECRET.source, "g"), "[secret]")
    .replace(/connection_id=[^&\s]+/gi, "connection_id=[redacted]");
}

/** Leaves a blank page so a later screenshot cannot keep a key, token or connection address. */
export async function failClosed(page, message) {
  await page.goto("about:blank").catch(() => {});
  throw new Error(redact(message).split("\n")[0]);
}

/** DinkusKit.com's magic-link sign-in. The link is opened and never written down. */
async function signInToAccount(popup) {
  if (!config.ownerEmail) await failClosed(popup, "DINKUS_E2E_OWNER_EMAIL is not set, so the test cannot ask DinkusKit.com for a sign-in link.");
  if (!config.mailCmd) await failClosed(popup, "DinkusKit.com asked for a sign-in link and no mail command is set.");
  const baseline = mailBaseline("dinkuskit");
  await popup.locator("#email").fill(config.ownerEmail);
  await popup.getByRole("button", { name: "Email me a sign-in link", exact: true }).click();
  const link = await waitForMail("dinkuskit", baseline);
  if (!link) await failClosed(popup, "No DinkusKit sign-in link arrived.");
  await popup.goto(link).catch(async () => {
    await failClosed(popup, "The DinkusKit sign-in link did not open.");
  });
}

/** The open approval page is still the connection `capturedHref` names, and nothing else on this account. */
async function requireCapturedConnection(page, capturedHref) {
  const expected = new URL(capturedHref);
  const expectedId = expected.searchParams.get("connection_id");
  let current = null;
  try { current = new URL(page.url()); } catch { current = null; }
  const keys = current ? [...current.searchParams.keys()] : [];
  const id = current?.searchParams.get("connection_id");
  const same = current
    && current.origin === expected.origin
    && current.pathname === expected.pathname
    && !current.username && !current.password && !current.hash
    && keys.length === 1 && keys[0] === "connection_id"
    && current.searchParams.getAll("connection_id").length === 1
    && id === expectedId;
  if (!same) await failClosed(page, "The approval page is a different connection. Approve was not pressed.");
}

/**
 * Opens `href`, the approval address captured for this run, and presses Approve <service> only when that
 * page still asks to connect this store to `service` for that same connection. The link is not clicked:
 * its href can change after it is read, and the click would open the new address. A signed-out account
 * is signed in with the test inbox first; the connect page sends that sign-in to /account with no way
 * back, so the same captured address is opened again after. DinkusKit.com must send the owner back to
 * `landing`, the plugin's page on this store, and its own load finishes the Connect, so the approval
 * page stays open until `ready` (a locator on it) shows.
 */
export async function approveAtDinkusKit(page, { link, href, service, landing, ready }) {
  const capturedHref = href;
  const approval = page.locator("main").getByRole("link", { name: link, exact: true });
  let live = null;
  try { live = await approval.getAttribute("href"); } catch { live = null; }
  if (live !== capturedHref) throw new Error(`${link} changed before approval.`);
  if (!authorizeHref(capturedHref, config.account)) await failClosed(page, `${link} does not open DinkusKit's connect page.`);
  try { live = await approval.getAttribute("href"); } catch { live = null; }
  if (live !== capturedHref) throw new Error(`${link} changed before approval.`);
  const consent = await page.context().newPage();
  const approveName = `Approve ${service}`;
  try {
    await filterPage(consent, config);
    await consent.goto(capturedHref);
    await consent.waitForLoadState("domcontentloaded");
    if (consent.url().startsWith(`${config.account}/account/sign-in`)) {
      await signInToAccount(consent);
      await consent.goto(capturedHref);
      await consent.waitForLoadState("domcontentloaded");
    }
    await requireCapturedConnection(consent, capturedHref);
    const heading = consent.getByRole("heading", { name: CONSENT_HEADING, exact: true });
    await heading.waitFor({ timeout: 30_000 }).catch(async () => {
      await failClosed(consent, "DinkusKit did not show Connect this store?.");
    });
    const text = await consent.locator("main").innerText();
    const reading = consentReading(text, config.store, service);
    if (!reading.ok) await failClosed(consent, reading.reason);
    const wrong = wrongConsentRefusals(text, config.store, service);
    if (wrong.error) await failClosed(consent, wrong.error);
    note(`${service} consent check`, wrong.summary);
    const approve = consent.getByRole("button", { name: approveName, exact: true });
    if (!await approve.count()) {
      const said = (await consent.locator("body").innerText()).split("\n").map(line => line.trim()).find(Boolean) ?? "";
      await failClosed(consent, said || `DinkusKit's connect page has no ${approveName} button.`);
    }
    await requireCapturedConnection(consent, capturedHref);
    await approve.click();
    // DinkusKit answers by sending the page on: back to the store, back to the connect page with
    // ?error=<reason>, or to another account page (sites, sign-in) for a refusal it can't show there.
    const landed = await consent.waitForURL(next => {
      try {
        const url = new URL(next);
        if (url.origin === config.store) return true;
        return url.origin === config.account && (url.pathname !== "/account/connect" || url.searchParams.has("error"));
      } catch { return false; }
    }, { timeout: 60_000 }).then(() => new URL(consent.url()), () => null);
    if (!landed) await failClosed(consent, `DinkusKit did not answer ${approveName} within a minute.`);
    if (landed.origin !== config.store || landed.pathname !== landing) {
      const reason = landed.searchParams.get("error") ?? "";
      const where = landed.origin === config.store ? "another store page" : `DinkusKit's ${landed.pathname}`;
      await failClosed(consent, `DinkusKit.com did not approve this connection${/^[a-z_]{1,64}$/.test(reason) ? ` (${reason})` : ""}; it sent the owner to ${where}.`);
    }
    // The plugin page's own load finishes the Connect. Closing before it shows would cut that off.
    await ready(consent).waitFor({ timeout: 60_000 }).catch(async () => {
      await failClosed(consent, `The plugin's page did not open after ${approveName}.`);
    });
  } finally {
    await consent.close().catch(() => {});
  }
  note(`${service} used approval link`, await usedLinkRefused(page, capturedHref, service));
}

/**
 * Opens this run's connect address again, in a page of its own, once Approve <service> has been used.
 * DinkusKit.com must say the connection is no longer waiting for consent, and offer no Approve.
 */
async function usedLinkRefused(page, href, service) {
  const check = await page.context().newPage();
  try {
    await filterPage(check, config);
    await check.goto(href);
    await check.getByRole("heading", { name: CONSENT_HEADING, exact: true }).waitFor({ timeout: 30_000 }).catch(async () => {
      await failClosed(check, `DinkusKit did not show ${CONSENT_HEADING} for this run's used approval link.`);
    });
    const reading = consentReading(await check.locator("main").innerText(), config.store, service);
    const approve = await check.getByRole("button", { name: `Approve ${service}`, exact: true }).count();
    if (reading.ok || approve) await failClosed(check, `DinkusKit.com still offers Approve ${service} on this run's used approval link.`);
    if (reading.reason !== NO_LONGER_WAITING) await failClosed(check, `This run's used approval link: ${reading.reason}`);
    return "No longer waiting for consent, and no Approve.";
  } finally {
    await check.close().catch(() => {});
  }
}
