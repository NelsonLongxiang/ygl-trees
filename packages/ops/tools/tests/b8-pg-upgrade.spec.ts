/**
 * #176 W5b real-PG replay. Supply an isolated admin URL: the suite creates/drops its own random databases.
 * Baseline = fixtures/pg-baseline-v12.sql (the PG schema exactly as 0.119.0 migrated it). `db upgrade` must
 * bring it to the same structure as a fresh `db migrate pg`, be idempotent, and the business face must refuse
 * a PG schema whose ledger version differs from this engine's SCHEMA_VERSION.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { assertNoPgPassword } from "./fixtures/pg-output-guard";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB, SCHEMA_VERSION } from "../../../core/database/src/db";
import { migrateToPg, PG_BASELINE_VERSION, upgradePgSchema } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const BASELINE = readFileSync(join(__dirname, "fixtures/pg-baseline-v12.sql"), "utf8");
let dir = "", admin: any;
const dbs: string[] = [];

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
async function newDb(tag: string): Promise<string> {
  const name = "b8_up_" + tag + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
  await admin.query('CREATE DATABASE "' + name + '"');
  dbs.push(name);
  const u = new URL(adminUrl); u.pathname = "/" + name; return u.toString();
}
async function withClient<T>(url: string, fn: (c: any) => Promise<T>): Promise<T> {
  const { Client } = require("pg");
  const c = new Client({ connectionString: url }); await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
function cli(url: string, home: string, args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 30000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: url, YGL_SESSION: "b8-upgrade", YGL_NO_UPDATE_CHECK: "1" },
  });
  const text = (r.stdout || "") + (r.stderr || "");
  assertNoPgPassword(text, adminUrl);
  return { rc: r.status, out: r.stdout || "", text };
}
/** Structural fingerprint from the catalog: columns, constraints and indexes, names normalised where PG generates them. */
async function structure(url: string) {
  return withClient(url, async (c) => {
    const cols = (await c.query(`SELECT table_name, column_name, data_type, is_nullable, column_default, is_generated
      FROM information_schema.columns WHERE table_schema=current_schema() ORDER BY table_name, column_name`)).rows;
    const cons = (await c.query(`SELECT conrelid::regclass::text AS tbl, contype, pg_get_constraintdef(oid) AS def
      FROM pg_constraint WHERE connamespace=current_schema()::regnamespace ORDER BY 1, 2, 3`)).rows;
    const idx = (await c.query(`SELECT tablename, regexp_replace(indexdef, '^CREATE (UNIQUE )?INDEX \\S+ ON ', 'CREATE \\1INDEX ON ') AS def
      FROM pg_indexes WHERE schemaname=current_schema() ORDER BY 1, 2`)).rows;
    return { cols, cons, idx };
  });
}

describe.skipIf(!adminUrl)("#176 W5b PG upgrade replay (real PG)", () => {
  let baseline = "", fresh = "", home = "";
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-pg-upgrade-")); home = join(dir, "home");
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    baseline = await newDb("base");
    await withClient(baseline, (c) => c.query(BASELINE));
    fresh = await newDb("fresh");
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try { await migrateToPg(seed, fresh); } finally { seed.close(); }
  }, 90000);
  afterAll(async () => {
    if (admin) { for (const n of dbs) await admin.query('DROP DATABASE IF EXISTS "' + n + '" WITH (FORCE)'); await admin.end(); }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("the frozen baseline is the oldest supported PG schema", async () => {
    const v = await withClient(baseline, (c) => c.query("SELECT MAX(version)::int AS v FROM schema_migrations WHERE backend='postgres'"));
    expect(v.rows[0].v).toBe(PG_BASELINE_VERSION);
  });

  it("db upgrade replays baseline → current and matches a fresh migration exactly", async () => {
    const r = cli(baseline, home, ["db", "upgrade", "--json"]);
    expect(r.rc, r.text).toBe(0);
    const res = JSON.parse(r.out);
    expect(res).toMatchObject({ from: PG_BASELINE_VERSION, to: SCHEMA_VERSION, duplicate: false });
    expect(res.indexes_created).toContain("idx_events_kind_entity");
    expect(await structure(baseline)).toEqual(await structure(fresh));
    const v = await withClient(baseline, (c) => c.query("SELECT MAX(version)::int AS v FROM schema_migrations WHERE backend='postgres'"));
    expect(v.rows[0].v).toBe(SCHEMA_VERSION);
  }, 60000);

  it("is idempotent: a second run reports duplicate and changes nothing", async () => {
    const before = await structure(baseline);
    const r = cli(baseline, home, ["db", "upgrade", "--json"]);
    expect(r.rc, r.text).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ steps: [], indexes_created: [], duplicate: true });
    expect(await structure(baseline)).toEqual(before);
  }, 60000);

  it("#557 fresh replaces the v20 schema without copying workspace identity", async () => {
    const target = await newDb("fresh20");
    const seed = new DB(join(dir, "seed-fresh20.sqlite"), { lock: false });
    try {
      expect(seed.all("SELECT * FROM workspace_identity")).toHaveLength(1);
      await migrateToPg(seed, target);
      await withClient(target, async c => {
        expect((await c.query("SELECT * FROM workspace_identity")).rows).toEqual([]);
        await c.query("INSERT INTO projects(id,name,created,updated) VALUES('old','old','old','old')");
        await c.query("CREATE TABLE unrelated (value text); INSERT INTO unrelated VALUES ('keep')");
      });
      await expect(migrateToPg(seed, target)).rejects.toThrow(/target already contains data/);
      await migrateToPg(seed, target, true);
      await withClient(target, async c => {
        expect((await c.query("SELECT * FROM workspace_identity")).rows).toEqual([]);
        expect((await c.query("SELECT id FROM projects WHERE id='old'")).rows).toEqual([]);
        expect((await c.query("SELECT value FROM unrelated")).rows).toEqual([{ value: "keep" }]);
      });
      expect(seed.all("SELECT * FROM workspace_identity")).toHaveLength(1);
    } finally { seed.close(); }
  }, 60_000);

  it("#557 verifies REAL values exactly across different decimal renderings and rolls back a changed value", async () => {
    const target = await newDb("real20");
    const seed = new DB(":memory:");
    const values = [0.00001, -0.00001, 0, -0, 1e21, 1e-100, Number.MIN_VALUE, Number.MAX_VALUE, 0.1 + 0.2, 1 + Number.EPSILON];
    try {
      for (const [i, weight] of values.entries()) {
        seed.run("INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,weight) VALUES(?, 'node', ?, 'node', 'dst', ?)", [`r${i}`, `src${i}`, weight]);
      }
      await migrateToPg(seed, target);
      await withClient(target, async c => {
        const rows = (await c.query("SELECT id, weight FROM relations ORDER BY id")).rows;
        expect(rows).toEqual(values.map((weight, i) => ({ id: `r${i}`, weight: weight === 0 ? 0 : weight })));
      });
      // Change an actual copied value inside the migration transaction before readback.
      const { Client } = require("pg");
      const query = Client.prototype.query;
      let changed = false;
      const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: any, ...args: any[]) {
        if (typeof args[0] === "string" && /^SELECT .* FROM "relations"$/.test(args[0])) {
          await query.call(this, "UPDATE relations SET weight=1 WHERE id='r0'");
          changed = true;
        }
        return query.apply(this, args);
      });
      try {
        await expect(migrateToPg(seed, target, true)).rejects.toThrow(/Migration row values differ.*relations/);
        expect(changed).toBe(true);
      } finally { spy.mockRestore(); }
      await withClient(target, async c => {
        expect((await c.query("SELECT weight FROM relations WHERE id='r0'")).rows).toEqual([{ weight: values[0] }]);
      });
    } finally { seed.close(); }
  }, 60_000);

  it("v14 notes and skills survive the ordered upgrades; PG scope filters and rescope match the CLI contract", async () => {
    const target = await newDb("scope15");
    await withClient(target, async c => {
      await c.query(BASELINE);
      await upgradePgSchema(c, 14);
      await c.query("INSERT INTO kb_notes(id,title,body,content_hash,created,updated,ngram) VALUES('legacy-note','PG legacy note','old body','legacy-scope-hash','old','old','old body')");
      await c.query("INSERT INTO skills(id,name,body,created,updated) VALUES('legacy-skill','PG legacy skill','old skill','old','old')");
    });
    const scopeHome = join(dir, "scope15-home");
    const upgraded = cli(target, scopeHome, ["db", "upgrade", "--json"]);
    expect(upgraded.rc, upgraded.text).toBe(0);
    expect(JSON.parse(upgraded.out)).toMatchObject({ from: 14, to: SCHEMA_VERSION, steps: Array.from({ length: SCHEMA_VERSION - 14 }, (_, i) => 15 + i), duplicate: false });
    await withClient(target, async c => {
      expect((await c.query("SELECT id,body,scope FROM kb_notes WHERE id='legacy-note'")).rows).toEqual([{id:"legacy-note",body:"old body",scope:""}]);
      expect((await c.query("SELECT id,body,scope FROM skills WHERE id='legacy-skill'")).rows).toEqual([{id:"legacy-skill",body:"old skill",scope:""}]);
      const cols = (await c.query("SELECT table_name,column_name,is_nullable,column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name IN ('kb_notes','skills') AND column_name='scope' ORDER BY table_name")).rows;
      expect(cols).toHaveLength(2);
      expect(cols.every((r:any)=>r.is_nullable==="NO" && r.column_default==="''::text")).toBe(true);
    });
    const call = (args:string[],rc=0) => { const r=cli(target,scopeHome,[...args,"--json"]); expect(r.rc,r.text).toBe(rc); const body=JSON.parse(r.out); if(rc)expect(body).toEqual({error:expect.any(String)});return body; };
    const a = call(["kb","add","--title","PG scope ops","--body","scope material","--scope=dept:ops"]);
    call(["kb","add","--title","PG scope other","--body","other material","--scope=bench:other"]);
    expect(call(["kb","list","--scope=dept:ops"]).map((r:any)=>r.id)).toEqual([a.id]);
    expect(call(["kb","list","--scope="]).map((r:any)=>r.id)).toEqual(["legacy-note"]);
    expect(call(["kb","show",a.id]).scope).toBe("dept:ops");
    expect(call(["kb","add","--title","PG scope ops","--body","scope material","--scope=*"])).toMatchObject({id:a.id,scope:"dept:ops",duplicate:true});
    call(["kb","add","--title","invalid scope","--body","b","--scope=dept:a b"],2);
    expect(call(["kb","rescope",a.id,"--scope=restricted"]).scope).toBe("restricted");
    expect(call(["kb","rescope",a.id,"--scope=restricted"]).duplicate).toBe(true);
    call(["kb","rescope","missing-id","--scope=restricted"],1);
    await withClient(target, async c=>{
      const rows=(await c.query("SELECT payload FROM events WHERE kind='kb.rescope' AND entity_id=$1",[a.id])).rows;
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].payload)).toMatchObject({old_scope:"dept:ops",new_scope:"restricted"});
    });
    const again=call(["db","upgrade"]);expect(again.duplicate).toBe(true);
  }, 120000);

  it("the business face refuses an older or newer PG schema with no changes, and works at the current version", async () => {
    const target = await newDb("guard");
    const seed = new DB(join(dir, "seed-guard.sqlite"), { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
    const guardHome = join(dir, "guard-home");
    await withClient(target, (c) => c.query("INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,'x','test: newer')", [SCHEMA_VERSION + 1]));
    const newer = cli(target, guardHome, ["project", "new", "w5b-newer", "--json"]);
    expect(newer.rc).toBe(1);
    expect(JSON.parse(newer.out).error).toMatch(/newer than this engine/);
    await withClient(target, (c) => c.query("DELETE FROM schema_migrations WHERE backend='postgres'"));
    await withClient(target, (c) => c.query("INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,'x','test: older')", [SCHEMA_VERSION - 1]));
    const older = cli(target, guardHome, ["project", "new", "w5b-older", "--json"]);
    expect(older.rc).toBe(1);
    expect(JSON.parse(older.out).error).toMatch(/db upgrade/);
    const projects = await withClient(target, (c) => c.query("SELECT count(*)::int AS n FROM projects WHERE name LIKE 'w5b-%'"));
    expect(projects.rows[0].n).toBe(0);
    await withClient(target, (c) => c.query("INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,'x','test: current')", [SCHEMA_VERSION]));
    const ok = cli(target, guardHome, ["project", "new", "w5b-current", "--json"]);
    expect(ok.rc, ok.text).toBe(0);
  }, 90000);
});
