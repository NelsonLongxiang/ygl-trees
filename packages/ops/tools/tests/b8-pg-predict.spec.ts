/** #176 W1-P1: predict list/score on real PG. Supply an isolated admin URL: the suite creates/drops its own random database. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", target = "", dbName = "";
let admin: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_SESSION: "b8-predict", YGL_NO_UPDATE_CHECK: "1", ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
const json = (s: string) => { try { return JSON.parse(s.trim()); } catch { return null; } };

describe.skipIf(!adminUrl)("B8 W1-P1 predict list/score on PG", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-predict-")); home = join(dir, "home");
    dbName = "b8_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const parts = new URL(adminUrl);
    target = `postgres://${parts.username}:${parts.password}@${parts.hostname}:${parts.port}/${dbName}`;
    mkdirSync(home, { recursive: true });
    expect(cli(["project", "new", "pred", "-q", "prediction fixture"], { }).rc, "sqlite project new").toBe(0);
    const mk = cli(["research", "claim", "add", "--title", "[预测·7天] fixture prediction", "--body", "criterion=树 count; deadline=2099-01-01"], {});
    expect(mk.rc, mk.text).toBe(0);
    await migrateToPg({ home, target } as any);
  }, 120000);

  afterAll(async () => {
    try { if (admin) { await admin.query('DROP DATABASE IF EXISTS "' + dbName + '"'); await admin.end(); } } catch { /* db may be gone */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* tmp */ }
  });

  it("predict list returns SQLite-shaped rows from PG", () => {
    const r = cli(["research", "predict", "list", "--json"], { YGL_DB_URL: target, YGL_PROJECT: "pred" });
    expect(r.rc, r.text).toBe(0);
    const rows = json(r.out);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(1);
    expect(rows[0].text).toContain("[预测·7天]");
    const sq = json(cli(["research", "predict", "list", "--json"]).out);
    expect(Object.keys(rows[0]).sort()).toEqual(Object.keys(sq[0]).sort());
  });

  it("predict score summary table matches the SQLite shape", () => {
    const r = cli(["research", "predict", "score", "--json"], { YGL_DB_URL: target, YGL_PROJECT: "pred" });
    expect(r.rc, r.text).toBe(0);
    const s = json(r.out);
    const sq = json(cli(["research", "predict", "score", "--json"]).out);
    expect(Object.keys(s).sort()).toEqual(Object.keys(sq).sort());
  });

  it("predict audit stays refused on PG with the explicit reason", () => {
    const r = cli(["research", "predict", "audit"], { YGL_DB_URL: target, YGL_PROJECT: "pred" });
    expect(r.rc, r.text).toBe(2);
    expect(r.text).toContain("predict audit needs the SQLite workspace face");
  });
});
