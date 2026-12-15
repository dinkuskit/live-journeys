import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { GUARDRAILS, REQUIRED_LINKS, SPEC_PAGES, validateSpecs } from "../support/spec-contract.mjs";

const temps = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const CATALOG = "3x2";
const COMMERCE = "0.8.0-beta.1";
const SKILL_NAME = "dinkuskit-live-test";

function writeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "spec-contract-"));
  temps.push(dir);
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

function page(file, extra = "") {
  const spec = SPEC_PAGES.find(item => item.file === file);
  const sections = (spec.h2 ?? []).map(title => `## ${title}\n`).join("\n");
  return `# ${spec.h1}\n\n${sections}\n${extra}\n`;
}

function linksFor(file) {
  return REQUIRED_LINKS.filter(item => item.file === file).map(item => `- [${item.target}](${item.target})`).join("\n");
}

function phrases(file) {
  return GUARDRAILS.filter(item => item.file === file).map(item => item.phrase).join("\n");
}

function baseFiles() {
  const runner = `${page("runner/README.md", `${phrases("runner/README.md")}
Commerce ${COMMERCE}
| \`DINKUS_E2E_CATALOG\` | \`${CATALOG}\` |

| Journey | Stage | What it covers |
| --- | --- | --- |
| [Cart](tests/cart.spec.mjs) | \`@running\` | A shopper's cart |
| [Free shipping over an amount](tests/free-shipping.spec.mjs) | \`@next\` | Flat shipping |

\`tests/update-store.spec.mjs\`

[steps](#what-it-proves)
`)}`;
  const skillBody = page("SKILL.md", `${linksFor("SKILL.md")}
[steps](runner/README.md#what-it-proves)
${phrases("SKILL.md")}
Commerce ${COMMERCE}
`);
  return {
    "README.md": page("README.md", linksFor("README.md")),
    "AGENTS.md": page("AGENTS.md", linksFor("AGENTS.md")),
    "CLAUDE.md": page("CLAUDE.md", linksFor("CLAUDE.md")),
    "SKILL.md": `---\nname: ${SKILL_NAME}\ndescription: Saved journeys.\n---\n\n${skillBody}`,
    "runner/README.md": runner,
    "references/setup.md": page("references/setup.md", `Commerce ${COMMERCE}\n\`${CATALOG}\`\n\n\`\`\`sh\n# Only when gogcli needs a named OAuth client for that inbox:\n\`\`\`\n\n[settings](../runner/README.md#settings)\n`),
    "references/status.md": page("references/status.md"),
    "references/report-diagnostics.md": page("references/report-diagnostics.md"),
    "agents/openai.yaml": `interface:\n  display_name: "DinkusKit Live Test"\n  short_description: "Run the saved live test and hand back its proof"\n  default_prompt: "Use $${SKILL_NAME} to run the saved test."\npolicy:\n  allow_implicit_invocation: true\n`,
    "runner/package.json": `{"name":"${SKILL_NAME}"}\n`,
    "runner/support/env.mjs": `export const catalog = read("DINKUS_E2E_CATALOG", "${CATALOG}");\n`,
    "runner/support/catalog.mjs": `export const COMMERCE_FOR_CATALOG = "${COMMERCE}";\n`,
    "runner/tests/cart.spec.mjs": `test("Cart", { tag: "@running" }, () => {});\n`,
    "runner/tests/free-shipping.spec.mjs": `test("Free shipping over an amount", { tag: "@next" }, () => {});\n`,
    "runner/tests/update-store.spec.mjs": `test("Update the store", { tag: "@update" }, () => {});\n`,
  };
}

function codes(result, code) {
  return result.findings.filter(item => item.code === code);
}

test("a complete spec tree passes", () => {
  const result = validateSpecs(writeRepo(baseFiles()));
  assert.deepEqual(result.findings, []);
});

test("a broken internal link is reported and a link outside the repo is not followed", () => {
  const files = baseFiles();
  files["README.md"] += "\n[missing](references/missing.md)\n[out](../../../../../../../../../../etc/passwd)\n";
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "broken-link").some(item => item.detail.includes("references/missing.md")));
  assert.ok(codes(result, "link-escapes-repo").some(item => item.detail.includes("etc/passwd")));
  assert.equal(codes(result, "broken-link").some(item => item.detail.includes("etc/passwd")), false);
});

test("a heading fragment that no heading owns is reported", () => {
  const files = baseFiles();
  files["README.md"] += "\n[missing](#not-a-section)\n";
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "broken-anchor").some(item => item.detail.includes("#not-a-section")));
});

test("a fenced shell comment is not a second top heading", () => {
  const result = validateSpecs(writeRepo(baseFiles()));
  assert.equal(codes(result, "heading").length, 0);
});

for (const guard of GUARDRAILS) {
  test(`missing ${guard.code} in ${guard.file} fails`, () => {
    const files = baseFiles();
    files[guard.file] = files[guard.file].replace(guard.phrase, "removed");
    const result = validateSpecs(writeRepo(files));
    assert.ok(result.findings.some(item => item.file === guard.file && item.code === "guardrail" && item.detail.includes(guard.phrase)));
  });
}

test("SKILL.md frontmatter must name the skill", () => {
  const files = baseFiles();
  files["SKILL.md"] = files["SKILL.md"].replace("name: dinkuskit-live-test\n", "");
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "frontmatter").some(item => item.file === "SKILL.md"));
});

test("a required heading cannot be dropped", () => {
  const files = baseFiles();
  files["SKILL.md"] = files["SKILL.md"].replace("## Rules\n", "");
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "heading").some(item => item.detail.includes("Rules")));
});

test("the agent prompt must name the skill in SKILL.md", () => {
  const files = baseFiles();
  files["agents/openai.yaml"] = files["agents/openai.yaml"].replace(`$${SKILL_NAME}`, "$other-skill");
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "agent-contract").some(item => item.file === "agents/openai.yaml"));
});

test("the journey table stage must match the spec tag", () => {
  const files = baseFiles();
  files["runner/tests/cart.spec.mjs"] = `test("Cart", { tag: "@next" }, () => {});\n`;
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "journey-stage").some(item => item.detail.includes("cart.spec.mjs")));
});

test("setup must name the catalog default the runner actually uses", () => {
  const files = baseFiles();
  files["references/setup.md"] = files["references/setup.md"].replace(`\`${CATALOG}\``, "several products");
  const result = validateSpecs(writeRepo(files));
  assert.ok(codes(result, "spec-drift").some(item => item.file === "references/setup.md" && item.detail.includes(CATALOG)));
});

test("the checkout's own specs pass", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const result = validateSpecs(root);
  assert.deepEqual(result.findings, [], result.findings.map(item => `${item.file}: ${item.code}: ${item.detail}`).join("\n"));
});

test("the spec validator exits cleanly on this checkout", () => {
  const script = fileURLToPath(new URL("../scripts/validate-specs.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /spec contract ok/);
});
