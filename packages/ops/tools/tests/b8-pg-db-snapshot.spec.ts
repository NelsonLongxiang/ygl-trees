import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Client } from "pg";
import { SCHEMA_VERSION } from "../../../core/database/src/db";

import { runVerify } from "../../../verify/core/src/engine";
import { SqliteRunner } from "../../../verify/core/src/sqlite-runner";
import type { Checker, VerifySpec, ReviewRunner } from "../../../verify/core/src/contract";

const root = resolve(__dirname, "../../../..");
const bin = join(root, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const session = "session-deadbeefcafe1760";
const fixtureSecret = "w2-s4-synthetic-config-value";
const Database = require("better-sqlite3");

describe.skipIf(!adminUrl)("B8 real PG db snapshot (W2-S4, isolated database)", () => {
  let scratch: string, home: string, dbName: string, target: string;
  let admin: Client | undefined, client: Client | undefined;
  const snapshots = () => join(home, "verify", "snapshots");
  const manifest = () => existsSync(snapshots()) ? readdirSync(snapshots()).sort() : [];

  function cli(args: string[], workspace = home, url = target, snapshot?: string) {
    const env = { ...process.env, YGL_HOME: workspace, YGL_SESSION: session, YGL_NO_UPDATE_CHECK: "1" };
    for (const key of ["YGL_PG_URL", "YGL_DB_URL", "YGL_PROJECT", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
    delete env.YGL_VERIFY_CORPUS_SNAPSHOT;
    if (snapshot) Object.assign(env, { YGL_VERIFY_CORPUS_SNAPSHOT: snapshot });
    const r = spawnSync(process.execPath, [bin, ...args, "--json"], {
      cwd: root, env: url ? { ...env, YGL_DB_URL: url } : env, encoding: "utf8", timeout: 60_000,
    });
    if (r.error) throw r.error;
    expect(r.stdout, r.stderr).not.toBe("");
    return { rc: r.status, json: JSON.parse(r.stdout), output: r.stdout + r.stderr };
  }
  function ok(args: string[], workspace = home, url = target) {
    const r = cli(args, workspace, url);
    expect(r.rc, r.output).toBe(0);
    return r.json;
  }
  async function searchPath(names: string) {
    // The names are static test inputs and the database name is generated above.
    await client!.query('ALTER DATABASE "' + dbName + '" SET search_path TO ' + names);
  }

  beforeAll(async () => {
    mkdirSync(join(root, "tmp"), { recursive: true });
    scratch = mkdtempSync(join(root, "tmp", "w2-s4-snapshot-"));
    home = join(scratch, "home");
    dbName = "w2_s4_" + randomUUID().replaceAll("-", "");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("CREATE DATABASE " + dbName);
    const url = new URL(adminUrl);
    url.pathname = "/" + dbName;
    target = url.toString();
    client = new Client({ connectionString: target });
    await client.connect();
    await client.query("CREATE SCHEMA first_schema; CREATE SCHEMA second_schema");
    await searchPath("first_schema");
    ok(["db", "init"]);
    ok(["project", "new", "first-project"]);
    ok(["kb", "add", "--title", "中文快照", "--body", "可验证数据", "--scope", "restricted"]);
    await client.query("INSERT INTO first_schema.config(key,value,updated) VALUES ('decision_model_llm_token',$1,'2026-12-13T00:00:00Z')", [fixtureSecret]);
    await client.query("INSERT INTO first_schema.events(id,ts,kind,entity_id,payload) VALUES ('snapshot-fixture','2026-12-13T00:00:00Z','config.set','decision_model_llm_token',$1)", [fixtureSecret]);
    await searchPath("second_schema");
    const otherHome = join(scratch, "other");
    ok(["db", "init"], otherHome);
    ok(["project", "new", "second-project"], otherHome);
    await searchPath("first_schema");
  }, 90_000);

  afterAll(async () => {
    try {
      await client?.end();
      if (dbName) await admin?.query("DROP DATABASE IF EXISTS " + dbName);
    } finally {
      await admin?.end();
      if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("publishes a content-addressed SQLite snapshot without writing the PG source", async () => {
    const before = await client!.query("SELECT (SELECT count(*) FROM first_schema.events) AS events, (SELECT value FROM first_schema.meta WHERE key='backend_binding') AS binding");
    const dest = join(scratch, "explicit.sqlite");
    writeFileSync(dest, "old file");
    const result = ok(["db", "snapshot", "--out", dest]);
    const bytes = readFileSync(dest);
    const hash = createHash("sha256").update(bytes).digest("hex");
    expect(result).toEqual({ path: dest, sha256: "sha256:" + hash, bytes: bytes.length, source: {
      kind: "pg-workspace", db_basename: "ygl-trees.db", captured_at: expect.any(String),
    } });
    expect(readFileSync(join(snapshots(), hash + ".sqlite"))).toEqual(bytes);
    expect(manifest()).toEqual([hash + ".sqlite"]);
    const defaultSnapshot = ok(["db", "snapshot"]);
    expect(defaultSnapshot.path).toBe(join(snapshots(), hash + ".sqlite"));
    expect(defaultSnapshot.sha256).toBe(result.sha256);
    expect(readFileSync(dest, "latin1")).not.toContain(fixtureSecret);
    expect(JSON.stringify(result)).not.toContain(session);
    expect(JSON.stringify(result)).not.toContain(target);
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    const db = new Database(dest, { readonly: true });
    try {
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(db.prepare("SELECT name FROM projects ORDER BY name").all()).toEqual([{ name: "first-project" }]);
      expect(db.prepare("SELECT title FROM kb_notes").all()).toEqual([{ title: "中文快照" }]);
      expect(db.prepare("SELECT title FROM kb_fts WHERE kb_fts MATCH '中文'").all()).toEqual([{ title: "中文快照" }]);
      expect(db.prepare("SELECT payload FROM events WHERE id='snapshot-fixture'").get()).toEqual({ payload: "[redacted]" });
      expect(db.prepare("SELECT key FROM meta WHERE key='backend_binding' OR key LIKE '%@%'").all()).toEqual([]);
    } finally { db.close(); }
    expect((await client!.query("SELECT (SELECT count(*) FROM first_schema.events) AS events, (SELECT value FROM first_schema.meta WHERE key='backend_binding') AS binding")).rows).toEqual(before.rows);
  }, 120_000);

  it("refuses a populated alternate schema with the same URL and home before output", async () => {
    const dest = join(scratch, "preserve.sqlite");
    writeFileSync(dest, "original");
    const before = manifest();
    const bindingBefore = readFileSync(join(home, "pg-binding.json"));
    await searchPath("second_schema");
    try {
      const r = cli(["db", "snapshot", "--out", dest]);
      expect(r.rc, r.output).toBe(1);
      expect(r.json.error).toMatch(/schema conflicts with workspace binding/);
      expect(readFileSync(dest, "utf8")).toBe("original");
      expect(manifest()).toEqual(before);
      expect(readFileSync(join(home, "pg-binding.json"))).toEqual(bindingBefore);
    } finally { await searchPath("first_schema"); }
  }, 90_000);

  it("rejects a missing required table even when a later schema supplies it", async () => {
    const before = manifest();
    await client!.query("ALTER TABLE first_schema.projects RENAME TO projects_held");
    await searchPath("first_schema, second_schema");
    try {
      const dest = join(scratch, "missing-table.sqlite");
      const r = cli(["db", "snapshot", "--out", dest]);
      expect(r.rc, r.output).toBe(1);
      expect(r.json.error).toMatch(/missing required columns: projects\./);
      expect(existsSync(dest)).toBe(false);
      expect(manifest()).toEqual(before);
    } finally {
      await searchPath("first_schema");
      await client!.query("ALTER TABLE first_schema.projects_held RENAME TO projects");
    }
  }, 90_000);

  it("rejects conflicting targets and protected output paths without creating a snapshot", () => {
    const before = manifest();
    const wrong = new URL(target);
    wrong.pathname = "/invalid-other-workspace";
    const wrongTarget = cli(["db", "snapshot"], home, wrong.toString());
    expect(wrongTarget.rc).toBe(2);
    expect(wrongTarget.json.error).toMatch(/binding conflicts/);
    expect(wrongTarget.output).not.toContain(wrong.toString());
    const sqlite = join(scratch, "other.sqlite");
    expect(cli(["db", "snapshot", "--db", sqlite]).rc).toBe(2);
    const binding = join(home, "pg-binding.json");
    const bindingBefore = readFileSync(binding);
    expect(cli(["db", "snapshot", "--out", binding]).rc).toBe(2);
    expect(readFileSync(binding)).toEqual(bindingBefore);
    const conflictingDb = join(home, "ygl-trees.db");
    writeFileSync(conflictingDb, "SQLite placeholder");
    try {
      expect(cli(["db", "snapshot"]).rc).toBe(2);
      expect(readFileSync(conflictingDb, "utf8")).toBe("SQLite placeholder");
    } finally { rmSync(conflictingDb); }
    expect(manifest()).toEqual(before);
    expect(existsSync(sqlite)).toBe(false);
  }, 90_000);

  it("rejects a database binding without the bound schema identity", async () => {
    const before = manifest();
    const held = await client!.query("SELECT value FROM first_schema.meta WHERE key='backend_binding'");
    const withoutSchema = { ...JSON.parse(held.rows[0].value) };
    delete withoutSchema.schema;
    const dest = join(scratch, "missing-schema-binding.sqlite");
    await client!.query("UPDATE first_schema.meta SET value=$1 WHERE key='backend_binding'", [JSON.stringify(withoutSchema)]);
    try {
      const r = cli(["db", "snapshot", "--out", dest]);
      expect(r.rc, r.output).toBe(1);
      expect(r.json.error).toMatch(/binding has no matching schema identity/);
      expect(existsSync(dest)).toBe(false);
      expect(manifest()).toEqual(before);
      expect(cli(["db", "init"]).rc).toBe(1);
    } finally {
      await client!.query("UPDATE first_schema.meta SET value=$1 WHERE key='backend_binding'", [held.rows[0].value]);
    }
    const restored = ok(["db", "snapshot"]);
    expect(restored.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(readFileSync(restored.path).length).toBeGreaterThan(0);
    expect(manifest()).toContain(basename(restored.path));
  }, 90_000);

  it("preserves snapshots for a legacy PG binding that records only the target hash", async () => {
    const legacyHome = join(scratch, "legacy-bound");
    const held = await client!.query("SELECT value FROM first_schema.meta WHERE key='backend_binding'");
    const binding = JSON.parse(held.rows[0].value);
    delete binding.schema;
    await client!.query("UPDATE first_schema.meta SET value=$1 WHERE key='backend_binding'", [JSON.stringify(binding)]);
    try {
      ok(["db", "bind-pg"], legacyHome);
      expect(JSON.parse(readFileSync(join(legacyHome, "pg-binding.json"), "utf8")).schema).toBeUndefined();
      const result = ok(["db", "snapshot"], legacyHome);
      expect(createHash("sha256").update(readFileSync(result.path)).digest("hex")).toBe(result.sha256.slice(7));
    } finally {
      await client!.query("UPDATE first_schema.meta SET value=$1 WHERE key='backend_binding'", [held.rows[0].value]);
    }
  }, 90_000);

  it("preserves the seven checker witnesses between SQLite and a real PG snapshot", async () => {
    const snapshot = ok(["db", "snapshot"]);
    const sqliteHome = join(scratch, "witness-sqlite");
    ok(["db", "init"], sqliteHome, "");
    ok(["project", "new", "first-project"], sqliteHome, "");
    ok(["kb", "add", "--title", "中文快照", "--body", "可验证数据", "--scope", "restricted"], sqliteHome, "");
    const submissionDir = join(scratch, "witness-material");
    mkdirSync(submissionDir);
    const material = "first-project snapshot fixture";
    writeFileSync(join(submissionDir, "material.txt"), material);
    const checkers: Checker[] = [
      { type: "sql", sql: "SELECT name FROM projects WHERE name='first-project'", fail_when: "rows==0" },
      { type: "sql-pair", left: { table: "kb_notes", key: "title", value: "title" }, right: { table: "kb_notes", key: "title", value: "title" }, compare: { mode: "exact" } },
      { type: "count", sql: "SELECT COUNT(*) AS n FROM projects WHERE name='first-project'", op: "==", value: 1 },
      { type: "exists", sql: "SELECT title FROM kb_notes WHERE title='中文快照'", expect: true },
      { type: "file", glob: "*.txt", min: 1, max: 1 },
      { type: "command", argv: [process.execPath, "--version"], expect_exit: 0 },
      { type: "agent", rubric: [{ id: "R1", point: "Names the project", evidence_required: "Quote the project name" }] },
    ];
    const spec: VerifySpec = {
      contract_version: "1.2", spec_id: "spec_pg_witness", spec_version: 1, title: "Snapshot witness parity", domain: "general",
      created: "2026-12-13T00:00:00.000Z", runtime_min: "", verifier: { engine_version: "0.131.0", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-12-13T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: checkers.map((checker, i) => ({ id: "V" + (i + 1), role: "assert", title: checker.type, severity: "S3", source_clause: material,
        expected_from: { quote: material, locator: "m:1" }, checker })),
    };
    // Use the same deterministic review input for both snapshots, with no model call.
    const reviewRunner: ReviewRunner = { async review({ vu }) {
      return (["faithful", "decidable", "not-vacuous"] as const).map(question => ({
        vu_id: vu.id, checkpoint: "R1", question, verdict: "ok", reason: "Fixture names the project",
        anchor: { quote: material, locator: "m:1" },
      }));
    } };
    async function run(path: string) {
      const runner = new SqliteRunner(path);
      try {
        const report = await runVerify(spec, { runner, submissionDir, commandAllowlist: [process.execPath], reviewRunner, materialsText: material });
        expect(report.overall, JSON.stringify(report.vu)).toBe("PASS");
        expect(report.vu.map(v => v.verdict)).toEqual(checkers.map(() => "PASS"));
        return report.vu.map(({ id, verdict, witness }) => ({ id, verdict, witness }));
      } finally { runner.close(); }
    }
    expect(await run(snapshot.path)).toEqual(await run(join(sqliteHome, "ygl-trees.db")));
  }, 120_000);

  it("feeds verify run and archive verify through the SQLite snapshot chain", () => {
    const snapshot = ok(["db", "snapshot"]);
    const verifierHome = join(scratch, "verifier-home");
    ok(["db", "init"], verifierHome, "");
    const specId = "spec_pg_snap";
    const specDir = join(verifierHome, "verify", "specs", specId);
    const materialDir = join(verifierHome, "verify", "materials", "mat_pg_snap");
    mkdirSync(specDir, { recursive: true });
    mkdirSync(materialDir, { recursive: true });
    writeFileSync(join(materialDir, "material.txt"), "first-project snapshot fixture");
    writeFileSync(join(materialDir, "material.json"), JSON.stringify({ material_id: "mat_pg_snap", title: "snapshot", created: "2026-12-13T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
    writeFileSync(join(specDir, "prepare.json"), JSON.stringify({ material_id: "mat_pg_snap" }));
    writeFileSync(join(specDir, "spec.json"), JSON.stringify({
      contract_version: "1.2", spec_id: specId, spec_version: 1, title: "snapshot", domain: "general",
      created: "2026-12-13T00:00:00.000Z", runtime_min: "", verifier: { engine_version: "0.131.0", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-12-13T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: [{ id: "V1", role: "assert", title: "first project", severity: "S3", source_clause: "first-project",
        expected_from: { quote: "first-project", locator: "m:1" },
        checker: { type: "count", sql: "SELECT COUNT(*) AS n FROM projects WHERE name='first-project'", op: "==", value: 1 } }],
    }));
    const run = ok(["verify", "run", specId, "--db", snapshot.path], verifierHome, "");
    expect(run.overall).toBe("PASS");
    const digestBefore = createHash("sha256").update(readFileSync(snapshot.path)).digest("hex");
    const selfCheck = cli(["verify", "self-check"], verifierHome, "", snapshot.path);
    expect(selfCheck.rc, selfCheck.output).toBe(0);
    expect(selfCheck.json.items).toContainEqual(expect.objectContaining({ id: "corpus-cases", status: "ok", detail: expect.stringMatching(/^[1-9]/) }));
    expect(createHash("sha256").update(readFileSync(snapshot.path)).digest("hex")).toBe(digestBefore);
    const archive = ok(["verify", "archive", run.run_id], verifierHome, "");
    expect(ok(["verify", "archive", "verify", String(archive.path ?? archive.filename)], verifierHome, "").ok).toBe(true);
  }, 180_000);
});
