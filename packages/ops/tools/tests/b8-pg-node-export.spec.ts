/** Real PG acceptance for #176 W1-T4a (`node export`). Supply an isolated admin URL: the suite creates/drops its own random database. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { exportPgTree } from "../../../techtree/model/src/async-store";
import { canForParity } from "../../../techtree/model/tests/can-parity";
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
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: target, YGL_SESSION: "b8-a", YGL_NO_UPDATE_CHECK: "1", ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

const CHILDREN = ["a", "b", "c", "d", "e", "f", "g", "h"];
/** Build the same tree through the CLI on any workspace and return its `node export` JSON. */
function buildAndExport(workspace: string, backend: Record<string, string>) {
  const run = (args: string[]) => cli(args, { YGL_HOME: workspace, ...backend });
  if (backend.YGL_DB_URL === "") {
    const init = run(["db", "init"]);
    expect(init.rc, init.text).toBe(0);
  }
  const created = run(["tree", "new", "t"]);
  expect(created.rc, created.text).toBe(0);
  expect(run(["tree", "use", "t"]).rc).toBe(0);
  for (const k of ["root", ...CHILDREN]) expect(run(["node", "add", k, "--cost", "2"]).rc).toBe(0);
  for (const c of CHILDREN) expect(run(["node", "link", "root", c]).rc).toBe(0);
  expect(run(["node", "link", "root", "a", "--rel", "unlock"]).rc).toBe(0);
  for (const n of ["level", "promo", "runs", "alpha", "bravo", "charlie"]) expect(run(["node", "cond", "add", "a", "--name", n, "--op", ">=", "--value", "3"]).rc).toBe(0);
  expect(run(["node", "index"]).rc).toBe(0);
  return run(["node", "export"]);
}

describe.skipIf(!adminUrl)("B8 real PG node export (isolated database)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-pg-export-")); home = join(dir, "home");
    dbName = "b8_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
    client = new Client({ connectionString: target }); await client.connect();
  }, 60000);
  afterAll(async () => {
    await client?.end();
    if (admin) { if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)'); await admin.end(); }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("PG export equals the SQLite export of the same tree, arrays in contract order", () => {
    const pg = buildAndExport(home, {});
    expect(pg.rc, pg.text).toBe(0);
    const lite = buildAndExport(join(dir, "sqlite-home"), { YGL_DB_URL: "" });
    expect(lite.rc, lite.text).toBe(0);
    const a = JSON.parse(pg.out), b = JSON.parse(lite.out);
    for (const k of ["nodes", "edges", "conditions"]) expect(JSON.stringify(a[k]), k).toBe(JSON.stringify(b[k]));
    expect(a.tree).toEqual(b.tree);
    expect(a.edges.map((e: any) => `${e.parent}>${e.child}:${e.rel}`)).toEqual(["root>a:prereq", "root>a:unlock", ...CHILDREN.slice(1).map((c) => `root>${c}:prereq`)]);
    expect(a.conditions.map((c: any) => c.name)).toEqual(["alpha", "bravo", "charlie", "level", "promo", "runs"]);
    expect((require("node:fs") as typeof import("node:fs")).existsSync(join(home, "ygl-trees.db"))).toBe(false); // the PG workspace never grows a SQLite file
  }, 150_000); // This fixture starts 55 CLI processes across two backends.
  it("--out writes the definition and the receipt carries the counts", () => {
    const file = join(dir, "out.json");
    const r = cli(["node", "export", "--out", file]);
    expect(r.rc, r.text).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ written: file, nodes: 9, edges: 9 });
    expect(JSON.parse(readFileSync(file, "utf8")).conditions).toHaveLength(6);
  });
  it("export writes nothing to PG", async () => {
    const counts = async () => (await client.query("SELECT (SELECT COUNT(*)::int FROM nodes) AS n, (SELECT COUNT(*)::int FROM node_edges) AS e, (SELECT COUNT(*)::int FROM node_conditions) AS c, (SELECT COUNT(*)::int FROM events) AS v")).rows[0];
    const before = await counts();
    expect(cli(["node", "export"]).rc).toBe(0);
    expect(await counts()).toEqual(before);
  });
  it("holds the old selection and tree definition when a second connection changes both", async () => {
    const { Client } = require("pg");
    const reader = new Client({ connectionString: target, statement_timeout: 10_000 });
    const selector = "current_tree@b8-export-barrier";
    const stamp = "2026-01-01T00:00:00.000Z";
    let paused = false;
    let writerCommitted = false;
    await client.query("INSERT INTO trees (id,name,created) VALUES ($1,$2,$5),($3,$4,$5)", ["export-before", "before", "export-after", "after", stamp]);
    await client.query("INSERT INTO nodes (id,tree_id,key,name,created) VALUES ($1,$2,$1,$1,$5),($3,$4,$3,$3,$5)", ["old-node", "export-before", "new-node", "export-after", stamp]);
    await client.query("INSERT INTO meta (key,value) VALUES ($1,$2)", [selector, "before"]);
    const adb = new PgAsyncDb(target, () => ({
      connect: () => reader.connect(), end: () => reader.end(),
      async query(sql: string, params: unknown[] = []) {
        const result = await reader.query(sql, params);
        if (!paused && sql === "SELECT value FROM meta WHERE key=$1" && params[0] === selector) {
          paused = true;
          // The reader has taken its snapshot, but has not resolved the tree row yet.
          await client.query("BEGIN");
          try {
            await client.query("UPDATE meta SET value=$1 WHERE key=$2", ["after", selector]);
            await client.query("DELETE FROM trees WHERE id=$1", ["export-before"]);
            await client.query("COMMIT");
            writerCommitted = true;
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        }
        return result;
      },
    }));
    const saved = { session: process.env.YGL_SESSION, tree: process.env.YGL_TREE, via: process.env.YGL_SELECTION_VIA };
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    };
    try {
      process.env.YGL_SESSION = "b8-export-barrier";
      delete process.env.YGL_TREE;
      const before = await exportPgTree(adb);
      expect(writerCommitted).toBe(true);
      expect(before.tree.name).toBe("before");
      expect(before.nodes.map((row: { key: string }) => row.key)).toEqual(["old-node"]);
      const after = await exportPgTree(adb);
      expect(after.tree.name).toBe("after");
      expect(after.nodes.map((row: { key: string }) => row.key)).toEqual(["new-node"]);
      await expect(exportPgTree(adb, "before")).rejects.toThrow("tree not found: before");
      expect((await client.query("SELECT value FROM meta WHERE key=$1", [selector])).rows).toEqual([{ value: "after" }]);
    } finally {
      restore("YGL_SESSION", saved.session);
      restore("YGL_TREE", saved.tree);
      restore("YGL_SELECTION_VIA", saved.via);
      await adb.close();
    }
  });
  it("node can --eval returns the same offline judgment on both backends", () => {
    const sqlite = { YGL_DB_URL: "", YGL_HOME: join(dir, "sqlite-home"), YGL_EVAL_OFFLINE: "1" };
    const pg = { YGL_EVAL_OFFLINE: "1" };
    for (const opts of [sqlite, pg]) {
      const r = cli(["node", "cond", "add", "a", "--tree", "t", "--name", "semantic", "--op", "eval", "--value", "Is the gate satisfied?"], opts);
      expect(r.rc, r.text).toBe(0);
    }
    const args = ["node", "can", "a", "--tree", "t", "--eval"];
    const a = cli(args, pg);
    const b = cli(args, sqlite);
    expect(a.rc, a.text).toBe(0);
    expect(b.rc, b.text).toBe(0);
    const result = JSON.parse(a.out);
    expect(result.evaluated).toMatchObject([{ name: "semantic", outcome: "pending" }]);
    expect(canForParity(result)).toEqual(canForParity(JSON.parse(b.out)));
    const pathArgs = ["node", "path", "a", "--tree", "t", "--eval"];
    const pgPath = cli(pathArgs, pg);
    const sqlitePath = cli(pathArgs, sqlite);
    expect(pgPath.rc, pgPath.text).toBe(0);
    expect(sqlitePath.rc, sqlitePath.text).toBe(0);
    expect(JSON.parse(pgPath.out)).toEqual(JSON.parse(sqlitePath.out));
  }, 60000);
});
