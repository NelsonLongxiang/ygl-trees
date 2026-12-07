/** #176 W1-T1 offline: the techtree PG dialect seam and the PG boot gate for tree/node (no PG needed). */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { importTree, isDomainError, pgPlaceholders, withoutSearchCols } from "../src/writes";
import { AsyncTreeStore } from "../src/async-store";
import { runWith } from "../src/cmds";
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { pgFailure } from "../../../core/database/src/pg-workspace";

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
  it.each([["tree", "list"], ["tree", "new", "x"], ["node", "add", "k"], ["node", "list"], ["node", "show", "k"], ["node", "link", "a", "b"], ["node", "unlink", "a", "b"], ["node", "rm", "a"], ["node", "move", "a", "--to", "t"], ["node", "index"], ["node", "validate"], ["node", "cond", "a"], ["node", "cond", "add", "a", "--name", "n"], ["node", "unlock", "a"], ["node", "lock", "a"], ["node", "can", "a"], ["node", "ready"], ["node", "ready", "--all"], ["node", "path", "a"], ["node", "parents", "a"], ["node", "children", "a"], ["node", "ancestors", "a"], ["node", "descendants", "a"], ["node", "export"], ["node", "import", "--file", "x.json"], ["node", "timeline"]])(
    "opened face %s %s reaches PG (rc 1 masked failure, not the rc 2 refusal)", (...args) => {
      const r = run(args);
      expect(r.rc, r.text).toBe(1);
      expect(JSON.parse(r.out).error).not.toMatch(/needs the SQLite workspace face/);
      expect(r.text).not.toMatch(/127\.0\.0\.1:1/);
    }, 60_000);
  it.each([["node", "search", "q"]])(
    "face outside W1-T5 %s %s is refused with rc 2", (...args) => {
      const r = run(args);
      expect(r.rc).toBe(2);
      expect(JSON.parse(r.out).error).toMatch(/node add\/list\/show\/link\/unlink\/rm\/move\/index\/validate\/cond\/unlock\/lock\/can\/ready\/path\/parents\/children\/ancestors\/descendants\/export\/import\/timeline \(no --eval, no cond --due, no search\)/);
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
// #176 W1-T4b (after #381): the import path writes the SQLite search shadow too. Master writes
// `nodes_fts` on the SQLite branch of `importTree` and on the PG branch it writes `nodes.ngram`
// instead. Neither shape had an assertion here, so a rewrite of that branch could drop either
// silently. This pins both, using a supplied manager — no PG, no lock ordering.
describe("#176 W1-T4b importTree and the search columns per dialect", () => {
  /** A manager of the given dialect that records every statement it is handed. */
  function recording(dialect: "postgres" | "sqlite", answer: (sql: string) => any[] | undefined) {
    const seen: { sql: string; params: any[] }[] = []
    const mgr: any = {
      connection: { options: { type: dialect } },
      query: async (sql: string, params: any[] = []) => {
        seen.push({ sql: sql.trim(), params })
        return answer(sql.trim()) ?? []
      },
    }
    const ds: any = { query: async () => [], transaction: async (fn: any) => fn(mgr) }
    return { ds, seen }
  }

  it("writes nodes.ngram on PG and never the SQLite-only nodes_fts shadow", async () => {
    const { ds, seen } = recording("postgres", (sql) =>
      // The tree insert is new: it must come back with an id, or the service thinks the name was taken.
      // The node insert is new too: PG asks RETURNING id and treats an empty answer as a lost race.
      /^INSERT INTO trees\(/.test(sql) ? [{ id: "t1" }]
        : /^INSERT INTO nodes\(/.test(sql) ? [{ id: "n1" }]
        : /^SELECT [*] FROM trees WHERE id=[$]1/.test(sql) ? [{ id: "t1", name: "t" }]
        : undefined)
    await importTree(ds, { tree: { name: "t" }, nodes: [{ key: "a" }], edges: [], conditions: [] })
    const sql = seen.map((s) => s.sql).join("\n")
    expect(sql).not.toMatch(/nodes_fts/)
    const nodeInserts = seen.filter((s) => /^INSERT INTO nodes\(/.test(s.sql))
    expect(nodeInserts.length).toBe(1)
    expect(nodeInserts[0].sql).toMatch(/ngram\)\s*VALUES/)
  })

  it("keeps the SQLite shape: nodes_fts is written when the manager is not PG", async () => {
    const { ds, seen } = recording("sqlite", (sql) =>
      /^SELECT [*] FROM trees WHERE id=[?]/.test(sql) ? [{ id: "t1", name: "t" }]
        : /^SELECT [*] FROM nodes WHERE tree_id=[?] AND key=[?]/.test(sql) ? []
        : undefined)
    await importTree(ds, { tree: { name: "t" }, nodes: [{ key: "a" }], edges: [], conditions: [] })
    const fts = seen.filter((s) => /^INSERT INTO nodes_fts/.test(s.sql))
    expect(fts.length).toBe(1)
    // The shadow row carries the same key the node row does, plus its ngram.
    expect(fts[0].params.length).toBe(5)
    expect(fts[0].params[1]).toBe("a")
  })
})

describe("#176 W1-T5 AsyncTreeStore.nodeTimeline (SQLite + PG dialect)", () => {
  it("SQLite: scopes events to the target tree, orders newest first with seq/id tie-break, defaults to limit 30, and returns [] for empty tree", async () => {
    const db = new DB(":memory:");
    try {
      db.run("INSERT INTO trees(id,name,note,created) VALUES(?,?,?,?)", ["t1", "alpha", "", "2026-01-01T00:00:00Z"]);
      db.run("INSERT INTO trees(id,name,note,created) VALUES(?,?,?,?)", ["t2", "beta", "", "2026-01-01T00:00:00Z"]);
      db.run("INSERT INTO trees(id,name,note,created) VALUES(?,?,?,?)", ["t3", "empty", "", "2026-01-01T00:00:00Z"]);
      db.run("INSERT INTO nodes(id,tree_id,key,name,kind,tier,cost,cost_unit,payload,tags,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)", ["n1", "t1", "a", "Node A", "tech", 1, 0, "", "{}", "", "2026-01-01T00:00:00Z"]);
      db.run("INSERT INTO nodes(id,tree_id,key,name,kind,tier,cost,cost_unit,payload,tags,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)", ["n2", "t2", "b", "Node B", "tech", 1, 0, "", "{}", "", "2026-01-01T00:00:00Z"]);
      for (let i = 1; i <= 33; i++) {
        const sec = String(i).padStart(2, "0");
        db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
          [`e${sec}`, `2026-01-01T00:00:${sec}Z`, "cli", `node.ev${sec}`, "node", "n1", JSON.stringify({ key: "a", n: i }), "info", i]);
      }
      // Two events sharing the exact same millisecond timestamp — insert higher seq FIRST so insertion order disagrees with seq DESC.
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e99", "2026-01-01T00:01:00Z", "cli", "node.tie-high", "node", "n1", JSON.stringify({ key: "a" }), "info", 102]);
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e98", "2026-01-01T00:01:00Z", "cli", "node.tie-low", "node", "n1", JSON.stringify({ key: "a" }), "info", 101]);
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e-other", "2026-01-01T00:02:00Z", "cli", "node.add", "node", "n2", JSON.stringify({ key: "b", name: "Node B" }), "info", 200]);
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e-tree", "2026-01-01T00:03:00Z", "cli", "tree.use", "tree", "t1", JSON.stringify({ name: "alpha" }), "info", 201]);

      const store = new AsyncTreeStore(db);
      const rows = await store.nodeTimeline("t1");
      expect(rows).toHaveLength(30);
      expect(rows[0].kind).toBe("node.tie-high");
      expect(rows[1].kind).toBe("node.tie-low");
      expect(rows[2].kind).toBe("node.ev33");
      expect(rows[29].kind).toBe("node.ev06");
      expect(await store.nodeTimeline("t1", 1)).toHaveLength(1);
      expect(await store.nodeTimeline("t3")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("PG dialect: issues read-only $1/$2 query ordered by ts DESC, seq DESC NULLS LAST, id DESC with default limit 30 and zero rowid/writes", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const fakeRows = [
      { ts: "2026-01-01T00:00:02Z", kind: "node.unlock", payload: JSON.stringify({ key: "a" }) },
      { ts: "2026-01-01T00:00:01Z", kind: "node.add", payload: JSON.stringify({ key: "a", name: "Node A" }) },
    ];
    const adb = new PgAsyncDb("postgres://u:p@127.0.0.1:5432/ygl", () => ({
      connect: async () => {},
      end: async () => {},
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: fakeRows };
      },
    }));
    try {
      const store = new AsyncTreeStore(null as any, adb);
      const rows = await store.nodeTimeline("t1");
      expect(rows).toEqual(fakeRows);
      expect(queries).toHaveLength(1);
      const { sql, params } = queries[0];
      expect(sql).not.toContain("?");
      expect(sql).not.toMatch(/\browid\b/i);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
      expect(sql).toContain("e.entity = 'node'");
      expect(sql).toContain("WHERE tree_id = $1");
      expect(sql).toContain("ORDER BY e.ts DESC, e.seq DESC NULLS LAST, e.id DESC LIMIT $2");
      expect(params).toEqual(["t1", 30]);
      await store.nodeTimeline("t1", 5);
      expect(queries[1].params).toEqual(["t1", 5]);
    } finally {
      await adb.close();
    }
  });

  it("cmds.ts node timeline catch masks PG query failures with pgFailure(), returns rc 1, and does not swallow as []", async () => {
    const adb = new PgAsyncDb("postgres://u:secret-pw@127.0.0.1:5432/ygl", () => ({
      connect: async () => {},
      end: async () => {},
      query: async (sql: string) => {
        if (/FROM trees\b/i.test(sql)) return { rows: [{ id: "t1", name: "alpha", note: "", created: "2026-01-01T00:00:00Z" }] };
        if (/FROM events e\b/i.test(sql)) throw new Error("connect ECONNREFUSED postgres://u:secret-pw@127.0.0.1:5432/ygl");
        return { rows: [] };
      },
    }));
    try {
      const store = new AsyncTreeStore(null as any, adb);
      const emitted: unknown[] = [];
      const errors: string[] = [];
      const rc = await runWith(
        {
          ctx: { json: true, color: false, quiet: false, emitJson: (p) => emitted.push(p), failJson: (m) => errors.push(m) },
          db: null,
          group: "node",
          pgUrl: "postgres://u:secret-pw@127.0.0.1:5432/ygl",
          args: { _: ["node", "timeline"], flags: { t: "alpha" } },
        } as any,
        store,
        "timeline",
        [],
        { _: ["node", "timeline"], flags: { t: "alpha" } },
      );
      expect(rc).toBe(1);
      expect(emitted).toEqual([]);
      expect(errors).toEqual([pgFailure()]);
      expect(errors[0]).not.toContain("secret-pw");
      expect(errors[0]).not.toContain("ECONNREFUSED");

      const sqliteEmitted: unknown[] = [];
      const sqliteErrors: string[] = [];
      const fakeSqliteStore = {
        treeResolve: async () => ({ id: "t1", name: "alpha" }),
        nodeTimeline: async () => { throw new Error("sqlite disk I/O error"); },
      } as unknown as AsyncTreeStore;
      const rcSql = await runWith(
        {
          ctx: { json: true, color: false, quiet: false, emitJson: (p) => sqliteEmitted.push(p), failJson: (m) => sqliteErrors.push(m) },
          db: null,
          group: "node",
          args: { _: ["node", "timeline"], flags: { t: "alpha" } },
        } as any,
        fakeSqliteStore,
        "timeline",
        [],
        { _: ["node", "timeline"], flags: { t: "alpha" } },
      );
      expect(rcSql).toBe(1);
      expect(sqliteEmitted).toEqual([]);
      expect(sqliteErrors).toEqual(["sqlite disk I/O error"]);
    } finally {
      await adb.close();
    }
  });
});
