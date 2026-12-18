#!/usr/bin/env node
/**
 * Emit the `ygl-public/1.0` JSON Schemas from the single contract manifest
 * (#289 slice A / #296; ADR D1). The files land under dist/ so the published
 * package serves them at `ygl-trees/sdk/schemas/*`, and they are covered by
 * the clean-build dist manifest like every other build output.
 *
 * The build copies nothing by hand: `packages/ops/tools/src/sdk/contract.ts`
 * is the only source. `--check` re-emits in memory and fails on any byte that
 * differs from what is on disk, so a hand-edited schema cannot ship.
 *
 *   node scripts/sdk-schemas.mjs           # write (build step)
 *   node scripts/sdk-schemas.mjs --check   # verify, rc 1 on drift
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "dist", "packages", "ops", "tools", "src", "sdk", "schemas");
const check = process.argv.includes("--check");
if (process.argv.slice(2).some((a) => a !== "--check")) {
  console.error("usage: node scripts/sdk-schemas.mjs [--check]");
  process.exit(2);
}

/** Load the compiled manifest (the build runs `tsc` before this step). */
const entry = join(ROOT, "dist", "packages", "ops", "tools", "src", "sdk", "contract.js");
let schemas;
try {
  ({ SCHEMAS: schemas } = await import(`file://${entry}`));
} catch (e) {
  console.error(`sdk-schemas: cannot load ${entry} — run tsc first (${e?.message || e})`);
  process.exit(1);
}
if (!Array.isArray(schemas) || schemas.length === 0) {
  console.error("sdk-schemas: the manifest exported no schemas");
  process.exit(1);
}

const fileOf = (s) => `${s.id.slice(s.id.lastIndexOf("/") + 1)}`;
const bytes = new Map(schemas.map((s) => [fileOf(s), JSON.stringify(s.document, null, 2) + "\n"]));
const expected = [...bytes.keys()].sort();

if (check) {
  let present = [];
  try { present = readdirSync(OUT).filter((f) => f.endsWith(".schema.json")).sort(); } catch { /* absent → drift below */ }
  const problems = [];
  for (const name of expected) {
    let got = null;
    try { got = readFileSync(join(OUT, name), "utf8"); } catch { /* missing */ }
    if (got !== bytes.get(name)) problems.push(`missing or changed: ${name}`);
  }
  for (const name of present) if (!bytes.has(name)) problems.push(`stale file not produced by the manifest: ${name}`);
  if (problems.length) {
    for (const p of problems) console.error(`  ✗ ${p}`);
    console.error(`sdk-schemas --check: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(`sdk-schemas --check: ${expected.length} schemas match the manifest`);
  process.exit(0);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const name of expected) writeFileSync(join(OUT, name), bytes.get(name), "utf8");
console.log(`sdk-schemas: ${expected.length} schemas written to ${relative(ROOT, OUT)}`);
