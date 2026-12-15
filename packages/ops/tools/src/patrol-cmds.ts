import { DB } from "../../../core/database/src/db";
import { populatePgSnapshot } from "./db-cmds";
import { pgOrm, sqliteOrm } from "../../../core/database/src/orm-access";
/** patrol group — boundary assertions + disposition queue (0.93-T2).
 *
 * Productizes the production ops-handbook sop-patrol-daily: a patrol check is a
 * declarative SELECT that returns VIOLATING rows (empty = pass); `patrol run`
 * re-evaluates every enabled check and upserts a findings queue. The iron
 * rule: no finding stays undispositioned — open findings age visibly, ack/fp/
 * fixed are the three exits (fixed also happens automatically when a
 * violation disappears).
 *
 * SQL safety: check bodies must be a single SELECT (prefix gate, no
 * semicolons — multi-statement is impossible without one) and are executed
 * through this SAME connection whose write path is only ever exercised via
 * the transactional write service; a hand-crafted write smuggled past the
 * gates would still need a ';' to run. */
import { Env } from "../../../core/database/src/types";
import { pgFailure } from "../../../core/database/src/pg-workspace";
import { emitJson, ok, bad, out, table, paint, C } from "../../../core/text/src/fmt";

import { patrolAdd as writes_patrolAdd, patrolDisposition as writes_patrolDisposition, patrolRecord as writes_patrolRecord, patrolRm as writes_patrolRm } from "../../../research/pipeline/src/writes";

const SEVERITIES = ["S1", "S2", "S3"] as const;
export const PATROL_FINDING_STATUSES = ["open", "ack", "fixed", "fp"] as const;

export interface PatrolCheckRow {
  id: string;
  name: string;
  severity: string;
  enabled: number;
  description: string;
  open: number;
}

export interface PatrolFindingRow {
  id: string;
  check_name: string;
  severity: string;
  status: string;
  row_key: string;
  first_seen: string;
  last_seen: string;
  note: string;
}

/** #176 W1-PT1: I/O-free preflight for read-only PG patrol commands (`list`, `findings`). */
export function patrolPgPreflight(action: string, rest: string[], flags: Record<string, unknown>): string | null {
  if (action === "list") {
    if (rest.length > 0) return "usage: patrol list [--json]";
    if (flags.status !== undefined) return "patrol list does not accept --status";
    return null;
  }
  if (action === "findings") {
    if (rest.length > 0) return "usage: patrol findings [--status open|ack|fixed|fp] [--json]";
    if (flags.status !== undefined) {
      if (typeof flags.status !== "string" || !PATROL_FINDING_STATUSES.includes(flags.status.trim() as any)) {
        return `--status must be one of ${PATROL_FINDING_STATUSES.join("|")}`;
      }
    }
    return null;
  }
  if (action === "run") return rest.length || (flags.name !== undefined && typeof flags.name !== "string") ? "usage: patrol run [--name X]" : null;
  if (["add", "rm", "ack", "fp", "fix"].includes(action)) {
    if (rest.length !== 1) return `usage: patrol ${action} <${action === "add" || action === "rm" ? "name" : "finding-id"}>`;
    if (action === "add" && (typeof flags.sql !== "string" || selectProblem(flags.sql) || !SEVERITIES.includes((flags.severity ?? "S2") as any))) return "patrol add requires a single SELECT and severity S1|S2|S3";
    return null;
  }
  return "patrol action is unavailable in PG mode";
}

/** #176 W1-PT1: read-only check list projection (PG COLLATE "C" + ::int parity with SQLite). */
export async function queryPatrolChecks(
  query: (sql: string, params?: unknown[]) => Promise<any[]>,
  dialect: "sqlite" | "pg"
): Promise<PatrolCheckRow[]> {
  const sql = dialect === "pg"
    ? `SELECT c.id, c.name, c.severity, c.enabled, c.description,
              (SELECT count(*)::int FROM patrol_findings f WHERE f.check_id=c.id AND f.status IN ('open','ack')) AS open
         FROM patrol_checks c ORDER BY c.name COLLATE "C", c.id COLLATE "C"`
    : `SELECT c.id, c.name, c.severity, c.enabled, c.description,
              (SELECT count(*) FROM patrol_findings f WHERE f.check_id=c.id AND f.status IN ('open','ack')) AS open
         FROM patrol_checks c ORDER BY c.name, c.id`;
  const rows = await query(sql, []);
  return rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    severity: r.severity,
    enabled: Number(r.enabled),
    description: r.description ?? "",
    open: Number(r.open ?? 0),
  }));
}

/** #176 W1-PT1: read-only findings projection (PG COLLATE "C" tiebreak + LIMIT 200 parity with SQLite). */
export async function queryPatrolFindings(
  query: (sql: string, params?: unknown[]) => Promise<any[]>,
  dialect: "sqlite" | "pg",
  status?: string
): Promise<PatrolFindingRow[]> {
  const cleanStatus = typeof status === "string" ? status.trim() : "";
  const order = dialect === "pg" ? 'ORDER BY f.last_seen DESC, f.id COLLATE "C" ASC LIMIT 200' : "ORDER BY f.last_seen DESC, f.id ASC LIMIT 200";
  const sql = `SELECT f.id, c.name AS check_name, f.severity, f.status, f.row_key, f.first_seen, f.last_seen, f.note
         FROM patrol_findings f JOIN patrol_checks c ON c.id=f.check_id
        ${cleanStatus ? "WHERE f.status=?" : ""} ${order}`;
  const rows = await query(sql, cleanStatus ? [cleanStatus] : []);
  return rows.map((r: any) => ({
    id: r.id,
    check_name: r.check_name,
    severity: r.severity,
    status: r.status,
    row_key: r.row_key,
    first_seen: r.first_seen,
    last_seen: r.last_seen,
    note: r.note ?? "",
  }));
}

async function runPgPatrol(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const { ctx, asyncStore } = env;
  const usageProblem = patrolPgPreflight(action, rest, args.flags || {});
  if (usageProblem) { bad(ctx, usageProblem); return 2; }
  try {
    if (action === "list") {
      const checks = await queryPatrolChecks((sql, params) => asyncStore.query(sql, params), "pg");
      if (ctx.json) { emitJson(ctx, checks, 2); return 0; }
      table(ctx, checks, ["id", "name", "severity", "on", "open", "description"], ["id", "name", "severity", "enabled", "open", "description"]);
      return 0;
    }
    if (action === "findings") {
      const status = typeof args.flags?.status === "string" ? args.flags.status.trim() : "";
      const findings = await queryPatrolFindings((sql, params) => asyncStore.query(sql, params), "pg", status);
      if (ctx.json) { emitJson(ctx, findings, 2); return 0; }
      const cols = ["id", "check_name", "severity", "status", "row_key", "last_seen", "note"];
      table(ctx, findings, cols, cols);
      return 0;
    }
    bad(ctx, "patrol action is unavailable in PG mode");
    return 2;
  } catch {
    bad(ctx, pgFailure());
    return 1;
  }
}

/** Gate a check body: single SELECT, no statement separator, sane length. */
function selectProblem(sql: string): string | null {
  const body = sql.trim();
  if (!/^SELECT\s/i.test(body)) {
    return `patrol check sql must start with SELECT (returns violating rows; empty = pass) — got: ${body.slice(0, 60)}`;
  }
  if (body.includes(";")) {
    return "patrol check sql must be a single statement — semicolons are rejected";
  }
  if (body.length > 4000) {
    return "patrol check sql too long (>4000 chars)";
  }
  return null;
}

function patrolOrm(env: Env) { return env.pgUrl ? pgOrm(env) : sqliteOrm(env); }

export function run(env: Env, action: string, rest: string[], args: any): number | Promise<number> {
  const { ctx, store } = env;
  if (env.pgUrl && ["list", "findings"].includes(action)) return runPgPatrol(env, action, rest, args);
  const sev = String(args.flags.severity || "S2");

  switch (action) {
    case "add": {
      const name = rest[0];
      const sql = String(args.flags.sql || "");
      if (!name || !sql) {
        bad(ctx, 'usage: patrol add <name> --sql "SELECT ... " [--severity S1|S2|S3] [--desc "..."]');
        return 2;
      }
      if (!SEVERITIES.includes(sev as any)) {
        bad(ctx, `--severity must be one of ${SEVERITIES.join("|")} — got: ${sev}`);
        return 2;
      }
      const problem = selectProblem(sql);
      if (problem) { bad(ctx, problem); return 2; }
      return patrolOrm(env)
        .then((ds) => writes_patrolAdd(ds, { name, sql, severity: sev, description: String(args.flags.desc || "") }))
        .then((r: any): number => {
          const row = r.row ?? r;
          if (r.dup) {
            if (ctx.json) emitJson(ctx, { ...row, duplicate: true });
            else out(ctx, paint(C.yellow, `  ⚠ duplicate: patrol check '${row.name}' exists — sql unchanged (remove first: patrol rm ${row.name})`, ctx.color));
            return 0;
          }
          if (ctx.json) emitJson(ctx, row);
          else out(ctx, `  ✓ patrol check added: ${row.name}  [${row.severity}]`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, env.pgUrl ? pgFailure() : e?.message || String(e));
          return 1;
        });
    }

    case "rm": {
      const name = rest[0];
      if (!name) { bad(ctx, "usage: patrol rm <name>"); return 2; }
      return patrolOrm(env)
        .then((ds) => writes_patrolRm(ds, name))
        .then((r: any): number => {
          if (ctx.json) emitJson(ctx, r);
          else out(ctx, `  ✓ patrol check removed: ${r.name}  (findings cleared: ${r.findings})`);
          return 0;
        })
        .catch((e: any): number => { bad(ctx, env.pgUrl ? pgFailure() : e?.message || String(e)); return 1; });
    }

    case "list": {
      const checks = store.db.all(
        `SELECT c.id, c.name, c.severity, c.enabled, c.description,
                (SELECT count(*) FROM patrol_findings f WHERE f.check_id=c.id AND f.status IN ('open','ack')) AS open
           FROM patrol_checks c ORDER BY c.name, c.id`
      ) as any[];
      if (ctx.json) { emitJson(ctx, checks, 2); return 0; }
      table(ctx, checks, ["id", "name", "severity", "on", "open", "description"], ["id", "name", "severity", "enabled", "open", "description"]); // #239: header "on" shows the enabled column
      return 0;
    }

    case "run": {
      const only = String(args.flags.name || "");
      return (async (): Promise<number> => {
      const snapshot = env.pgUrl ? new DB(":memory:", { managed: true }) : undefined;
      try {
      if (snapshot) {
        if (!env.dbFile) throw new Error("PG workspace path is unavailable");
        await populatePgSnapshot(env, env.dbFile, snapshot);
      }
      const db = snapshot ?? store.db;
      const checks = db.all(
        `SELECT * FROM patrol_checks WHERE enabled=1 ${only ? "AND name=?" : ""}`,
        only ? [only] : []
      ) as any[];
      if (only && !checks.length) {
        bad(ctx, `patrol check not found (or disabled): ${only}`);
        return 1;
      }
        const results: any[] = [];
        let failedCheck = "";
        const ds = await patrolOrm(env);
        for (const c of checks) {
          let rows: any[] = [];
          try {
            rows = db.all(c.sql) as any[];
          } catch (e: any) {
            // a broken check must not take the run down — it becomes its own S1 finding
            rows = [{ check_error: String(e?.message || e).slice(0, 500) }];
            failedCheck = c.name;
          }
          const r = await writes_patrolRecord(ds, c.id, c.severity, rows);
          results.push({ name: c.name, severity: c.severity, ...r });
        }
        const openTotal = env.pgUrl ? Number((await env.asyncStore.query("SELECT count(*) AS n FROM patrol_findings WHERE status IN ('open','ack')"))[0]?.n ?? 0) : (db.get(
          `SELECT count(*) AS n FROM patrol_findings WHERE status IN ('open','ack')`
        ) as any)?.n ?? 0;
        if (ctx.json) {
          emitJson(ctx, { checks: results, open_total: openTotal, ...(failedCheck ? { failed_check: failedCheck } : {}) }, 2);
        } else {
          for (const r of results) {
            const flag = r.violations ? paint(C.red, String(r.violations), ctx.color) : paint(C.green, "0", ctx.color);
            out(ctx, `  ${r.name}  [${r.severity}]  violations: ${flag}  (new ${r.fresh} · reopened ${r.reopened} · auto-fixed ${r.auto_fixed})`);
          }
          out(ctx, openTotal
            ? paint(C.yellow, `  ⚠ open findings: ${openTotal} — patrol findings (disposition: patrol ack|fp|fix <id>)`, ctx.color)
            : paint(C.green, `  ✓ all clear — open findings: 0`, ctx.color));
          if (failedCheck) out(ctx, paint(C.red, `  ✗ check errored: ${failedCheck} (recorded as a finding)`, ctx.color));
        }
        return 0;
      } finally { snapshot?.closeStrict(); }
      })().catch((e: any): number => { bad(ctx, env.pgUrl ? pgFailure() : e?.message || String(e)); return 1; });
    }

    case "findings": {
      const status = String(args.flags.status || "");
      const findings = store.db.all(
        `SELECT f.id, c.name AS check_name, f.severity, f.status, f.row_key, f.first_seen, f.last_seen, f.note
           FROM patrol_findings f JOIN patrol_checks c ON c.id=f.check_id
          ${status ? "WHERE f.status=?" : ""} ORDER BY f.last_seen DESC, f.id ASC LIMIT 200`,
        status ? [status] : []
      ) as any[];
      if (ctx.json) { emitJson(ctx, findings, 2); return 0; }
      { const cols = ["id", "check_name", "severity", "status", "row_key", "last_seen", "note"]; table(ctx, findings, cols, cols); }
      return 0;
    }

    case "ack":
    case "fp":
    case "fix": {
      const id = rest[0];
      const note = String(args.flags.note || "");
      if (!id) { bad(ctx, `usage: patrol ${action} <finding-id> [--note "..."]`); return 2; }
      return patrolOrm(env)
        .then((ds) => writes_patrolDisposition(ds, id, action as "ack" | "fp" | "fix", note))
        .then((f: any): number => {
          if (ctx.json) emitJson(ctx, f);
          else out(ctx, `  ✓ ${id} → ${f.status}${note ? `  · ${note}` : ""}`);
          return 0;
        })
        .catch((e: any): number => { bad(ctx, env.pgUrl ? pgFailure() : e?.message || String(e)); return 1; });
    }

    default: {
      bad(ctx, 'usage: patrol add <name> --sql "SELECT ..." [--severity S1|S2|S3] | run [--name X] | list | findings [--status open|ack|fixed|fp] | ack|fp|fix <id> --note .. | rm <name>');
      return 2;
    }
  }
}
