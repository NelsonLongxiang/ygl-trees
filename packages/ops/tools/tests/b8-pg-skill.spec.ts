/** #176 W1-S1: skill list/show read-only face on real PG. Supply an isolated admin URL: the suite creates/drops its own random database. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", target = "", dbName = "";
let admin: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_SESSION: "b8-skill", YGL_NO_UPDATE_CHECK: "1", ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
const json = (s: string) => { try { return JSON.parse(s.trim()); } catch { return null; } };

describe.skipIf(!adminUrl)("B8 W1-S1 skill list/show on PG", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-skill-")); home = join(dir, "home");
    dbName = "b8_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    // URL 拼接走 URL 对象改 pathname（admin URL 省略端口或带查询参数都不会拼坏）
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
    mkdirSync(home, { recursive: true });
    // 空 YGL_HOME 必须先 db init，否则 skill add rc=2（no database）
    expect(cli(["db", "init"]).rc, "db init").toBe(0);
    const mk = cli(["skill", "add", "--name", "alpha", "--description", "first skill", "--body", "body A", "--tags", "t1"]);
    expect(mk.rc, mk.text).toBe(0);
    const mk2 = cli(["skill", "add", "--name", "beta", "--description", "second skill", "--body", "body B"]);
    expect(mk2.rc, mk2.text).toBe(0);
    // L3 ref（skill_refs）与 promoted-with 关系（relations）：show 的 refs/support_refs 必须非空
    const r1 = cli(["skill", "refs", "add", "alpha", "guide.md", "--body", "step by step"]);
    expect(r1.rc, r1.text).toBe(0);
    const n1 = cli(["kb", "add", "--title", "alpha source note", "--body", "source body"]);
    expect(n1.rc, n1.text).toBe(0);
    const noteId = (JSON.parse(n1.out) as any).id as string;
    const sk = JSON.parse(cli(["skill", "show", "alpha", "--json"]).out) as any;
    // promoted-with 关系：kb note → skill（kb promote 的关系形状；直接经 db sql 写 relations 保证确定性）
    const rel = cli(["db", "sql", "INSERT OR REPLACE INTO relations (id, src_type, src_id, dst_type, dst_id, rel, weight, created) VALUES ('test-pw-1', 'skill', 'alpha', 'kb_note', '" + noteId + "', 'promoted-with', 1, '2026-01-01')"]);
    expect(rel.rc, rel.text).toBe(0);
    expect(rel.rc, rel.text).toBe(0);
    // migrateToPg(db: DB, url, fresh=false)：传打开的 DB 实例（评审 Blocker 1：{home,target} as any 在 G7 必崩）
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
  }, 120000);

  afterAll(async () => {
    try { if (admin) { await admin.query('DROP DATABASE IF EXISTS "' + dbName + '"'); await admin.end(); } } catch { /* db may be gone */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* tmp */ }
  });

  it("skill list returns the SQLite-shaped rows from PG", () => {
    const r = cli(["skill", "list", "--json"], { YGL_DB_URL: target });
    expect(r.rc, r.text).toBe(0);
    const rows = json(r.out);
    expect(Array.isArray(rows)).toBe(true);
    const names = rows.map((x: any) => x.name).sort();
    expect(names).toEqual(["alpha", "beta"]);
    // 与 SQLite 同形：SQLite 侧同一命令的键集合必须一致
    const sq = cli(["skill", "list", "--json"]);
    expect(sq.rc, sq.text).toBe(0);
    const sqliteRows = json(sq.out);
    expect(Object.keys(rows[0]).sort()).toEqual(Object.keys(sqliteRows[0]).sort());
  });

  it("skill show returns body, support_refs and refs from PG", () => {
    const r = cli(["skill", "show", "alpha", "--json"], { YGL_DB_URL: target });
    expect(r.rc, r.text).toBe(0);
    const s = json(r.out);
    expect(s.name).toBe("alpha");
    expect(s.body).toContain("body A");
    expect(Array.isArray(s.support_refs)).toBe(true);
    expect(Array.isArray(s.refs)).toBe(true);
    const sq = json(cli(["skill", "show", "alpha", "--json"]).out);
    expect(Object.keys(s).sort()).toEqual(Object.keys(sq).sort());
  });

  it("skill list --scope filters on PG the same way as SQLite", () => {
    const pg = cli(["skill", "list", "--scope", "t1", "--json"], { YGL_DB_URL: target });
    expect(pg.rc, pg.text).toBe(0);
    const rows = json(pg.out);
    expect(rows.map((x: any) => x.name).sort()).toEqual(["alpha"]);
    const sq = json(cli(["skill", "list", "--scope", "t1", "--json"]).out);
    expect(rows.map((x: any) => x.name).sort()).toEqual((sq.map((x: any) => x.name) || []).sort());
  });

  it("skill show returns non-empty refs and support_refs from PG", () => {
    const r = cli(["skill", "show", "alpha", "--json"], { YGL_DB_URL: target });
    const s = json(r.out);
    expect(r.rc, r.text).toBe(0);
    expect((s.refs || []).length).toBeGreaterThan(0);
    expect((s.support_refs || []).length).toBeGreaterThan(0);
  });

  it("skill show of an unknown name is rc=1 on PG (not a silent empty object)", () => {
    const r = cli(["skill", "show", "nope", "--json"], { YGL_DB_URL: target });
    expect(r.rc, r.text).toBe(1);
  });

  it("skill write actions and match stay refused on PG with an explicit reason", () => {
    for (const args of [["skill", "add", "--name", "gamma", "--description", "x", "--body", "y"], ["skill", "match", "alpha"], ["skill", "rm", "alpha"]]) {
      const r = cli(args, { YGL_DB_URL: target });
      expect(r.rc, args.join(" ") + " => " + r.text).toBe(2);
      expect(r.text).toContain("PG mode");
    }
  });
});
