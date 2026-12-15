/**
 * #176 W1 real PG: the techtree faces opened in T1–T3 give the same JSON on PG as on SQLite.
 * Supply an isolated admin URL: the suite creates/drops its own random database (run by G7).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { assertNoPgPassword } from "./fixtures/pg-output-guard";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";
import { canForParity } from "../../../techtree/model/tests/can-parity";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", dbName = "", target = "", pgHome = "", sqliteHome = "";
let admin: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_TREE", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(backend: "pg" | "sqlite", args: string[], overrides: Record<string, string> = {}) {
  const env = backend === "pg"
    ? { ...cleanEnv(), YGL_HOME: pgHome, YGL_DB_URL: target, YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" }
    : { ...cleanEnv(), YGL_HOME: sqliteHome, YGL_DB_URL: "", YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" };
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: "utf8", timeout: 30000, env: { ...env, ...overrides } });
  const text = (r.stdout || "") + (r.stderr || "");
  // A killed child means the CLI printed its answer but never exited: an open PG handle, not a slow machine.
  expect(r.signal, `${backend} ${args.join(" ")}: process did not exit (open connection?) — ${text.slice(0, 200)}`).toBeNull();
  if (backend === "pg") assertNoPgPassword(text, adminUrl);
  return { rc: r.status, out: r.stdout || "", text };
}
/** Timestamps and generated ids differ between runs — shortId() mixes in Date.now() and Math.random(), so two
 *  SQLite runs differ too. Everything else (keys, names, numbers and their types, order, flags) must match exactly. */
const TIME_KEYS = new Set(["created", "updated", "built_at", "unlocked_at", "ts"]);
const ID_KEYS = new Set(["id", "tree_id", "node_id", "parent_id", "child_id", "project_id"]);
function normalise(v: any): any {
  if (Array.isArray(v)) return v.map(normalise);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, TIME_KEYS.has(k) && x ? "<time>" : ID_KEYS.has(k) && x ? "<id>" : normalise(x)]));
  }
  return v;
}
function both(args: string[]): { rc: number | null; json: any } {
  const s = cli("sqlite", [...args, "--json"]);
  const p = cli("pg", [...args, "--json"]);
  expect(p.rc, "pg: " + p.text).toBe(s.rc);
  const sj = s.out.trim() ? normalise(JSON.parse(s.out)) : null;
  const pj = p.out.trim() ? normalise(JSON.parse(p.out)) : null;
  if (args[0] === "node" && args[1] === "can" && !args.some((arg) => arg === "--eval" || arg.startsWith("--eval="))) {
    expect(canForParity(pj), args.join(" ")).toEqual(canForParity(sj));
  } else {
    expect(pj, args.join(" ")).toEqual(sj);
  }
  return { rc: p.rc, json: pj };
}

describe.skipIf(!adminUrl)("#176 W1-T1 techtree on PG (golden vs SQLite)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-pg-techtree-"));
    pgHome = join(dir, "pg-home"); sqliteHome = join(dir, "sqlite-home");
    dbName = "b8_tree_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
    expect(spawnSync(process.execPath, [BIN, "db", "init", "--json"], { cwd: ROOT, encoding: "utf8", env: { ...cleanEnv(), YGL_HOME: sqliteHome, YGL_NO_UPDATE_CHECK: "1" } }).status).toBe(0);
  }, 90000);
  afterAll(async () => {
    if (admin) { if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)'); await admin.end(); }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("tree new / duplicate / list / show / use match SQLite", () => {
    expect(both(["tree", "new", "w1-tree"]).rc).toBe(0);
    expect(both(["tree", "new", "w1-tree"]).json).toMatchObject({ duplicate: true });
    both(["tree", "list"]);
    expect(both(["tree", "show"]).json).toMatchObject({ selection_source: "session" });
    both(["tree", "use", "w1-tree"]);
  }, 120000);

  it("node add / duplicate / list / show match SQLite, including key order and numeric types", () => {
    both(["node", "add", "a", "--name", "Alpha", "--tier", "1", "--cost", "2.5", "--tags", "x y"]);
    expect(both(["node", "add", "a"]).json).toMatchObject({ duplicate: true });
    both(["node", "add", "B", "--tier", "1"]);
    both(["node", "add", "_c", "--kind", "skill"]);
    both(["node", "add", "a2", "--tier", "0"]);
    const list = both(["node", "list"]).json;
    expect(list.map((n: any) => n.key)).toEqual(["_c", "a2", "B", "a"]);
    expect(typeof list[0].req_parents).toBe("number");
    both(["node", "show", "a"]);
    expect(both(["node", "show", "missing"]).rc).toBe(1);
  }, 180000);

  it("T2 structure: link / duplicate link / cycle refusal / index / validate / unlink / move / rm match SQLite", () => {
    both(["tree", "new", "w1-other"]);
    both(["tree", "use", "w1-tree"]);
    expect(both(["node", "link", "a", "B"]).rc).toBe(0);
    expect(both(["node", "link", "a", "B", "--mode", "OR"]).json).toMatchObject({ duplicate: true, mode: "OR" });
    both(["node", "link", "B", "_c"]);
    expect(both(["node", "link", "_c", "a"]).rc).toBe(1);
    expect(both(["node", "index"]).json).toMatchObject({ nodes: 4 });
    expect(both(["node", "validate"]).json).toEqual({ issues: [] });
    both(["node", "list"]);
    both(["node", "show", "B"]);
    both(["node", "unlink", "a", "B"]);
    expect(both(["node", "move", "a2", "--to", "w1-other"]).json).toMatchObject({ moved: true, to_tree: "w1-other" });
    expect(both(["node", "move", "a2", "--to", "w1-other"]).json).toMatchObject({ moved: false, duplicate: true });
    both(["node", "rm", "_c"]);
    both(["node", "list"]);
  }, 240000);

  it("T3 state and queries: cond / can / unlock / lock / ready / path / graph reads match SQLite", () => {
    both(["tree", "use", "w1-tree"]);
    both(["node", "link", "a", "B"]);
    both(["node", "cond", "add", "B", "--name", "lvl", "--op", ">=", "--value", "2"]);
    both(["node", "cond", "add", "B", "--name", "promo", "--op", ">=", "--value", "1", "--optional", "--effect", "cost_mul", "--weight", "0.5"]);
    both(["node", "cond", "add", "B", "--name", "zeta", "--op", ">=", "--value", "3"]);
    const blocked = both(["node", "can", "B"]);
    expect(blocked.rc).toBe(0);
    expect(blocked.json).toMatchObject({ ok: false });
    expect(canForParity(blocked.json).missing_required).toEqual(["a (AND)", "lvl >= 2", "zeta >= 3"]);
    const batch = both(["node", "can", "B", "a"]);
    expect(batch.rc).toBe(0);
    expect(batch.json.map((r: any) => r.key)).toEqual(["B", "a"]);
    expect(canForParity(batch.json[0]).missing_required).toEqual(["a (AND)", "lvl >= 2", "zeta >= 3"]);
    expect(both(["node", "cond", "rm", "B", "--name", "zeta"]).rc).toBe(0);
    both(["node", "unlock", "a"]);
    expect(both(["node", "show", "a"]).json.node).toMatchObject({ state: "unlocked", unlocked_at: "<time>" });
    expect(both(["node", "can", "B", "--state", "lvl=2"]).json).toMatchObject({ ok: true, cost_multiplier: 1 });
    expect(both(["node", "can", "B", "--state", "lvl=2,promo=1"]).json).toMatchObject({ ok: true, cost_multiplier: 0.5 });
    both(["node", "ready"]);
    both(["node", "ready", "--state", "lvl=2"]);
    both(["node", "path", "B"]);
    both(["node", "ancestors", "B"]);
    both(["node", "descendants", "a"]);
    both(["node", "parents", "B"]);
    both(["node", "children", "a"]);
    both(["node", "cond", "B"]);
    both(["node", "cond", "rm", "B", "--name", "promo"]);
    both(["node", "lock", "a"]);
    expect(both(["node", "show", "a"]).json.node).toMatchObject({ state: "locked", unlocked_at: null });
    expect(both(["node", "list"]).json.find((n: any) => n.key === "a")).toMatchObject({ state: "locked", unlocked_at: null });
    both(["node", "ready", "--all"]);
  }, 300000);

  it("W1-T5: node timeline matches SQLite projection on PG, scopes to tree, and stays strictly read-only", async () => {
    const { Client } = require("pg");
    const c = new Client({ connectionString: target }); await c.connect();
    try {
      const beforeEvents = (await c.query("SELECT count(*)::int AS n FROM events")).rows[0].n;
      const beforeMeta = (await c.query("SELECT key, value FROM meta ORDER BY key")).rows;
      const sqlR = cli("sqlite", ["node", "timeline", "--json"]);
      const pgR = cli("pg", ["node", "timeline", "--json"]);
      expect(sqlR.rc, sqlR.text).toBe(0);
      expect(pgR.rc, pgR.text).toBe(0);
      const sqlRows = JSON.parse(sqlR.out) as Array<Record<string, any>>;
      const pgRows = JSON.parse(pgR.out) as Array<Record<string, any>>;
      expect(pgRows.length).toBeGreaterThan(0);
      expect(pgRows.map(({ kind, key }) => ({ kind, key }))).toEqual(sqlRows.map(({ kind, key }) => ({ kind, key })));
      expect((await c.query("SELECT count(*)::int AS n FROM events")).rows[0].n).toBe(beforeEvents);
      expect((await c.query("SELECT key, value FROM meta ORDER BY key")).rows).toEqual(beforeMeta);
      expect(readdirSync(pgHome)).toEqual(["pg-binding.json"]);

      // Read-only binding guard (kills moving timeline into PG_TECHTREE_WRITES):
      // running against a fresh unbound home must NOT write pg-binding.json or touch meta.
      const unboundHome = join(dir, "pg-unbound-timeline");
      const unboundR = spawnSync(process.execPath, [BIN, "node", "timeline", "--json"], {
        cwd: ROOT, encoding: "utf8", timeout: 30000,
        env: { ...cleanEnv(), YGL_HOME: unboundHome, YGL_DB_URL: target, YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" },
      });
      expect(unboundR.signal).toBeNull();
      assertNoPgPassword((unboundR.stdout || "") + (unboundR.stderr || ""), adminUrl);
      expect(unboundR.status, (unboundR.stdout || "") + (unboundR.stderr || "")).toBe(0);
      expect(existsSync(join(unboundHome, "pg-binding.json"))).toBe(false);
      expect((await c.query("SELECT key, value FROM meta ORDER BY key")).rows).toEqual(beforeMeta);
    } finally { await c.end(); }
  }, 60000);

  it("W1-T6: node cond --due [--days N] matches SQLite across trees and stays strictly read-only on an unbound home", async () => {
    const dueQuestion = "截止 2000-01-31 是否完成验收？";
    const farQuestion = "截止 2099-12-31 是否完成远期目标？";
    for (const side of ["pg", "sqlite"] as const) {
      expect(cli(side, ["node", "cond", "add", "B", "--name", "due_eval", "--op", "eval", "--value", dueQuestion, "--json"]).rc).toBe(0);
      expect(cli(side, ["node", "cond", "add", "B", "--name", "far_eval", "--op", "eval", "--value", farQuestion, "--json"]).rc).toBe(0);
      // Add a second tree ('Alpha-due' < 'w1-tree' in COLLATE "C" / SQLite binary order) so cross-tree ordering is exercised on real PG
      expect(cli(side, ["tree", "new", "Alpha-due", "--json"]).rc).toBe(0);
      expect(cli(side, ["node", "add", "A2", "--name", "AlphaNode", "--json"]).rc).toBe(0);
      expect(cli(side, ["node", "cond", "add", "A2", "--name", "alpha_due_eval", "--op", "eval", "--value", dueQuestion, "--json"]).rc).toBe(0);
      // Restore active tree to w1-tree for subsequent tests in this file
      expect(cli(side, ["tree", "use", "w1-tree", "--json"]).rc).toBe(0);
    }
    const due = both(["node", "cond", "--due", "--days", "7"]);
    expect(due.rc).toBe(0);
    expect((due.json as any[]).map((r: any) => `${r.tree}/${r.name}`)).toEqual(["Alpha-due/alpha_due_eval", "w1-tree/due_eval"]);

    // Strictly read-only on an unbound home: zero pg-binding.json created
    const unboundHome = join(dir, "pg-due-unbound-home");
    const unboundR = spawnSync(process.execPath, [BIN, "node", "cond", "--due", "--days", "7", "--json"], {
      cwd: ROOT, encoding: "utf8", timeout: 30000,
      env: { ...cleanEnv(), YGL_HOME: unboundHome, YGL_DB_URL: target, YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" },
    });
    expect(unboundR.status, (unboundR.stdout || "") + (unboundR.stderr || "")).toBe(0);
    expect(existsSync(join(unboundHome, "pg-binding.json"))).toBe(false);
  });

  it("offline eval on PG matches SQLite and leaves the PG workspace untouched", async () => {
    for (const side of ["pg", "sqlite"] as const) {
      for (const args of [
        ["tree", "new", "eval-parity"],
        ["node", "add", "judge", "--tree", "eval-parity"],
        ["node", "cond", "add", "judge", "--tree", "eval-parity", "--name", "review", "--op", "eval", "--value", "Is the review complete by 2000-01-01?"],
        ["config", "set", "eval.offline", "true"],
      ]) {
        const result = cli(side, [...args, "--json"]);
        expect(result.rc, result.text).toBe(0);
      }
    }
    const { Client } = require("pg");
    const c = new Client({ connectionString: target });
    await c.connect();
    const unboundHome = join(dir, "pg-eval-unbound-home");
    const state = async () => (await c.query(`
      SELECT (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM events e) AS events,
             (SELECT jsonb_agg(to_jsonb(m) ORDER BY key) FROM meta m) AS meta,
             (SELECT jsonb_agg(to_jsonb(s) ORDER BY tree_id, node_id, context) FROM node_state s) AS states
    `)).rows[0];
    try {
      const before = await state();
      const pairs = [
        ["node", "can", "judge", "--tree", "eval-parity", "--eval"],
        ["node", "ready", "--tree", "eval-parity", "--eval"],
        ["node", "cond", "--due", "--days", "7", "--eval"],
      ];
      for (const args of pairs) {
        const pg = cli("pg", [...args, "--json"], { YGL_HOME: unboundHome, YGL_EVAL_OFFLINE: "" });
        const sq = cli("sqlite", [...args, "--json"], { YGL_EVAL_OFFLINE: "" });
        expect(pg.rc, pg.text).toBe(0);
        expect(sq.rc, sq.text).toBe(0);
        const result = normalise(JSON.parse(pg.out));
        expect(result).toEqual(normalise(JSON.parse(sq.out)));
        if (args[1] === "can") expect(result.evaluated).toMatchObject([{ outcome: "pending" }]);
        if (args[1] === "ready") expect(result.eval_pending).toMatchObject([{ key: "judge", results: [{ outcome: "pending" }] }]);
        if (args[1] === "cond") expect(result).toEqual(expect.arrayContaining([expect.objectContaining({ tree: "eval-parity", name: "review", outcome: "pending" })]));
      }
      expect(await state()).toEqual(before);
      expect(existsSync(unboundHome)).toBe(false);
    } finally { await c.end(); }
    expect(cli("pg", ["tree", "use", "w1-tree", "--global", "--json"]).rc).toBe(2);
  }, 60000);

  it("W4: node search matches SQLite on PG for Chinese, English and compound tokens, scopes to the tree and stays read-only", () => {
    // Distinct names per node so that equal-hit ties are broken by relevance, not by insertion order.
    expect(both(["tree", "new", "w4-tree"]).rc).toBe(0);
    both(["tree", "use", "w4-tree"]);
    for (const n of [
      ["w4_zh", "账单核对"], ["w4_en", "invoice review"], ["w4_mix", "账单 invoice 对照"],
      ["w4_zh2", "账单摘要"], ["w4_en2", "invoice export"], ["w4_other", "独立计划"],
    ] as const) expect(both(["node", "add", n[0], "--name", n[1]]).rc, n[0]).toBe(0);
    // A same-text node in another tree must never leak into the results.
    expect(both(["tree", "new", "w4-other-tree"]).rc).toBe(0);
    both(["tree", "use", "w4-other-tree"]);
    expect(both(["node", "add", "outside", "--name", "账单 invoice"]).rc).toBe(0);
    both(["tree", "use", "w4-tree"]);
    // Parity contract (pg-compat-drift #11): hit set, per-row matched/title_matched and the
    // (matched DESC, title_matched DESC) tier order are identical. Rows tied on both counters may
    // come out in a different order because SQLite ranks ties by bm25 and PG by ts_rank_cd.
    const rankTiers = (rows: any[]) => rows.map((r) => [r.matched, r.title_matched]);
    const byKey = (rows: any[]) => [...rows].sort((a, b) => a.key.localeCompare(b.key));
    for (const q of ["账单", "invoice", "账单 invoice"]) {
      const args = ["node", "search", q, "--limit", "5", "--json"];
      const p = cli("pg", args);
      const s = cli("sqlite", args);
      expect(p.rc, q + ": " + p.text).toBe(0);
      expect(s.rc, q + ": " + s.text).toBe(0);
      const pg = JSON.parse(p.out) as any[];
      const sq = JSON.parse(s.out) as any[];
      expect(pg.length, q).toBeGreaterThan(0);
      expect(pg.length, q).toBe(sq.length);
      expect(pg.every((row) => row.key !== "outside"), q).toBe(true); // scoped to the tree
      for (const row of [...pg, ...sq]) expect(Object.keys(row).sort(), q).toEqual(["key", "matched", "name", "tier", "title_matched"]);
      expect(byKey(pg), q).toEqual(byKey(sq)); // same rows, same projection values
      expect(rankTiers(pg), q).toEqual(rankTiers(sq)); // same tier order, ties may permute
    }
    // Zero-result reads: a CJK token that is absent from the fixture returns [] on both backends.
    // (A pure-ASCII query yields no ngram tokens at all; both backends are recorded for parity too.)
    for (const q of ["未收录词", "zzzz-no-such-token"]) {
      const p0 = cli("pg", ["node", "search", q, "--json"]);
      const s0 = cli("sqlite", ["node", "search", q, "--json"]);
      expect({ rc: p0.rc, out: p0.out.trim() }, "pg " + q + ": " + p0.text).toEqual({ rc: s0.rc, out: s0.out.trim() });
      expect(s0.rc, q + ": " + s0.text).toBe(0);
      expect(JSON.parse(s0.out), q).toEqual([]);
    }
    const unboundHome = join(dir, "pg-search-unbound-home");
    const unbound = spawnSync(process.execPath, [BIN, "node", "search", "invoice", "--json"], {
      cwd: ROOT, encoding: "utf8", timeout: 30000,
      env: { ...cleanEnv(), YGL_HOME: unboundHome, YGL_DB_URL: target, YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" },
    });
    expect(unbound.status, (unbound.stdout || "") + (unbound.stderr || "")).toBe(0);
    expect(existsSync(join(unboundHome, "pg-binding.json"))).toBe(false);
    both(["tree", "use", "w1-tree"]);
  }, 180000);

  it("concurrent links into one tree serialise on the tree lock: no errors, closure stays valid", async () => {
    for (const k of ["p0", "p1", "p2", "p3", "p4", "p5"]) expect(cli("pg", ["node", "add", k, "--json"]).rc).toBe(0);
    const run = (a: string, b: string) => new Promise<number | null>((ok) => {
      const p = spawn(process.execPath, [BIN, "node", "link", a, b, "--json"], { cwd: ROOT, env: { ...cleanEnv(), YGL_HOME: pgHome, YGL_DB_URL: target, YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" } });
      p.on("close", ok);
    });
    const rcs = await Promise.all([run("p0", "p1"), run("p1", "p2"), run("p2", "p3"), run("p3", "p4"), run("p4", "p5")]);
    expect(rcs).toEqual([0, 0, 0, 0, 0]);
    const v = cli("pg", ["node", "validate", "--json"]);
    expect(v.rc, v.text).toBe(0);
    expect(JSON.parse(v.out)).toEqual({ issues: [] });
    const { Client } = require("pg");
    const c = new Client({ connectionString: target }); await c.connect();
    try {
      const n = await c.query("SELECT count(*)::int AS n FROM node_closure cl JOIN nodes a ON a.id=cl.ancestor WHERE a.key='p0' AND cl.depth>0");
      expect(n.rows[0].n).toBe(5); // p0 reaches p1..p5 once the chain is complete
    } finally { await c.end(); }
  }, 180000);

  it("concurrent node add of one key yields exactly one row", async () => {
    const run = () => new Promise<number | null>((ok) => {
      const p = spawn(process.execPath, [BIN, "node", "add", "racer", "--json"], { cwd: ROOT, env: { ...cleanEnv(), YGL_HOME: pgHome, YGL_DB_URL: target, YGL_SESSION: "b8-tree", YGL_NO_UPDATE_CHECK: "1" } });
      p.on("close", ok);
    });
    const rcs = await Promise.all([run(), run(), run(), run(), run()]);
    expect(rcs).toEqual([0, 0, 0, 0, 0]);
    const { Client } = require("pg");
    const c = new Client({ connectionString: target }); await c.connect();
    try {
      const n = await c.query("SELECT count(*)::int AS n FROM nodes WHERE key='racer'");
      expect(n.rows[0].n).toBe(1);
    } finally { await c.end(); }
  }, 120000);
});
