import { requireOrm, sqliteOrm } from "../../../core/database/src/orm-access";
/** project group — one project = one research thread.
 *  `project show` is the TypeORM pilot (src/orm.ts): async command, output
 *  shape identical to the previous raw-SQL implementation. */
import { Env } from "../../../core/database/src/types";
import { emitJson, ok, bad, out, head, table, show, paint, C, ack } from "../../../core/text/src/fmt";

import { pgFailure } from "../../../core/database/src/pg-workspace";
import { resolveProject, ambiguousProject, projectSample, projectCount, sessionId } from "../../../core/database/src/selection";
import { PgWriteError as writes_PgWriteError, projectArchive as writes_projectArchive, projectCreate as writes_projectCreate, projectDeleteEmpty as writes_projectDeleteEmpty, projectRestore as writes_projectRestore, projectStatusPg as writes_projectStatusPg, projectUsePg as writes_projectUsePg } from "../../pipeline/src/writes";
import { Project } from "../../pipeline/src/entities";

export function run(env: Env, action: string, rest: string[], args: any): number | Promise<number> {
  const { ctx, store } = env;
  const name = rest[0];
  if (env.pgUrl) return runPgProject(env, action, rest, args);

  /** Report ③-3: selection changes are events (session-tagged) — see the
   *  twin helper in techtree/model/src/cmds.ts for the rationale. */
  function logSelectionEvent(kind: "project.use", projName: string): void {
    try {
      store.db.run(
        "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
        [
          `ev${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          new Date().toISOString(),
          process.env.YGL_SESSION || "cli",
          kind,
          "project",
          projName,
          JSON.stringify({ name: projName, session: process.env.YGL_SESSION || "cli" }),
          "info",
        ]
      );
    } catch { /* telemetry only */ }
  }

  switch (action) {
    case "new": {
      if (!name) {
        bad(ctx, "missing project name");
        return 2;
      }
      const question = String(args.flags.q || args.flags.question || "");
      // Feedback confirmation ②: auto-selecting the new project silently
      // re-points every flag-less command away from prior work — say so.
      // R16.2: selection is session-scoped now; compare against this
      // session's prior choice.
      const prior = store.db.metaGet(`current_project@${sessionId()}`);
      const priorHint = prior && prior !== name
        ? `  (prior project '${prior}' is no longer selected — project use ${prior} to switch back)`
        : "";
      // #44 F1: a flag-less (sid-less) process shares the "default" bucket. In a
      // multi-project workspace `project new` re-points every other sid-less
      // agent — state it in the JSON face too, not just in human output.
      const sid = sessionId();
      return sqliteOrm(env)
        .then((ds) => writes_projectCreate(ds, name, question))
        .then((p): number => {
          logSelectionEvent("project.use", p.name);
          // count AFTER creation: the workspace is now multi-project if it was
          // not before, which is exactly when the shared bucket bites.
          const sharedWarning = sid === "default" && projectCount(store.db) > 1
            ? `selection written to the shared "default" bucket (prior: ${prior || "none"}); every session-less agent now resolves to '${p.name}' — pin with --project or YGL_SESSION`
            : undefined;
          if (sharedWarning && !ctx.json) {
            out(ctx, paint(C.yellow, `  ! ${sharedWarning}`, ctx.color));
          }
          ack(
            ctx,
            {
              ...p,
              selected: p.name,
              prior: prior || null,
              session: sid,
              ...(sharedWarning ? { selection_warning: sharedWarning } : {}),
            },
            p?.duplicate === true
              ? `project exists, selected: ${p.name}  (duplicate, not re-created)${priorHint}`
              : `project created and selected: ${p.name}${priorHint}`
          );
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, e?.message || String(e));
          return 1;
        });
    }
    case "list": {
      const rows = store.projectList();
      // R16: mark by the resolved selection — but only sources that would
      // AUTHORIZE a project-scoped command (flag/env/session/only). A global
      // pointer or no selection does not authorize `research *`, so marking a
      // project current there would contradict the strict gate (review P2).
      const sel = resolveProject(store.db, undefined);
      const authorizes =
        sel.source === "flag" || sel.source === "env" || sel.source === "session" || sel.source === "only";
      const cur = authorizes ? sel.name : null;
      // #82（验证席 d）：archived 永不标 current（软删项目不是工作目标）
      const marked = rows.map((r: any) => ({ ...r, current: r.name === cur && String(r.status || "active") !== "archived" }));
      table(ctx, marked, ["project", "status", "src", "claims", "artifacts", "updated"], [
        "name",
        "status",
        "sources",
        "claims",
        "artifacts",
        "updated",
      ]);
      return 0;
    }
    case "use": {
      if (!name) {
        bad(ctx, "missing project name");
        return 2;
      }
      const found = store.projectByName(name) as any;
      if (!found) {
        bad(ctx, `project not found: ${name}`);
        return 1;
      }
      // #82（验证席 direct-08d214ee b）：归档项目默认**拒选**——要显式 --archived 才选（只读巡查用）。
      if (String(found.status || "active") === "archived" && args.flags.archived !== true && args.flags.archived !== "true") {
        bad(ctx, `project ${name} is archived — run: ygl-trees project restore ${name}   (or pass --archived to select it for read-only inspection)`);
        return 1;
      }
      // R16.2: default writes the session key (parallel sessions no longer
      // steal each other's selection); --global is the explicit opt-in that
      // writes the migration-fallback pointer.
      const scope = args.flags.global === true || args.flags.global === "true" ? "global" : "session";
      const sid = sessionId();
      const prior = store.db.metaGet(scope === "global" ? "current_project" : `current_project@${sid}`);
      store.db.metaSet(scope === "global" ? "current_project" : `current_project@${sid}`, name);
      logSelectionEvent("project.use", name);
      // #44 F1: the JSON face of `project use` must show what it replaced and
      // whether the selection landed in the shared "default" bucket.
      const sharedWarning = scope === "session" && sid === "default" && projectCount(store.db) > 1
        ? `selection written to the shared "default" bucket; every session-less agent now resolves to '${name}' — pin with --project or YGL_SESSION`
        : undefined;
      if (sharedWarning && !ctx.json) {
        out(ctx, paint(C.yellow, `  ! ${sharedWarning}`, ctx.color));
      }
      ack(
        ctx,
        { project: name, scope, session: sid, selected: name, prior: prior || null, ...(sharedWarning ? { selection_warning: sharedWarning } : {}) },
        `now using: ${name}  (${scope} selection${scope === "session" ? ` — session ${sid.slice(0, 8)}` : ""})`
      );
      // 0.87 (user ruling m07308): bare shells share the "default" session
      // key — parallel terminals on different projects would stomp each
      // other. Explicit pinning is first-class; env identity is the fallback.
      if (!ctx.json && scope === "session" && sessionId() === "default" && projectCount(store.db) > 1) {
        out(ctx, paint(C.dim, `hint: shells without a session id share one "default" selection — parallel sessions on different projects interfere.`, ctx.color));
        out(ctx, paint(C.dim, `      pin explicitly (recommended): ygl-trees <cmd> --project ${name} · or isolate this shell: export YGL_SESSION=<name>`, ctx.color));
      }
      return 0;
    }
    case "rm": {
      // #82（总工裁 direct-a7b1e30a；复核 direct-9ea58cd0 B）：软删默认、**拒绝并列资产计数、不级联**。
      // 有资产 → 点名计数（claims/evidence/sources/queries/artifacts/trees 各 N）→ rc1；
      // 用户自行迁移/清理后再删。--force 只对**空项目**做硬删（级联在 agent 批量脚本下是灾难放大器）。
      const name = rest[0] || String(args.flags.project || args.flags.p || "");
      if (!name) {
        bad(ctx, RM_USAGE);
        return 2;
      }
      const resolved = store.projectByName(name);
      if (!resolved) {
        bad(ctx, `project not found: ${name}`);
        return 1;
      }
      const counts: Record<string, number> = {};
      for (const t of ["queries", "sources", "evidence", "claims", "artifacts", "trees"]) {
        const r = store.db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id=?`, [resolved.id]) as any;
        counts[t] = Number(r?.n ?? 0);
      }
      const named = namedCounts(counts);
      if (!args.flags.force) {
        return sqliteOrm(env)
          .then((ds) => writes_projectArchive(ds, resolved.name))
          .then((r): number => {
            // 归档即退出选择：清会话桶 **和 global 指针**（#110 P2：只清会话时，
            // `project use p --global` 残留的全局指针仍解析到归档项目，配合破坏动词成组合洞）
            const key = `current_project@${sessionId()}`;
            if (store.db.metaGet(key) === resolved.name) store.db.metaSet(key, "");
            if (store.db.metaGet("current_project") === resolved.name) store.db.metaSet("current_project", "");
            if (ctx.json) {
              emitJson(ctx, { ...r, soft: true, remaining: counts }, 2);
              return 0;
            }
            sayArchived(ctx, resolved.name, counts);
            return 0;
          });
      }
      if (named) {
        // 非空 + --force = 拒绝（无级联），按类型点名
        bad(ctx, `project not empty — refusing hard delete (no cascade): ${named}. Migrate or clean them first, or use the default soft delete (drop --force)`);
        return 1;
      }
      return sqliteOrm(env)
        .then((ds) => writes_projectDeleteEmpty(ds, resolved.name))
        .then((r): number => {
          if ((r as any).refused) {
            bad(ctx, `project not empty — refusing hard delete (no cascade): ${Object.entries((r as any).counts || {}).filter(([, n]) => Number(n) > 0).map(([t, n]) => `${t} ${n}`).join(" · ")}`);
            return 1;
          }
          if (ctx.json) {
            emitJson(ctx, { ...r, deleted: true }, 2);
            return 0;
          }
          ok(ctx, `project deleted: ${resolved.name}  (was empty)`);
          return 0;
        });
    }
    case "restore": {
      // #82（监督席 direct-d41b913e ②：报错指路死胡同）：归档不是单向——restore 把 status 拨回 active。
      const nm = rest[0] || String(args.flags.project || args.flags.p || "");
      if (!nm) {
        bad(ctx, RESTORE_USAGE);
        return 2;
      }
      const found = store.projectByName(nm) as any;
      if (!found) {
        bad(ctx, `project not found: ${nm}`);
        return 1;
      }
      return sqliteOrm(env)
        .then((ds) => writes_projectRestore(ds, found.name))
        .then((r: any): number => {
          if (ctx.json) {
            emitJson(ctx, r, 2);
            return 0;
          }
          ok(ctx, restoredLine(found.name));
          return 0;
        });
    }
    case "show": {
      // R16.3: project show is project-scoped — same strict gate as research.
      const sel = resolveProject(
        store.db,
        args.flags.p ?? args.flags.project ? String(args.flags.p ?? args.flags.project) : undefined
      );
      if (ambiguousProject(store.db, sel)) {
        bad(
          ctx,
          `ambiguous project: ${projectCount(store.db)} projects in workspace; pass --project <name> or run ygl-trees project use <name>; projects: ${projectSample(store.db).join(", ")}`
        );
        return 2;
      }
      if (!sel.name) {
        bad(ctx, "no project selected; run: ygl-trees project new <name>");
        return 1;
      }
      const resolved = store.projectByName(sel.name);
      if (!resolved) {
        bad(ctx, `project not found: ${sel.name}`);
        return 1;
      }
      return sqliteOrm(env)
        .then(async (ds): Promise<number> => {
          const proj = await ds.getRepository(Project).findOne({
            where: { id: resolved.id },
            relations: { queries: { querySources: true }, claims: { claimEvidence: true } },
            order: { queries: { created: "ASC" }, claims: { created: "ASC" } },
          });
          if (!proj) {
            bad(ctx, `project not found: ${resolved.name}`);
            return 1;
          }
          // explicit mapping keeps the output shape byte-compatible with the
          // raw-SQL era (snake-free keys, derived counts) — agents parse this
          const queries = (proj.queries ?? []).map((q: any) => ({
            id: q.id,
            text: q.text,
            engine: q.engine,
            status: q.status,
            created: q.created,
            sources: q.querySources?.length ?? 0,
          }));
          const claims = (proj.claims ?? []).map((c: any) => ({
            id: c.id,
            text: c.text,
            status: c.status,
            confidence: c.confidence,
            sup: (c.claimEvidence ?? []).filter((ce: any) => ce.stance === "supports").length,
            ref: (c.claimEvidence ?? []).filter((ce: any) => ce.stance === "refutes").length,
          }));
          const project = {
            id: proj.id,
            name: proj.name,
            question: proj.question,
            inclusion: proj.inclusion,
            exclusion: proj.exclusion,
            status: proj.status,
            created: proj.created,
            updated: proj.updated,
          };
          if (ctx.json) {
            emitJson(ctx, { project, queries, claims, selection_source: sel.source }, 2);
            return 0;
          }
          head(ctx, `Project ${project.name}  (selection: ${sel.source})`);
          show(ctx, {
            id: project.id,
            status: project.status,
            question: project.question || "(none)",
            inclusion: project.inclusion || "-",
            exclusion: project.exclusion || "-",
            queries: queries.length,
            claims: claims.length,
          });
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, `orm query failed: ${e?.message || e}`);
          return 1;
        });
    }
    case "":
      out(ctx, paint(C.dim, "  project: new <name> [-q question] | list | use <name> [--global] [--archived] | show | rm <name> [--force] | restore <name> | sync <name> --home <source-home> --to <target-home> [--dry-run|--verify|--resume]", ctx.color));
      return 0;
    default:
      bad(ctx, `unknown project action: ${action}`);
      return 2;
  }
}

const namedCounts = (counts: Record<string, number>) => Object.entries(counts).filter(([, n]) => n > 0).map(([t, n]) => `${t} ${n}`).join(" · ");
const restoredLine = (name: string) => `project restored: ${name}  (status=active; writing allowed again)`;
function sayArchived(ctx: Env["ctx"], name: string, counts: Record<string, number>): void {
  ok(ctx, `project archived: ${name}  (status=archived; assets untouched)`);
  const named = namedCounts(counts);
  if (named) out(ctx, paint(C.dim, `  remains: ${named} — archiving keeps the evidence chain intact`, ctx.color));
}
const RM_USAGE = "usage: project rm <name> [--force]   (default: soft delete = status archived, assets untouched)";
const RESTORE_USAGE = "usage: project restore <name>";

/** #176 W1: the rc 2 answers of `project rm|restore` on PG, decided without I/O (the CLI asks before connecting). */
export function pgProjectStatusPreflight(action: string, rest: string[], flags: Record<string, any>): string | null {
  if (!(rest[0] || String(flags.project || flags.p || ""))) return action === "rm" ? RM_USAGE : RESTORE_USAGE;
  if (action === "rm" && flags.force) return "PG mode: project rm --force (hard delete) is not available; drop --force to archive (nothing written)";
  return null;
}

/** PG exposes creation, readback and the archive/restore pair; hard delete and other mutations stay refused. */
async function runPgProject(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const { ctx, asyncStore } = env;
  const sid = sessionId();
  try {
    if (action === "use") {
      if (!rest[0]) { bad(ctx, "missing project name"); return 2; }
      if (args.flags.global !== undefined) { bad(ctx, "PG project use does not support --global; selection is session-scoped; next: drop --global to select the project for the current session (requires YGL_SESSION or DSH_SESSION_ID)"); return 2; }
      const result = await writes_projectUsePg(await requireOrm(env).getPgOrm(env.pgUrl!), rest[0]);
      ack(ctx, result, "now using: " + rest[0] + "  (session selection — session " + sid.slice(0, 8) + ")");
      return 0;
    }
    if (action === "new") {
      const name = rest[0];
      if (!name) { bad(ctx, "missing project name"); return 2; }
      const prior = await asyncStore.metaGet("current_project@" + sid);
      const p = await writes_projectCreate(await requireOrm(env).getPgOrm(env.pgUrl!), name, String(args.flags.q || args.flags.question || ""));
      ack(ctx, { ...p, selected: p.name, prior: prior || null, session: sid }, p.duplicate
        ? "project exists, selected: " + p.name + "  (duplicate, not re-created)"
        : "project created and selected: " + p.name);
      return 0;
    }
    if (action === "list") {
      const selection = await asyncStore.pgProjectSelection(String(args.flags.p || args.flags.project || ""));
      const rows = (await asyncStore.projectList()).map((p: any) => ({ ...p, current: p.name === selection.name && p.status !== "archived" }));
      table(ctx, rows, ["project", "status", "src", "claims", "artifacts", "updated"], ["name", "status", "sources", "claims", "artifacts", "updated"]);
      return 0;
    }
    if (action === "show") {
      const { name, source: via } = await asyncStore.pgProjectSelection(String(args.flags.p || args.flags.project || ""));
      const rows = await asyncStore.projectList();
      if (!name) { bad(ctx, "no project selected; pass --project <name> or run project new"); return rows.length > 1 ? 2 : 1; }
      const p = await asyncStore.projectByName(name);
      if (!p) { bad(ctx, "project not found: " + name); return 1; }
      const queries = await asyncStore.query("SELECT q.id,q.text,q.engine,q.status,q.created,(SELECT COUNT(*)::int FROM query_sources qs WHERE qs.query_id=q.id) AS sources FROM queries q WHERE q.project_id=? ORDER BY q.created", [p.id]);
      const claims = await asyncStore.query("SELECT c.id,c.text,c.status,c.confidence,(SELECT COUNT(*)::int FROM claim_evidence ce WHERE ce.claim_id=c.id AND ce.stance='supports') AS sup,(SELECT COUNT(*)::int FROM claim_evidence ce WHERE ce.claim_id=c.id AND ce.stance='refutes') AS ref FROM claims c WHERE c.project_id=? ORDER BY c.created", [p.id]);
      if (ctx.json) emitJson(ctx, { project: p, queries, claims, selection_source: via }, 2);
      else { head(ctx, "Project " + p.name + "  (selection: " + via + ")"); show(ctx, { id: p.id, status: p.status, question: p.question || "(none)", inclusion: p.inclusion || "-", exclusion: p.exclusion || "-", queries: queries.length, claims: claims.length }); }
      return 0;
    }
    if (action === "rm" || action === "restore") {
      const problem = pgProjectStatusPreflight(action, rest, args.flags);
      if (problem) { bad(ctx, problem); return 2; }
      const name = rest[0] || String(args.flags.project || args.flags.p);
      const { row, counts } = await writes_projectStatusPg(await requireOrm(env).getPgOrm(env.pgUrl!), name, action === "rm" ? "archived" : "active");
      if (action === "restore") ack(ctx, row, restoredLine(name));
      else if (ctx.json) emitJson(ctx, { ...row, soft: true, remaining: counts }, 2);
      else sayArchived(ctx, name, counts);
      return 0;
    }
    bad(ctx, "project action is unavailable in PG mode"); return 2;
  } catch (e) { bad(ctx, e instanceof writes_PgWriteError ? e.message : pgFailure()); return 1; }
}
