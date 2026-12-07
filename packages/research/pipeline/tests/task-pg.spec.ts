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
});
