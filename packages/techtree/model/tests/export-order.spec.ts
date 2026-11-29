/**
 * #176 W1-T4a offline: `node export` arrays follow one contract order — on the source workspace, on a
 * materialized copy, and across an export → import → export round trip. Seeded through the real CLI with
 * the ties that used to make the order depend on the backend scan: several conditions on one node
 * (their created is always the empty string) and a tree written in one transaction (node import).
 * The PG snapshot copy is driven through PgAsyncDb with an injected client, so the transaction
 * protocol is checked without a server; the real-PG leg is b8-pg-node-export.spec.ts (G7).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb, SqliteAsyncDb } from "../../../core/database/src/asyncdb";
import { TreeStore } from "../src/reads";
import { materializeTree, materializeTreeDefinition } from "../src/async-store";

const BIN = resolve(__dirname, "../../../../dist/bundle/bin.cjs");
const CHILDREN = ["a", "b", "c", "d", "e", "f", "g", "h"];
const COND_NAMES = ["alpha", "bravo", "charlie", "level", "promo", "runs"]; // contract order = by name
const EXPECTED_EDGES = ["root>a:prereq", "root>a:unlock", ...CHILDREN.slice(1).map((c) => `root>${c}:prereq`)].join(" ");
const EXPECTED_CONDS = COND_NAMES.map((n) => `a:${n}`).join(" ");
const edgeKey = (x: any): string => x.edges.map((e: any) => `${e.parent}>${e.child}:${e.rel}`).join(" ");
const condKey = (x: any): string => x.conditions.map((c: any) => `${c.node}:${c.name}`).join(" ");
const exportOf = (handle: DB, id: string): any => JSON.parse(JSON.stringify(new TreeStore(handle).exportTree(id)));

describe.skipIf(!existsSync(BIN))("#176 W1-T4a node export arrays follow the contract order", () => {
  let home = "", db: DB, treeId = "", bulkId = "";
  const mems: DB[] = [];
  const y = (...args: string[]) => {
    const r = spawnSync(process.execPath, [BIN, ...args, "--json"], { encoding: "utf8", timeout: 30000, env: { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_SESSION: "t4a", YGL_NO_UPDATE_CHECK: "1" } });
    expect(r.status, args.join(" ") + "\n" + r.stdout + r.stderr).toBe(0);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "t4a-order-"));
    y("db", "init");
    treeId = y("tree", "new", "t").id;
    y("tree", "use", "t");
    for (const k of ["root", ...CHILDREN]) y("node", "add", k, "--cost", "2");
    for (const c of CHILDREN) y("node", "link", "root", c);
    y("node", "link", "root", "a", "--rel", "unlock");
    for (const n of ["level", "promo", "runs", "alpha", "bravo", "charlie"]) y("node", "cond", "add", "a", "--name", n, "--op", ">=", "--value", "3");
    y("node", "index");
    y("node", "export", "--out", join(home, "dump.json"));
    y("node", "import", "--file", join(home, "dump.json"), "--tree", "bulk");
    db = new DB(join(home, "ygl-trees.db"));
    bulkId = (db.get("SELECT id FROM trees WHERE name=?", ["bulk"]) as any).id;
  }, 240_000);
  afterAll(() => {
    for (const m of mems) m.close();
    db?.close();
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("every condition ties on created, and the bulk import leaves few created values", () => {
    expect((db.get("SELECT COUNT(DISTINCT created) AS n FROM node_conditions") as any).n).toBe(1);
    expect((db.get("SELECT COUNT(DISTINCT created) AS n FROM nodes WHERE tree_id=?", [bulkId]) as any).n).toBeLessThan(9);
  });
  for (const [label, id] of [["row by row", "treeId"], ["one transaction", "bulkId"]] as const) {
    it(`edges and conditions are in contract order (${label})`, () => {
      const x = exportOf(db, label === "row by row" ? treeId : bulkId);
      expect(edgeKey(x)).toBe(EXPECTED_EDGES);
      expect(condKey(x)).toBe(EXPECTED_CONDS);
      expect(Object.keys(x.edges[0])).toEqual(["parent", "child", "rel", "mode", "required", "min_level", "weight", "note"]);
      expect(Object.keys(x.conditions[0])).toEqual(["node", "name", "kind", "expr", "op", "value", "required", "effect", "weight"]);
    });
    it(`source workspace and materialized copy export the same bytes (${label})`, async () => {
      const tid = label === "row by row" ? treeId : bulkId;
      const mem = await materializeTree(new SqliteAsyncDb(db), tid);
      mems.push(mem);
      expect(JSON.stringify(exportOf(mem, tid))).toBe(JSON.stringify(exportOf(db, tid)));
    });
  }
  it("export → import → export keeps nodes, edges and conditions byte for byte", () => {
    const first = JSON.parse(readFileSync(join(home, "dump.json"), "utf8"));
    y("tree", "use", "bulk");
    y("node", "export", "--out", join(home, "dump2.json"));
    const second = JSON.parse(readFileSync(join(home, "dump2.json"), "utf8"));
    for (const k of ["nodes", "edges", "conditions"]) expect(JSON.stringify(second[k]), k).toBe(JSON.stringify(first[k]));
  });
});

/** A pg.Client double: records every statement and answers each table with rows the PG side returns in contract order. */
function fakePg(failOn = "") {
  const log: string[] = [];
  const schema = new DB(":memory:");
  const filler = (table: string): Record<string, any> =>
    Object.fromEntries((schema.all(`PRAGMA table_info(${table})`) as any[]).map((c) => [c.name, /INT/i.test(c.type) ? 0 : /REAL/i.test(c.type) ? 0 : ""]));
  schema.close();
  const rows: Record<string, Record<string, any>[]> = {
    trees: [{ ...filler("trees"), id: "t1", name: "T" }],
    nodes: [{ ...filler("nodes"), id: "n-root", tree_id: "t1", key: "root" }, { ...filler("nodes"), id: "n-a", tree_id: "t1", key: "a" }],
    node_edges: [
      { ...filler("node_edges"), id: "e-unlock", tree_id: "t1", parent_id: "n-root", child_id: "n-a", rel: "unlock", mode: "AND", required: 1, min_level: 1, weight: 1 },
      { ...filler("node_edges"), id: "e-prereq", tree_id: "t1", parent_id: "n-root", child_id: "n-a", rel: "prereq", mode: "AND", required: 1, min_level: 1, weight: 1 },
    ],
    node_conditions: [
      { ...filler("node_conditions"), id: "c-bravo", node_id: "n-a", name: "bravo", kind: "flag", expr: "bravo", op: ">=", value: "3", required: 1, effect: "gate", weight: 1 },
      { ...filler("node_conditions"), id: "c-alpha", node_id: "n-a", name: "alpha", kind: "flag", expr: "alpha", op: ">=", value: "3", required: 1, effect: "gate", weight: 1 },
    ],
    node_index: [{ ...filler("node_index"), tree_id: "t1", topo_order: '["n-root","n-a"]', tiers: "{}", in_degree: "{}", dirty: 0 }],
  };
  const client = {
    async connect() {},
    async end() {},
    async query(sql: string) {
      log.push(sql);
      if (failOn && sql.includes(failOn)) throw new Error("boom");
      const table = /FROM (trees|nodes|node_edges|node_conditions|node_index)\b/.exec(sql);
      return { rows: table ? rows[table[1]] : [] };
    },
  };
  return { log, client };
}

const URL = "postgres://user:secret@127.0.0.1:1/x";
describe("#176 W1-T4a PG export snapshot copy (injected client)", () => {
  it("reads the five tables inside one REPEATABLE READ READ ONLY transaction and the export comes out in contract order", async () => {
    const fake = fakePg();
    const adb = new PgAsyncDb(URL, () => fake.client);
    const mem = await materializeTreeDefinition(adb, "t1");
    try {
      expect(fake.log[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      expect(fake.log.at(-1)).toBe("COMMIT");
      expect(fake.log.filter((s) => /^SELECT/.test(s)).map((s) => /FROM (\w+)/.exec(s)![1])).toEqual(["trees", "nodes", "node_edges", "node_conditions", "node_index"]);
      expect(fake.log[1]).toMatch(/^SELECT .* FROM trees WHERE id=\$1$/);
      expect(fake.log.some((s) => /COLLATE "C"/.test(s))).toBe(true);
      expect(mem.all("SELECT id FROM node_edges").map((r: any) => r.id)).toEqual(["e-unlock", "e-prereq"]); // PG order is the copy rowid order
      const x = exportOf(mem, "t1");
      expect(edgeKey(x)).toBe("root>a:prereq root>a:unlock"); // the reader sorts, whatever order the rows arrived in
      expect(condKey(x)).toBe("a:alpha a:bravo");
      expect(fake.log.join("|")).not.toContain("secret");
    } finally { mem.close(); }
    await adb.close();
  });
  it("rolls back and rethrows when a statement fails", async () => {
    const fake = fakePg("FROM node_conditions");
    const adb = new PgAsyncDb(URL, () => fake.client);
    await expect(materializeTreeDefinition(adb, "t1")).rejects.toThrow(/boom/);
    expect(fake.log.at(-1)).toBe("ROLLBACK");
    expect(fake.log).not.toContain("COMMIT");
    await adb.close();
  });
  it("other queries on the client wait until the snapshot has committed", async () => {
    const fake = fakePg();
    const adb = new PgAsyncDb(URL, () => fake.client);
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const snapshot = adb.readSnapshot(async (q) => { await gate; return q.all("SELECT 1 FROM trees"); });
    const other = adb.all("SELECT 2 FROM trees");
    release();
    await Promise.all([snapshot, other]);
    expect(fake.log.indexOf("COMMIT")).toBeGreaterThan(-1);
    expect(fake.log.indexOf("SELECT 2 FROM trees")).toBeGreaterThan(fake.log.indexOf("COMMIT"));
    await adb.close();
  });
});
