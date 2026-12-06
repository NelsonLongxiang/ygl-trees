/** #176 W1-T1 offline: the techtree PG dialect seam and the PG boot gate for tree/node (no PG needed). */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { importTree, isDomainError, pgPlaceholders, withoutSearchCols } from "../src/writes";

describe("#176 W1-T1 pgPlaceholders", () => {
  it.each([
    ["SELECT * FROM nodes WHERE tree_id=? AND key=?", "SELECT * FROM nodes WHERE tree_id=$1 AND key=$2"],
    ["INSERT INTO t(a,b) VALUES(?,?) ON CONFLICT DO NOTHING", "INSERT INTO t(a,b) VALUES($1,$2) ON CONFLICT DO NOTHING"],
    ["SELECT '?' AS q, ? AS v", "SELECT '?' AS q, $1 AS v"],
    ["SELECT 'it''s ?' AS q WHERE a=?", "SELECT 'it''s ?' AS q WHERE a=$1"],
    ['SELECT "odd?col" FROM t WHERE a=?', 'SELECT "odd?col" FROM t WHERE a=$1'],
    ["SELECT 1 -- why?\nFROM t WHERE a=?", "SELECT 1 -- why?\nFROM t WHERE a=$1"],
    ["SELECT 1", "SELECT 1"],
  ])("%j", (input, expected) => {
    expect(pgPlaceholders(input)).toBe(expected);
  });
});

describe("#176 W1-T2 isDomainError (what PG may show verbatim)", () => {
  it("passes the service's own refusals and masks driver, ORM and socket errors", () => {
    expect(isDomainError(new Error("cycle rejected: a already reaches c"))).toBe(true);
    expect(isDomainError(new Error("parent not found: x"))).toBe(true);
    const sock = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    expect(isDomainError(sock)).toBe(false);
    class QueryFailedError extends Error {}
    expect(isDomainError(new QueryFailedError("duplicate key value violates unique constraint"))).toBe(false);
    expect(isDomainError(Object.assign(new Error("x"), { code: "23505" }))).toBe(false);
    expect(isDomainError("boom")).toBe(false);
  });
});

describe("#176 W1-T1 withoutSearchCols", () => {
  it("drops the PG-only search columns and keeps everything else", () => {
    expect(withoutSearchCols({ id: "n1", key: "a", tier: 1, ngram: "a a", ngram_tsv: "'a'" })).toEqual({ id: "n1", key: "a", tier: 1 });
    expect(withoutSearchCols(undefined)).toBeUndefined();
  });
});

const BIN = resolve(__dirname, "../../../../dist/bundle/bin.cjs");
describe.skipIf(!existsSync(BIN))("#176 W1-T1 PG boot gate for techtree (unreachable PG)", () => {
  const PG = "postgres://127.0.0.1:1/ygl";
  const run = (args: string[]) => {
    const home = mkdtempSync(join(tmpdir(), "tt-pg-gate-"));
    try {
      const r = spawnSync(process.execPath, [BIN, ...args, "--json"], { encoding: "utf8", timeout: 30000, env: { ...process.env, YGL_HOME: home, YGL_DB_URL: PG, YGL_SESSION: "tt-gate", YGL_NO_UPDATE_CHECK: "1" } });
      return { rc: r.status, out: r.stdout || "", text: (r.stdout || "") + (r.stderr || "") };
    } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  };
  it.each([["tree", "list"], ["tree", "new", "x"], ["node", "add", "k"], ["node", "list"], ["node", "show", "k"], ["node", "link", "a", "b"], ["node", "unlink", "a", "b"], ["node", "rm", "a"], ["node", "move", "a", "--to", "t"], ["node", "index"], ["node", "validate"], ["node", "cond", "a"], ["node", "cond", "add", "a", "--name", "n"], ["node", "unlock", "a"], ["node", "lock", "a"], ["node", "can", "a"], ["node", "ready"], ["node", "ready", "--all"], ["node", "path", "a"], ["node", "parents", "a"], ["node", "children", "a"], ["node", "ancestors", "a"], ["node", "descendants", "a"], ["node", "export"], ["node", "import", "--file", "x.json"]])(
    "opened face %s %s reaches PG (rc 1 masked failure, not the rc 2 refusal)", (...args) => {
      const r = run(args);
      expect(r.rc, r.text).toBe(1);
      expect(JSON.parse(r.out).error).not.toMatch(/needs the SQLite workspace face/);
      expect(r.text).not.toMatch(/127\.0\.0\.1:1/);
    }, 60_000);
  it.each([["node", "search", "q"]])(
    "face outside T1 %s %s is refused with rc 2", (...args) => {
      const r = run(args);
      expect(r.rc).toBe(2);
      expect(JSON.parse(r.out).error).toMatch(/node add\/list\/show\/link\/unlink\/rm\/move\/index\/validate\/cond\/unlock\/lock\/can\/ready\/path/);
    }, 60_000);
  it.each([["node", "can", "a", "--eval"], ["node", "ready", "--eval"], ["node", "cond", "--due"]])(
    "%s %s %s: decision-model and cross-tree sweeps stay rc2 on PG before any connection", (...args) => {
      const r = run(args);
      expect(r.rc, r.text).toBe(2);
      expect(JSON.parse(r.out).error).toMatch(/PG mode: node (--eval|cond --due)/);
    }, 60_000);

  it("tree use --global is a usage error on PG before any connection", () => {
    expect(run(["tree", "use", "x", "--global"]).rc).toBe(2);
  }, 60_000);
});


describe("#176 W1-T4b importTree PG branch (fake manager, no database)", () => {
  /** Records every statement and answers the few SELECTs the service issues. */
  function fakePg(spec: any) {
    const seen: { sql: string; params: any[] }[] = [];
    const mgr: any = {
      connection: { options: { type: "postgres" } },
      query: async (sql: string, params: any[] = []) => {
        seen.push({ sql: sql.trim(), params });
        if (/^SELECT \* FROM trees WHERE name=\? OR id=\?/.test(sql.trim())) return [];
        if (/^SELECT id FROM nodes WHERE tree_id=\? AND key=\?/.test(sql.trim())) return [];
        if (/^SELECT id FROM trees WHERE name=\?/.test(sql.trim())) return [];
        if (/^INSERT INTO trees\(.*ON CONFLICT DO NOTHING RETURNING id/.test(sql.trim())) return [{ id: params[0] }];
        if (/^SELECT \* FROM trees WHERE id=\?/.test(sql.trim())) return [{ id: params[0], name: spec.tree.name }];
        if (/^SELECT id FROM nodes WHERE tree_id=\?$/.test(sql.trim())) return [];
        if (/^SELECT parent_id, child_id FROM node_edges/.test(sql.trim())) return [];
        return [];
      },
    };
    const ds: any = { query: async () => [], transaction: async (fn: any) => fn(mgr) };
    return { ds, seen };
  }

  it("writes nodes.ngram and never the SQLite-only nodes_fts shadow", async () => {
    const spec = {
      tree: { name: "t" },
      nodes: [{ key: "root" }, { key: "a", name: "Alpha", tags: "x" }],
      edges: [],
      conditions: [],
    };
    const { ds, seen } = fakePg(spec);
    const out = await importTree(ds, spec, { projectId: "p1" });
    const sql = seen.map((s) => s.sql).join("\n");
    expect(sql).not.toMatch(/nodes_fts/);
    const nodeInserts = seen.filter((s) => /^INSERT INTO nodes\(/.test(s.sql));
    expect(nodeInserts.length).toBe(2);
    for (const ins of nodeInserts) {
      expect(ins.sql).toMatch(/ngram\)\s*VALUES/);
      // runTx rewrote the placeholders before this manager saw them: count $n, not ?.
      expect(ins.params.length).toBe(Math.max(...ins.sql.split(/\$(\d+)/).filter((_, i) => i % 2 === 1).map(Number)));
    }
    // Ownership rides on the tree row, same rule as `tree new`.
    const treeIns = seen.find((s) => /^INSERT INTO trees\(/.test(s.sql))!;
    expect(treeIns.params[1]).toBe("p1");
    expect(treeIns.sql).toMatch(/ON CONFLICT DO NOTHING RETURNING id/);
    expect(out.nodes).toBe(2);
  });

  it("keeps the SQLite shape: nodes_fts is written when the manager is not PG", async () => {
    const seen: string[] = [];
    const mgr: any = {
      connection: { options: { type: "sqlite" } },
      query: async (sql: string) => {
        seen.push(sql.trim());
        if (/^SELECT id FROM nodes WHERE tree_id=\? AND key=\?/.test(sql.trim())) return [];
        if (/^SELECT \* FROM trees WHERE id=\?/.test(sql.trim())) return [{ id: "t1", name: "t" }];
        return [];
      },
    };
    const ds: any = { query: async () => [], transaction: async (fn: any) => fn(mgr) };
    await importTree(ds, { tree: { name: "t" }, nodes: [{ key: "a" }], edges: [], conditions: [] });
    expect(seen.join("\n")).toMatch(/INSERT INTO nodes_fts/);
  });
});
