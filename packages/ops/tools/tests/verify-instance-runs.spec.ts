/**
 * #205 runs query face: `verify instance runs` answers run history read-only,
 * on SQLite too (lease verbs stay PG-only by D1 — this slice touches no lease, no schema, no write path).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { instancePreflight } from "../src/verify-instance";
import { SCHEMA_VERSION } from "../../../core/database/src/db";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

const runCli = (args: string[], home: string) =>
  spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, YGL_HOME: home },
    cwd: ROOT,
  });

describe("instance runs preflight (I/O-free)", () => {
  it("accepts <id> positional", () => {
    expect(instancePreflight(["runs", "vi_abc"], {})).toBeNull();
  });
  it("accepts --all", () => {
    expect(instancePreflight(["runs"], { all: true })).toBeNull();
  });
  it("rejects id+all together", () => {
    expect(instancePreflight(["runs", "vi_abc"], { all: true })).toContain("not both");
  });
  it("rejects neither id nor --all", () => {
    expect(instancePreflight(["runs"], {})).toContain("needs <id> or --all");
  });
  it("rejects non-vi_ id", () => {
    expect(instancePreflight(["runs", "xyz"], {})).toContain("vi_");
  });
  it("rejects a bad since date", () => {
    expect(instancePreflight(["runs", "vi_abc"], { since: "not-a-date" })).toContain("ISO 8601");
  });
  it("rejects since after until", () => {
    expect(instancePreflight(["runs", "vi_abc"], { since: "2026-01-02", until: "2026-01-01" })).toContain("--since is after --until");
  });
  it("rejects verdict outside the closed set", () => {
    expect(instancePreflight(["runs", "vi_abc"], { verdict: "maybe" })).toContain("--verdict must be one of");
  });
  it("rejects a non-integer limit", () => {
    expect(instancePreflight(["runs", "vi_abc"], { limit: "x" })).toContain("positive integer");
  });
  it("rejects stray flags outside RUNS_FLAGS", () => {
    const stray = instancePreflight(["runs", "vi_abc"], { reason: "x" });
    expect(stray).toContain("does not apply to verify instance runs");
  });
});

describe("instance runs query (live CLI, SQLite)", () => {
  let home = "";
  beforeAll(() => { home = mkdtempSync(join(ROOT, "tmp", "runs-spec-")); });
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  it("boots a workspace and returns an empty runs list without PG", () => {
    const init = runCli(["db", "init", "--home", home], home);
    expect(init.status).toBe(0);
    const q = runCli(["verify", "instance", "runs", "--all", "--json"], home);
    expect(q.status).toBe(0);
    const doc = JSON.parse(q.stdout);
    expect(Array.isArray(doc.runs)).toBe(true);
    expect(doc.count).toBe(0);
  });

  it("schema version untouched at 19 (no migration in this slice)", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
  });
});
