// Offline contract for the journey, agent and reference specs. It reads those files as text
// and does not import the runner, so it cannot open a browser, a store, an inbox or a network
// connection. Journey specs stay source text: importing one would load the live runner.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Pages the contract requires, with the headings a reader uses to find each part. */
export const SPEC_PAGES = [
  { file: "README.md", h1: "DinkusKit live journeys" },
  { file: "AGENTS.md", h1: "Agent contract" },
  { file: "CLAUDE.md", h1: "Claude" },
  {
    file: "SKILL.md",
    h1: "DinkusKit live test",
    h2: ["Release a plugin", "Run the test", "Rules", "What each step proves"],
  },
  {
    file: "runner/README.md",
    h1: "DinkusKit live test runner",
    h2: ["Run", "Settings", "What it proves"],
  },
  {
    file: "references/setup.md",
    h1: "Set up a machine",
    h2: ["The machine", "The test inbox", "The store", "Settings file"],
  },
  { file: "references/status.md", h1: "Status" },
  {
    file: "references/report-diagnostics.md",
    h1: "Manual report diagnostics",
    h2: ["Fixed binding and process boundary", "Public output contract"],
  },
];

/** Links the entry pages must keep so the specs still point at each other. */
export const REQUIRED_LINKS = [
  { file: "README.md", target: "runner/README.md" },
  { file: "README.md", target: "SKILL.md" },
  { file: "README.md", target: "references/setup.md" },
  { file: "AGENTS.md", target: "SKILL.md" },
  { file: "AGENTS.md", target: "runner/README.md" },
  { file: "CLAUDE.md", target: "AGENTS.md" },
  { file: "SKILL.md", target: "runner/README.md" },
  { file: "SKILL.md", target: "references/setup.md" },
  { file: "SKILL.md", target: "references/status.md" },
];

/**
 * Prose the safety rules must keep. TEST-order prefix: payment and completion stay on TEST
 * orders. Non-live fences: live mode, real postage, other products, checkout settings and other
 * stores are refused. Cleanup: products, the agent key and the sandbox label come back off.
 */
export const GUARDRAILS = [
  { code: "test-order-prefix", file: "SKILL.md", phrase: "sandbox labels only for TEST orders" },
  { code: "test-order-prefix", file: "SKILL.md", phrase: "completes only TEST orders" },
  { code: "test-order-prefix", file: "runner/README.md", phrase: "Only a Processing TEST order is completed" },
  { code: "test-order-prefix", file: "runner/README.md", phrase: "Only a processing TEST order is completed" },
  { code: "non-live-mutation", file: "SKILL.md", phrase: "shows live mode or offers real postage" },
  { code: "non-live-mutation", file: "SKILL.md", phrase: "isn't in test mode" },
  { code: "non-live-mutation", file: "SKILL.md", phrase: "Never edit or archive the store's other products" },
  { code: "non-live-mutation", file: "SKILL.md", phrase: "never presses Save checkout settings" },
  { code: "non-live-mutation", file: "runner/README.md", phrase: "but beta.sm0ky.dev, leaves every other plugin alone" },
  { code: "cleanup", file: "SKILL.md", phrase: "takes both off the store at the end" },
  { code: "cleanup", file: "SKILL.md", phrase: "deletes it at the end of every run" },
  { code: "cleanup", file: "SKILL.md", phrase: "cancels it at the end" },
  { code: "cleanup", file: "runner/README.md", phrase: "The test takes what it added off the store" },
  { code: "cleanup", file: "runner/README.md", phrase: "The test deletes the agent's key" },
  { code: "cleanup", file: "runner/README.md", phrase: "Cancel label voids the sandbox label" },
];

const CATALOG_DOCS = ["runner/README.md", "references/setup.md"];
const COMMERCE_DOCS = ["runner/README.md", "SKILL.md", "references/setup.md"];
const LINK = /(!?)\[[^\]\n]*\]\(([^)\n]+)\)/g;
const JOURNEY_ROW = /^\| \[([^\]]+)\]\((tests\/[^)#\s]+\.mjs)\) \| `(@running|@next|@update)` \|/gm;
const STAGED_TEST = /test\(\s*"([^"]+)"\s*,\s*\{\s*tag:\s*"(@running|@next|@update)"\s*\}/g;

const finding = (file, code, detail) => ({ file, code, detail });

const unquote = value => {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

/** GitHub's heading slug, so a `#fragment` can be checked against the heading it names. */
function githubSlug(title) {
  return title
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_]/g, "")
    .replace(/&[a-z]+;/g, "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function withoutFences(text) {
  return text.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "");
}

/** Prose a reader sees: fenced samples and inline code are not headings or links. */
function visible(text) {
  return withoutFences(text).replace(/<!--[\s\S]*?-->/g, "").replace(/`[^`\n]+`/g, "");
}

function headingsOf(text) {
  const counts = new Map();
  const found = [];
  for (const match of visible(text).matchAll(/^(#{1,6})[ \t]+(.+?)[ \t]*$/gm)) {
    const title = match[2].trim();
    let slug = githubSlug(title);
    const seen = counts.get(slug) ?? 0;
    counts.set(slug, seen + 1);
    if (seen > 0) slug = `${slug}-${seen}`;
    found.push({ level: match[1].length, title, slug });
  }
  return found;
}

function destination(raw) {
  let dest = raw.trim();
  if (dest.startsWith("<")) {
    const end = dest.indexOf(">");
    if (end > 0) dest = dest.slice(1, end);
  }
  const titled = dest.match(/^(.*?)(?:\s+".*"|\s+'.*')$/);
  if (titled) dest = titled[1];
  const hashAt = dest.indexOf("#");
  if (hashAt < 0) return { path: dest, hash: "" };
  return { path: dest.slice(0, hashAt), hash: decodeHash(dest.slice(hashAt + 1)) };
}

function decodeHash(hash) {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function markdownLinks(text) {
  return [...visible(text).matchAll(LINK)].map(match => ({ raw: match[2].trim(), ...destination(match[2]) }));
}

function readText(root, file) {
  return readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");
}

function tryRead(root, file) {
  try {
    return readText(root, file);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

function insideRoot(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function linkedPaths(text) {
  const paths = [];
  for (const link of markdownLinks(text)) {
    if (!link.path || /^(https?:|mailto:)/i.test(link.path)) continue;
    let decoded = link.path;
    try {
      decoded = decodeURIComponent(link.path);
    } catch {
      decoded = link.path;
    }
    paths.push(decoded.split(sep).join("/"));
  }
  return paths;
}

function parseSkillFrontmatter(text) {
  if (!text.startsWith("---\n")) return { error: "SKILL.md must open with frontmatter" };
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return { error: "SKILL.md frontmatter is unclosed" };
  const fields = {};
  for (const line of text.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) return { error: "SKILL.md frontmatter has a line that is not a field" };
    fields[match[1]] = unquote(match[2]);
  }
  if (!fields.name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.name)) {
    return { error: "SKILL.md frontmatter needs a name of lowercase words" };
  }
  if (!fields.description || !fields.description.trim()) {
    return { error: "SKILL.md frontmatter needs a description" };
  }
  return { fields, body: text.slice(end + 5) };
}

function parseAgentYaml(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (line.includes("\t")) return { error: "agents/openai.yaml must be indented with spaces" };
    const indent = line.match(/^[ ]*/)[0].length;
    const match = line.trim().match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) return { error: "agents/openai.yaml has a line that is not a field" };
    while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop();
    const parent = stack.at(-1).node;
    if (typeof parent !== "object" || parent == null) return { error: "agents/openai.yaml nests a field under a value" };
    if (match[2] === "") {
      const child = {};
      parent[match[1]] = child;
      stack.push({ indent, node: child });
    } else {
      parent[match[1]] = unquote(match[2]);
    }
  }
  return { tree: root };
}

function extraMarkdown(root) {
  const listed = new Set(SPEC_PAGES.map(page => page.file));
  const extras = [];
  for (const dir of ["references", "agents"]) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs)) {
      const file = `${dir}/${name}`;
      if (name.endsWith(".md") && !listed.has(file)) extras.push(file);
    }
  }
  return extras;
}

function checkPages(root, texts, findings) {
  for (const page of SPEC_PAGES) {
    const text = texts.get(page.file);
    if (text == null) {
      findings.push(finding(page.file, "missing-file", "required spec is missing"));
      continue;
    }
    if (page.file.startsWith("references/") && text.startsWith("---\n")) {
      findings.push(finding(page.file, "frontmatter", "reference pages use headings, not frontmatter"));
    }
    const headings = headingsOf(text);
    const h1 = headings.filter(item => item.level === 1);
    if (h1.length !== 1 || h1[0].title !== page.h1) {
      findings.push(finding(page.file, "heading", `expected one heading "${page.h1}"`));
    }
    for (const title of page.h2 ?? []) {
      if (!headings.some(item => item.level === 2 && item.title === title)) {
        findings.push(finding(page.file, "heading", `missing heading "${title}"`));
      }
    }
  }
  for (const file of extraMarkdown(root)) {
    const text = texts.get(file) ?? tryRead(root, file);
    if (text == null) continue;
    texts.set(file, text);
    const h1 = headingsOf(text).filter(item => item.level === 1);
    if (h1.length !== 1) findings.push(finding(file, "heading", "expected one top heading"));
  }
}

function checkRequiredLinks(texts, findings) {
  for (const link of REQUIRED_LINKS) {
    const text = texts.get(link.file);
    if (text == null) continue;
    const paths = linkedPaths(text).map(path => path.replace(/^\.\//, ""));
    if (!paths.includes(link.target)) {
      findings.push(finding(link.file, "missing-link", link.target));
    }
  }
}

function checkResolvedLinks(root, texts, findings) {
  const headingCache = new Map();
  const headingsIn = file => {
    if (!headingCache.has(file)) {
      const text = texts.get(file) ?? tryRead(root, file) ?? "";
      headingCache.set(file, headingsOf(text));
    }
    return headingCache.get(file);
  };
  // Snapshot the spec pages. A link into proof is checked, and that proof is not scanned in turn.
  for (const file of [...texts.keys()]) {
    if (!file.endsWith(".md")) continue;
    const text = texts.get(file);
    for (const link of markdownLinks(text)) {
      if (!link.path && !link.hash) continue;
      if (/^(https?:|mailto:)/i.test(link.path || link.raw)) continue;
      if (!link.path) {
        if (!headingsIn(file).some(item => item.slug === link.hash)) {
          findings.push(finding(file, "broken-anchor", `#${link.hash}`));
        }
        continue;
      }
      let decoded;
      try {
        decoded = decodeURIComponent(link.path);
      } catch {
        findings.push(finding(file, "broken-link", link.raw));
        continue;
      }
      const target = resolve(dirname(join(root, file)), decoded);
      if (!insideRoot(root, target)) {
        findings.push(finding(file, "link-escapes-repo", link.raw));
        continue;
      }
      if (!existsSync(target)) {
        findings.push(finding(file, "broken-link", link.raw));
        continue;
      }
      if (!link.hash) continue;
      if (!statSync(target).isFile() || !target.endsWith(".md")) {
        findings.push(finding(file, "broken-anchor", link.raw));
        continue;
      }
      const rel = relative(root, target).split(sep).join("/");
      if (!headingsIn(rel).some(item => item.slug === link.hash)) {
        findings.push(finding(file, "broken-anchor", link.raw));
      }
    }
  }
}

function checkGuardrails(texts, findings) {
  for (const guard of GUARDRAILS) {
    const text = texts.get(guard.file);
    if (text == null) continue;
    if (!visible(text).includes(guard.phrase)) {
      findings.push(finding(guard.file, "guardrail", `${guard.code}: ${guard.phrase}`));
    }
  }
}

function checkAgent(root, skillName, findings) {
  const text = tryRead(root, "agents/openai.yaml");
  if (text == null) {
    findings.push(finding("agents/openai.yaml", "missing-file", "agent interface is missing"));
    return;
  }
  const parsed = parseAgentYaml(text);
  if (parsed.error) {
    findings.push(finding("agents/openai.yaml", "frontmatter", parsed.error));
    return;
  }
  const face = parsed.tree.interface;
  const policy = parsed.tree.policy;
  if (!face || typeof face !== "object") {
    findings.push(finding("agents/openai.yaml", "frontmatter", "interface is missing"));
    return;
  }
  for (const key of ["display_name", "short_description", "default_prompt"]) {
    if (typeof face[key] !== "string" || !face[key].trim()) {
      findings.push(finding("agents/openai.yaml", "frontmatter", `interface.${key} is missing`));
    }
  }
  if (!policy || policy.allow_implicit_invocation !== "true") {
    findings.push(finding("agents/openai.yaml", "frontmatter", "policy.allow_implicit_invocation must be true"));
  }
  if (skillName && typeof face.default_prompt === "string" && !face.default_prompt.includes(`$${skillName}`)) {
    findings.push(finding("agents/openai.yaml", "agent-contract", `default_prompt must name $${skillName}`));
  }
}

function checkPackageName(root, skillName, findings) {
  const text = tryRead(root, "runner/package.json");
  if (text == null) {
    findings.push(finding("runner/package.json", "missing-file", "runner package is missing"));
    return;
  }
  let name = "";
  try {
    name = JSON.parse(text).name;
  } catch {
    findings.push(finding("runner/package.json", "frontmatter", "runner package is not valid JSON"));
    return;
  }
  if (skillName && name !== skillName) {
    findings.push(finding("runner/package.json", "agent-contract", `package name must be ${skillName}`));
  }
}

function quotedToken(value) {
  return "`" + value + "`";
}

function checkDrift(texts, findings) {
  const env = texts.get("runner/support/env.mjs");
  const catalog = env?.match(/DINKUS_E2E_CATALOG", "([^"]+)"/);
  if (!catalog) {
    findings.push(finding("runner/support/env.mjs", "spec-drift", "DINKUS_E2E_CATALOG default is missing"));
  } else {
    const token = quotedToken(catalog[1]);
    for (const file of CATALOG_DOCS) {
      const text = texts.get(file);
      if (text != null && !text.includes(token)) {
        findings.push(finding(file, "spec-drift", `catalog default ${token} is missing`));
      }
    }
  }
  const source = texts.get("runner/support/catalog.mjs");
  const commerce = source?.match(/COMMERCE_FOR_CATALOG = "([^"]+)"/);
  if (!commerce) {
    findings.push(finding("runner/support/catalog.mjs", "spec-drift", "COMMERCE_FOR_CATALOG is missing"));
  } else {
    for (const file of COMMERCE_DOCS) {
      const text = texts.get(file);
      if (text != null && !text.includes(commerce[1])) {
        findings.push(finding(file, "spec-drift", `Commerce ${commerce[1]} is missing`));
      }
    }
  }
}

function checkJourneys(root, readme, findings) {
  if (readme == null) return;
  const testsDir = join(root, "runner/tests");
  if (!existsSync(testsDir)) {
    findings.push(finding("runner/tests", "missing-file", "journey specs are missing"));
    return;
  }
  const rows = [...readme.matchAll(JOURNEY_ROW)].map(match => ({ title: match[1], file: match[2], stage: match[3] }));
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.file)) findings.push(finding("runner/README.md", "journey-stage", `${row.file} is listed twice`));
    seen.add(row.file);
  }
  for (const name of readdirSync(testsDir)) {
    if (!name.endsWith(".spec.mjs")) continue;
    const file = `tests/${name}`;
    const source = tryRead(root, `runner/${file}`);
    if (source == null) continue;
    const tests = [...source.matchAll(STAGED_TEST)].map(match => ({ title: match[1], stage: match[2] }));
    if (tests.length !== 1) {
      findings.push(finding(`runner/${file}`, "journey-stage", "expected one staged test"));
      continue;
    }
    const spec = tests[0];
    const row = rows.find(item => item.file === file);
    if (spec.stage === "@update") {
      if (!readme.includes(file)) {
        findings.push(finding("runner/README.md", "journey-stage", `${file} is not named`));
      }
    } else if (!row) {
      findings.push(finding("runner/README.md", "journey-stage", `${file} is not in the journey table`));
    }
    if (!row) continue;
    if (row.title !== spec.title || row.stage !== spec.stage) {
      findings.push(finding("runner/README.md", "journey-stage", `${file} table says ${row.stage} "${row.title}", spec says ${spec.stage} "${spec.title}"`));
    }
  }
  for (const row of rows) {
    const specPath = join(root, "runner", row.file);
    if (!existsSync(specPath)) findings.push(finding("runner/README.md", "journey-stage", `${row.file} has no spec file`));
  }
}

/**
 * Check one checkout's specs. `root` is the repository root. The result lists every miss;
 * `ok` is true only when that list is empty.
 */
export function validateSpecs(root) {
  const texts = new Map();
  const findings = [];
  for (const page of SPEC_PAGES) {
    const text = tryRead(root, page.file);
    if (text != null) texts.set(page.file, text);
  }
  for (const file of ["runner/support/env.mjs", "runner/support/catalog.mjs"]) {
    const text = tryRead(root, file);
    if (text != null) texts.set(file, text);
  }
  checkPages(root, texts, findings);
  checkRequiredLinks(texts, findings);
  const skill = texts.get("SKILL.md");
  const frontmatter = skill == null ? null : parseSkillFrontmatter(skill);
  if (frontmatter?.error) findings.push(finding("SKILL.md", "frontmatter", frontmatter.error));
  const skillName = frontmatter?.fields?.name ?? "";
  checkAgent(root, skillName, findings);
  checkPackageName(root, skillName, findings);
  checkGuardrails(texts, findings);
  checkDrift(texts, findings);
  checkJourneys(root, texts.get("runner/README.md"), findings);
  checkResolvedLinks(root, texts, findings);
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail));
  return { ok: findings.length === 0, findings, checked: [...texts.keys()].filter(file => file.endsWith(".md")).length };
}
