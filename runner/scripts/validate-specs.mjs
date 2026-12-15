#!/usr/bin/env node
// Offline spec contract. Reads the journey, agent and reference markdown in this checkout and
// reports broken internal links, missing safety rules, and heading or frontmatter drift.
// It does not open a browser, a store, an inbox or a network connection.
//
//   node scripts/validate-specs.mjs
import { fileURLToPath } from "node:url";
import { validateSpecs } from "../support/spec-contract.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const result = validateSpecs(root);
if (!result.ok) {
  for (const item of result.findings) console.error(`${item.file}: ${item.code}: ${item.detail}`);
  process.exitCode = 1;
} else {
  console.log(`spec contract ok (${result.checked} files)`);
}
