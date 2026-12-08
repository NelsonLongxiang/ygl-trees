/**
 * #176 W1: `task add --node` on PG (rel landed in W1-L1, so the refusal can go).
 *
 * The PG leg is a dialect stand-in: a PG-typed data source backed by a second SQLite file, which rejects raw
 * `?` placeholders. It checks the command's contract (same output and same refusals as SQLite, nothing leaked),
 * not PG itself; the real-PG CLI case is in `b8-pg-task.spec.ts` (G7).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgFailure, pgTargetHash } from "../../../core/database/src/pg-workspace";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";
import { run as produceRun } from "../../../research/produce/src/produce-cmds";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { Store } from "../../../research/pipeline/src/reads";

const PG_URL = "postgres://user:topsecret@127.0.0.1:5432/ygl_task_node";
const SESSION = "w1-task-node";

function makePgStandIn(db: DB, failOn: () => RegExp | null) {
  const query = async (sql: string, params: unknown[] = []): Promise<any[]> => {
    if (failOn()?.test(sql)) throw new Error(`${PG_URL} connection dropped`);
    if (sql.includes("information_schema.columns")) {
      return (params[0] as string[]).flatMap((t) => db.all(`PRAGMA table_info(${t})`).map((c: any) => ({ table_name: t, column_name: c.name })));
    }
    if (sql.includes("pg_advisory_xact_lock")) return [];
    if (sql.includes("?")) throw new Error(`PG SQL must not contain raw '?' placeholders: ${sql}`);
    const order: unknown[] = [];
    let text = sql.replace(/\$(\d+)/g, (_m, n) => { order.push(params[Number(n) - 1]); return "?"; })
      .replace(/\s+FOR (UPDATE|SHARE)\b/g, "");
    const upsert = /\s+ON CONFLICT\s*\([^)]+\)\s*DO NOTHING\s*RETURNING\s*\*/i;
    if (upsert.test(text)) {
      db.db.prepare(text.replace(upsert, "")).run(order);
      return db.all("SELECT * FROM relations WHERE id=?", [order[0]]);
    }
    if (/^\s*SELECT\b/i.test(text)) return db.all(text, order as any[]);
    db.db.prepare(text).run(order);
    return [];
  };
  const mgr: any = {
    connection: { options: { type: "postgres", url: PG_URL } },
    query,
    async insert(_entity: unknown, row: Record<string, unknown>) {
      const keys = Object.keys(row);
      const columns = keys.map((k) => k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()));
      db.db.prepare(`INSERT INTO events(${columns.join(",")}) VALUES(${keys.map(() => "?").join(",")})`).run(keys.map((k) => row[k]));
    },
  };
  return {
    options: { type: "postgres", url: PG_URL },
    query,
    async transaction(fn: (m: any) => Promise<any>) {
      db.db.exec("BEGIN");
      try { const r = await fn(mgr); db.db.exec("COMMIT"); return r; }
      catch (e) { db.db.exec("ROLLBACK"); throw e; }
    },
  };
}

function seed(db: DB) {
  const now = "2026-12-01T00:00:00Z";
  db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", ["p1", "alpha", "", "active", now, now]);
  db.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t1", "p1", "main", "", now]);
  db.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t2", "p1", "other", "", now]);
  db.run("INSERT INTO nodes(id,tree_id,key,name,kind,tier,created) VALUES(?,?,?,?,?,?,?)", ["n1", "t1", "root", "Root", "tech", 0, now]);
  db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`current_tree@${SESSION}`, "main"]);
  db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`current_project@${SESSION}`, "alpha"]);
}

describe("#176 W1: task add --node, SQLite vs PG", () => {
  const ormFixture = createWorkspaceOrmFixture();
  let dir = "", sqliteDb: DB, pgBacking: DB, failOn: RegExp | null = null;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ["YGL_SESSION", "DSH_SESSION_ID", "YGL_TREE", "YGL_PROJECT"]) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.YGL_SESSION = SESSION;
    dir = mkdtempSync(join(tmpdir(), "ygl-task-node-"));
    sqliteDb = new DB(join(dir, "sqlite.db"), { lock: false });
    pgBacking = new DB(join(dir, "pg-backing.db"), { lock: false });
    seed(sqliteDb);
    seed(pgBacking);
    pgBacking.run("INSERT INTO meta(key,value) VALUES('backend_binding',?)", [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(PG_URL) })]);
    failOn = null;
  });

  afterEach(async () => {
    await ormFixture.closeOrm();
    sqliteDb.close();
    pgBacking.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function add(backend: "sqlite" | "pg", title: string, node: string) {
    let emitted: any = null, errText = "";
    const ctx: any = { json: true, color: false, quiet: false, emitJson: (p: unknown) => { emitted = p; }, failJson: (m: string) => { errText = m; } };
    const args = { _: ["task", "add", title], flags: { node } };
    const pg = makePgStandIn(pgBacking, () => failOn);
    const project = () => pgBacking.get("SELECT * FROM projects WHERE name='alpha'");
    const env: any = backend === "sqlite"
      ? { ctx, db: sqliteDb, store: new Store(sqliteDb), asyncStore: new AsyncResearchStore(sqliteDb), orm: ormFixture, args, home: dir, dbFile: join(dir, "sqlite.db"), group: "task" }
      : {
          ctx, db: null, store: null, pgUrl: PG_URL, args, home: dir, dbFile: join(dir, "unused.db"), group: "task",
          orm: { getOrm: async () => { throw new Error("PG path must never open SQLite"); }, getPgOrm: async () => pg },
          asyncStore: {
            async pgProjectSelection() { return { name: "alpha", source: "session" }; },
            async projectByName() { return project(); },
            async projectList() { return [project()]; },
          },
        };
    const rc = await produceRun(env, "add", [title], args);
    return { rc, emitted, errText };
  }

  const links = (db: DB) => db.all("SELECT src_type,src_id,dst_type,rel FROM relations ORDER BY dst_id") as any[];
  const tasks = (db: DB) => (db.all("SELECT title FROM artifacts WHERE kind='task' ORDER BY title") as any[]).map((r) => r.title);
  // ids are salted per write, so they are compared by shape, not value.
  const stable = (row: any) => { const { id: _i, created: _c, meta, ...rest } = row; return { ...rest, status: JSON.parse(meta).status }; };

  it("links the new task to the node, qualified or through the session's current tree, with SQLite's output", async () => {
    for (const [title, ref] of [["qualified", "main/root"], ["current tree", "root"]]) {
      const sq = await add("sqlite", title, ref);
      const pg = await add("pg", title, ref);
      expect(sq.rc, sq.errText).toBe(0);
      expect(pg.rc, pg.errText).toBe(0);
      expect(pg.emitted).toMatchObject({ node: ref, relation: "tracked-by" });
      expect(stable(pg.emitted)).toEqual(stable(sq.emitted));
    }
    expect(links(pgBacking)).toEqual(links(sqliteDb));
    expect(links(pgBacking)).toHaveLength(2);
    expect(links(pgBacking)[0]).toMatchObject({ src_type: "node", src_id: "n1", dst_type: "task", rel: "tracked-by" });
    expect(pgBacking.all("SELECT kind FROM events WHERE kind='rel.add'")).toHaveLength(2);
  });

  it("an unknown node names itself on both backends and leaves the same state", async () => {
    for (const ref of ["main/nope", "other/root"]) {
      const sq = await add("sqlite", `bad ${ref}`, ref);
      const pg = await add("pg", `bad ${ref}`, ref);
      expect(sq.rc).toBe(1);
      expect(pg.rc).toBe(1);
      expect(sq.errText).toContain("node not found");
      expect(pg.errText).toBe(sq.errText);
    }
    // Existing SQLite behaviour, kept on PG: the task is written before the link is attempted.
    expect(tasks(pgBacking)).toEqual(tasks(sqliteDb));
    expect(links(pgBacking)).toEqual([]);
  });

  it("a driver error while linking is masked and writes no relation", async () => {
    failOn = /INSERT INTO relations/;
    const pg = await add("pg", "dropped", "main/root");
    expect(pg.rc).toBe(1);
    expect(pg.errText).toBe(pgFailure());
    expect(pg.errText).not.toContain("topsecret");
    expect(links(pgBacking)).toEqual([]);
  });
});
