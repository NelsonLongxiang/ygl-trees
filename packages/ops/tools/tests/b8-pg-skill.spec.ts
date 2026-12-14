/** #176 W1-S1: skill list/show read-only face on real PG. Supply an isolated admin URL: the suite creates/drops its own random database. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", target = "", dbName = "";
let admin: any, client: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_SESSION: "b8-skill", YGL_NO_UPDATE_CHECK: "1", ...(target ? { YGL_DB_URL: target } : {}), ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
const json = (s: string) => { try { return JSON.parse(s.trim()); } catch { return null; } };

describe.skipIf(!adminUrl)("B8 W1-S1 skill list/show on PG (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-skill-"));
    home = join(dir, "home");
    dbName = "b8_skill_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
    // seed 全部写在 dir/seed.sqlite（不经 CLI，避免 home 里出现 SQLite 文件而与 PG 目标冲突）
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try {
      seed.exec("INSERT INTO skills (id,name,description,body,tags,version,origin,enabled,hits,scope,created,updated) VALUES ('sk_alpha','alpha','first skill','body A','t1','0.1.0','manual',1,0,'','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO skills (id,name,description,body,tags,version,origin,enabled,hits,scope,created,updated) VALUES ('sk_beta','beta','second skill','body B','','0.1.0','kb:kb_note_1',1,0,'','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO skills (id,name,description,body,tags,version,origin,enabled,hits,scope,created,updated) VALUES ('sk_gamma','gamma','dept skill','body C','','0.1.0','manual',1,0,'dept:eng','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO skill_refs (id,skill_id,path,content) VALUES ('sr_1','sk_alpha','guide.md','step by step')");
      seed.exec("INSERT INTO kb_notes (id,title,body,tags,confidence,reuse,content_hash,created,updated) VALUES ('kb_note_1','alpha source note','source body','','B',1,'','2026-01-01','2026-01-01')");
      // promote 的真形状：src_type=skill, src_id=skill 名, dst_type=kb_note（reads.ts skillGet 按 skill.name 查）
      seed.exec("INSERT INTO relations (id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES ('rel_1','skill','alpha','kb_note','kb_note_1','promoted-with',1,'2026-01-01')");
      seed.exec("INSERT INTO relations (id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES ('rel_retired','kb','kb_note_1','kb','kb_note_1','deprecated',1,'2026-01-01')");
      await migrateToPg(seed, target);
    } finally { seed.close(); }
    client = new Client({ connectionString: target });
    await client.connect();
    // 只读 PG 命令要求 meta.backend_binding 存在（verifyPgBinding）；migrate 不写它，
    // 由一次 PG 写命令建立绑定（与 b8-pg-config 同路子），随后所有断言仍是只读面。
    const bind = cli(["config", "set", "search.limit", "20", "--json"]);
    expect(bind.rc, bind.text).toBe(0);
  }, 60000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const json = (r: ReturnType<typeof cli>) => { expect(r.rc, r.text).toBe(0); return JSON.parse(r.out); };

  it("skill list returns the same values from PG as from SQLite", () => {
    const rows = json(cli(["skill", "list", "--json"]));
    const byName = Object.fromEntries(rows.map((r: any) => [r.name, r]));
    expect(Object.keys(byName).sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(byName.alpha).toMatchObject({ description: "first skill", version: "0.1.0", enabled: 1, tags: "t1" });
    expect(byName.beta).toMatchObject({ description: "second skill", version: "0.1.0", enabled: 1 });
  });

  it("skill list --scope filters on PG exactly like SQLite", () => {
    const scoped = json(cli(["skill", "list", "--scope", "dept:eng", "--json"]));
    expect(scoped.map((r: any) => r.name)).toEqual(["gamma"]);
  });

  it("skill show returns body, refs and non-empty support_refs from PG", () => {
    const s = json(cli(["skill", "show", "alpha", "--json"]));
    expect(s).toMatchObject({ name: "alpha", body: "body A", id: "sk_alpha" });
    expect(s.refs.map((r: any) => r.path)).toEqual(["guide.md"]);
    expect(s.refs[0].size).toBe("step by step".length);
    expect(s.support_refs).toEqual([{ type: "kb_note", id: "kb_note_1" }]);
  });

  it("skill show and list --json carry the same key set on PG as on SQLite", () => {
    const sqliteHome = join(dir, "sqlite-home");
    mkdirSync(sqliteHome, { recursive: true });
    copyFileSync(join(dir, "seed.sqlite"), join(sqliteHome, "ygl-trees.db"));
    const sqlite = (args: string[]) => json(cli(args, { YGL_HOME: sqliteHome, YGL_DB_URL: "" }));
    const keys = (o: object) => Object.keys(o).sort();
    const pgShow = json(cli(["skill", "show", "alpha", "--json"]));
    const sqShow = sqlite(["skill", "show", "alpha", "--json"]);
    expect(keys(pgShow)).toEqual(keys(sqShow));
    expect(keys(pgShow.refs[0])).toEqual(keys(sqShow.refs[0]));
    expect(keys(json(cli(["skill", "list", "--json"]))[0])).toEqual(keys(sqlite(["skill", "list", "--json"])[0]));
  });

  it("skill show by id resolves on PG", () => {
    const s = json(cli(["skill", "show", "sk_alpha", "--json"]));
    expect(s.name).toBe("alpha");
  });

  it("skill show of an unknown name is rc=1 on PG (not a silent empty object)", () => {
    const r = cli(["skill", "show", "nope", "--json"]);
    expect(r.rc, r.text).toBe(1);
  });

  it("skill and agent match read the PG full-text index", () => {
    expect(json(cli(["skill", "match", "alpha", "--json"]))).toMatchObject([{ name: "alpha", score: -1 }]);
    expect(json(cli(["agent", "match", "alpha", "--json"]))).toMatchObject({ query: "alpha", matches: [{ name: "alpha", score: -1, description: "first skill" }] });
  });

  it("agent match matches SQLite for unique hits and retired skills without writing PG", async () => {
    const local = join(dir, "match-sqlite");
    mkdirSync(local);
    copyFileSync(join(dir, "seed.sqlite"), join(local, "ygl-trees.db"));
    const readState = async () => (await client.query(
      "SELECT id, hits, (SELECT count(*) FROM events) AS events FROM skills ORDER BY id",
    )).rows;
    const before = await readState();
    const compare = (query: string, ...flags: string[]) => {
      const args = ["agent", "match", query, ...flags, "--json"];
      const pg = json(cli(args));
      const sqlite = json(cli(args, { YGL_HOME: local, YGL_DB_URL: "" }));
      const withoutScore = ({ query, matches }: { query: string; matches: { score?: number }[] }) => ({
        query, matches: matches.map(({ score, ...match }) => match),
      });
      expect(withoutScore(pg)).toEqual(withoutScore(sqlite));
      return pg;
    };
    expect(compare("alpha")).toEqual({ query: "alpha", matches: [{ name: "alpha", score: -1, description: "first skill" }] });
    expect(compare("beta")).toEqual({ query: "beta", matches: [] });
    expect(compare("beta", "--all")).toEqual({ query: "beta", matches: [{ name: "beta", score: -1, description: "second skill", retired: "来源笔记已作废" }] });
    expect(compare("unfindablezqx")).toEqual({ query: "unfindablezqx", matches: [] });
    const missing = cli(["agent", "match", "--json"]);
    expect(missing.rc).toBe(2);
    expect(JSON.parse(missing.out).error).toBe('usage: agent match "<task description>"');
    expect(await readState()).toEqual(before);
  });

  it.each([
    ["PH", "ph"],
    ["IRST SKI", "irst | ski"],
  ])("agent and skill match use the same substring fallback for %s on PG and SQLite", async (query, tsquery) => {
    const indexed = await client.query(
      "SELECT id FROM skills WHERE enabled=1 AND ngram_tsv @@ to_tsquery('simple', $1)",
      [tsquery],
    );
    expect(indexed.rows).toEqual([]);
    const local = mkdtempSync(join(dir, "match-fallback-"));
    copyFileSync(join(dir, "seed.sqlite"), join(local, "ygl-trees.db"));
    const readHits = async () => (await client.query("SELECT id, hits FROM skills ORDER BY id")).rows;
    const before = await readHits();
    const match = { name: "alpha", description: "first skill" };
    for (const [group, expected] of [["agent", { query, matches: [match] }], ["skill", [{ id: "sk_alpha", ...match }]]] as const) {
      const args = [group, "match", query, "--limit", "1", "--json"];
      expect(json(cli(args, { YGL_HOME: local, YGL_DB_URL: "" }))).toEqual(expected);
      expect(json(cli(args))).toEqual(expected);
    }
    expect(await readHits()).toEqual(before);
  });

  it("skill write actions stay refused on PG with an explicit reason", () => {
    for (const args of [["skill", "add", "--name", "delta", "--description", "x", "--body", "y"], ["skill", "rm", "alpha"]]) {
      const r = cli(args);
      expect(r.rc, args.join(" ") + " => " + r.text).toBe(2);
      expect(r.text).toContain("PG mode");
    }
  });
});
