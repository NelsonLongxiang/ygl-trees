/** Real PG acceptance for #176 W2-S1 (`db export` on PG-direct). Supply an
 * isolated admin URL (B8_TEST_PG_ADMIN_URL): the suite creates/drops its own
 * random database, builds one workspace on SQLite, migrates it to PG, dumps
 * BOTH and requires the PG-side dump to replay into sqlite with the same
 * per-table row sets as the SQLite-side dump. Skips without the URL, like the
 * other B8 suites. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { DB } from "../../../core/database/src/db";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", dbName = "", target = "";
let admin: any;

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
/** Per-table sorted row sets of a dump replayed into a scratch in-memory sqlite. */
function replayTableRows(dumpPath: string): Record<string, any[][]> {
  const mem = new DB(":memory:");
  try {
    mem.db.exec(readFileSync(dumpPath, "utf8"));
    const out: Record<string, any[][]> = {};
    for (const r of mem.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'")) {
      const t = String(r.name);
      const rows = mem.all(`SELECT * FROM "${t}"`).map((row: any) => JSON.stringify(Object.keys(row).sort().map((k) => row[k]))).sort();
      out[t] = rows;
    }
    return out;
  } finally { mem.close(); }
}

describe.skipIf(!adminUrl)("B8 real PG db export (W2-S1, isolated database)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(require("node:os").tmpdir(), "w2-db-export-"));
    home = join(dir, "home"); mkdirSync(home, { recursive: true });
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    dbName = "w2_db_export_" + Math.random().toString(36).slice(2, 8);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
  });
  afterAll(async () => {
    try { if (dbName) await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); } catch { /* best effort */ }
    try { await admin.end(); } catch { /* */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  });
  it("db export on PG-direct: rc0, dumps the mirror, and the artifact replays with the same row sets as the SQLite dump", async () => {
    // One workspace, built on SQLite first (db init stays a SQLite face).
    expect(cli(["db", "init"]).rc).toBe(0);
    expect(cli(["project", "new", "p-w2"]).rc).toBe(0);
    expect(cli(["query", "add", "q1 how to replay a dump"]).rc).toBe(0);
    expect(cli(["kb", "add", "--name", "note-w2", "--body", "body text"]).rc).toBe(0);
    expect(cli(["tree", "new", "t-w2"]).rc).toBe(0);
    expect(cli(["node", "add", "root", "--cost", "1"]).rc).toBe(0);
    const dumpSq = join(dir, "sqlite.sql");
    expect(cli(["db", "export", dumpSq]).rc).toBe(0);
    // Migrate the same workspace into the isolated PG database…
    const mig = cli(["db", "migrate", "pg", target]);
    expect(mig.rc, mig.text).toBe(0);
    // …then dump from PG-direct: rc0, source credited.
    const dumpPg = join(dir, "pg.sql");
    const r2 = cli(["db", "export", dumpPg], { YGL_DB_URL: target });
    expect(r2.rc, r2.text).toBe(0);
    expect(r2.text).toContain("pg-mirror");
    // Equivalence: the PG-side dump replays into sqlite with the same
    // per-table row sets as the SQLite-side dump (schema_migrations differs
    // by design — the PG side carries its own migration provenance rows).
    const a = replayTableRows(dumpSq);
    const b = replayTableRows(dumpPg);
    for (const t of Object.keys(a)) {
      if (t === "schema_migrations") continue;
      expect(b[t], t).toEqual(a[t]);
    }
  });
});
