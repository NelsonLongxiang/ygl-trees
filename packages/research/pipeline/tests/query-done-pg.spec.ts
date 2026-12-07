/**
 * #176 W1-R1: transactional `research query done` contract on both SQLite and PG.
 *
 * Covers SQLite live parity (status flip, idempotency, missing & cross-project owner naming)
 * and PG-dialect contract (column check, session/binding check, archived refusal, FOR UPDATE,
 * `$n` placeholders with zero `?`, cross-project owner hint without write lock, idempotency).
 * Real-PG CLI acceptance runs in `packages/ops/tools/tests/b8-pg-query.spec.ts` (G7).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgTargetHash, PgCapabilityError } from "../../../core/database/src/pg-workspace";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";
import { PgWriteError, projectCreate, queryAdd, queryDone } from "../src/writes";

interface MockPgState {
  url: string;
  bindingHash?: string;
  columns: Array<{ table_name: string; column_name: string }>;
  projects: Array<{ id: string; name: string; status: string }>;
  queries: Array<{ id: string; project_id: string; status: string }>;
}

function makeMockPgDataSource(state: MockPgState) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const mgr: any = {
    connection: { options: { type: "postgres", url: state.url } },
    async query(sql: string, params: unknown[] = []) {
      executed.push({ sql, params });
      if (sql.includes("information_schema.columns")) {
        const tables = (params[0] as string[]) || [];
        return state.columns.filter((c) => tables.includes(c.table_name));
      }
      if (sql.includes("FROM meta WHERE key=$1")) {
        const hash = state.bindingHash ?? pgTargetHash(state.url);
        return hash ? [{ value: JSON.stringify({ mode: "pg", url_hash: hash }) }] : [];
      }
      if (sql.includes("SELECT name,status FROM projects WHERE id=$1")) {
        return state.projects.filter((p) => p.id === params[0]).map((p) => ({ name: p.name, status: p.status }));
      }
      if (sql.includes("SELECT id,status FROM queries WHERE id=$1 AND project_id=$2 FOR UPDATE")) {
        return state.queries.filter((q) => q.id === params[0] && q.project_id === params[1]);
      }
      if (sql.includes("SELECT p.name FROM queries q JOIN projects p ON p.id=q.project_id WHERE q.id=$1")) {
        const q = state.queries.find((row) => row.id === params[0]);
        if (!q) return [];
        const p = state.projects.find((row) => row.id === q.project_id);
        return p ? [{ name: p.name }] : [];
      }
      if (sql.startsWith("UPDATE queries SET status='done' WHERE id=$1 AND project_id=$2")) {
        const q = state.queries.find((row) => row.id === params[0] && row.project_id === params[1]);
        if (q) q.status = "done";
        return [];
      }
      throw new Error("unexpected PG SQL in mock: " + sql);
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

const DEFAULT_COLUMNS = [
  { table_name: "queries", column_name: "id" },
  { table_name: "queries", column_name: "project_id" },
  { table_name: "queries", column_name: "status" },
  { table_name: "projects", column_name: "id" },
  { table_name: "projects", column_name: "name" },
  { table_name: "projects", column_name: "status" },
];

describe("#176 W1-R1: writes.queryDone (SQLite + PG dialect contract)", () => {
  const ormFixture = createWorkspaceOrmFixture();
  let dir = "";
  let prevSession: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ygl-qdone-"));
    prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "w1-r1-test";
  });

  afterEach(async () => {
    await ormFixture.closeOrm();
    if (prevSession === undefined) delete process.env.YGL_SESSION;
    else process.env.YGL_SESSION = prevSession;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("SQLite: flips pending → done, is idempotent, and refuses missing / foreign-project queries with owner hint", async () => {
    const file = join(dir, "ygl.db");
    const db = new DB(file, { lock: false });
    db.close();
    const ds = await ormFixture.getOrm(file);
    const p1 = await projectCreate(ds, "alpha");
    const p2 = await projectCreate(ds, "beta");
    const q = await queryAdd(ds, p1.id, "sqlite query done test");

    await expect(queryDone(ds, p1.id, "q-missing")).rejects.toThrow("query not found: q-missing");
    await expect(queryDone(ds, p2.id, q.row.id)).rejects.toThrow(/belongs to project 'alpha' — use -p alpha/);

    const verifyPending = await ds.query("SELECT status FROM queries WHERE id=?", [q.row.id]);
    expect(verifyPending[0].status).toBe("pending");

    expect(await queryDone(ds, p1.id, q.row.id)).toEqual({ id: q.row.id, status: "done" });
    expect(await queryDone(ds, p1.id, q.row.id)).toEqual({ id: q.row.id, status: "done" });
    const verifyDone = await ds.query("SELECT status FROM queries WHERE id=?", [q.row.id]);
    expect(verifyDone[0].status).toBe("done");
  });

  it("PG dialect: uses $n placeholders, locks row FOR UPDATE, updates status='done', and is idempotent", async () => {
    const state: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS,
      projects: [{ id: "p1", name: "alpha", status: "active" }],
      queries: [{ id: "q1", project_id: "p1", status: "pending" }],
    };
    const { ds, executed } = makeMockPgDataSource(state);

    expect(await queryDone(ds, "p1", "q1")).toEqual({ id: "q1", status: "done" });
    expect(state.queries[0].status).toBe("done");
    expect(executed.every((e) => !e.sql.includes("?"))).toBe(true);
    expect(executed.some((e) => e.sql.includes("FOR UPDATE") && e.sql.includes("$1") && e.sql.includes("$2"))).toBe(true);
    expect(executed.some((e) => e.sql.startsWith("UPDATE queries SET status='done' WHERE id=$1 AND project_id=$2"))).toBe(true);

    // Idempotent repeat call
    expect(await queryDone(ds, "p1", "q1")).toEqual({ id: "q1", status: "done" });
  });

  it("PG dialect: refuses foreign-project and missing queries via PgWriteError with zero UPDATE", async () => {
    const state: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS,
      projects: [
        { id: "p1", name: "alpha", status: "active" },
        { id: "p2", name: "beta", status: "active" },
      ],
      queries: [{ id: "q1", project_id: "p1", status: "pending" }],
    };
    const { ds, executed } = makeMockPgDataSource(state);

    await expect(queryDone(ds, "p2", "q1")).rejects.toThrow(PgWriteError);
    await expect(queryDone(ds, "p2", "q1")).rejects.toThrow(/belongs to project 'alpha' — use -p alpha/);
    await expect(queryDone(ds, "p1", "q-nope")).rejects.toThrow("query not found: q-nope");
    expect(state.queries[0].status).toBe("pending");
    expect(executed.some((e) => e.sql.startsWith("UPDATE"))).toBe(false);
  });

  it("PG dialect: refuses archived project, missing required column, and missing session before any UPDATE", async () => {
    const archivedState: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS,
      projects: [{ id: "p1", name: "alpha", status: "archived" }],
      queries: [{ id: "q1", project_id: "p1", status: "pending" }],
    };
    const a = makeMockPgDataSource(archivedState);
    await expect(queryDone(a.ds, "p1", "q1")).rejects.toThrow(/archived/);
    expect(a.executed.some((e) => e.sql.startsWith("UPDATE"))).toBe(false);

    const missingColState: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS.filter((c) => !(c.table_name === "queries" && c.column_name === "status")),
      projects: [{ id: "p1", name: "alpha", status: "active" }],
      queries: [{ id: "q1", project_id: "p1", status: "pending" }],
    };
    const m = makeMockPgDataSource(missingColState);
    await expect(queryDone(m.ds, "p1", "q1")).rejects.toThrow(PgCapabilityError);
    await expect(queryDone(m.ds, "p1", "q1")).rejects.toThrow(/queries\.status/);
    expect(m.executed.some((e) => e.sql.startsWith("UPDATE"))).toBe(false);

    delete process.env.YGL_SESSION;
    delete process.env.DSH_SESSION_ID;
    const noSessState: MockPgState = {
      url: "postgres://user:pass@127.0.0.1:5432/ygl",
      columns: DEFAULT_COLUMNS,
      projects: [{ id: "p1", name: "alpha", status: "active" }],
      queries: [{ id: "q1", project_id: "p1", status: "pending" }],
    };
    const s = makeMockPgDataSource(noSessState);
    await expect(queryDone(s.ds, "p1", "q1")).rejects.toThrow(/YGL_SESSION/);
    expect(s.executed.some((e) => e.sql.startsWith("UPDATE"))).toBe(false);
  });
});
