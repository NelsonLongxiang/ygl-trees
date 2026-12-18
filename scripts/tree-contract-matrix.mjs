#!/usr/bin/env node
/**
 * Generate or check the A1 tree contract report against actual Vitest results.
 *   --results <vitest.json> [--check] [--force] [--out <path>]
 *   --list-specs              print the spec files the ledger maps tests to
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { readTreeContractLedger, renderTreeContractLedger, checkTreeContractLedger, TREE_LEDGER_REPORT } = require("../dist/packages/verify/core/src/tree-contract-ledger.js");
const args = process.argv.slice(2);
const flag = name => {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} requires a path`);
  return value;
};
try {
  const root = process.cwd();
  const ledger = readTreeContractLedger(root);
  // The manifest is the only source of which spec files carry ledger rows;
  // consumers (contract-audit) ask here instead of keeping their own copy.
  if (args.includes("--list-specs")) {
    const specs = [...new Set(ledger.rows.flatMap((row) => (row.tests ?? []).map((t) => t.file)))].sort();
    console.log(specs.join("\n"));
  } else {
  const report = JSON.parse(readFileSync(flag("results") || "tmp/vitest-tree.json", "utf8"));
  if (!Array.isArray(report.testResults)) throw new Error("invalid Vitest results: testResults missing");
  const normalize = path => path.replace(/\\/g, "/");
  const results = report.testResults.flatMap(file => (file.assertionResults ?? []).map(test => ({
    file: normalize(relative(root, file.name)), title: test.title, status: test.status,
  })));
  const problems = [];
  for (const row of ledger.rows) {
    for (const ref of row.tests ?? []) {
      const hits = results.filter(t => t.file === ref.file && t.title === ref.title);
      if (hits.length !== 1 || hits[0].status !== "passed") {
        problems.push(`${row.id}: ${ref.file} :: ${ref.title} (${hits.length === 1 ? hits[0].status : `${hits.length} matches`})`);
      }
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  if (args.includes("--check")) {
    const drift = checkTreeContractLedger(root);
    if (drift.length) throw new Error(drift.join("\n"));
    console.log(`tree-contract-matrix: PASS (${ledger.rows.length} rows)`);
  } else {
    const out = resolve(flag("out") || TREE_LEDGER_REPORT);
    if (normalize(relative(root, out)).startsWith("docs/") && !args.includes("--force")) {
      throw new Error("refusing to overwrite tracked docs without --force");
    }
    writeFileSync(out, renderTreeContractLedger(ledger));
    console.log(`wrote ${relative(root, out)} (${ledger.rows.length} rows)`);
  }
  }
} catch (error) {
  console.error(`tree-contract-matrix: ${error.message}`);
  process.exitCode = 1;
}
