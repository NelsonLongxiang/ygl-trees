/** Real PG acceptance for #176 W2-S2 (`db import` on PG-direct). Supply an
 *  isolated admin URL (B8_TEST_PG_ADMIN_URL): builds one workspace on SQLite,
  *  exports it, imports that dump into a fresh PG database, exports back from
 *  PG and requires the round-tripped row sets to match the original dump
 *  (backend provenance rows exempt — same rule as the S1 spec). Skips without
 *  the URL, like the other B8 suites. */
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

const provenanceAllowed = (table: string, row: any): boolean => {
  if (table === "meta") return ["verifier.registry_id", "verifier.registry_incarnation"].includes(row.key);
  if (table === "events") return row.kind === "cmd.run" && row.entity === "db" && row.entity_id === "export";
  return false;
};

const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[k];
  return env;
};
function cli(args: string[], backend: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: ROOT, encoding: "utf8", timeout: 180000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_SESSION: "w2s2", YGL_NO_UPDATE_CHECK: "1", ...backend },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
function replayTableRows(dumpPath: string): Record<string, any[]> {
  const Database = require("better-sqlite3");
  const db = new Database(":memory:");
  try {
    db.exec(readFileSync(dumpPath, "utf8"));
    const out: Record<string, any[]> = {};
    for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'").all()) {
      const t = String((r as any).name);
      out[t] = db.prepare('SELECT * FROM "' + t + '"').all()
        .map((row: any) => Object.fromEntries(Object.keys(row).sort().map((k) => [k, row[k]])))
        .sort((x: any, y: any) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
    }
    return out;
  } finally { db.close(); }
}

describe.skipIf(!adminUrl)("B8 real PG db import (W2-S2, isolated database)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(require("node:os").tmpdir(), "w2-db-import-"));
    home = join(dir, "home"); mkdirSync(home, { recursive: true });
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    dbName = "w2_db_import_" + Math.random().toString(36).slice(2, 8);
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
  it("#464 review 7585447496: a post-commit stats failure keeps rc0 and reports diagnostics instead of failing the import", async () => {
    expect(cli(["db", "init"]).rc).toBe(0);
    expect(cli(["project", "new", "p-diag"]).rc).toBe(0);
    const dumpSq = join(dir, "diag.sql");
    expect(cli(["db", "export", dumpSq]).rc).toBe(0);
    const target2 = new URL(target);
    const dbName2 = "w2_db_import_diag_" + Math.random().toString(36).slice(2, 8);
    await admin.query("CREATE DATABASE " + dbName2);
    target2.pathname = "/" + dbName2;
    try {
      // Fault injection: break the information_schema stats reads after COMMIT.
      await admin.query("REVOKE SELECT ON information_schema.table_constraints FROM PUBLIC");
      const imp = cli(["db", "import", dumpSq], { YGL_DB_URL: target2.toString() });
      await admin.query("GRANT SELECT ON information_schema.table_constraints TO PUBLIC");
      const body = JSON.parse(imp.out) as { diagnostics?: string; tables: Array<{ table: string; rows: number }> };
      expect(imp.rc, imp.text).toBe(0); // committed import must keep its success receipt
      expect(body.tables.some((t) => t.table === "projects" && t.rows === 1)).toBe(true);
      expect(body.diagnostics).toMatch(/catalog stats unavailable after commit/);
      // Fresh connection still sees the imported data — nothing was lost.
      const c = new Client({ connectionString: target2.toString() });
      await c.connect();
      const n = (await c.query("SELECT count(*)::int n FROM projects")).rows[0].n;
      await c.end();
      expect(n).toBe(1);
    } finally {
      await admin.query("DROP DATABASE IF EXISTS " + dbName2).catch(() => undefined);
    }
  });

  it("db import on PG-direct: rc0, restores the dump, and export→import→export round-trips the row sets", async () => {
    expect(cli(["db", "init"]).rc).toBe(0);
    expect(cli(["project", "new", "p-s2"]).rc).toBe(0);
    const kb = cli(["kb", "add", "--title", "note-s2", "--body", "body text"]);
    expect(kb.rc, kb.text).toBe(0);
    const q = cli(["research", "query", "add", "q1 round trip"]);
    expect(q.rc, q.text).toBe(0);
    expect(cli(["tree", "new", "t-s2"]).rc).toBe(0);
    expect(cli(["node", "add", "root", "--cost", "1"]).rc).toBe(0);
    const dumpSq = join(dir, "sqlite.sql");
    expect(cli(["db", "export", dumpSq]).rc).toBe(0);
    // Import that dump into the empty PG database (W2-S2 itself).
    const imp = cli(["db", "import", dumpSq], { YGL_DB_URL: target });
    expect(imp.rc, imp.text).toBe(0);
    expect(JSON.parse(imp.out)).toMatchObject({
      path: dumpSq,
      tables: expect.arrayContaining([{ table: "projects", rows: 1 }]),
    });
    // Export back from PG (W2-S1) — the two slices must bite together.
    const dumpPg = join(dir, "pg.sql");
    const re = cli(["db", "export", dumpPg], { YGL_DB_URL: target });
    expect(re.rc, re.text).toBe(0);
    const a = replayTableRows(dumpSq);
    const b = replayTableRows(dumpPg);
    for (const t of Object.keys(a)) {
      if (t === "schema_migrations") continue;
      const key = (row: any) => JSON.stringify(row);
      const aKeys = new Set((a[t] || []).map(key));
      const bKeys = new Set((b[t] || []).map(key));
      const added = (b[t] || []).filter((row) => !aKeys.has(key(row)) && !provenanceAllowed(t, row));
      expect(added, t + ": rows the round trip invented").toEqual([]);
      const lost = (a[t] || []).filter((row) => !bKeys.has(key(row)));
      expect(lost, t + ": rows the round trip lost").toEqual([]);
    }
  });
});
