import { versionAtLeast } from "./store-plugins.mjs";

// The only store a run may update: the beta store runs the newest betas, and every other test store
// stays on what its owner put there.
export const BETA_STORE = { store: "https://beta.sm0ky.dev", siteId: "858232f9-bc07-44f6-b3de-259a8055a9dd" };

// A DinkusKit plugin's beta listing (dinkus-commerce-beta). Each listing keeps its own storage, so a
// plugin is only ever moved along its own listing, never switched to the release one.
const BETA_LISTING = /^dinkus-[a-z0-9-]+-beta$/;

/**
 * What to do with each DinkusKit beta plugin the store runs, from EmDash's plugin list
 * (GET /_emdash/api/admin/plugins) and its update check (GET /_emdash/api/admin/plugins/updates):
 * `update` to the newer `latest` the Registry has of that listing, or keep it. EmDash leaves a plugin
 * out of its update check when it can't ask the Registry about it or its newest release was withdrawn,
 * and lists none when the Registry is down, so such a plugin carries a `problem` instead of passing for
 * up to date. A plugin the owner switched off is left off: EmDash's update would switch it back on.
 */
export function planUpdates(list, updates) {
  const checks = new Map((updates?.data?.items ?? []).map(item => [item.pluginId, item]));
  return (list?.data?.items ?? [])
    .filter(item => item.source === "registry" && item.enabled !== false && BETA_LISTING.test(item.registrySlug ?? ""))
    .map(item => {
      const plugin = { id: item.id, name: item.registrySlug, installed: item.version };
      const latest = checks.get(item.id)?.latest;
      if (typeof latest !== "string" || !latest) return { ...plugin, problem: "EmDash's update check left it out (the Registry couldn't be reached, or its newest release was withdrawn)" };
      // EmDash offers any version that differs, so a Registry whose newest is older is never followed back down.
      return { ...plugin, latest, update: latest !== item.version && versionAtLeast(latest, item.version) };
    });
}

// What EmDash's own Update button asks the owner about first. A run agrees to the first three only when
// the workflow lets it (`accept_asks`, DINKUS_E2E_ACCEPT_ASKS), and never to changed signed records.
const ASKS = {
  CAPABILITY_ESCALATION: details => `it asks for new permissions (${(details?.capabilityChanges?.added ?? []).join(", ") || "not named"})`,
  ROUTE_VISIBILITY_ESCALATION: details => `it opens routes to visitors who aren't signed in (${(details?.routeVisibilityChanges?.newlyPublic ?? []).join(", ") || "not named"}), which the beta store's Access app also needs an exception for`,
  MCP_TOOL_CONSENT_REQUIRED: () => "it changes the tools it offers agents",
  RECORD_CONSENT_REQUIRED: () => "it asks to confirm its publisher's signed records",
  RECORD_VERIFICATION_DRIFT: () => "its publisher's signed records changed",
};

/** Why EmDash refused an update, from its HTTP status and error body. */
export function refusal(status, body) {
  const { code, message, details } = body?.error ?? {};
  if (ASKS[code]) return `${ASKS[code](details)}; update it by hand from Plugins once you've read what it asks`;
  return code ? `EmDash said ${code}${message ? `: ${message}` : ""} (HTTP ${status})` : `the store answered HTTP ${status}`;
}

// What the run agrees to for each ask it may accept, as EmDash's update body names it.
const AGREE = {
  CAPABILITY_ESCALATION: () => ({ confirmCapabilityChanges: true }),
  ROUTE_VISIBILITY_ESCALATION: details => {
    const routes = (details?.routeVisibilityChanges?.newlyPublic ?? []).filter(route => typeof route === "string");
    return routes.length ? { acknowledgedPublicRoutes: routes.toSorted() } : null;
  },
  MCP_TOOL_CONSENT_REQUIRED: () => ({ confirmMcpTools: true }),
};

/**
 * Whether the workflow lets the run agree to a beta's asks on the beta store, from DINKUS_E2E_ACCEPT_ASKS
 * ("true" or "1"; anything else, or nothing, keeps the run stopping for the owner).
 */
export function acceptsAsks(text) {
  return ["true", "1"].includes(String(text ?? "").trim().toLowerCase());
}

/**
 * The next update body when EmDash refused with `body` and the run may agree: the earlier `consent`
 * plus this ask's agreement and the publisher's signed records it was shown. EmDash asks one thing at
 * a time (new permissions, then public routes, then agent tools), so a run sends this, reads the next
 * refusal and agrees again. Null when it's an ask the run never agrees to (signed records it wasn't
 * shown, or records that changed between two asks), when EmDash didn't send the records, when it
 * asks again for what `consent` already agreed to, or when the same signed records would replace an
 * agreement already recorded (a different public-route list, for example). That last case is what
 * would otherwise cycle forever while both record ids stay fixed, so the run stops instead of going round.
 */
export function agreeTo(body, consent = {}) {
  const { code, details } = body?.error ?? {};
  const agreement = AGREE[code]?.(details);
  const { profileCid, releaseCid } = details?.verification ?? {};
  if (!agreement || typeof profileCid !== "string" || !profileCid || typeof releaseCid !== "string" || !releaseCid) return null;
  if (consent.acknowledgedProfileCid && (consent.acknowledgedProfileCid !== profileCid || consent.acknowledgedReleaseCid !== releaseCid)) return null;
  const next = { ...consent, ...agreement, acknowledgedProfileCid: profileCid, acknowledgedReleaseCid: releaseCid };
  if (JSON.stringify(next) === JSON.stringify(consent)) return null;
  if (consent.acknowledgedProfileCid === profileCid && consent.acknowledgedReleaseCid === releaseCid) {
    for (const key of Object.keys(consent)) {
      if (JSON.stringify(next[key]) !== JSON.stringify(consent[key])) return null;
    }
  }
  return next;
}

/** What the run agreed to, in the owner's words, for the run's public summary ("accepted"). */
export function askAccepted(body) {
  const { code, details } = body?.error ?? {};
  return ASKS[code] ? ASKS[code](details) : code;
}

/**
 * The beta a release just published, from "dinkus-payments-beta 0.2.9-beta.3" (or with "@"), as the
 * Live journeys workflow's `beta` input names it; null when none is named.
 */
export function namedBeta(text) {
  const value = String(text ?? "").trim();
  if (!value) return null;
  const [, name, version] = value.match(/^(\S+)[ @](\S+)$/) ?? [];
  if (!BETA_LISTING.test(name ?? "") || !versionAtLeast(version, "0.0.0-0")) throw new Error(`"${value}" doesn't name a DinkusKit beta as "dinkus-<plugin>-beta <version>".`);
  return { name, version };
}

/** Why the store can't test the named beta: it doesn't run that plugin, or already runs a later version. */
export function cantTest(plan, beta) {
  const plugin = plan.find(p => p.name === beta.name);
  if (!plugin) return `the store doesn't run ${beta.name}`;
  if (plugin.installed !== beta.version && versionAtLeast(plugin.installed, beta.version)) return `the store already runs ${beta.name} ${plugin.installed}, later than ${beta.version}`;
  return null;
}

/** Why `plan` doesn't offer the named beta yet, or null once the store runs it or the Registry has it. */
export function notOffered(plan, beta) {
  const plugin = plan.find(p => p.name === beta.name);
  if (!plugin || plugin.installed === beta.version || (plugin.latest && versionAtLeast(plugin.latest, beta.version))) return null;
  return `the Registry offers ${beta.name} ${plugin.latest ?? "nothing"}, not ${beta.version} yet`;
}

/**
 * The plan with the named beta's plugin aimed at exactly that version, so a run named for a beta tests
 * that beta even when the Registry already offers a later one. Every other plugin keeps its newest.
 */
export function aimAt(plan, beta) {
  return plan.map(({ problem, ...p }) => p.name === beta.name ? { ...p, latest: beta.version, update: p.installed !== beta.version } : { ...p, ...(problem ? { problem } : {}) });
}

/**
 * The beta listings a run keeps on the version the store already runs, from "dinkus-commerce-beta" or
 * several separated by spaces or commas, as the Live journeys workflow's `hold` input names them. It's
 * for a beta the Registry won't serve yet when the one the store runs has the same plugin code.
 */
export function heldBetas(text) {
  const names = String(text ?? "").split(/[\s,]+/).filter(Boolean);
  const bad = names.filter(name => !BETA_LISTING.test(name));
  if (bad.length) throw new Error(`"${bad.join(", ")}" doesn't name a DinkusKit beta listing as "dinkus-<plugin>-beta".`);
  return [...new Set(names)];
}

/**
 * The plan with each held plugin kept on what the store runs, marked `held` so the run's summary says
 * so. Since its version is known, the update check leaving it out doesn't matter. Throws when the store
 * doesn't run a held plugin, or a release's named beta is also held.
 */
export function hold(plan, names, beta = null) {
  if (beta && names.includes(beta.name)) throw new Error(`The run names ${beta.name} ${beta.version} to test and also holds it.`);
  const missing = names.filter(name => !plan.some(p => p.name === name));
  if (missing.length) throw new Error(`The run holds ${missing.join(", ")}, which the store doesn't run.`);
  return plan.map(({ problem, ...p }) => names.includes(p.name) ? { ...p, latest: p.installed, update: false, held: true } : { ...p, ...(problem ? { problem } : {}) });
}
