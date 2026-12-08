import { sqliteOrm } from "../../../core/database/src/orm-access";
/** job group — batch + schedule. `job tick` is what cron/systemctl drives.
 *  Writes (add) run on the TypeORM write service (src/writes.ts). */
import { execSync } from "node:child_process";
import { Env } from "../../../core/database/src/types";
import { emitJson, ok, bad, out, table, paint, C, writeResult } from "../../../core/text/src/fmt";
import { nowIso } from "../../../core/text/src/text";

import { resolveProject, eventActor } from "../../../core/database/src/selection";
import { pgFailure } from "../../../core/database/src/pg-workspace";
import { jobAdd as writes_jobAdd, jobPruneRuns as writes_jobPruneRuns, jobRetire as writes_jobRetire } from "../../../research/pipeline/src/writes";
import { configGetNumber, specOf } from "./config";
import { sessionId } from "../../../core/database/src/selection";
import { jobFamilyStem, jobHealth, JobRunFacts, JobRunRow } from "../../../research/pipeline/src/lifecycle";

type JobAsyncReader = Pick<NonNullable<Env["asyncStore"]>, "query" | "queryOne" | "configValue">;

const JOB_USAGE = 'usage: job add <title> [--every <min> [--allow-frequent]|--at "YYYY-MM-DD HH:MM"|--manual] [--replaces <id|title>|--force] -- <command> | ' +
  "list | show <id|title> | run <id|title> | tick | enable|disable <id> | retire <id|title> --reason <why> | prune-runs [--keep N] [--apply] | logs";

/**
 * Whole-history run facts per job (review of f45596b): the failing streak (finished failures after the newest
 * success), the newest success time and the newest failure's output, aggregated in SQL so no run window can cut them.
 * "Newest" is the total order every other run view uses — started DESC, then id DESC — so runs that share a
 * started timestamp are split by id exactly as `job show` lists them (review of 008acc4).
 */
const NEWEST_OK = `SELECT r.job_id, r.id, r.started, COALESCE(NULLIF(r.finished,''), r.started) AS last_ok FROM runs r
  WHERE r.finished != '' AND r.rc = 0 AND r.id = (SELECT r2.id FROM runs r2 WHERE r2.job_id = r.job_id AND r2.finished != '' AND r2.rc = 0
    ORDER BY r2.started DESC, r2.id DESC LIMIT 1)`;
const STREAKS_SQL = `SELECT r.job_id, count(*) AS n FROM runs r LEFT JOIN (${NEWEST_OK}) o ON o.job_id = r.job_id
  WHERE r.finished != '' AND r.rc != 0 AND (o.id IS NULL OR r.started > o.started OR (r.started = o.started AND r.id > o.id))
  GROUP BY r.job_id`;
const ERRORS_SQL = `SELECT r.job_id, r.rc, r.output FROM runs r WHERE r.finished != '' AND r.rc != 0 AND r.id = (
  SELECT r2.id FROM runs r2 WHERE r2.job_id = r.job_id AND r2.finished != '' AND r2.rc != 0 ORDER BY r2.started DESC, r2.id DESC LIMIT 1)`;
const RUNS_ORDER_SQL = "SELECT job_id, started, finished, rc, output FROM runs ORDER BY started DESC, id DESC";
const RECENT_RUNS_SQL = "SELECT id, started, finished, rc, substr(output,1,200) AS output FROM runs WHERE job_id=? ORDER BY started DESC, id DESC LIMIT 10";
const LOGS_SQL = "SELECT r.id,j.title,r.started,r.rc,substr(r.output,1,120) AS output FROM runs r JOIN jobs j ON j.id=r.job_id ORDER BY r.started DESC, r.id DESC LIMIT ?";

function buildRunFacts(okRows: any[], streakRows: any[], errorRows: any[]): Map<string, JobRunFacts> {
  const facts = new Map<string, JobRunFacts>();
  const get = (id: string) => facts.get(id) ?? (facts.set(id, { streak: 0, last_ok: "", last_error: "" }), facts.get(id)!);
  for (const r of okRows) get(r.job_id).last_ok = r.last_ok;
  for (const r of streakRows) get(r.job_id).streak = Number(r.n);
  for (const r of errorRows) get(r.job_id).last_error = String(r.output || `rc=${r.rc}`);
  return facts;
}

function groupRunsByJob(rows: any[], perJob = 20): Map<string, JobRunRow[]> {
  const by = new Map<string, JobRunRow[]>();
  for (const r of rows) {
    const list = by.get(r.job_id) ?? [];
    if (list.length < perJob) list.push({ ...r, rc: r.rc === null || r.rc === undefined ? null : Number(r.rc) });
    by.set(r.job_id, list);
  }
  return by;
}

function shapeJobViews(rows: any[], runs: Map<string, JobRunRow[]>, facts: Map<string, JobRunFacts>, failing: number, now: number): Array<Record<string, any>> {
  return rows.map((j) => {
    const norm = { ...j, every_minutes: Number(j.every_minutes ?? 0), enabled: Number(j.enabled ?? 0), runs: Number(j.runs ?? 0) };
    return {
      id: norm.id, title: norm.title, command: norm.command, every: norm.every_minutes, at: norm.at, enabled: norm.enabled, runs: norm.runs,
      last_run: norm.last_run, status: norm.status, created: norm.created, project_id: norm.project_id ?? "", owner: norm.owner ?? "",
      ...jobHealth(norm, runs.get(norm.id) ?? [], now, failing, facts.get(norm.id) ?? { streak: 0, last_ok: "", last_error: "" }),
    };
  });
}

function renderJobList(ctx: Env["ctx"], rows: Array<Record<string, any>>): number {
  if (ctx.json) { emitJson(ctx, rows, 2); return 0; }
  table(ctx, rows, ["id", "title", "every", "at", "on", "runs", "last_run", "health"], [
    "id", "title", "every", "at", "enabled", "runs", "last_run", "health",
  ]);
  return 0;
}

function renderJobShow(ctx: Env["ctx"], shown: Record<string, any>, recent: any[]): number {
  if (ctx.json) { emitJson(ctx, { ...shown, recent_runs: recent }, 2); return 0; }
  for (const k of ["id", "title", "command", "every", "at", "enabled", "status", "health", "consecutive_failures", "last_ok", "last_error", "next_due", "runs", "last_run", "last_actor", "project_id", "owner"])
    out(ctx, `  ${k.padEnd(21)} ${shown[k] === "" || shown[k] === undefined ? "—" : String(shown[k])}`);
  out(ctx, `  recent runs`);
  for (const r of recent) out(ctx, `    ${r.started}  rc=${r.rc ?? "…"}  ${String(r.output || "").replace(/\s+/g, " ").slice(0, 100)}`);
  return 0;
}

function renderJobLogs(ctx: Env["ctx"], rows: any[]): number {
  table(ctx, rows, ["id", "job", "started", "rc", "output"], ["id", "title", "started", "rc", "output"]);
  return 0;
}

function runFacts(env: Env): Map<string, JobRunFacts> {
  return buildRunFacts(env.db.all(NEWEST_OK) as any[], env.db.all(STREAKS_SQL) as any[], env.db.all(ERRORS_SQL) as any[]);
}

/** Each job's newest runs (newest first), for health. One query, grouped in memory. */
function runsByJob(env: Env, perJob = 20): Map<string, JobRunRow[]> {
  return groupRunsByJob(env.db.all(RUNS_ORDER_SQL) as any[], perJob);
}

/** Session that last wrote an event about this row (#220 item 12) — names somebody even when no owner is set. */
export function lastActor(env: Env, entityId: string): string {
  return (env.db.get("SELECT actor FROM events WHERE entity_id=? ORDER BY rowid DESC LIMIT 1", [entityId]) as any)?.actor ?? "";
}

/** PG-safe equivalent of lastActor(): uses seq/ts/id ordering instead of SQLite rowid (#176 W1-J1). */
export async function lastActorAsync(asyncStore: Pick<JobAsyncReader, "queryOne">, entityId: string): Promise<string> {
  const row = await asyncStore.queryOne("SELECT actor FROM events WHERE entity_id=? ORDER BY seq DESC NULLS LAST, ts DESC, id DESC LIMIT 1", [entityId]);
  return (row as any)?.actor ?? "";
}

/** Job rows as `job list --json` / `job show` expose them (#220): the stored row, its command, and derived health. */
export function jobViews(env: Env, projectId?: string, now = Date.now()): Array<Record<string, any>> {
  const failing = configGetNumber(env.db, "job.failing_runs");
  // health reads whole-history facts (streak, last_ok, last_error) from SQL; the run window is only a fallback
  const runs = runsByJob(env, Math.max(20, failing + 1));
  const facts = runFacts(env);
  // #258: attribution columns travel; an explicit project narrows to that project's rows.
  const rows = projectId === undefined
    ? (env.db.all("SELECT * FROM jobs ORDER BY created, id") as any[])
    : (env.db.all("SELECT * FROM jobs WHERE project_id=? ORDER BY created, id", [projectId]) as any[]);
  return shapeJobViews(rows, runs, facts, failing, now);
}

/** Dialect-neutral async job views for PG read paths (#176 W1-J1). */
export async function jobViewsAsync(asyncStore: JobAsyncReader, projectId?: string, now = Date.now()): Promise<Array<Record<string, any>>> {
  const fallbackStr = specOf("job.failing_runs")?.def ?? "3";
  const rawFailing = Number(await asyncStore.configValue("job.failing_runs", fallbackStr));
  const failing = Number.isFinite(rawFailing) ? rawFailing : Number(fallbackStr);
  const okRows = await asyncStore.query(NEWEST_OK);
  const streakRows = await asyncStore.query(STREAKS_SQL);
  const errorRows = await asyncStore.query(ERRORS_SQL);
  const runRows = await asyncStore.query(RUNS_ORDER_SQL);
  const jobRows = projectId === undefined
    ? await asyncStore.query("SELECT * FROM jobs ORDER BY created, id")
    : await asyncStore.query("SELECT * FROM jobs WHERE project_id=? ORDER BY created, id", [projectId]);
  return shapeJobViews(jobRows, groupRunsByJob(runRows, Math.max(20, failing + 1)), buildRunFacts(okRows, streakRows, errorRows), failing, now);
}

export function run(env: Env, action: string, rest: string[], args: any): number | Promise<number> {
  const { ctx, store } = env;

  switch (action) {
    case "add": {
      const title = rest[0];
      let command = rest.slice(1).join(" ");
      // Flags placed after the `--` separator land inside the command string
      // (e.g. `job add t -- "cmd" --every 60`). Pull them back out so both
      // `job add t --every 60 -- "cmd"` and the trailing form work.
      let every = Number(args.flags.every || 0);
      let at = String(args.flags.at || "");
      const tailEvery = /\s--every(?:=|\s+)?(\d+)\s*$/.exec(command);
      if (tailEvery) {
        every = Number(tailEvery[1]);
        command = command.slice(0, tailEvery.index).trim();
      }
      // Shim-proof: on Windows the npm .cmd shim re-splits space-bearing flag
      // values, so the quoted pre-`--` form reaches us as loose words inside
      // the command. Accept a bare `YYYY-MM-DD HH:MM[:SS]` (also `T`-joined)
      // at the tail so both platforms parse.
      const tailAt =
        /\s--at(?:=|\s+)?("[^"]*"|'[^']*'|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?|\S+)\s*$/.exec(command);
      if (tailAt) {
        at = tailAt[1].replace(/^["']|["']$/g, "");
        command = command.slice(0, tailAt.index).trim();
      }
      if (!title || !command) {
        bad(ctx, 'usage: job add <title> [--every <min>|--at "YYYY-MM-DD HH:MM"|--manual] -- <command>');
        return 2;
      }
      const manual = args.flags.manual === true || args.flags.manual === "true";
      const allowFrequent = args.flags["allow-frequent"] === true || args.flags["allow-frequent"] === "true";
      // #220 J4: a job with no schedule never runs on tick. It used to land silently as "manual" (every=0) — the
      // 0.114.4 misregistration shape — so it now has to be declared.
      if (manual && (every || at)) {
        bad(ctx, `--manual means no schedule; drop --every/--at, or drop --manual — ${JOB_USAGE}`);
        return 2;
      }
      if (!every && !at && !manual) {
        const leftover = /--every\b|--at\b/.test(command) ? " (a schedule-shaped token is still inside the command: move --every/--at before --)" : "";
        bad(ctx, `job add needs a schedule: --every <min> or --at "YYYY-MM-DD HH:MM", or --manual for a job run only by \`job run\`${leftover}`);
        return 2;
      }
      const floor = configGetNumber(env.db, "job.min_every_minutes");
      if (every > 0 && floor > 0 && every < floor && !allowFrequent) {
        bad(ctx, `--every ${every} is below job.min_every_minutes (${floor}); pass --allow-frequent if this cadence is intended`);
        return 2;
      }
      // F1/F3 (0.114.4, fdc757f6 09:25): the tail pull is a compatibility
      // heuristic — when the command string still carries a schedule-shaped
      // token (e.g. `--every 1440 --json`; the suffix token breaks the
      // end-of-string pull), the row must not land as a silent manual job.
      // Warn, do not reject: any command may legitimately own a same-named flag.
      const scheduleDiagnostics: string[] = [];
      if (/--every\b|--at\b/.test(command)) {
        const schedule = every ? `every ${every} min` : at ? `at ${at}` : "manual(every=0)";
        const warning = `schedule 形 token 残留命令串内，本 job 已按 ${schedule} 注册；若意图是调度，请把 --every 移到 -- 之前`;
        scheduleDiagnostics.push(warning);
        if (!ctx.json) console.error(paint(C.yellow, `  ! ${warning}`, ctx.color));
      }
      const force = args.flags.force === true || args.flags.force === "true";
      if (args.flags.replaces === true) { bad(ctx, `--replaces needs <id|title> — ${JOB_USAGE}`); return 2; }
      const replaces = args.flags.replaces !== undefined ? String(args.flags.replaces) : "";
      if (replaces && force) { bad(ctx, `--replaces retires the old job, --force keeps both: pick one — ${JOB_USAGE}`); return 2; }
      // #220 item 11: an upgrade must not leave the old version running beside the new one ("version family").
      if (!force) {
        const stem = jobFamilyStem(title);
        const kin = (store.db.all("SELECT id, title, status FROM jobs WHERE status != 'retired'") as any[])
          .filter((j) => j.title !== title && jobFamilyStem(j.title) === stem);
        if (replaces) {
          const old = store.db.get("SELECT id, title, status FROM jobs WHERE id=? OR title=?", [replaces, replaces]) as any;
          if (!old) { bad(ctx, `--replaces: job not found: ${replaces}`); return 1; }
          if (old.status === "retired") { bad(ctx, `--replaces: job ${old.title} is already retired`); return 1; }
          const left = kin.filter((j) => j.id !== old.id);
          if (left.length) { bad(ctx, `job ${title} still shares a family with ${left.map((j) => `${j.title} (${j.id})`).join(", ")} — retire those too, or pass --force to keep them`); return 2; }
        } else if (kin.length) {
          bad(ctx, `job ${title} is another version of ${kin.map((j) => `${j.title} (${j.id})`).join(", ")}: pass --replaces <id|title> to retire the old one in the same step, or --force to keep both`);
          return 2;
        }
      }
      // #258: attribution — explicit --project wins, else the session selection; --owner wins, else the session actor.
      const sel = resolveProject(env.db, args.flags.project ? String(args.flags.project) : undefined);
      if ((args.flags.project || sel.name) && !sel.id) { bad(ctx, "project not found: " + (args.flags.project || sel.name)); return 1; }
      // #258 review①: the fallback is the event actor — same as events record (selection.ts eventActor, "cli" default).
      const owner = args.flags.owner ? String(args.flags.owner) : eventActor();
      return sqliteOrm(env)
        .then((ds) => writes_jobAdd(ds, { title, command, every, at, force, replaces, projectId: sel.id || "", owner }))
        .then((r): number => {
          if (ctx.json) {
            emitJson(ctx, {
                ...r.row,
                ...(r.dup ? { duplicate: true } : {}),
                ...(scheduleDiagnostics.length ? { diagnostics: scheduleDiagnostics } : {}),
              }, 2);
            return 0;
          }
          writeResult(ctx, r as any, (row) => `job registered: ${row.id}  ${row.title}`);
          if (!ctx.json) {
            out(ctx, paint(C.dim, `  command:  ${r.row.command}`, ctx.color));
            out(ctx, paint(C.dim, `  schedule: ${r.row.every_minutes ? `every ${r.row.every_minutes} min` : r.row.at || "manual"}`, ctx.color));
          }
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, e?.message || String(e));
          return 1;
        });
    }
    case "list": {
      if (env.pgUrl && env.asyncStore) {
        return (async (): Promise<number> => {
          let listProject: string | undefined;
          if (args.flags.project !== undefined) {
            const raw = String(args.flags.project);
            const name = raw || (await env.asyncStore!.pgProjectSelection()).name;
            const proj = name ? await env.asyncStore!.projectByName(name) : null;
            if (!proj?.id) { bad(ctx, "project not found: " + args.flags.project); return 1; }
            listProject = String(proj.id);
          }
          return renderJobList(ctx, await jobViewsAsync(env.asyncStore!, listProject));
        })().catch(() => { bad(ctx, pgFailure()); return 1; });
      }
      // #258: --project <name|id> narrows the list to that project's jobs (rc=1 when the name matches nothing).
      let listProject: string | undefined;
      if (args.flags.project !== undefined) {
        const sel = resolveProject(env.db, String(args.flags.project));
        if (!sel.id) { bad(ctx, "project not found: " + args.flags.project); return 1; }
        listProject = sel.id;
      }
      return renderJobList(ctx, jobViews(env, listProject));
    }
    case "show": {
      if (!rest[0]) { bad(ctx, `job show needs <id|title> — ${JOB_USAGE}`); return 2; }
      if (env.pgUrl && env.asyncStore) {
        return (async (): Promise<number> => {
          const j = (await jobViewsAsync(env.asyncStore!)).find((r) => r.id === rest[0] || r.title === rest[0]);
          if (!j) { bad(ctx, `job not found: ${rest[0]}`); return 1; }
          const rawRecent = await env.asyncStore!.query(RECENT_RUNS_SQL, [j.id]);
          const actor = await lastActorAsync(env.asyncStore!, j.id);
          const recent = rawRecent.map((r: any) => ({ ...r, rc: r.rc === null || r.rc === undefined ? null : Number(r.rc) }));
          return renderJobShow(ctx, { ...j, last_actor: actor }, recent);
        })().catch(() => { bad(ctx, pgFailure()); return 1; });
      }
      const j = jobViews(env).find((r) => r.id === rest[0] || r.title === rest[0]);
      if (!j) { bad(ctx, `job not found: ${rest[0]}`); return 1; }
      const recent = store.db.all(RECENT_RUNS_SQL, [j.id]);
      return renderJobShow(ctx, { ...j, last_actor: lastActor(env, j.id) }, recent as any[]);
    }
    case "retire": {
      if (!rest[0] || typeof args.flags.reason !== "string" || !args.flags.reason.trim()) {
        bad(ctx, `job retire needs <id|title> and --reason "<why>" — ${JOB_USAGE}`);
        return 2;
      }
      return sqliteOrm(env)
        .then((ds) => writes_jobRetire(ds, rest[0], String(args.flags.reason)))
        .then((r): number => {
          if (ctx.json) { emitJson(ctx, { ...r.row, ...(r.dup ? { duplicate: true } : {}) }, 2); return 0; }
          writeResult(ctx, r as any, (row) => `job retired: ${row.id}  ${row.title}  (disabled; history kept)`);
          return 0;
        })
        .catch((e: any): number => { bad(ctx, e?.message || String(e)); return 1; });
    }
    case "prune-runs": {
      const keepRaw = args.flags.keep;
      const keep = keepRaw === undefined ? configGetNumber(env.db, "job.keep_runs") : Number(keepRaw);
      if (!Number.isInteger(keep) || keep < 1) { bad(ctx, `--keep must be a whole number ≥ 1 — ${JOB_USAGE}`); return 2; }
      const apply = args.flags.apply === true || args.flags.apply === "true";
      return sqliteOrm(env)
        .then((ds) => writes_jobPruneRuns(ds, keep, apply))
        .then((r): number => {
          if (ctx.json) { emitJson(ctx, { keep, apply, ...r }, 2); return 0; }
          const total = r.jobs.reduce((n, j) => n + j.prune, 0);
          table(ctx, r.jobs, ["id", "title", "total", "prune"], ["id", "title", "total", "prune"]);
          if (apply) ok(ctx, `deleted ${r.deleted} run row(s) beyond the newest ${keep} per job`);
          else out(ctx, paint(C.dim, `  dry run: ${total} run row(s) beyond the newest ${keep} per job would be deleted — add --apply to delete`, ctx.color));
          return 0;
        })
        .catch((e: any): number => { bad(ctx, e?.message || String(e)); return 1; });
    }
    case "run": {
      if (!rest[0]) {
        bad(ctx, "usage: job run <jobId|title>");
        return 2;
      }
      const j = store.db.get("SELECT * FROM jobs WHERE id=? OR title=?", [rest[0], rest[0]]);
      if (!j) {
        bad(ctx, `job not found: ${rest[0]}`);
        return 1;
      }
      execute(env, j);
      return 0;
    }
    case "tick": {
      return withTickLock(env, () => {
        const staleMin = configGetNumber(env.db, "job.stale_minutes");
        const reaped = store.jobReapStuck(staleMin);
        if (reaped) out(ctx, paint(C.yellow, `  ! reaped ${reaped} stuck run(s) (killed mid-run, >${staleMin}min)`, ctx.color));
        const due = store.jobDue();
        if (!due.length) {
          out(ctx, paint(C.dim, "  nothing due", ctx.color));
          return 0;
        }
        const limit = Math.max(1, configGetNumber(env.db, "job.failing_runs"));
        for (const j of due) {
          execute(env, j);
          // #220 item 13: a failing streak stops itself instead of failing on every tick (an audited job ran 70 times
          // red). Suspended = disabled + status suspended + event; doctor fails until someone re-enables or retires it.
          const recent = store.db.all("SELECT rc FROM runs WHERE job_id=? AND finished != '' ORDER BY started DESC, id DESC LIMIT ?", [j.id, limit]) as any[];
          if (recent.length >= limit && recent.every((r) => r.rc !== 0)) {
            store.db.run("UPDATE jobs SET enabled=0, status='suspended' WHERE id=?", [j.id]);
            store.log("job.suspend", "job", j.id, `${limit} consecutive failures — suspended; fix it and job enable, or job retire`);
            out(ctx, paint(C.yellow, `  ! suspended ${j.title}: ${limit} consecutive failures (job show ${j.id})`, ctx.color));
          }
        }
        return 0;
      });
    }
    case "disable": {
      if (!rest[0]) {
        bad(ctx, "usage: job disable <jobId|title>");
        return 2;
      }
      const r = store.db.run("UPDATE jobs SET enabled=0 WHERE id=? OR title=?", [rest[0], rest[0]]);
      if (!r.changes) {
        bad(ctx, `job not found: ${rest[0]}`);
        return 1;
      }
      ok(ctx, `job disabled: ${rest[0]}`);
      return 0;
    }
    case "enable": {
      if (!rest[0]) {
        bad(ctx, "usage: job enable <jobId|title>");
        return 2;
      }
      // #220: retired is terminal and a one-shot that ran is done — enabling either would run it again while it still
      // reads retired/done (review of f509022). Register a new job instead.
      const cur = store.db.get("SELECT title, status FROM jobs WHERE id=? OR title=?", [rest[0], rest[0]]) as any;
      if (cur && (cur.status === "retired" || cur.status === "done")) {
        bad(ctx, `job ${cur.title} is ${cur.status} and stays so — register a new job instead (job add …)`);
        return 1;
      }
      // #220 item 13: enabling re-arms a suspended job — its old failing streak counts again only if a new run fails.
      const r = store.db.run("UPDATE jobs SET enabled=1, status=CASE WHEN status='suspended' THEN 'pending' ELSE status END WHERE id=? OR title=?", [rest[0], rest[0]]);
      if (!r.changes) {
        bad(ctx, `job not found: ${rest[0]}`);
        return 1;
      }
      ok(ctx, `job enabled: ${rest[0]}`);
      return 0;
    }
    case "logs": {
      const rawLimit = args.flags.limit === undefined || args.flags.limit === "" ? 10 : Number(args.flags.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.trunc(rawLimit) : 10;
      if (env.pgUrl && env.asyncStore) {
        return env.asyncStore.query(LOGS_SQL, [limit])
          .then((rows) => renderJobLogs(ctx, rows.map((r: any) => ({ ...r, rc: r.rc === null || r.rc === undefined ? null : Number(r.rc) }))))
          .catch(() => { bad(ctx, pgFailure()); return 1; });
      }
      return renderJobLogs(ctx, store.db.all(LOGS_SQL, [limit]) as any[]);
    }
    case "":
      out(ctx, paint(C.dim, `  ${JOB_USAGE}`, ctx.color));
      return 0;
    default:
      bad(ctx, `unknown job action: ${action}`);
      return 2;
  }
}

/** Worker-level session id for a job run (K3 0.106.0). The job runner is a
 *  process boundary: each JOB gets its own session namespace, so two different
 *  jobs under one DSH session cannot flip each other's session-scoped
 *  selection. Concurrent runs of the SAME job share the id (same job ⇒ same
 *  namespace); that is intentional — the guarantee is per-job isolation, not
 *  per-run. Nested workers keep appending (`<parent>/<job>/<run>`), so the
 *  chain stays traceable.
 *
 *  GitHub #7 余项: the parent MUST come from the selection bucket (`sessionId()`,
 *  default "default"), not the event-actor fallback ("cli"). A plain shell has
 *  no YGL_SESSION; `project use` then writes `current_project@default`, so a
 *  worker parented "cli" climbs a bucket nobody wrote and the job still dies
 *  "ambiguous project". Selection and audit identity are different namespaces. */
export function workerSessionId(jobId: string, parent = sessionId()): string {
  return `${parent}/${jobId}`;
}

function execute(env: Env, job: any): void {
  const { ctx, store } = env;
  const runId = store.jobStart(job.id);
  let rc = 0;
  let output = "";
  const started = Date.now();
  try {
    // 0.83: the runner process itself holds the app-level write lock; a job
    // command that invokes ygl-trees again would collide with its own parent
    // (self-deadlock — every `ygl-trees …` job failed rc=1 "locked"). Children
    // boot lock-free like webui serve: WAL already permits concurrent readers
    // and serializes writers at the SQLite layer.
    output = execSync(job.command, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600_000,
      env: { ...process.env, YGL_SERVE: "1", YGL_SESSION: workerSessionId(job.id), YGL_JOB_ID: job.id },
    });
    rc = 0;
  } catch (e: any) {
    rc = typeof e?.status === "number" ? e.status : 1;
    output = `${e?.stdout || ""}${e?.stderr || ""}${e?.message || ""}`;
  }
  const ms = Date.now() - started;
  store.jobFinish(runId, rc, output);
  // #220: a one-shot (`at`, no every) job is finished once it has run — disable it so it stops lingering enabled.
  if (job.at && !(Number(job.every_minutes) > 0)) {
    const status = rc === 0 ? "done" : "failed";
    store.db.run("UPDATE jobs SET enabled=0, status=? WHERE id=?", [status, job.id]);
    store.log("job.settle", "job", job.id, `one-shot ran (${job.at}) → ${status}, disabled`);
  }
  if (rc === 0) ok(ctx, `${job.title}  ok  ${ms}ms`);
  else bad(ctx, `${job.title}  rc=${rc}  ${output.slice(0, 160)}`);
  store.log("job.run", "job", job.id, `rc=${rc} ${nowIso()}`);
}

/**
 * Concurrency guard for `job tick`: mkdir-based lock (same primitive the
 * WASM sqlite VFS uses). A lock older than 15 minutes is considered stale
 * (crashed holder) and stolen. Never blocks: a live lock means another tick
 * is running, so we skip — cron will call again.
 */
function withTickLock(env: Env, fn: () => number): number {
  const { ctx } = env;
  const fs = require("node:fs");
  const path = require("node:path");
  const lockDir = path.join(env.home, "tick.lock");

  const tryAcquire = (): boolean => {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, "info"), `${process.pid} ${new Date().toISOString()}`);
      return true;
    } catch (e: any) {
      if (e?.code === "EEXIST") return false;
      return true; // unrelated fs error: proceed unlocked rather than block cron
    }
  };

  let locked = tryAcquire();
  if (!locked) {
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lockDir).mtimeMs > 15 * 60_000;
    } catch {
      stale = false;
    }
    if (stale) {
      fs.rmSync(lockDir, { recursive: true, force: true });
      locked = tryAcquire();
      if (locked) out(ctx, paint(C.yellow, "  ! stole stale tick.lock (holder crashed >15min ago)", ctx.color));
    }
  }
  if (!locked) {
    out(ctx, paint(C.yellow, "  another job tick is running; skipping (cron will retry)", ctx.color));
    return 0;
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}
