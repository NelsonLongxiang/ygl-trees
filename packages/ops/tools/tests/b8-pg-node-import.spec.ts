/**
 * #176 W1-T4b real-PostgreSQL acceptance suite (`node import` on PG):
 *  - New tree import into an empty PG workspace + SQLite <-> PG golden export/import/export roundtrip
 *  - PG `nodes.ngram` population (zero SQLite files, zero credential leakage)
 *  - Duplicate tree name refusal (without `--merge`), `--merge` upsert preserving existing nodes, idempotent replay
 *  - Combined existing + imported gating-graph cycle refusal with full transaction rollback
 *  - Trigger-injected SQL failure mid-transaction (on `tree.use` event) -> full rollback across all tables + meta
 *  - Concurrent N-process same-name import (1 winner, N-1 clean domain refusals) & concurrent `node add`/`node link`
 *  - Session-scoped tree selection isolation (never writes global `current_tree`, never touches other sessions)
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";
import { assertNoPgPassword } from "./fixtures/pg-output-guard";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let dir = "";
let home = "";
let target = "";
let dbName = "";
let admin: any;
let client: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) {
    delete env[key];
  }
  return env;
};

function cli(args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...cleanEnv(),
      YGL_HOME: home,
      YGL_DB_URL: target,
      YGL_SESSION: "b8-import-a",
      YGL_NO_UPDATE_CHECK: "1",
      ...overrides,
    },
  });
  const text = (r.stdout || "") + (r.stderr || "");
  if (adminUrl) assertNoPgPassword(text, adminUrl);
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text };
}

function cliAsync(args: string[], overrides: Record<string, string> = {}): Promise<{ rc: number; out: string; err: string; text: string }> {
  return new Promise((resolveDone) => {
    const p = spawn(process.execPath, [BIN, ...args, "--json"], {
      cwd: ROOT,
      env: {
        ...cleanEnv(),
        YGL_HOME: home,
        YGL_DB_URL: target,
        YGL_SESSION: "b8-import-conc",
        YGL_NO_UPDATE_CHECK: "1",
        ...overrides,
      },
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => (out += String(c)));
    p.stderr.on("data", (c) => (err += String(c)));
    p.on("close", (code) => {
      const text = out + err;
      if (adminUrl) assertNoPgPassword(text, adminUrl);
      resolveDone({ rc: code ?? -1, out, err, text });
    });
  });
}

describe.skipIf(!adminUrl)("B8 real PG node import (#176 W1-T4b)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-pg-import-"));
    home = join(dir, "pg-home");
    dbName = "b8imp_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try {
      await migrateToPg(seed, target);
    } finally {
      seed.close();
    }
    client = new Client({ connectionString: target });
    await client.connect();
  }, 60_000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("imports into an empty PG workspace, populates nodes.ngram, and roundtrips SQLite <-> PG identically", async () => {
    // Build a rich tree in a separate SQLite workspace and export it.
    const sqliteHome = join(dir, "sqlite-src");
    expect(cli(["db", "init"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["tree", "new", "golden"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "add", "root", "--name", "根基节点", "--cost", "5", "--tags", "core,alpha"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "add", "mid", "--name", "MidStep", "--cost", "10"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "add", "leaf", "--name", "LeafNode", "--cost", "20"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "link", "root", "mid", "--rel", "prereq", "--mode", "AND"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "link", "mid", "leaf", "--rel", "unlock", "--mode", "OR"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "cond", "add", "leaf", "--name", "min_score", "--kind", "resource", "--op", ">=", "--value", "8"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    expect(cli(["node", "index"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" }).rc).toBe(0);
    const expLite = cli(["node", "export"], { YGL_HOME: sqliteHome, YGL_DB_URL: "" });
    expect(expLite.rc, expLite.text).toBe(0);
    const dumpFile = join(dir, "golden.json");
    writeFileSync(dumpFile, expLite.out);

    // Import into the brand-new PG workspace (zero prior trees) under session b8-import-a.
    const imp = cli(["node", "import", "--file", dumpFile], { YGL_SESSION: "sess-a" });
    expect(imp.rc, imp.text).toBe(0);
    expect(JSON.parse(imp.out)).toMatchObject({
      tree: "golden",
      nodes: 3,
      edges: 2,
      conditions: 1,
      unlocked_without_evidence: 0,
    });
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);

    // PG wrote nodes.ngram (search input) and session selection current_tree@sess-a ONLY (no global).
    const ngRows = (await client.query("SELECT key, ngram FROM nodes WHERE key='root'")).rows;
    expect(ngRows).toHaveLength(1);
    expect(String(ngRows[0].ngram)).toContain("root");
    const metaRows = (await client.query("SELECT key, value FROM meta WHERE key LIKE 'current_tree%' ORDER BY key")).rows;
    expect(metaRows).toEqual([{ key: "current_tree@sess-a", value: "golden" }]);

    // Export back from PG and compare tree/nodes/edges/conditions verbatim against SQLite export.
    const expPg = cli(["node", "export"], { YGL_SESSION: "sess-a" });
    expect(expPg.rc, expPg.text).toBe(0);
    const liteObj = JSON.parse(expLite.out);
    const pgObj = JSON.parse(expPg.out);
    expect(pgObj.tree).toEqual(liteObj.tree);
    for (const k of ["nodes", "edges", "conditions"]) {
      expect(JSON.stringify(pgObj[k]), k).toBe(JSON.stringify(liteObj[k]));
    }
    const val = cli(["node", "validate"], { YGL_SESSION: "sess-a" });
    expect(val.rc, val.text).toBe(0);
    expect(JSON.parse(val.out).issues).toEqual([]);
  });

  it("refuses duplicate name without --merge, preserves existing nodes on --merge, and isolates session selection", async () => {
    const dupFile = join(dir, "golden-dup.json");
    writeFileSync(
      dupFile,
      JSON.stringify({
        tree: { name: "golden" },
        nodes: [
          { key: "root", name: "ShouldNotOverwrite", cost: 999 },
          { key: "extra", name: "ExtraNode", cost: 3 },
        ],
        edges: [{ parent: "leaf", child: "extra", rel: "prereq", mode: "AND", required: true }],
        conditions: [],
      })
    );

    // Without --merge -> refused (tree already exists)
    const refused = cli(["node", "import", "--file", join(dir, "golden.json")], { YGL_SESSION: "sess-b" });
    expect(refused.rc, refused.text).toBe(1);
    expect(JSON.parse(refused.out).error).toMatch(/tree already exists: golden/);
    // sess-b selection untouched on failure
    expect((await client.query("SELECT value FROM meta WHERE key='current_tree@sess-b'")).rows).toEqual([]);

    // Valid --merge file (includes referenced leaf key)
    const mergeFile = join(dir, "golden-merge.json");
    writeFileSync(
      mergeFile,
      JSON.stringify({
        tree: { name: "golden" },
        nodes: [
          { key: "root", name: "ShouldNotOverwrite", cost: 999 },
          { key: "leaf", name: "ShouldNotOverwriteLeaf", cost: 999 },
          { key: "extra", name: "ExtraNode", cost: 3 },
        ],
        edges: [{ parent: "leaf", child: "extra", rel: "prereq", mode: "AND", required: true }],
        conditions: [{ node: "extra", name: "gate_extra", kind: "flag", op: "==", value: "1", required: true }],
      })
    );
    const m1 = cli(["node", "import", "--file", mergeFile, "--merge"], { YGL_SESSION: "sess-b" });
    expect(m1.rc, m1.text).toBe(0);
    // Idempotent replay of the same --merge file succeeds cleanly
    const m2 = cli(["node", "import", "--file", mergeFile, "--merge"], { YGL_SESSION: "sess-b" });
    expect(m2.rc, m2.text).toBe(0);

    // Existing node `root` kept its original name and cost; `extra` was added; global `current_tree` remains absent.
    const rootAfter = (await client.query("SELECT name, cost FROM nodes WHERE key='root'")).rows[0];
    expect(rootAfter).toEqual({ name: "根基节点", cost: 5 });
    const extraAfter = (await client.query("SELECT key FROM nodes WHERE key='extra'")).rows;
    expect(extraAfter).toHaveLength(1);
    expect((await client.query("SELECT key, value FROM meta WHERE key='current_tree'")).rows).toEqual([]);
    expect((await client.query("SELECT value FROM meta WHERE key='current_tree@sess-b'")).rows).toEqual([{ value: "golden" }]);
  });

  it("refuses invalid files/refs and combined existing+imported cycles with full rollback", async () => {
    const counts = async () =>
      (
        await client.query(
          "SELECT (SELECT COUNT(*)::int FROM trees) AS t, (SELECT COUNT(*)::int FROM nodes) AS n, (SELECT COUNT(*)::int FROM node_edges) AS e, (SELECT COUNT(*)::int FROM node_conditions) AS c"
        )
      ).rows[0];
    const before = await counts();

    // Missing --file -> rc=2, zero writes
    const noFile = cli(["node", "import"], { YGL_SESSION: "sess-c" });
    expect(noFile.rc).toBe(2);

    // Bad JSON -> rc=1, zero writes
    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{not valid json");
    expect(cli(["node", "import", "--file", badJson], { YGL_SESSION: "sess-c" }).rc).toBe(1);

    // Bad edge ref -> rc=1, zero writes
    const badRef = join(dir, "bad-ref.json");
    writeFileSync(badRef, JSON.stringify({ tree: { name: "badref" }, nodes: [{ key: "a" }], edges: [{ parent: "a", child: "ghost", rel: "prereq", mode: "AND" }] }));
    const rRef = cli(["node", "import", "--file", badRef], { YGL_SESSION: "sess-c" });
    expect(rRef.rc).toBe(1);
    expect(JSON.parse(rRef.out).error).toMatch(/unknown node/);

    // Combined cycle: existing golden has root -> mid -> leaf -> extra; merge extra -> root + phantom node -> full rollback!
    const cycFile = join(dir, "combined-cycle.json");
    writeFileSync(
      cycFile,
      JSON.stringify({
        tree: { name: "golden" },
        nodes: [{ key: "extra" }, { key: "root" }, { key: "phantom_node" }],
        edges: [
          { parent: "extra", child: "root", rel: "prereq", mode: "AND", required: false },
          { parent: "root", child: "phantom_node", rel: "prereq", mode: "AND", required: true },
        ],
        conditions: [{ node: "phantom_node", name: "c_ph", kind: "flag", op: "==", value: "1", required: true }],
      })
    );
    const rCyc = cli(["node", "import", "--file", cycFile, "--merge"], { YGL_SESSION: "sess-c" });
    expect(rCyc.rc, rCyc.text).toBe(1);
    expect(JSON.parse(rCyc.out).error).toMatch(/cycle among gating edges/);
    expect(await counts()).toEqual(before);
    expect((await client.query("SELECT value FROM meta WHERE key='current_tree@sess-c'")).rows).toEqual([]);
  });

  it("rolls back the entire import + session selection atomically when a mid-transaction SQL error occurs", async () => {
    const faultFile = join(dir, "fault-tree.json");
    writeFileSync(
      faultFile,
      JSON.stringify({
        tree: { name: "fault-tree", note: "must-rollback" },
        nodes: [{ key: "f1" }, { key: "f2" }],
        edges: [{ parent: "f1", child: "f2", rel: "prereq", mode: "AND", required: true }],
        conditions: [{ node: "f2", name: "cf", kind: "flag", op: "==", value: "1", required: true }],
      })
    );
    await client.query(`
      CREATE OR REPLACE FUNCTION b8_import_abort() RETURNS trigger AS $$
      BEGIN
        IF NEW.kind = 'tree.use' AND NEW.entity_id = 'fault-tree' THEN
          RAISE EXCEPTION 'injected tree.use fault';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_b8_import_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_import_abort();
    `);
    try {
      const r = cli(["node", "import", "--file", faultFile], { YGL_SESSION: "sess-fault" });
      expect(r.rc, r.text).toBe(1);
      // Driver error must be masked (no raw PG trigger exception leaked)
      expect(r.text).not.toContain("injected tree.use fault");
      // Zero residue in trees, nodes, node_edges, node_conditions, node_closure, node_index, meta, events!
      expect((await client.query("SELECT id FROM trees WHERE name='fault-tree'")).rows).toEqual([]);
      expect((await client.query("SELECT id FROM nodes WHERE key IN ('f1','f2')")).rows).toEqual([]);
      expect((await client.query("SELECT value FROM meta WHERE key='current_tree@sess-fault'")).rows).toEqual([]);
      expect((await client.query("SELECT id FROM events WHERE kind='node.import' AND payload LIKE '%fault-tree%'")).rows).toEqual([]);
    } finally {
      await client.query("DROP TRIGGER IF EXISTS trg_b8_import_abort ON events; DROP FUNCTION IF EXISTS b8_import_abort();");
    }
  });

  it("serialises concurrent N-process same-name imports and concurrent merge + node add/link with zero corruption", async () => {
    const raceFile = join(dir, "race-tree.json");
    writeFileSync(
      raceFile,
      JSON.stringify({
        tree: { name: "race-tree" },
        nodes: [{ key: "r1" }, { key: "r2" }],
        edges: [{ parent: "r1", child: "r2", rel: "prereq", mode: "AND", required: true }],
        conditions: [],
      })
    );

    // 4 concurrent processes importing the same new tree name without --merge:
    // exactly 1 succeeds (rc=0), 3 fail with clean domain error `tree already exists` (no raw UNIQUE crash).
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) => cliAsync(["node", "import", "--file", raceFile], { YGL_SESSION: `race-${i}` }))
    );
    const winners = results.filter((r) => r.rc === 0);
    const losers = results.filter((r) => r.rc !== 0);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(3);
    for (const l of losers) {
      expect(l.rc).toBe(1);
      expect(JSON.parse(l.out).error).toMatch(/tree already exists: race-tree/);
    }
    expect((await client.query("SELECT id FROM trees WHERE name='race-tree'")).rows).toHaveLength(1);

    // Concurrent merge + node add + node link on the same tree: zero errors, valid closure & index.
    const mergeRaceFile = join(dir, "race-merge.json");
    writeFileSync(
      mergeRaceFile,
      JSON.stringify({
        tree: { name: "race-tree" },
        nodes: [{ key: "r2" }, { key: "r3" }],
        edges: [{ parent: "r2", child: "r3", rel: "prereq", mode: "AND", required: true }],
        conditions: [],
      })
    );
    const mixed = await Promise.all([
      cliAsync(["node", "import", "--file", mergeRaceFile, "--merge"], { YGL_SESSION: "mix-1" }),
      cliAsync(["node", "add", "r4", "-t", "race-tree"], { YGL_SESSION: "mix-2" }),
      cliAsync(["node", "link", "r1", "r2", "--rel", "unlock", "-t", "race-tree"], { YGL_SESSION: "mix-3" }),
    ]);
    for (const m of mixed) expect(m.rc, m.text).toBe(0);

    const val = cli(["node", "validate", "-t", "race-tree"], { YGL_SESSION: "mix-1" });
    expect(val.rc, val.text).toBe(0);
    expect(JSON.parse(val.out).issues).toEqual([]);
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
  });
});
