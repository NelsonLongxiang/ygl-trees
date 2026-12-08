/** #176 W1-PT1 offline dual-dialect parity + CLI contract tests for read-only `patrol list` & `patrol findings` on PG. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { Ctx } from "../../../core/text/src/fmt";
import { pgFailure } from "../../../core/database/src/pg-workspace";
import {
  patrolPgPreflight,
  queryPatrolChecks,
  queryPatrolFindings,
  run as runPatrol,
} from "../src/patrol-cmds";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const hasBin = (() => { try { require("node:fs").accessSync(BIN); return true; } catch { return false; } })();

async function captureRun<T>(json: boolean, fn: (ctx: Ctx) => Promise<T> | T): Promise<{ result: T; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...a: any[]) => { out.push(a.map(String).join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...a: any[]) => { err.push(a.map(String).join(" ")); });
  try {
    const ctx: Ctx = { json, color: false, quiet: false };
    const result = await fn(ctx);
    return { result, out, err };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

/** Normalize PG-specific COLLATE "C" / ::int casts back to SQLite so an offline SQLite DB can execute the exact PG SQL and verify query semantics. */
function makePgQueryShim(db: DB) {
  const seenSql: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const sqliteSql = sql
      .replace(/::int\b/g, "")
      .replace(/\s+COLLATE\s+"C"/g, "");
    return db.all(sqliteSql, params as any[]) as any[];
  };
  return { query, seenSql };
}

function seedPatrolDb(db: DB) {
  const checks = [
    ["pc-z", "zeta-check", "desc-z", "SELECT 1 WHERE 0", "S3", 0, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"],
    ["pc-A", "Alpha-Check", "desc-A", "SELECT 1 WHERE 0", "S1", 1, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"],
    ["pc-a", "alpha-check", "desc-a", "SELECT 1 WHERE 0", "S2", 1, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"],
  ];
  for (const c of checks) {
    db.run(
      "INSERT INTO patrol_checks(id,name,description,sql,severity,enabled,created,updated) VALUES(?,?,?,?,?,?,?,?)",
      c
    );
  }
  const findings = [
    // pc-A: 1 open, 1 ack, 1 fixed, 1 fp -> open count must be 2
    ["pf-1", "pc-A", "rk-1", "{}", "S1", "open", "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z", null, "open-note"],
    ["pf-2", "pc-A", "rk-2", "{}", "S1", "ack", "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z", null, "ack-note"],
    ["pf-3", "pc-A", "rk-3", "{}", "S1", "fixed", "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z", "fixed-note"],
    ["pf-4", "pc-A", "rk-4", "{}", "S1", "fp", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "fp-note"],
    // pc-a: 1 open
    ["pf-5", "pc-a", "rk-5", "{}", "S2", "open", "2026-12-01T00:00:00Z", "2026-12-04T00:00:00Z", null, ""],
  ];
  for (const f of findings) {
    db.run(
      "INSERT INTO patrol_findings(id,check_id,row_key,detail,severity,status,first_seen,last_seen,resolved,note) VALUES(?,?,?,?,?,?,?,?,?,?)",
      f
    );
  }
}

describe("W1-PT1 patrolPgPreflight", () => {
  it("accepts valid list and findings invocations across all four statuses", () => {
    expect(patrolPgPreflight("list", [], {})).toBeNull();
    expect(patrolPgPreflight("findings", [], {})).toBeNull();
    for (const st of ["open", "ack", "fixed", "fp"]) {
      expect(patrolPgPreflight("findings", [], { status: st })).toBeNull();
    }
  });

  it("refuses extra positional args, --status on list, invalid/blank/boolean --status, and write verbs", () => {
    expect(patrolPgPreflight("list", ["extra"], {})).toMatch(/usage: patrol list/);
    expect(patrolPgPreflight("list", [], { status: "open" })).toMatch(/does not accept --status/);
    expect(patrolPgPreflight("findings", ["extra"], {})).toMatch(/usage: patrol findings/);
    expect(patrolPgPreflight("findings", [], { status: true })).toMatch(/open\|ack\|fixed\|fp/);
    expect(patrolPgPreflight("findings", [], { status: "" })).toMatch(/open\|ack\|fixed\|fp/);
    expect(patrolPgPreflight("findings", [], { status: "closed" })).toMatch(/open\|ack\|fixed\|fp/);
    for (const verb of ["add", "rm", "run", "ack", "fp", "fix", ""]) {
      expect(patrolPgPreflight(verb, [], {})).toMatch(/unavailable in PG mode/);
    }
  });
});

describe("W1-PT1 offline SQLite vs PG query & CLI formatting parity", () => {
  let dir = "";
  let db!: DB;

  beforeEach(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/patrol-pg-"));
    db = new DB(join(dir, "test.sqlite"), { lock: false });
    seedPatrolDb(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("queryPatrolChecks matches SQLite exact rows, ASCII/C order, and open+ack count using PG ::int & COLLATE \"C\"", async () => {
    const sqliteRows = await queryPatrolChecks(async (sql, p = []) => db.all(sql, p as any[]) as any[], "sqlite");
    const shim = makePgQueryShim(db);
    const pgRows = await queryPatrolChecks(shim.query, "pg");

    expect(pgRows).toEqual(sqliteRows);
    expect(pgRows.map((r) => r.name)).toEqual(["Alpha-Check", "alpha-check", "zeta-check"]);
    expect(pgRows.map((r) => r.open)).toEqual([2, 1, 0]);
    expect(typeof pgRows[0].open).toBe("number");
    expect(typeof pgRows[0].enabled).toBe("number");
    expect(shim.seenSql[0]).toContain("count(*)::int");
    expect(shim.seenSql[0]).toContain('ORDER BY c.name COLLATE "C", c.id COLLATE "C"');
  });

  it("queryPatrolFindings matches SQLite across all statuses, deterministic tiebreak, and 200-row cap", async () => {
    for (const status of [undefined, "open", "ack", "fixed", "fp"]) {
      const sqliteRows = await queryPatrolFindings(async (sql, p = []) => db.all(sql, p as any[]) as any[], "sqlite", status);
      const shim = makePgQueryShim(db);
      const pgRows = await queryPatrolFindings(shim.query, "pg", status);
      expect(pgRows).toEqual(sqliteRows);
      expect(shim.seenSql[0]).toContain('ORDER BY f.last_seen DESC, f.id COLLATE "C" ASC LIMIT 200');
    }

    const all = await queryPatrolFindings(makePgQueryShim(db).query, "pg");
    // pf-5 (Dec 4), then pf-1 & pf-2 (both Dec 3, tiebroken by id ASC), then pf-3 (Dec 2), pf-4 (Dec 1)
    expect(all.map((r) => r.id)).toEqual(["pf-5", "pf-1", "pf-2", "pf-3", "pf-4"]);

    // Verify 200-row cap
    for (let i = 0; i < 205; i++) {
      const id = `pf-bulk-${String(i).padStart(3, "0")}`;
      db.run(
        "INSERT INTO patrol_findings(id,check_id,row_key,detail,severity,status,first_seen,last_seen,resolved,note) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [id, "pc-a", `rk-b-${i}`, "{}", "S2", "open", "2026-12-01T00:00:00Z", "2026-12-05T00:00:00Z", null, ""]
      );
    }
    const capped = await queryPatrolFindings(makePgQueryShim(db).query, "pg");
    expect(capped).toHaveLength(200);
  });

  it("run() PG mode matches SQLite JSON and human table output byte-for-byte, and masks backend errors", async () => {
    const shim = makePgQueryShim(db);
    for (const json of [true, false]) {
      for (const [action, flags] of [["list", {}], ["findings", {}], ["findings", { status: "open" }]] as const) {
        const s = await captureRun(json, (ctx) => runPatrol({ ctx, store: { db } } as any, action, [], { flags }));
        const p = await captureRun(json, (ctx) => runPatrol(
          { ctx, pgUrl: "postgres://u:secret@localhost/db", asyncStore: { query: shim.query } } as any,
          action,
          [],
          { flags }
        ));
        expect(s.result).toBe(0);
        expect(p.result).toBe(0);
        expect(p.out.join("\n")).toBe(s.out.join("\n"));
        expect(p.out.join("\n").length).toBeGreaterThan(0);
        expect(p.err).toEqual([]);
      }
    }

    // Backend failure is masked via pgFailure() (no credential/SQL leak)
    const secret = "patrol-secret-pw-999";
    const errRes = await captureRun(true, (ctx) => runPatrol(
      {
        ctx,
        pgUrl: `postgres://u:${secret}@localhost/db`,
        asyncStore: { query: async () => { throw new Error(`connection failed for postgres://u:${secret}@localhost/db SELECT * FROM patrol_checks`); } },
      } as any,
      "list",
      [],
      { flags: {} }
    ));
    expect(errRes.result).toBe(1);
    const combined = errRes.out.join("\n") + errRes.err.join("\n");
    expect(combined).not.toContain(secret);
    expect(combined).not.toContain("SELECT * FROM patrol_checks");
    expect(JSON.parse(errRes.out.join("\n")).error).toBe(pgFailure());
  });
});

describe.skipIf(!hasBin)("W1-PT1 CLI bundle PG routing & fail-closed contract", () => {
  let dir = "";

  beforeEach(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/patrol-pg-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runCli(args: string[], overrides: Record<string, string> = {}) {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[k];
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...env,
        YGL_HOME: join(dir, "home"),
        YGL_DB_URL: "postgres://u:cli-secret-xyz@127.0.0.1:1/none",
        YGL_SESSION: "patrol-cli-sid",
        YGL_NO_UPDATE_CHECK: "1",
        ...overrides,
      },
    });
    return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "" };
  }

  it("refuses patrol write/exec verbs and bare patrol in PG mode (rc=2, advertises patrol list/findings, zero files)", () => {
    for (const args of [
      ["patrol", "--json"],
      ["patrol", "add", "c1", "--sql", "SELECT 1", "--json"],
      ["patrol", "rm", "c1", "--json"],
      ["patrol", "run", "--json"],
      ["patrol", "ack", "pf-1", "--json"],
      ["patrol", "fp", "pf-1", "--json"],
      ["patrol", "fix", "pf-1", "--json"],
    ]) {
      const r = runCli(args);
      expect(r.rc, args.join(" ") + " => " + r.out + r.err).toBe(2);
      const parsed = JSON.parse(r.out);
      expect(parsed.error).toContain("patrol list/findings");
      expect(r.out + r.err).not.toContain("cli-secret-xyz");
    }
    expect(existsSync(join(dir, "home"))).toBe(false);
  });

  it("refuses patrol list/findings without YGL_SESSION/DSH_SESSION_ID (rc=2, zero files)", () => {
    for (const sub of ["list", "findings"]) {
      const r = runCli(["patrol", sub, "--json"], { YGL_SESSION: "", DSH_SESSION_ID: "" });
      expect(r.rc, r.out + r.err).toBe(2);
      expect(JSON.parse(r.out).error).toMatch(/YGL_SESSION|DSH_SESSION_ID/);
    }
    expect(existsSync(join(dir, "home"))).toBe(false);
  });

  it("preflight refuses invalid flags and extra args before touching PG (rc=2, zero files)", () => {
    for (const args of [
      ["patrol", "list", "extra", "--json"],
      ["patrol", "list", "--status", "open", "--json"],
      ["patrol", "findings", "extra", "--json"],
      ["patrol", "findings", "--status", "bogus", "--json"],
      ["patrol", "findings", "--status", "--json"],
    ]) {
      const r = runCli(args);
      expect(r.rc, args.join(" ") + " => " + r.out + r.err).toBe(2);
      expect(() => JSON.parse(r.out)).not.toThrow();
    }
    expect(existsSync(join(dir, "home"))).toBe(false);
  });

  it("routes valid patrol list and patrol findings into PG path (rc=1 unreachable, masked secret, zero SQLite/binding files)", () => {
    for (const args of [
      ["patrol", "list", "--json"],
      ["patrol", "findings", "--status", "open", "--json"],
    ]) {
      const r = runCli(args);
      expect(r.rc, args.join(" ") + " => " + r.out + r.err).toBe(1);
      const parsed = JSON.parse(r.out);
      expect(parsed.error).toBe(pgFailure());
      expect(r.out + r.err).not.toContain("cli-secret-xyz");
    }
    expect(existsSync(join(dir, "home"))).toBe(false);
  });
});
