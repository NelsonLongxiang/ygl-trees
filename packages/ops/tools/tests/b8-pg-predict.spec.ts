/** #176 W1-P1: predict list/score/audit on real PG. Supply an isolated admin URL: the suite creates/drops its own random database. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", sqHome = "", target = "", dbName = "";
let admin: any, client: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_SESSION: "b8-predict", YGL_NO_UPDATE_CHECK: "1", ...(target ? { YGL_DB_URL: target } : {}), ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
const json = (s: string) => { try { return JSON.parse(s.trim()); } catch { return null; } };

describe.skipIf(!adminUrl)("B8 W1-P1 predict list/score on PG (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-predict-"));
    home = join(dir, "home"); mkdirSync(home, { recursive: true });
    dbName = "b8_pred_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();
    sqHome = join(dir, "sq-home"); mkdirSync(sqHome, { recursive: true });
    const seed = new DB(join(sqHome, "ygl-trees.db"), { lock: false });
    try {
      seed.exec("INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p1','pred','q','active','2026-01-01','2026-01-01')");
      // 一条未结算 + 一条已结算（evidence note 带 outcome/brier/settler，覆盖 Brier 汇总与 confidence 数值类型）
      // Same created value, deliberately inserted in reverse ID order.
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_settled','p1','[预测·3天] settled prediction','supported',0.8,'h_settled','2026-01-01','2026-01-01','review-rounds','')");
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_open','p1','[预测·7天] open prediction','unverified',0.7,'h_open','2026-01-01','2026-01-01','github-issues','')");
      seed.exec("INSERT INTO sources (id,project_id,url,title,url_hash,retrieved_at,created) VALUES ('s1','p1','https://example.test/x','src','uh1','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO evidence (id,project_id,source_id,quote,note,created) VALUES ('e1','p1','s1','quote','outcome=1, brier=0.04, settler=resource-seat','2026-01-02')");
      seed.exec("INSERT INTO claim_evidence (claim_id,evidence_id,stance) VALUES ('c_settled','e1','supports')");
      seed.exec("INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p2','other','q','active','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_foreign','p2','[预测·7天] 2000-01-01 前 树≥0','unverified',0.7,'h_foreign','2026-01-03','2026-01-03','github-issues','')");
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_counts','p1','[预测·7天] 2000-01-01 前 树≥1 且 kb≥2 且 imported≥2','unverified',0.7,'h_counts','2026-01-04','2026-01-04','github-issues','')");
      seed.exec("INSERT INTO trees (id,project_id,name,created) VALUES ('t1','p2','workspace tree','2026-01-01')");
      seed.exec("INSERT INTO kb_notes (id,title,content_hash,created,updated) VALUES ('k1','note one','hk1','2026-01-01','2026-01-01'), ('k2','note two','hk2','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_future','p1','[预测·7天] 2099-01-01 前 树≥1','unverified',0.7,'h_future','2026-01-05','2026-01-05','github-issues','')");
      await migrateToPg(seed, target);
    } finally { seed.close(); }
    client = new Client({ connectionString: target }); await client.connect();
    // 只读 PG 面要求 meta.backend_binding（verifyPgBinding）；由一次 PG 写命令建立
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

  it("predict list returns the same VALUES from PG (not just the key set)", () => {
    const rows = json(cli(["research", "predict", "list", "--json"], { YGL_PROJECT: "pred" }));
    const byId = Object.fromEntries(rows.map((r: any) => [r.claim_id, r]));
    expect(Object.keys(byId).sort()).toEqual(["c_counts", "c_future", "c_open", "c_settled"]);
    expect(byId.c_open).toMatchObject({ status: "unverified", outcome: "未结算", channel: "github-issues" });
    expect(byId.c_settled).toMatchObject({ status: "supported", outcome: "1", brier: "0.04", settler: "resource-seat", channel: "review-rounds" });
    expect(typeof byId.c_settled.p).toBe("number");
  });

  it("predict score matches the SQLite summary value-for-value", () => {
    const pgSum = json(cli(["research", "predict", "score", "--json"], { YGL_PROJECT: "pred" }));
    const sqSum = json(cli(["research", "predict", "score", "--json"], { YGL_HOME: sqHome, YGL_DB_URL: undefined as any, YGL_PROJECT: "pred" }));
    expect(pgSum).toEqual(sqSum);
  });

  it("predict list --due filters on PG", () => {
    const rows = json(cli(["research", "predict", "list", "--due", "--json"], { YGL_PROJECT: "pred" }));
    expect(Array.isArray(rows)).toBe(true);
    for (const r of rows) expect(r.days_left).toBeLessThanOrEqual(0);
  });

  it("predict audit matches SQLite for workspace counts, external state, and project scoping without writes", async () => {
    const state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify({ 树: 99, kb: 99, counts: { imported: 3 } }));
    const readState = async () => (await client.query("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT json_agg(c ORDER BY id) FROM claims c) AS claims")).rows;
    const dbBefore = await readState();
    const binding = join(home, "pg-binding.json");
    const bindingBefore = existsSync(binding) ? readFileSync(binding, "utf8") : null;
    for (const option of ["--all", "--due"]) {
      const args = ["research", "predict", "audit", "--offline", "--state", state, option, "--json"];
      const rows = json(cli(args, { YGL_PROJECT: "pred" }));
      const sqRows = json(cli(args, { YGL_HOME: sqHome, YGL_DB_URL: undefined as any, YGL_PROJECT: "pred" }));
      expect(rows).toEqual(sqRows);
      const due = ["c_open", "c_settled", "c_counts"];
      expect(rows.map((row: any) => row.claim_id)).toEqual(option === "--due" ? due : [...due, "c_future"]);
      expect(rows.find((row: any) => row.claim_id === "c_counts")).toMatchObject({
        actual: "trees=1/1 · kb=2/2 · imported=3/2 (counts.imported)", verdict: "hit", bucket: "due",
      });
      expect(rows.find((row: any) => row.claim_id === "c_settled")).toMatchObject({ verdict: "resolved" });
    }
    expect(await readState()).toEqual(dbBefore);
    expect(existsSync(binding) ? readFileSync(binding, "utf8") : null).toBe(bindingBefore);
  });
});
