/**
 * #176 W1-K1: transactional `task` lifecycle on both SQLite and PG.
 *
 * Covers SQLite live parity and PG-dialect contract (`taskAdd` advisory lock + version numbering,
 * `taskSetStatus` state machine / duplicate / cancelled reopen guard, `taskCancel`, `taskAssign`,
 * cross-project ownership naming via `PgWriteError`, archived refusal, missing column refusal,
 * missing session refusal, `$n` placeholders with zero `?`).
 * Real-PG CLI acceptance runs in `packages/ops/tools/tests/b8-pg-task.spec.ts` (G7).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgTargetHash, PgCapabilityError } from "../../../core/database/src/pg-workspace";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";
import { PgWriteError, projectCreate, taskAdd, taskAssign, taskCancel, taskSetStatus } from "../src/writes";
import { run as produceRun } from "../../produce/src/produce-cmds";
import { AsyncResearchStore } from "../src/async-store";
import { Store } from "../src/reads";
import { taskJobPreflight } from "../src/lifecycle";

interface MockPgState {
  url: string;
  columns: Array<{ table_name: string; column_name: string }>;
  projects: Array<{ id: string; name: string; status: string }>;
  artifacts: Array<Record<string, any>>;
  events: Array<Record<string, any>>;
}

const DEFAULT_COLUMNS = [
  ...["id", "project_id", "kind", "title", "format", "content", "version", "created", "updated", "meta"].map((c) => ({ table_name: "artifacts", column_name: c })),
  ...["id", "name", "status"].map((c) => ({ table_name: "projects", column_name: c })),
  ...["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"].map((c) => ({ table_name: "events", column_name: c })),
];

function makeMockPg(state: MockPgState) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const mgr: any = {
    connection: { options: { type: "postgres", url: state.url } },
    async insert(_entity: any, row: Record<string, any>) {
      state.events.push(row);
    },
    async query(sql: string, params: unknown[] = []) {
      executed.push({ sql, params });
      if (sql.includes("information_schema.columns")) {
        const tables = (params[0] as string[]) || [];
        return state.columns.filter((c) => tables.includes(c.table_name));
      }
      if (sql.includes("FROM meta WHERE key=$1")) {
        return [{ value: JSON.stringify({ mode: "pg", url_hash: pgTargetHash(state.url) }) }];
      }
      if (sql.includes("SELECT name,status FROM projects WHERE id=$1")) {
        return state.projects.filter((p) => p.id === params[0]).map((p) => ({ name: p.name, status: p.status }));
      }
      if (sql.includes("SELECT name FROM projects WHERE id=$1")) {
        return state.projects.filter((p) => p.id === params[0]).map((p) => ({ name: p.name }));
      }
      if (sql.includes("pg_advisory_xact_lock")) return [{ pg_advisory_xact_lock: "" }];
      if (sql.includes("COALESCE(MAX(version),0)")) {
        const matches = state.artifacts.filter((a) => a.project_id === params[0] && a.kind === params[1] && a.title === params[2]);
        const m = matches.reduce((acc, a) => Math.max(acc, Number(a.version || 0)), 0);
        return [{ m }];
      }
      if (sql.startsWith("INSERT INTO artifacts(")) {
        const [id, project_id, kind, title, format, content, version, created, meta] = params;
        state.artifacts.push({ id, project_id, kind, title, format, content, version, created, updated: "", meta });
        return [];
      }
      if (sql.startsWith("SELECT * FROM artifacts WHERE id=$1 AND kind='task' FOR UPDATE")) {
        return state.artifacts.filter((a) => a.id === params[0] && a.kind === "task");
      }
      if (sql.startsWith("UPDATE artifacts SET meta=$1, updated=$2 WHERE id=$3")) {
        const a = state.artifacts.find((row) => row.id === params[2]);
        if (a) { a.meta = params[0]; a.updated = params[1]; }
        return [];
      }
      throw new Error("unexpected PG SQL in task mock: " + sql);
    },
  };
  const ds: any = {
    options: { type: "postgres", url: state.url },
    async transaction(fn: (m: any) => Promise<any>) {
      return fn(mgr);
    },
  };
  return { ds, executed };
}

describe("#176 W1-K1: task lifecycle writes (SQLite + PG dialect contract)", () => {
  const ormFixture = createWorkspaceOrmFixture();
  let dir = "";
  let prevSession: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ygl-task-pg-"));
    prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "w1-k1-test";
  });

  afterEach(async () => {
    await ormFixture.closeOrm();
    if (prevSession === undefined) delete process.env.YGL_SESSION;
    else process.env.YGL_SESSION = prevSession;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("SQLite: full lifecycle + cross-project owner hint on taskSetStatus/Cancel/Assign", async () => {
    const file = join(dir, "ygl.db");
    const db = new DB(file, { lock: false });
    db.close();
    const ds = await ormFixture.getOrm(file);
    const p1 = await projectCreate(ds, "alpha");
    const p2 = await projectCreate(ds, "beta");

    const t = await taskAdd(ds, p1.id, "ship w1-k1", "notes", "alice");
    expect(t.version).toBe(1);
    await expect(taskSetStatus(ds, t.id, "doing", p2.id)).rejects.toThrow(/belongs to project 'alpha' — use -p alpha/);
    await expect(taskCancel(ds, t.id, "nope", p2.id)).rejects.toThrow(/belongs to project 'alpha' — use -p alpha/);
    await expect(taskAssign(ds, t.id, "bob", p2.id)).rejects.toThrow(/belongs to project 'alpha' — use -p alpha/);

    expect(await taskSetStatus(ds, t.id, "doing", p1.id)).toMatchObject({ id: t.id, from: "todo", to: "doing" });
    expect(await taskSetStatus(ds, t.id, "doing", p1.id)).toMatchObject({ id: t.id, duplicate: true });
    expect(await taskAssign(ds, t.id, "bob", p1.id)).toMatchObject({ id: t.id, from: "alice", owner: "bob" });
    expect(await taskCancel(ds, t.id, "superseded", p1.id)).toMatchObject({ id: t.id, from: "doing", to: "cancelled", cancel_reason: "superseded" });
    await expect(taskSetStatus(ds, t.id, "doing", p1.id)).rejects.toThrow(/cancelled — reopen it first/);
    expect(await taskSetStatus(ds, t.id, "todo", p1.id)).toMatchObject({ id: t.id, from: "cancelled", to: "todo" });
  });

  it("PG dialect: uses advisory lock + $n placeholders + FOR UPDATE across add/status/assign/cancel/reopen", async () => {
    const state: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS,
      projects: [{ id: "p1", name: "alpha", status: "active" }],
      artifacts: [],
      events: [],
    };
    const { ds, executed } = makeMockPg(state);

    const t1 = await taskAdd(ds, "p1", "PG task", "body", "alice");
    const t2 = await taskAdd(ds, "p1", "PG task", "body2", "");
    expect(t1.version).toBe(1);
    expect(t2.version).toBe(2);
    expect(executed.some((e) => e.sql.includes("pg_advisory_xact_lock"))).toBe(true);

    expect(await taskSetStatus(ds, t1.id, "doing", "p1")).toMatchObject({ id: t1.id, from: "todo", to: "doing" });
    expect(await taskSetStatus(ds, t1.id, "doing", "p1")).toMatchObject({ id: t1.id, duplicate: true });
    expect(await taskAssign(ds, t1.id, "bob", "p1")).toMatchObject({ id: t1.id, from: "alice", owner: "bob" });
    expect(await taskAssign(ds, t1.id, "bob", "p1")).toMatchObject({ id: t1.id, owner: "bob", duplicate: true });
    expect(await taskCancel(ds, t1.id, "not needed", "p1")).toMatchObject({ id: t1.id, from: "doing", to: "cancelled", cancel_reason: "not needed" });
    await expect(taskSetStatus(ds, t1.id, "done", "p1")).rejects.toThrow(PgWriteError);
    expect(await taskSetStatus(ds, t1.id, "todo", "p1")).toMatchObject({ id: t1.id, from: "cancelled", to: "todo" });
    expect(await taskSetStatus(ds, t1.id, "done", "p1")).toMatchObject({ id: t1.id, from: "todo", to: "done" });

    expect(executed.every((e) => !e.sql.includes("?"))).toBe(true);
    expect(executed.some((e) => e.sql.includes("FOR UPDATE"))).toBe(true);
  });

  it("PG dialect: refuses cross-project, missing, archived, missing-column, and missing-session before any UPDATE/INSERT", async () => {
    const state: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS,
      projects: [
        { id: "p1", name: "alpha", status: "active" },
        { id: "p2", name: "beta", status: "active" },
        { id: "p3", name: "old", status: "archived" },
      ],
      artifacts: [{ id: "t1", project_id: "p1", kind: "task", title: "T", meta: JSON.stringify({ status: "todo" }) }],
      events: [],
    };
    const m = makeMockPg(state);
    await expect(taskSetStatus(m.ds, "t1", "doing", "p2")).rejects.toThrow(/belongs to project 'alpha' — use -p alpha/);
    await expect(taskCancel(m.ds, "t-missing", "why", "p1")).rejects.toThrow("task not found: t-missing");
    await expect(taskAdd(m.ds, "p3", "blocked")).rejects.toThrow(/archived/);
    expect(m.executed.some((e) => e.sql.startsWith("UPDATE") || e.sql.startsWith("INSERT"))).toBe(false);

    const noCol = makeMockPg({
      ...state,
      columns: DEFAULT_COLUMNS.filter((c) => !(c.table_name === "artifacts" && c.column_name === "meta")),
    });
    await expect(taskAdd(noCol.ds, "p1", "blocked")).rejects.toThrow(PgCapabilityError);
    await expect(taskAdd(noCol.ds, "p1", "blocked")).rejects.toThrow(/artifacts\.meta/);
    expect(noCol.executed.some((e) => e.sql.startsWith("INSERT"))).toBe(false);

    delete process.env.YGL_SESSION;
    delete process.env.DSH_SESSION_ID;
    const noSess = makeMockPg(state);
    await expect(taskAdd(noSess.ds, "p1", "blocked")).rejects.toThrow(/YGL_SESSION/);
    expect(noSess.executed.some((e) => e.sql.startsWith("INSERT"))).toBe(false);
  });

  it("#176 W1-K2: task stale PG vs SQLite golden parity (project scope, --all, config override, flag override, seq-ordered last_actor, masked PG error)", async () => {
    const file = join(dir, "stale.db");
    const db = new DB(file, { lock: false });
    const DAY = 86_400_000;
    const oldDoing = new Date(Date.now() - 20 * DAY).toISOString();
    const oldTodo = new Date(Date.now() - 35 * DAY).toISOString();
    const freshTodo = new Date(Date.now() - 2 * DAY).toISOString();
    const legacyCreated = new Date(Date.now() - 40 * DAY).toISOString();
    try {
      db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p1", "alpha", "active", oldDoing, oldDoing]);
      db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p2", "beta", "active", oldDoing, oldDoing]);
      db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p3", "old-arch", "archived", oldDoing, oldDoing]);
      const seedTasks = [
        { id: "t-doing", project_id: "p1", title: "Stuck doing", created: oldDoing, meta: JSON.stringify({ status: "doing", owner: "alice", status_at: oldDoing }) },
        { id: "t-todo", project_id: "p1", title: "Stuck todo", created: oldTodo, meta: JSON.stringify({ status: "todo", owner: "", status_at: oldTodo }) },
        { id: "t-fresh", project_id: "p1", title: "Fresh todo", created: freshTodo, meta: JSON.stringify({ status: "todo", owner: "bob", status_at: freshTodo }) },
        { id: "t-done", project_id: "p1", title: "Done old", created: oldTodo, meta: JSON.stringify({ status: "done", owner: "carol", status_at: oldTodo, done_at: oldTodo }) },
        { id: "t-other", project_id: "p2", title: "Legacy other", created: legacyCreated, meta: JSON.stringify({ status: "todo", owner: "" }) },
      ];
      for (const t of seedTasks) {
        db.run("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,'task',?,'md','',1,?,?,?)",
          [t.id, t.project_id, t.title, t.created, t.created, t.meta]);
      }
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e1", oldTodo, "first-seat", "task.add", "task", "t-todo", "", "info", 1]);
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e2", oldTodo, "latest-seat", "task.note", "task", "t-todo", "", "info", 2]);
      db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
        ["e3", legacyCreated, "legacy-seat", "task.add", "task", "t-other", "", "info", null]);

      const pgConfig = new Map<string, string>();
      const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
      let failPg = false;
      const pgEvents = [
        { id: "e1", ts: oldTodo, actor: "first-seat", entity_id: "t-todo", seq: 1 },
        { id: "e2", ts: oldTodo, actor: "latest-seat", entity_id: "t-todo", seq: 2 },
        { id: "e3", ts: legacyCreated, actor: "legacy-seat", entity_id: "t-other", seq: null },
      ];
      const pgProjects = [
        { id: "p1", name: "alpha", status: "active" },
        { id: "p2", name: "beta", status: "active" },
        { id: "p3", name: "old-arch", status: "archived" },
      ];
      const runCmd = async (backend: "sqlite" | "pg", flags: Record<string, any>) => {
        let emitted: any = null;
        let errText = "";
        const ctx: any = {
          json: true, color: false, quiet: false,
          emitJson: (p: unknown) => { emitted = p; },
          failJson: (m: string) => { errText = m; },
        };
        const args = { _: ["task", "stale"], flags };
        const env: any = backend === "sqlite"
          ? { ctx, db, store: new Store(db), asyncStore: new AsyncResearchStore(db), args, home: dir, group: "task" }
          : {
              ctx, db: null, store: null, pgUrl: "postgres://user:topsecret@127.0.0.1:5432/ygl",
              args, home: dir, group: "task",
              asyncStore: {
                async pgProjectSelection(flag?: string) { return flag ? { name: flag, source: "flag" } : { name: "alpha", source: "session" }; },
                async projectByName(name: string) { return pgProjects.find((p) => p.name === name) || null; },
                async projectList() { return pgProjects; },
                async configValue(key: string, fallback: string) {
                  pgQueries.push({ sql: "SELECT value FROM config WHERE key=?", params: [key] });
                  if (failPg) throw new Error("postgres://user:topsecret@127.0.0.1:5432/ygl connection dropped");
                  return pgConfig.get(key) || fallback;
                },
                async query(sql: string, params: unknown[] = []) {
                  pgQueries.push({ sql, params });
                  if (failPg) throw new Error("postgres://user:topsecret@127.0.0.1:5432/ygl connection dropped");
                  if (sql.includes("WHERE project_id=? AND kind='task'")) {
                    return seedTasks.filter((t) => t.project_id === params[0]);
                  }
                  if (sql.includes("WHERE kind='task'")) return seedTasks;
                  throw new Error("unexpected PG query: " + sql);
                },
                async queryOne(sql: string, params: unknown[] = []) {
                  pgQueries.push({ sql, params });
                  if (failPg) throw new Error("postgres://user:topsecret@127.0.0.1:5432/ygl connection dropped");
                  if (sql.includes("FROM events WHERE entity_id=?")) {
                    expect(sql).not.toMatch(/\browid\b/i);
                    expect(sql).toContain("seq DESC NULLS LAST");
                    const rows = pgEvents
                      .filter((e) => e.entity_id === params[0])
                      .sort((a, b) => {
                        if (a.seq === null && b.seq === null) return b.ts.localeCompare(a.ts) || b.id.localeCompare(a.id);
                        if (a.seq === null) return 1;
                        if (b.seq === null) return -1;
                        return b.seq - a.seq || b.ts.localeCompare(a.ts) || b.id.localeCompare(a.id);
                      });
                    return rows[0] ? { actor: rows[0].actor } : null;
                  }
                  throw new Error("unexpected PG queryOne: " + sql);
                },
              },
            };
        const rc = await produceRun(env, "stale", [], args);
        return { rc, emitted, errText };
      };

      // 1. Default thresholds (14d doing / 30d todo) — single project golden parity
      const sqProj = await runCmd("sqlite", { p: "alpha" });
      const pgProj = await runCmd("pg", { p: "alpha" });
      expect(sqProj.rc).toBe(0);
      expect(pgProj.rc).toBe(0);
      expect(pgProj.emitted).toEqual(sqProj.emitted);
      expect(pgProj.emitted.map((r: any) => [r.id, r.last_actor])).toEqual([
        ["t-todo", "latest-seat"],
        ["t-doing", ""],
      ]);

      // 2. --all spans multiple projects without project selection — golden parity + legacy status_at_source=created
      const sqAll = await runCmd("sqlite", { all: true });
      const pgAll = await runCmd("pg", { all: true });
      expect(sqAll.rc).toBe(0);
      expect(pgAll.rc).toBe(0);
      expect(pgAll.emitted).toEqual(sqAll.emitted);
      expect(pgAll.emitted.map((r: any) => [r.id, r.status_at_source, r.last_actor])).toEqual([
        ["t-other", "created", "legacy-seat"],
        ["t-todo", "status_at", "latest-seat"],
        ["t-doing", "status_at", ""],
      ]);

      // 3. PG config override (task.stale_doing_days=25 excludes t-doing; task.stale_todo_days=1 includes t-fresh)
      db.run("INSERT OR REPLACE INTO config(key,value,note,updated) VALUES('task.stale_doing_days','25','',?)", [oldDoing]);
      db.run("INSERT OR REPLACE INTO config(key,value,note,updated) VALUES('task.stale_todo_days','1','',?)", [oldDoing]);
      pgConfig.set("task.stale_doing_days", "25");
      pgConfig.set("task.stale_todo_days", "1");
      const sqCfg = await runCmd("sqlite", { p: "alpha" });
      const pgCfg = await runCmd("pg", { p: "alpha" });
      expect(pgCfg.rc).toBe(0);
      expect(pgCfg.emitted).toEqual(sqCfg.emitted);
      expect(pgCfg.emitted.map((r: any) => r.id)).toEqual(["t-todo", "t-fresh"]);

      // 4. Flag override beats config (--doing-days 10 --todo-days 50)
      const sqFlag = await runCmd("sqlite", { p: "alpha", "doing-days": "10", "todo-days": "50" });
      const pgFlag = await runCmd("pg", { p: "alpha", "doing-days": "10", "todo-days": "50" });
      expect(pgFlag.rc).toBe(0);
      expect(pgFlag.emitted).toEqual(sqFlag.emitted);
      expect(pgFlag.emitted.map((r: any) => r.id)).toEqual(["t-doing"]);

      // 5. Bare/invalid day flags refused rc2 in both preflight and handler
      expect(taskJobPreflight("task", "stale", [], { "doing-days": true })).toMatch(/whole days/);
      expect(taskJobPreflight("task", "stale", [], { "todo-days": "-1" })).toMatch(/whole days/);
      expect((await runCmd("pg", { p: "alpha", "doing-days": true })).rc).toBe(2);
      expect((await runCmd("pg", { p: "alpha", "todo-days": "" })).rc).toBe(2);

      // 6. Archived project refused rc1 on single-project stale
      const pgArch = await runCmd("pg", { p: "old-arch" });
      expect(pgArch.rc).toBe(1);
      expect(pgArch.errText).toContain("archived");

      // 7. PG query error masked (never leaks password/URL)
      failPg = true;
      const pgErr = await runCmd("pg", { all: true });
      expect(pgErr.rc).toBe(1);
      expect(pgErr.errText).not.toContain("topsecret");
      expect(pgQueries.every((q) => !/\browid\b/i.test(q.sql))).toBe(true);
    } finally {
      db.close();
    }
  });
});
