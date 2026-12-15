/**
 * #176 W2.3: one credential marker must survive nowhere in the operation record.
 *
 * The same workspace is built on SQLite and produced on PG through the official
 * migration. The CLI takes the PG URL as a positional argument, so the password
 * travels on argv exactly the way a user's shell passes it; a dedicated role is
 * created for the target so the marker is a password that really authenticates.
 * Both backends then run the real CLI: a write that records an event, db export,
 * db snapshot, verify run and verify archive. Every CLI stdout/stderr, the events
 * table, every report and every archive byte is searched for the PG password and
 * for the config secret.
 *
 * What is known and is asserted as the contract, not as a leak:
 *  - the secret config VALUE is masked in receipts and redacted in events (#150);
 *  - db export drops the secret config row and redacts its events (exportableRows);
 *  - db snapshot redacts the events row and drops binding rows.
 * This suite adds the part nobody had covered end to end: the PG PASSWORD across
 * the same chain, and the archive bytes themselves.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const SESSION = "w2-3-audit-" + randomUUID().replaceAll("-", "").slice(0, 8);
const CONFIG_SECRET = "cfg-audit-" + randomUUID().replaceAll("-", "");
const PG_SECRET = "PwAudit1_" + randomUUID().replaceAll("-", "");
const PG_ROLE = "w2_3_audit_" + randomUUID().replaceAll("-", "").slice(0, 12);
const MARKERS = [CONFIG_SECRET, PG_SECRET];
const Database = require("better-sqlite3");

let dir = "", sqHome = "", pgHome = "", verifierHome = "", dbName = "", target = "";
let admin: Client | undefined;

function env(home: string, extra: Record<string, string> = {}) {
  // Scrub inherited target variables FIRST, then apply this step's own: a PG step
  // receives exactly the URL it asks for.
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_TREE", "DSH_SESSION_ID", "NODE_OPTIONS", "AI_GATEWAY_API_KEY"]) delete e[key];
  return { ...e, YGL_HOME: home, YGL_SESSION: SESSION, YGL_NO_UPDATE_CHECK: "1", ...extra };
}
function runIn(home: string, args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], { cwd: ROOT, env: env(home, extra), encoding: "utf8", timeout: 120_000 });
  if (r.error) throw r.error;
  return { rc: r.status, out: r.stdout || "", text: (r.stdout || "") + (r.stderr || ""), json: () => JSON.parse(r.stdout) };
}
function cli(args: string[], extra: Record<string, string> = {}) {
  return runIn(sqHome, args, extra);
}
function okIn(home: string, args: string[], extra: Record<string, string> = {}) {
  const r = runIn(home, args, extra);
  expect(r.rc, r.text).toBe(0);
  return r.json();
}
function ok(args: string[], extra: Record<string, string> = {}) {
  return okIn(sqHome, args, extra);
}
function pgOk(args: string[], extra: Record<string, string> = {}) {
  return okIn(pgHome, args, { YGL_DB_URL: target, ...extra });
}
function redacted(text: string) {
  let safe = text;
  for (const m of MARKERS) safe = safe.split(m).join("[marker]");
  return safe;
}
function assertClean(label: string, text: string) {
  for (const m of MARKERS) expect(text, `${label} contains a credential marker`).not.toContain(m);
}
/** Relative paths of the file (or of files below the directory) whose bytes contain the marker. */
function filesContaining(root: string, marker: string): string[] {
  const hits: string[] = [];
  const visit = (full: string) => {
    if (existsSync(full) && statSync(full).isDirectory()) { for (const name of readdirSync(full)) visit(join(full, name)); }
    else if (existsSync(full) && readFileSync(full).includes(Buffer.from(marker))) hits.push(full.slice(root.length + 1));
  };
  visit(root);
  return hits;
}
function allFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

describe.skipIf(!adminUrl)("#176 W2.3 credential audit across argv, events, reports and archives", () => {
  beforeAll(async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp", "w2-3-audit-"));
    sqHome = join(dir, "home");
    pgHome = join(dir, "pg-home");
    verifierHome = join(dir, "verifier-home");
    for (const h of [sqHome, pgHome, verifierHome]) mkdirSync(h);
    dbName = "w2_3_audit_" + randomUUID().replaceAll("-", "");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("CREATE DATABASE " + dbName);
    // A dedicated role with a known password: the marker is a password that
    // really authenticates, so a leak would be a real credential, not a dead string.
    await admin.query('CREATE ROLE "' + PG_ROLE + '" WITH LOGIN PASSWORD \'' + PG_SECRET + "'");
    await admin.query('GRANT ALL ON DATABASE ' + dbName + ' TO "' + PG_ROLE + '"');
    await admin.query('ALTER DATABASE ' + dbName + ' OWNER TO "' + PG_ROLE + '"');
    const u = new URL(adminUrl);
    u.username = PG_ROLE;
    u.password = PG_SECRET;
    u.pathname = "/" + dbName;
    target = u.toString();
    expect(target).toContain(PG_SECRET); // sanity: the marker really is on the URL
  }, 60_000);

  afterAll(async () => {
    try {
      if (dbName) await admin?.query("DROP DATABASE IF EXISTS " + dbName);
      if (PG_ROLE) await admin?.query('DROP ROLE IF EXISTS "' + PG_ROLE + '"');
    } finally {
      await admin?.end();
      admin = undefined;
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it("keeps the PG password and the config secret out of stdout, events, dumps, snapshots, reports and archives", async () => {
    // ── 1. Seed on SQLite through the real CLI ────────────────────────────────
    ok(["db", "init"]);
    ok(["project", "new", "w2-audit"]);
    const set = ok(["config", "set", "decision_model_llm_token", CONFIG_SECRET]);
    expect(set.value).not.toContain(CONFIG_SECRET); // masked receipt (#150)
    ok(["research", "query", "add", "q1 credential audit"]);
    // A pre-#150 plaintext event, exactly the legacy history the export layer must
    // redact on the way out (config-secrets-150.spec simulates the same row).
    // This is what makes the export-path defence observable: a normal set is
    // redacted at write time, so it alone can never exercise the export guard.
    const legacy = new Database(join(sqHome, "ygl-trees.db"));
    try {
      legacy.prepare("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload) VALUES('w2-3-legacy','2026-10-01T00:00:00Z','cli','config.set','config','decision_model_llm_token',?)").run(CONFIG_SECRET);
    } finally { legacy.close(); }

    // The source file is a plain SQLite workspace here (before migration).
    const source = new Database(join(sqHome, "ygl-trees.db"), { readonly: true });
    try {
      // The legacy row IS plaintext in the store (that is the premise); the export guard is what protects it.
    expect((source.prepare("SELECT payload FROM events WHERE id='w2-3-legacy'").get() as any).payload).toBe(CONFIG_SECRET);
    for (const row of source.prepare("SELECT payload FROM events WHERE id<>'w2-3-legacy'").all() as any[]) assertClean("SQLite events", String(row.payload));
    } finally { source.close(); }

    // ── 2. SQLite side of the chain, before migration: db migrate pg archives the source ──
    const sqDump = join(dir, "sqlite.sql");
    ok(["db", "export", sqDump]);
    assertClean("SQLite dump", readFileSync(sqDump, "utf8"));
    // The legacy plaintext row is now covered on the SQLite side. Migration
    // refuses to carry plaintext secret history (its row-value check compares the
    // redacted copy with the plaintext source), so scrub it the way doctor --fix
    // and any later secret set/reset do (#150) before migrating.
    {
      const fix = new Database(join(sqHome, "ygl-trees.db"));
      try {
        fix.prepare("UPDATE events SET payload=? WHERE id=?").run("[redacted]", "w2-3-legacy");
      } finally { fix.close(); }
    }

    // ── 3. Migrate to PG. The URL is a positional argument: the password is on argv. ──
    const migrated = cli(["db", "migrate", "pg", target]);
    expect(migrated.rc, redacted(migrated.text)).toBe(0);
    assertClean("db migrate pg output", migrated.text);
    expect(migrated.text).not.toContain(PG_SECRET);

    // ── 4. PG side of the chain ───────────────────────────────────────────────
    // Bind the fresh home to the migrated target read-only (no business write).
    // The password travels through the environment here, never on argv.
    const bound = pgOk(["db", "bind-pg", "--read-only"]);
    assertClean("db bind-pg receipt", JSON.stringify(bound));
    assertClean("pg-binding.json", readFileSync(join(pgHome, "pg-binding.json"), "utf8"));
    const pgDump = join(dir, "pg.sql");
    pgOk(["db", "export", pgDump]);
    assertClean("PG dump", readFileSync(pgDump, "utf8"));

    const snapshot = pgOk(["db", "snapshot"]);
    assertClean("db snapshot receipt", JSON.stringify(snapshot));
    expect(JSON.stringify(snapshot)).not.toContain(PG_SECRET);
    for (const m of MARKERS) expect(filesContaining(snapshot.path, m)).toEqual([]);
    const snapDb = new Database(snapshot.path, { readonly: true });
    try {
      for (const row of snapDb.prepare("SELECT payload FROM events").all() as any[]) assertClean("snapshot events", String(row.payload));
      expect(snapDb.prepare("SELECT value FROM config WHERE key='decision_model_llm_token'").get()).toBeUndefined();
    } finally { snapDb.close(); }

    // ── 5. verify run → archive on the snapshot (W2.1 chain, now audited) ─────
    // The verifier keeps its own specs, materials, reports and archives.
    okIn(verifierHome, ["db", "init"], {});
    const specId = "spec_w2_audit";
    const specDir = join(verifierHome, "verify", "specs", specId);
    const materialDir = join(verifierHome, "verify", "materials", "mat_w2_audit");
    mkdirSync(specDir, { recursive: true });
    mkdirSync(materialDir, { recursive: true });
    writeFileSync(join(materialDir, "material.txt"), "w2-audit credential fixture");
    writeFileSync(join(materialDir, "material.json"), JSON.stringify({ material_id: "mat_w2_audit", title: "audit", created: "2026-12-15T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
    writeFileSync(join(specDir, "prepare.json"), JSON.stringify({ material_id: "mat_w2_audit" }));
    writeFileSync(join(specDir, "spec.json"), JSON.stringify({
      contract_version: "1.2", spec_id: specId, spec_version: 1, title: "audit", domain: "general",
      created: "2026-12-15T00:00:00.000Z", runtime_min: "", verifier: { engine_version: "0.131.0", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-12-15T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: [{ id: "V1", role: "assert", title: "audit project", severity: "S3", source_clause: "w2-audit",
        expected_from: { quote: "w2-audit", locator: "m:1" },
        checker: { type: "count", sql: "SELECT COUNT(*) AS n FROM projects WHERE name='w2-audit'", op: "==", value: 1 } }],
    }));
    const verifierEnv = { YGL_HOME: verifierHome };
    const run = spawnSync(process.execPath, [BIN, "verify", "run", specId, "--db", snapshot.path, "--json"], { cwd: ROOT, env: env(verifierHome), encoding: "utf8", timeout: 120_000 });
    assertClean("verify run output", (run.stdout || "") + (run.stderr || ""));
    expect(run.status, redacted((run.stdout || "") + (run.stderr || ""))).toBe(0);
    const runJson = JSON.parse(run.stdout);
    expect(runJson.overall).toBe("PASS");
    const archive = spawnSync(process.execPath, [BIN, "verify", "archive", runJson.run_id, "--json"], { cwd: ROOT, env: env(verifierHome, verifierEnv), encoding: "utf8", timeout: 120_000 });
    assertClean("verify archive output", (archive.stdout || "") + (archive.stderr || ""));
    expect(archive.status, redacted((archive.stdout || "") + (archive.stderr || ""))).toBe(0);
    const archiveJson = JSON.parse(archive.stdout);
    // archive verify: the W2.1 chain closes only when the archive reads back clean.
    const closed = spawnSync(process.execPath, [BIN, "verify", "archive", "verify", archiveJson.path, "--json"], { cwd: ROOT, env: env(verifierHome), encoding: "utf8", timeout: 120_000 });
    assertClean("verify archive verify output", (closed.stdout || "") + (closed.stderr || ""));
    expect(closed.status, redacted((closed.stdout || "") + (closed.stderr || ""))).toBe(0);

    // ── 6. Every artifact the chain wrote, byte for byte ──────────────────────
    // The workspace databases are where credentials live by contract (#150: the
    // secret config value stays readable for the evaluator; the PG binding file
    // holds only a URL hash). They are checked separately: the PG PASSWORD must
    // not be in them either, and nothing that LEAVES the workspace may carry either marker.
    const workspaceFiles = new Set([join(sqHome, "ygl-trees.db")]);
    const artifacts = allFiles(dir).filter((f) => !workspaceFiles.has(f));
    expect(artifacts.length).toBeGreaterThan(5);
    for (const file of artifacts) {
      const bytes = readFileSync(file);
      for (const m of MARKERS) expect(bytes.includes(Buffer.from(m)), `${file.slice(dir.length + 1)} contains a credential marker`).toBe(false);
    }
    // The source workspace keeps the config secret by contract, and never the PG password.
    const sourceBytes = readFileSync(join(sqHome, "ygl-trees.db"));
    expect(sourceBytes.includes(Buffer.from(CONFIG_SECRET))).toBe(true);
    expect(sourceBytes.includes(Buffer.from(PG_SECRET))).toBe(false);
    // The local PG binding never stores the URL or its password.
    const binding = readFileSync(join(pgHome, "pg-binding.json"), "utf8");
    assertClean("pg-binding.json (final)", binding);
    expect(binding).not.toContain(new URL(target).host);
    // The archive itself exists and was among the scanned bytes.
    expect(artifacts.map((f) => f.slice(dir.length + 1)).some((f) => /\.(zip|tgz|tar\.gz)$/.test(f) || f.includes("archive"))).toBe(true);
  }, 300_000);

  it("masks the password when a PG connection fails", () => {
    // A misconfigured target: a role that does not exist and a query-string copy of
    // the password. The driver error quotes connection parameters; the CLI must mask it.
    const u = new URL(target);
    u.username = "nobody";
    u.searchParams.set("password", PG_SECRET);
    const r = cli(["db", "stats"], { YGL_DB_URL: u.toString() });
    expect([1, 2]).toContain(r.rc);
    assertClean("rejected PG target", r.text);
    expect(r.text).not.toContain(u.toString());
  });
});