/** Real PG acceptance for #176 W2-S1 (db export on PG-direct). Supply an
 * isolated admin URL (B8_TEST_PG_ADMIN_URL): the suite creates/drops its own
 * random database, builds one workspace on SQLite, migrates it to PG, dumps
 * BOTH and requires the PG-side dump to replay into a BARE sqlite with the
 * same per-table row sets as the SQLite-side dump. Skips without the URL. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", dbName = "", target = "";
let admin: any;

/**
 * Rows the PG side legitimately carries and the SQLite side does not — all
 * backend provenance, not export defects:
 *  - schema_migrations: the PG backend records its own migration rows;
 *  - meta.verifier.registry_*: `db migrate pg` stamps the registry identity;
 *  - events (kind=cmd.run): the PG-side `db export` run logs its own command
 *    event, which lands in the dump it is producing.
 */
const provenanceAllowed = (table: string, row: any): boolean => {
  if (table === "meta") return /^verifier\.registry_/.test(String(row.key ?? ""));
  if (table === "events") return String(row.kind ?? "") === "cmd.run";
  return false;
};

const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[k];
  return env;
};
function cli(args: string[], backend: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: ROOT, encoding: "utf8", timeout: 120000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_SESSION: "w2a", YGL_NO_UPDATE_CHECK: "1", ...backend },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
/** Per-table sorted row sets of a dump replayed into a BARE in-memory sqlite
 *  (no pre-built schema — the dump carries its own DDL). */
function replayTableRows(dumpPath: string): Record<string, any[]> {
  const Database = require("better-sqlite3");
  const db = new Database(":memory:");
  try {
    db.exec(readFileSync(dumpPath, "utf8"));
    const out: Record<string, any[]> = {};
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'").all();
    for (const r of tables) {
      const t = String(r.name);
      out[t] = db.prepare('SELECT * FROM "' + t + '"').all()
        .map((row: any) => Object.fromEntries(Object.keys(row).sort().map((k) => [k, row[k]])))
        .sort((x: any, y: any) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
    }
    return out;
  } finally { db.close(); }
}

describe.skipIf(!adminUrl)("B8 real PG db export (W2-S1, isolated database)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(require("node:os").tmpdir(), "w2-db-export-"));
    home = join(dir, "home"); mkdirSync(home, { recursive: true });
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    dbName = "w2_db_export_" + Math.random().toString(36).slice(2, 8);
    await admin.query("DROP DATABASE IF EXISTS " + dbName);
    await admin.query("CREATE DATABASE " + dbName);
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
  });
  afterAll(async () => {
    try { if (dbName) await admin.query("DROP DATABASE IF EXISTS " + dbName); } catch { /* best effort */ }
    try { await admin.end(); } catch { /* */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  });
  it("db export on PG-direct: rc0, dumps the mirror, and the artifact replays with the same row sets as the SQLite dump", async () => {
    expect(cli(["db", "init"]).rc).toBe(0);
    expect(cli(["project", "new", "p-w2"]).rc).toBe(0);
    const q = cli(["research", "query", "add", "q1 how to replay a dump"]);
    expect(q.rc, q.text).toBe(0);
    const kb = cli(["kb", "add", "--title", "note-w2", "--body", "body text"]);
    expect(kb.rc, kb.text).toBe(0);
    expect(cli(["tree", "new", "t-w2"]).rc).toBe(0);
    expect(cli(["node", "add", "root", "--cost", "1"]).rc).toBe(0);
    const dumpSq = join(dir, "sqlite.sql");
    const r1 = cli(["db", "export", dumpSq]);
    expect(r1.rc, r1.text).toBe(0);
    const mig = cli(["db", "migrate", "pg", target]);
    expect(mig.rc, mig.text).toBe(0);
    const dumpPg = join(dir, "pg.sql");
    const r2 = cli(["db", "export", dumpPg], { YGL_DB_URL: target });
    expect(r2.rc, r2.text).toBe(0);
    expect(r2.text).toContain("pg-mirror");
    const a = replayTableRows(dumpSq);
    const b = replayTableRows(dumpPg);
    for (const t of Object.keys(a)) {
      if (t === "schema_migrations") continue; // whole table is provenance
      const key = (row: any) => JSON.stringify(row);
      const aKeys = new Set((a[t] || []).map(key));
      const bKeys = new Set((b[t] || []).map(key));
      const onlyPg = (b[t] || []).filter((row) => !aKeys.has(key(row)) && !provenanceAllowed(t, row));
      expect(onlyPg, t + ": rows only the PG dump has that are not provenance").toEqual([]);
      const onlySq = (a[t] || []).filter((row) => !bKeys.has(key(row)));
      expect(onlySq, t + ": rows the PG dump lost").toEqual([]);
    }
  });
});
