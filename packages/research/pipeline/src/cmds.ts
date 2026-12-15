import { sqliteOrm, workspaceOrm } from "../../../core/database/src/orm-access";
/** research group — collect → screen → extract → claim.
 *  `source fetch` is async (Node 18+ global fetch) and returns a promise.
 *  List commands run on TypeORM (src/orm.ts); search stays raw SQL (FTS5). */
import * as fs from "node:fs";
import { MoreThanOrEqual } from "typeorm";
import { Env } from "../../../core/database/src/types";
import { emitJson, ok, bad, out, head, table, paint, C, writeResult, show } from "../../../core/text/src/fmt";
import { rejectBare, validateEnum } from "../../../core/text/src/flagcheck";
import { clip } from "../../../core/text/src/text";
import { validateScope } from "../../../core/text/src/scope";

import { pgFailure, PgCapabilityError } from "../../../core/database/src/pg-workspace";
import { resolveProject, ambiguousProject, projectSample, projectCount, currentSelectionVia, selectionChangeWarning, idNotFound, ownerProjectName } from "../../../core/database/src/selection";
import { PgWriteError as writes_PgWriteError, QuoteMismatchError as writes_QuoteMismatchError, type WriteResult as writes_WriteResult, claimAdd as writes_claimAdd, claimAddBatch as writes_claimAddBatch, claimRescope as writes_claimRescope, claimLink as writes_claimLink, claimResolve as writes_claimResolve, claimUnlink as writes_claimUnlink, claimUnresolve as writes_claimUnresolve, claimEvaluateLog as writes_claimEvaluateLog, evidenceAdd as writes_evidenceAdd, evidenceAddBatch as writes_evidenceAddBatch, evidenceAssessRecord as writes_evidenceAssessRecord, evidenceRemove as writes_evidenceRemove, queryAdd as writes_queryAdd, queryAttach as writes_queryAttach, queryDone as writes_queryDone, sourceAdd as writes_sourceAdd, sourceAddBatch as writes_sourceAddBatch, sourceRemove as writes_sourceRemove } from "./writes";
import { run as runPredictions } from "./predict-cmds";
import { configGet, configGetNumber, specOf } from "../../../core/database/src/config";
// 0.91a: bare claim.eval INSERTs gain bus emission — static import per
// direct-032bf3b4 (require-in-catch silently dies under ESM hosts).
import { emitEvent } from "../../../core/text/src/eventbus";
import { Claim, Evidence, Query, Source } from "./entities";
import { unavailableClaimEvaluation, unavailableEvidenceAssessment } from "./claim-eval-result";

// #83（评审席 direct-f5453873 裁点）：research source/claim add --batch <file.jsonl>。
// 整批拒——先行全量校验（坏行点名行号+字段，rc2，零写入），通过后在**单个**事务内落库；
// 内容级重复按 duplicate 计数（幂等语义，非错误）；--json 单对象；--verbose 逐行。
function batchRows(file: string): { rows: any[] } | { error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { error: "batch file not found or unreadable: " + file };
  }
  const lines = raw.split(/\r?\n/);
  const rows: any[] = [];
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].trim();
    if (!line) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      return { error: "line " + (n + 1) + ": invalid JSON" };
    }
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      return { error: "line " + (n + 1) + ": row must be a JSON object" };
    }
    row.__line = n + 1;
    rows.push(row);
  }
  if (!rows.length) return { error: "batch file is empty (no jsonl rows): " + file };
  return { rows };
}

const BATCH_ROW_FIELDS: Record<"source" | "claim" | "evidence", Set<string>> = {
  source: new Set(["title", "url", "abstract", "content", "engine", "relevance", "confidence", "tags"]),
  claim: new Set(["text", "confidence", "scope"]),
  evidence: new Set(["source_id", "quote", "note", "locator"]),
};

function validateBatchRow(kind: "source" | "claim" | "evidence", row: any): string | null {
  const L = "line " + row.__line + ": ";
  const title = String(row.title ?? "");
  const url = String(row.url ?? "");
  if (kind === "source") {
    if (!title && !url) return L + "need title and/or url";
    if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return L + 'url must be <scheme>:// (got: "' + String(url).slice(0, 30) + '")';
    if (row.relevance !== undefined && row.relevance !== "") {
      const rel = Number(row.relevance);
      if (!Number.isInteger(rel) || rel < 0 || rel > 5) return L + "relevance must be an integer 0-5 (got: " + row.relevance + ")";
    }
  } else if (kind === "claim") {
    if (!String(row.text ?? "")) return L + "need text";
    try { validateScope(row.scope); } catch (e: any) { return L + e.message; }
  } else {
    if (!String(row.source_id ?? "")) return L + "need source_id";
    if (!String(row.quote ?? "")) return L + "need quote";
  }
  // #83 复核①：置信度口径与单条 CLI 参数同形——source 沿 A|B|C 枚举（同单条
  // validateEnum）；claim 收 A|B|C 或数值档（0-1 / 0-100%，原样入库，同单条 0.81 规则）。
  if (row.confidence !== undefined && row.confidence !== "") {
    const c = String(row.confidence);
    const claimNumericOk = kind === "claim" && Number.isFinite(Number(c.replace(/%$/, ""))) && Number(c.replace(/%$/, "")) >= 0 && Number(c.replace(/%$/, "")) <= 100;
    if (!/^[ABC]$/.test(c) && !claimNumericOk) {
      return L + (kind === "claim"
        ? "confidence must be A|B|C or a number 0-1 / 0-100(%) (got: " + c + ")"
        : "confidence must be A|B|C (got: " + c + ")");
    }
  }
  return null;
}

/** 未知行字段点名（监督席 direct-23b690c6：不静默忽略）——回执 warning 面。 */
function unknownBatchFields(kind: "source" | "claim" | "evidence", row: any): string[] {
  const allowed = BATCH_ROW_FIELDS[kind];
  return Object.keys(row).filter((k) => k !== "__line" && !allowed.has(k));
}

function fileRow(ctx: Env["ctx"], file: string, kind: "source" | "claim"): { row: any; unknown: string[] } | { rc: number } {
  let raw: string, row: any;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (e: any) { bad(ctx, "cannot read --file: " + (e?.message || e)); return { rc: 1 }; }
  try { row = JSON.parse(raw); }
  catch (e: any) { bad(ctx, "line 1: invalid JSON (" + (e?.message || e) + ")"); return { rc: 2 }; }
  if (row === null || typeof row !== "object" || Array.isArray(row)) { bad(ctx, "line 1: row must be a JSON object (--file takes exactly one)"); return { rc: 2 }; }
  row.__line = 1;
  const problem = validateBatchRow(kind, row);
  if (problem) { bad(ctx, problem); return { rc: 2 }; }
  const unknown = unknownBatchFields(kind, row);
  if (unknown.length && !ctx.json) out(ctx, paint(C.yellow, "  note: ignored unknown field(s): " + unknown.join(", "), ctx.color));
  return { row, unknown };
}

function sourceSpec(row: any) {
  return {
    title: String(row.title ?? ""), url: String(row.url ?? ""),
    abstract: String(row.abstract ?? ""), content: String(row.content ?? ""),
    engine: String(row.engine ?? ""), relevance: row.relevance === undefined ? 0 : Number(row.relevance),
    confidence: String(row.confidence ?? ""), tags: String(row.tags ?? ""),
  };
}

/** 校验 → 单事务落库 → 回执。写失败整批回滚（runTx 语义），rc1。 */
async function runBatch(
  env: Env,
  project: { id: string; name: string },
  flags: Record<string, unknown>,
  kind: "source" | "claim" | "evidence",
): Promise<number> {
  const ctx = env.ctx;
  const file = String(flags.batch || "");
  if (!file) {
    bad(ctx, "flag needs a value: --batch <file.jsonl>");
    return 2;
  }
  if (flags.query !== undefined && kind === "source") {
    bad(ctx, "--batch cannot combine with --query (attach per-row after the batch)");
    return 2;
  }
  const parsed = batchRows(file);
  if ("error" in parsed) {
    // 监督席 direct-7d8e3d8c 口径：文件不存在/不可读 = 404 类运行错误（rc1，与
    // evidence --file 缺失一致）；行内 JSON/格式坏 = 用法错误（rc2）。
    if (/^batch file not found/.test(parsed.error)) {
      bad(ctx, parsed.error + " (rc=1: resource not found — nothing was written)");
      return 1;
    }
    bad(ctx, parsed.error + " (rc=2: input error — nothing was written)");
    return 2;
  }
  for (const row of parsed.rows) {
    const problem = validateBatchRow(kind, row);
    if (problem) {
      bad(ctx, problem + " (rc=2: input error — nothing was written)");
      return 2;
    }
  }
  const ds = await workspaceOrm(env);
  try {
    let results: any[];
    if (kind === "source") {
      const specs = parsed.rows.map(sourceSpec);
      results = (await writes_sourceAddBatch(ds, project.id, specs)).results;
    } else if (kind === "claim") {
      const force = flags.force === true;
      const channel = String(flags.channel ?? "");
      const rows = parsed.rows.map((r) => ({ text: String(r.text), confidence: r.confidence === undefined ? undefined : String(r.confidence), scope: r.scope }));
      results = (await writes_claimAddBatch(ds, project.id, rows, force, channel, undefined, flags.scope)).results;
    } else {
      const force = flags.force === true;
      const rows = parsed.rows.map((r) => ({ source_id: String(r.source_id), quote: String(r.quote), note: String(r.note ?? ""), locator: String(r.locator ?? ""), __line: r.__line }));
      results = (await writes_evidenceAddBatch(ds, project.id, rows, force, flags.unverified === true || flags.unverified === "true")).results;
    }
    const added = results.filter((r: any) => !r.dup).length;
    const dups = results.length - added;
    const verbose = flags.verbose === true;
    // 未知字段点名（direct-23b690c6：不静默忽略）
    const unknowns = parsed.rows
      .map((r: any) => ({ line: r.__line as number, fields: unknownBatchFields(kind, r) }))
      .filter((u: any) => u.fields.length);
    if (ctx.json) {
      emitJson(ctx, {
        batch: kind + ".add", file, project: project.name,
        added, duplicates: dups,
        ...(unknowns.length ? { ignored_fields: unknowns } : {}),
        rows: results.map((r: any, i: number) => ({
          line: parsed.rows[i].__line, id: r.row.id, title: r.row.title ?? "",
          text: kind === "claim" ? r.row.text : undefined,
          scope: kind === "claim" ? r.row.scope : undefined,
          quote: kind === "evidence" ? String(r.row.quote).slice(0, 50) : undefined,
          quote_verified: kind === "evidence" ? r.row.quote_verified : undefined,
          duplicate: !!r.dup,
        })),
      }, 2);
    } else {
      ok(ctx, "batch " + kind + " add: " + added + " added, " + dups + " duplicates (" + parsed.rows.length + " rows from " + file + ")");
      for (const u of unknowns) {
        out(ctx, paint(C.yellow, "  note: line " + u.line + " ignored unknown field(s): " + u.fields.join(", ") + " (allowed: " + [...BATCH_ROW_FIELDS[kind]].join("|") + ")", ctx.color));
      }
      if (verbose) {
        results.forEach((r: any, i: number) => {
          const label = r.dup ? "  = duplicate " : "  + ";
          const name = kind === "source" ? r.row.title : kind === "claim" ? String(r.row.text).slice(0, 50) : String(r.row.quote).slice(0, 50);
          out(ctx, paint(C.dim, label + r.row.id + "  " + name, ctx.color));
        });
      }
    }
    return 0;
  } catch (e: any) {
    bad(ctx, writeError(env, e) + " (whole batch rolled back — nothing was written)");
    return 1;
  }
}

/** Run a write through the TypeORM transactional write service and print
 *  with JSON discipline. Keeps every write command 6 lines. */
/** 0.80: compact timestamp for session:// adjudication urls (yyyymmddhhmm). */
function nowCompact(): string {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
}

async function readOne(env: Env, sql: string, params: unknown[] = []): Promise<any> { return env.pgUrl ? env.asyncStore.queryOne(sql, params) : env.store.db.get(sql, params); }
async function readRows(env: Env, sql: string, params: unknown[] = []): Promise<any[]> { return env.pgUrl ? env.asyncStore.query(sql, params) : env.store.db.all(sql, params); }
async function mutationNotFound(env: Env, table: "claims" | "evidence" | "sources", id: string, kind: string): Promise<string> {
  if (!env.pgUrl) return idNotFound(env.db, table, id, kind);
  const owner = await env.asyncStore.queryOne("SELECT p.name FROM " + table + " t JOIN projects p ON p.id=t.project_id WHERE t.id=?", [id]);
  return kind + " not found: " + id + (owner ? "  (it belongs to project '" + owner.name + "' — use -p " + owner.name + ")" : "");
}
function reportFailure(env: Env, message: string): number { bad(env.ctx, message); return 1; }
function writeError(env: Env, e: any): string { return env.pgUrl && !(e instanceof PgCapabilityError) && !(e instanceof writes_QuoteMismatchError) ? pgFailure() : e?.message || String(e); }

function runWrite(env: Env, fn: (ds: any) => Promise<writes_WriteResult>, human: (row: any) => string): Promise<number> {
  const { ctx } = env;
  // F1 (0.110.x): write receipts name the target project + the selection layer;
  // a bare write riding session/global selection in a multi-project workspace
  // gets a one-line stderr hint (JSON stdout stays a single object).
  const projectName = process.env.YGL_SELECTION_PROJECT || "";
  const via = currentSelectionVia();
  // 0.114.22 (K3 #K3-2): shared-bucket + recent same-dimension selection change
  // => the target may move under this write; warn (not refuse). No actor compare.
  const selectionWarning = env.pgUrl ? undefined : selectionChangeWarning(env.db, "project", (via || "none") as any);
  if (!ctx.json && selectionWarning) process.stderr.write(`  note: ${selectionWarning}\n`);
  if (!env.pgUrl && !ctx.json && projectName && via && via !== "flag" && via !== "env") {
    const n = Number((env.db.get("SELECT COUNT(*) AS n FROM projects") as any)?.n ?? 0);
    if (n > 1) {
      console.error(`  note: writing to project '${projectName}' via ${via} selection (cwd=${process.cwd()}) — pass -p <name> to bind the target explicitly`);
    }
  }
  return workspaceOrm(env)
    .then(fn)
    .then((r) => {
      writeResult(ctx, r as any, human, {
        ...(projectName ? { project: projectName, project_source: via || undefined } : {}),
        ...(selectionWarning ? { selection_warning: selectionWarning } : {}),
      });
      return 0;
    })
    .catch(e => reportFailure(env, writeError(env, e)));
}

export async function run(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const { ctx, store } = env;
  const sub = action;
  const subAction = rest[0];
  if (sub === "claim" && ["add", "rescope"].includes(subAction)) {
    if (subAction === "rescope" && (!rest[1] || rest.length !== 2 || args.flags.scope === undefined)) { bad(ctx, "usage: research claim rescope <id> --scope <s>"); return 2; }
    try { validateScope(args.flags.scope); } catch (e: any) { bad(ctx, e.message); return 2; }
  }

  // -- project resolution (R16: flag > env > session > global; strict gate) --
  // R16.3 exemption: `claim calibration --all` and `predict list|score --all` are
  // workspace-scoped (project may be null) — the strict gate must not block
  // the research subcommands that legitimately span projects.
  // predict audit --all stays project-scoped (0.85 review ruling).
  const workspaceWide =
    args.flags.all === true &&
    (subAction === "calibration" || (sub === "predict" && (subAction === "list" || subAction === "score")));
  let project: any;
  const explicitProject = args.flags.p ?? args.flags.project ? String(args.flags.p ?? args.flags.project) : undefined;
  const sel = env.pgUrl ? { ...await env.asyncStore.pgProjectSelection(explicitProject), id: "" } : resolveProject(store.db, explicitProject);
  if (env.pgUrl && !sel.name && !(workspaceWide && sub === "claim" && subAction === "calibration")) {
    bad(ctx, "no unambiguous project selected; pass --project <name> or run project use <name>");
    return (await env.asyncStore.projectList()).length > 1 ? 2 : 1;
  }
  if (!env.pgUrl && !workspaceWide && ambiguousProject(store.db, sel)) {
    // R16.3 fail-closed: a global pointer (or nothing) must not authorize
    // project-scoped commands in a multi-project workspace.
    bad(
      ctx,
      `ambiguous project: ${projectCount(store.db)} projects in workspace; pass --project <name> or run ygl-trees project use <name>; projects: ${projectSample(store.db).join(", ")}`
    );
    return 2;
  }
  if (!workspaceWide && !sel.name) {
    bad(ctx, "no project selected; run: ygl-trees project new <name>");
    return 1;
  }
  if (!workspaceWide) {
    project = await env.asyncStore.projectByName(sel.name);
    if (!project) {
      bad(ctx, `project not found: ${sel.name}`);
      return 1;
    }
    // #82（验证席 direct-08d214ee 复验洞）：归档项目不再收新数据——软删=清理语义闭环，
    // 否则空壳被继续灌数据等于换个名字继续用。读面不受限（list/show/audit 照常）。
    if (String(project.status || "active") === "archived" && isWriteSub(sub, subAction)) {
      bad(ctx, `project ${project.name} is archived — run: ygl-trees project restore ${project.name}   (then retry; read-only inspection still works with --project)`);
      return 1;
    }
  }
  if (env.pgUrl) process.env.YGL_SELECTION_VIA = sel.source;
  process.env.YGL_SELECTION_PROJECT = project?.name || "";

  const readBody = (): string => {
    if (args.flags.body) return String(args.flags.body);
    if (args.flags.f) return fs.readFileSync(String(args.flags.f), "utf8");
    return "";
  };
  const force = args.flags.force === true || args.flags.force === "true";

  if (sub === "query") {
    if (subAction === "add") {
      const text = rest.slice(1).join(" ") || String(args.flags.text || "");
      if (!text) {
        bad(ctx, 'missing query text: research query add "<text>"');
        return 2;
      }
      const engine = String(args.flags.engine || "");
      return runWrite(env, (ds) => writes_queryAdd(ds, project.id, text, engine, force), (r) => `query registered: ${r.id}  ${clip(text, 60)}`);
    }
    if (subAction === "attach") {
      if (!rest[1] || !rest[2]) {
        bad(ctx, "usage: research query attach <queryId|text> <sourceId> [--note ..]");
        return 2;
      }
      const note = String(args.flags.note || "");
      return workspaceOrm(env)
        .then((ds) => writes_queryAttach(ds, project.id, rest[1], rest[2], note))
        .then((r): number => {
          if (ctx.json) { emitJson(ctx, { query: rest[1], source: r.sourceId, ...(r.dup ? { duplicate: true } : {}) }, 2); return 0; }
          if (r.dup) out(ctx, paint(C.yellow, `  ! already attached: ${r.sourceId}`, ctx.color));
          else ok(ctx, `attached: ${clip(r.sourceTitle || r.sourceId, 40)} → "${clip(r.queryText, 40)}"`);
          return 0;
        })
        .catch(async (e: any): Promise<number> => {
          if (env.pgUrl) {
            let msg = writeError(env, e);
            if (e instanceof writes_PgWriteError) {
              const q = await env.asyncStore.queryOne("SELECT p.name FROM queries q JOIN projects p ON p.id=q.project_id WHERE q.id=? OR q.text=?", [rest[1], rest[1]]);
              const s = await env.asyncStore.queryOne("SELECT p.name FROM sources s JOIN projects p ON p.id=s.project_id WHERE s.id=?", [rest[2]]);
              const owner = msg.startsWith("query not found") ? q : s;
              if (owner) msg += "  (it belongs to project '" + owner.name + "' — use -p " + owner.name + ")";
            }
            bad(ctx, msg); return 1;
          }
          // #47 residual: query attach answers with the owning project, not a
          // generic "query not found" (scoped+owner naming is the current rule).
          const msg = e?.message || String(e);
          const qOwner = ownerProjectName(env.db, "queries", rest[1]);
          const sOwner = ownerProjectName(env.db, "sources", rest[2]);
          if (msg.startsWith("query not found") && qOwner) {
            bad(ctx, `query not found: ${rest[1]}  (it belongs to project '${qOwner}' — use -p ${qOwner})`);
            return 1;
          }
          if (msg.includes("source not found") && sOwner) {
            bad(ctx, `source not found: ${rest[2]}  (it belongs to project '${sOwner}' — use -p ${sOwner})`);
            return 1;
          }
          bad(ctx, msg);
          return 1;
        });
    }
        if (subAction === "list" || subAction === undefined) {
      return workspaceOrm(env)
        .then(async (ds): Promise<number> => {
          const qs = await ds.getRepository(Query).find({
            where: { projectId: project.id },
            relations: { querySources: true },
            order: { created: "ASC" },
          });
          const rows = qs.map((q) => ({
            id: q.id,
            text: q.text,
            engine: q.engine,
            status: q.status,
            created: q.created,
            sources: q.querySources?.length ?? 0,
          }));
          table(ctx, rows, ["id", "query", "engine", "status", "sources", "created"], [
            "id",
            "text",
            "engine",
            "status",
            "sources",
            "created",
          ]);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, `orm query failed: ${e?.message || e}`);
          return 1;
        });
    }
    if (subAction === "done") {
      if (!rest[1]) {
        bad(ctx, "usage: research query done <queryId>");
        return 2;
      }
      return workspaceOrm(env)
        .then((ds) => writes_queryDone(ds, project.id, rest[1]))
        .then((r): number => {
          // #78：--json 只输出一个 JSON 对象（Agent API 契约：写=单对象）
          if (ctx.json) {
            emitJson(ctx, { id: r.id, status: r.status });
          } else {
            ok(ctx, `query marked done: ${r.id}`);
          }
          return 0;
        })
        .catch((e: any): number => reportFailure(env, writeError(env, e)));
    }
  }

  if (sub === "source") {
    if (subAction === "add") {
      // P1-1 fix: a flag given without a value arrives as boolean true — reject
      // it instead of silently storing "true" as the title/url (cold-user report).
      if (rejectBare(ctx, args.flags, ["abstract", "content", "relevance", "confidence", "tags", "query", "engine"])) return 2;
      // #83: --batch jsonl 全批拒（坏行先行点名、单事务落库、重复按 duplicate 计数）。
      if (args.flags.batch !== undefined) return runBatch(env, project, args.flags, "source");
      // #83 余项②：--file <json> 单对象入参（与 --batch 行同 schema；与逐字段旗标互斥）。
      if (args.flags.file !== undefined) {
        const f = String(args.flags.file || "");
        if (!f) { bad(ctx, "flag needs a value: --file <json>"); return 2; }
        if (args.flags.title !== undefined || args.flags.url !== undefined || args.flags.abstract !== undefined || args.flags.content !== undefined || args.flags.relevance !== undefined || args.flags.confidence !== undefined || args.flags.tags !== undefined) {
          bad(ctx, "--file cannot combine with per-field flags (title/url/abstract/...)");
          return 2;
        }
        const input = fileRow(ctx, f, "source");
        if ("rc" in input) return input.rc;
        const { row, unknown } = input;
        const spec = sourceSpec(row);
        return workspaceOrm(env)
          .then(async (ds): Promise<number> => {
            const r = await writes_sourceAdd(ds, project.id, spec, env.pgUrl ? String(args.flags.query || "") : "");
            // #83 复核②：--file 与 --batch 同形——JSON 回执带 ignored_fields（writeResult 只展开 row，故嵌进行对象）。
            writeResult(ctx, (unknown.length ? { ...r, row: { ...r.row, ignored_fields: unknown } } : r) as any, (rw) => "source added: " + rw.id + "  " + clip(rw.title, 60) + "  · project " + project.name + "  (from --file " + f + ")");
            return 0;
          })
          .catch(e => reportFailure(env, writeError(env, e)));
      }
      // R284 fix: relevance is INTEGER 0-5 (screening score band); a REAL like
      // 0.95 passes SQLite's weak typing but explodes in PG migration
      // ("invalid input syntax for type integer") — reject at the CLI gate.
      if (args.flags.relevance !== undefined && args.flags.relevance !== "") {
        const rel = Number(args.flags.relevance);
        if (!Number.isInteger(rel) || rel < 0 || rel > 5) {
          bad(ctx, `--relevance must be an integer 0-5 (got: ${args.flags.relevance})`);
          return 2;
        }
      }
      if (validateEnum(ctx, args.flags, "confidence", ["A", "B", "C"])) return 2;
      const titleRaw = args.flags.title;
      const urlRaw = args.flags.url;
      if (titleRaw === true || urlRaw === true) {
        bad(ctx, 'flag needs a value: --title "..." / --url "..."  (bare flag was treated as boolean)');
        return 2;
      }
      let title = String(titleRaw || "");
      let url = String(urlRaw || "");
      // 0.80: in-session adjudication carrier — the most common human
      // arbitration form had no native --url shape (http(s)/file only),
      // forcing temp-file workarounds. `--adjudication "<裁决摘要>"`
      // fills url with a session:// pseudo-scheme and doubles as the
      // title when --title is absent.
      const adjRaw = args.flags.adjudication;
      if (adjRaw === true) {
        bad(ctx, 'flag needs a value: --adjudication "<裁决摘要>"');
        return 2;
      }
      if (adjRaw !== undefined && adjRaw !== "") {
        const adj = String(adjRaw);
        if (!url) url = `session://adjudication/${nowCompact()}`;
        if (!title) title = adj.slice(0, 60);
      }
      if (!title && !url) {
        bad(ctx, "need --title and/or --url");
        return 2;
      }
      if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        // 0.81: any RFC-3986 scheme is a valid carrier — cross-agent refs
        // (a2a://peer/task), session://, file://, http(s):// … url_hash
        // dedupe protects the rest (user report: a2a:// rejected).
        bad(ctx, `--url must be <scheme>:// — https://, file://, session://, a2a:// … (got: "${clip(url, 30)}")`);
        return 2;
      }
      const spec = {
        title,
        url,
        abstract: String(args.flags.abstract || ""),
        content: readBody() || String(args.flags.content || ""),
        engine: String(args.flags.engine || ""),
        relevance: Number(args.flags.relevance || 0),
        confidence: String(args.flags.confidence || (env.pgUrl ? await env.asyncStore.configValue("default_confidence", "B") : configGet(env.db, "default_confidence"))),
        tags: String(args.flags.tags || ""),
      };
      const qRef = String(args.flags.query || "");
      // 0.83 (user report ①): half-write guard — `source add --query X` used
      // to commit the source FIRST and attach separately; a bad query ref
      // left the source landed with a pure error receipt (assets fragment
      // silently). Pre-validate the query ref before ANY write; if the
      // attach still fails post-write, name the landed source + the retry.
      if (qRef && !env.pgUrl) {
        const q = store.db.get(
          "SELECT id FROM queries WHERE (id=? OR text=?) AND project_id=?",
          [qRef, qRef, project.id]
        );
        if (!q) {
          bad(ctx, `query not found: ${clip(qRef, 40)} — refusing to write (source add would land without its query link; fix the ref or drop --query)`);
          return 1;
        }
      }
      return workspaceOrm(env)
        .then(async (ds): Promise<number> => {
          const r = await writes_sourceAdd(ds, project.id, spec, env.pgUrl ? String(args.flags.query || "") : "");
          writeResult(ctx, r as any, (row) => `source added: ${row.id}  ${clip(row.title, 60)}  · project ${project.name}`);
          if (qRef && !env.pgUrl) {
            try {
              const at = await writes_queryAttach(ds, project.id, qRef, r.row.id);
              if (!ctx.json && !at.dup) out(ctx, paint(C.dim, `  attached to query: "${clip(at.queryText, 40)}"`, ctx.color));
            } catch (e: any) {
              bad(ctx, `source landed as ${r.row.id} but attach failed: ${e?.message} — research query attach ${clip(qRef, 20)} ${r.row.id} to retry`);
              return 1;
            }
          }
          return 0;
        })
        .catch(e => reportFailure(env, writeError(env, e)));
    }
    if (subAction === "fetch") {
      const url = rest[1];
      if (!url || !/^https?:\/\//i.test(url)) {
        bad(ctx, "usage: research source fetch <http(s)://url> [--tags ..] [--confidence A|B|C]");
        return 2;
      }
      const timeoutMsRaw = env.pgUrl
        ? Number(await env.asyncStore.configValue("fetch.timeout_ms", specOf("fetch.timeout_ms")?.def ?? "15000"))
        : configGetNumber(env.db, "fetch.timeout_ms");
      const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : 15_000;
      const userAgent = env.pgUrl
        ? await env.asyncStore.configValue("fetch.user_agent", specOf("fetch.user_agent")?.def ?? "ygl-trees/0.1 (research-agent)")
        : configGet(env.db, "fetch.user_agent");
      const defaultConf = args.flags.confidence
        ? String(args.flags.confidence)
        : env.pgUrl
          ? await env.asyncStore.configValue("default_confidence", specOf("default_confidence")?.def ?? "B")
          : configGet(env.db, "default_confidence");
      // Node 18+ global fetch; nothing is stored unless the whole pipeline
      // succeeds, so a failed fetch leaves zero side effects. Returns a
      // promise so main() keeps the db open until the fetch settles.
      let title = "", metaDesc = "", text = "", thin = false;
      try {
        const res = await fetch(url, {
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
          headers: { "user-agent": userAgent },
        });
        if (!res.ok) {
          bad(ctx, `fetch failed: HTTP ${res.status} ${url}`);
          return 1;
        }
        const ct = res.headers.get("content-type") || "";
        if (!/text\/html|application\/xhtml|text\/plain/i.test(ct)) {
          bad(ctx, `unsupported content-type '${ct || "(none)"}' — fetch handles html/plain only (no JS rendering)`);
          return 1;
        }
        const raw = await res.text();
        title = (/<title[^>]*>([^<]*)<\/title>/i.exec(raw)?.[1] || url).replace(/\s+/g, " ").trim().slice(0, 200);
        metaDesc =
          (/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(raw)?.[1] ||
            /<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i.exec(raw)?.[1] ||
            "").replace(/\s+/g, " ").trim();
        text = raw
          .replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<!--[\s\S]*?-->/g, " ")
          .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, "\n")
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/gi, " ")
          .replace(/&amp;/gi, "&")
          .replace(/&lt;/gi, "<")
          .replace(/&gt;/gi, ">")
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'")
          .replace(/[ \t]+/g, " ")
          .replace(/\n\s*\n+/g, "\n")
          .trim()
          .slice(0, 50_000);
        thin = text.replace(/\s/g, "").length < 500;
      } catch (e: any) {
        bad(ctx, `fetch failed: ${e?.message || e} (15s timeout; JS-rendered sites unsupported)`);
        return 1;
      }
      try {
        if (env.pgUrl) await env.bindPgWorkspace?.();
        const ds = await workspaceOrm(env);
        const r = await writes_sourceAdd(ds, project.id, {
          title,
          url,
          abstract: metaDesc.slice(0, 500),
          content: text,
          engine: "fetch",
          relevance: 0,
          confidence: defaultConf,
          tags: String(args.flags.tags || (thin ? "needs_review" : "")),
        });
        writeResult(ctx, r as any, (row) => `fetched: ${row.id}  ${clip(title, 60)}`);
        if (!ctx.json)
          out(
            ctx,
            paint(
              C.dim,
              `  ${(text.length / 1000).toFixed(1)}k chars text · ${metaDesc ? "meta description" : "no meta"}${thin ? " · thin content → tagged needs_review" : ""}`,
              ctx.color
            )
          );
        return 0;
      } catch (e: any) {
        return reportFailure(env, writeError(env, e));
      }
    }
    if (subAction === "list") {
      const min = Number(args.flags.min || -1);
      return workspaceOrm(env)
        .then(async (ds): Promise<number> => {
          const srcs = await ds.getRepository(Source).find({
            where: { projectId: project.id, relevance: MoreThanOrEqual(Number.isFinite(min) ? min : -1) },
            order: { relevance: "DESC", retrievedAt: "DESC" },
          });
          const rows = srcs.map((s) => ({
            id: s.id,
            title: s.title,
            url: s.url,
            engine: s.engine,
            relevance: s.relevance,
            confidence: s.confidence,
            tags: s.tags || "",
            retrieved_at: s.retrievedAt,
          }));
          table(ctx, rows, ["id", "title", "engine", "rel", "conf", "retrieved"], [
            "id",
            "title",
            "engine",
            "relevance",
            "confidence",
            "retrieved_at",
          ]);
          return 0;
        })
        .catch(e => reportFailure(env, env.pgUrl ? pgFailure() : `orm query failed: ${e?.message || e}`));
    }
    if (subAction === "search") {
      const q = rest.slice(1).join(" ");
      if (!q) {
        bad(ctx, "missing search text");
        return 2;
      }
      const rows = (await env.asyncStore.sourceSearch(project.id, q)).map((r: any) => ({
        id: r.id,
        title: clip(r.title, 50),
        rel: r.relevance,
        conf: r.confidence,
        tags: r.tags || "",
        score: typeof r.score === "number" ? r.score.toFixed(2) : "-",
      }));
      table(ctx, rows, ["id", "title", "rel", "conf", "score"], ["id", "title", "rel", "conf", "score"]);
      return 0;
    }
    if (subAction === "show") {
      if (!rest[1]) {
        bad(ctx, "usage: research source show <sourceId> [--json]");
        return 2;
      }
      const s = await env.asyncStore.sourceGet(rest[1]);
      if (!s) {
        bad(ctx, env.pgUrl ? "source not found: " + rest[1] : idNotFound(env.db, "sources", rest[1], "source"));
        return 1;
      }
      // F3 (#44): R16.3 says reads fail closed; source show was the one
      // id-addressed read that returned another project's row. The owning
      // project is knowable, so the refusal names it.
      if (s.project_id !== project.id) {
        const owner = env.pgUrl ? (await env.asyncStore.queryOne("SELECT name FROM projects WHERE id=?", [s.project_id]))?.name || "another project" : ownerProjectName(env.db, "sources", rest[1]) ?? "another project";
        bad(ctx, `source not found in project '${project.name}': ${rest[1]} (it belongs to project '${owner}' — use -p ${owner})`);
        return 1;
      }
      if (ctx.json) {
        emitJson(ctx, s, 2);
        return 0;
      }
      head(ctx, s.title);
      out(ctx, paint(C.dim, `  id ${s.id}  url ${s.url || "-"}  conf ${s.confidence}`, ctx.color));
      out(ctx, s.content || s.abstract || "");
      return 0;
    }
    if (subAction === "rm") {
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research source rm <sourceId> [--force cascade its evidence]");
        return 2;
      }
      // Project scoping matters here: sourceGet(id) alone would let a session
      // pointed at project A delete project B's source.
      const s0 = await readOne(env, "SELECT id FROM sources WHERE id=? AND project_id=?", [id, project.id]);
      if (!s0) {
        bad(ctx, await mutationNotFound(env, "sources", id, "source"));
        return 1;
      }
      const force = args.flags.force === true;
      return workspaceOrm(env)
        .then((ds) => writes_sourceRemove(ds, id, force))
        .then((r: any): number => {
          if (ctx.json) {
            emitJson(ctx, r, 2);
          } else {
            ok(ctx, r.evidence_removed
              ? `source removed: ${r.id}  (cascade: ${r.evidence_removed} evidence row(s) dropped; ${r.claims_recomputed} claim(s) recomputed)`
              : `source removed: ${r.id}`);
          }
          return 0;
        })
        .catch(e => reportFailure(env, writeError(env, e)));
    }
  }

  if (sub === "evidence") {
    // Batch-nine P2-1: delete an evidence row. claim_evidence cascades on
    // delete, so a bare DELETE would silently drop links and leave claim
    // statuses stale — refuse while links exist unless --force (then recompute
    // every affected claim inside the same transaction).
    if (action === "evidence" && subAction === "rm") {
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research evidence rm <evidenceId> [--force cascade claim links]");
        return 2;
      }
      const e0 = await readOne(env, "SELECT id, quote FROM evidence WHERE id=? AND project_id=?", [id, project.id]);
      if (!e0) {
        bad(ctx, await mutationNotFound(env, "evidence", id, "evidence"));
        return 1;
      }
      const force = args.flags.force === true;
      return workspaceOrm(env)
        .then((ds) => writes_evidenceRemove(ds, id, force))
        .then((r): number => {
          if (ctx.json) {
            emitJson(ctx, { id: r.id, unlinked: r.unlinked, forced: r.forced, cascaded: r.cascaded, statuses: r.statuses }, 2);
          } else {
            ok(ctx, r.unlinked.length
              ? `evidence removed: ${r.id}  (cascade: ${r.unlinked.length} link(s) dropped; claims recomputed: ${r.unlinked.map((c) => `${c}→${r.statuses[c]}`).join(", ")})`
              : `evidence removed: ${r.id}`);
          }
          return 0;
        })
        .catch(e => reportFailure(env, writeError(env, e)));
    }

    if (subAction === "add") {
      const bypass = args.flags.unverified;
      if (bypass !== undefined && ![true, false, "true", "false"].includes(bypass)) { bad(ctx, "--unverified is a boolean flag"); return 2; }
      const unverified = bypass === true || bypass === "true";
      // Batch and single writes use the same exact quote check.
      if (args.flags.batch !== undefined) return runBatch(env, project, args.flags, "evidence");
      const sourceId = rest[1];
      // Report ⑤: --file reads the quote from disk — long multi-line excerpts
      // stop fighting the shell for --quote escaping.
      const file = String(args.flags.file || "");
      let quote = String(args.flags.quote || "");
      if (file) {
        if (quote) {
          bad(ctx, "--file and --quote are mutually exclusive");
          return 2;
        }
        try {
          quote = require("fs").readFileSync(file, "utf8").trim();
        } catch (e: any) {
          bad(ctx, `cannot read --file: ${e?.message || e}`);
          return 1;
        }
        if (!quote) {
          bad(ctx, `--file is empty: ${file}`);
          return 2;
        }
      }
      if (!quote) quote = readBody();
      if (!sourceId || !quote) {
        bad(ctx, "usage: research evidence add <sourceId> --quote \"...\" | --file <path> [--note ..] [--locator ..] [--unverified]");
        return 2;
      }
      {
        const srcOwner = env.pgUrl ? await env.asyncStore.queryOne("SELECT project_id FROM sources WHERE id=?", [sourceId]) : store.db.get("SELECT project_id FROM sources WHERE id=?", [sourceId]) as any;
        if (srcOwner && srcOwner.project_id !== project.id) {
          bad(ctx, env.pgUrl ? "source not found in selected project: " + sourceId : idNotFound(env.db, "sources", sourceId, "source"));
          return 1;
        }
      }
      const note = String(args.flags.note || "");
      const locator = String(args.flags.locator || "");
      return runWrite(
        env,
        (ds) => writes_evidenceAdd(ds, project.id, sourceId, quote, note, locator, force, unverified),
        (r) => `evidence added: ${r.id}  ${clip(quote, 50)}  · project ${project.name}`
      );
    }
    // R15.3: evidence assess — decision model evaluates evidence quality
    if (action === "evidence" && subAction === "assess") {
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research evidence assess <evidenceId>");
        return 2;
      }
      const ev = await readOne(
        env,
        `SELECT e.quote, e.locator, s.title AS source_title, s.url AS source_url
           FROM evidence e LEFT JOIN sources s ON s.id = e.source_id
          WHERE e.id = ? AND e.project_id = ?`,
        [id, project.id]
      ) as any;
      if (!ev) {
        bad(ctx, await mutationNotFound(env, "evidence", id, "evidence"));
        return 1;
      }
      // 0.86 M7-1: model-eval via ctx.ops (Cordis service) — no cross-package
      // require. Fallback = shared offline result matching SQLite when no model
      // token is configured or the service isn't loaded (#176 W1).
      const opsEval = (env as any).cordis?.ops;
      const assess = opsEval
        ? opsEval.assessEvidence({
            quote: ev.quote,
            locator: ev.locator,
            source_title: ev.source_title || "(无来源)",
            source_url: ev.source_url,
          })
        : Promise.resolve(unavailableEvidenceAssessment());
      return assess.then(async (result: any) => {
      if (result.quality_score !== null && result.quality_score !== undefined) {
        try {
          if (env.pgUrl) await env.bindPgWorkspace?.();
          const ds = await workspaceOrm(env);
          await writes_evidenceAssessRecord(ds, project.id, id, {
            quality_score: Number(result.quality_score),
            reliability: String(result.reliability ?? "uncertain"),
            reasoning: String(result.reasoning ?? ""),
          });
        } catch (e: any) {
          return reportFailure(env, writeError(env, e));
        }
      }
      if (ctx.json) {
        emitJson(ctx, {
          evidence_id: id,
          quote: ev.quote.slice(0, 120),
          source: ev.source_title,
          quality_score: result.quality_score,
          reliability: result.reliability,
          reasoning: result.reasoning,
        }, 2);
      } else {
        head(ctx, `evidence assess: ${id}`);
        show(ctx, {
          引文: clip(ev.quote, 60),
          来源: ev.source_title || "-",
          模型评分: result.quality_score !== null ? `${result.quality_score}/5` : "离线",
          可靠性: result.reliability,
        });
        out(ctx, paint(C.dim, `  ${result.reasoning}`, ctx.color));
      }
      return 0;
      });
    }

    
if (subAction === "show") {
      // F2 (0.110.3): single-evidence full view + both link directions.
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research evidence show <evidenceId> [--json]");
        return 2;
      }
      const e = await readOne(env,
        `SELECT e.id, e.project_id, e.source_id, e.quote, e.note, e.locator, e.created,
                s.title AS source_title, s.url AS source_url, s.relevance AS source_relevance,
                s.confidence AS source_confidence
           FROM evidence e LEFT JOIN sources s ON s.id=e.source_id
          WHERE e.id=? AND e.project_id=?`,
        [id, project.id]
      ) as any;
      if (!e) {
        const other = await readOne(env, "SELECT project_id FROM evidence WHERE id=?", [id]) as any;
        if (other) {
          const pname = (await readOne(env, "SELECT name FROM projects WHERE id=?", [other.project_id]))?.name || other.project_id;
          bad(ctx, `evidence not found in project '${project.name}': ${id} (it belongs to project '${pname}' — use -p ${pname})`);
        } else {
          bad(ctx, `evidence not found: ${id}`);
        }
        return 1;
      }
      const links = await readRows(env,
        `SELECT ce.claim_id, ce.stance, c.text AS claim_text, c.status AS claim_status
           FROM claim_evidence ce JOIN claims c ON c.id=ce.claim_id
          WHERE ce.evidence_id=? ORDER BY c.created`,
        [id]
      ) as any[];
      const payload = {
        id: e.id,
        project: project.name,
        quote: e.quote,
        note: e.note || "",
        locator: e.locator || "",
        created: e.created,
        source: {
          id: e.source_id,
          title: e.source_title || "",
          url: e.source_url || "",
          relevance: e.source_relevance ?? null,
          confidence: e.source_confidence || null,
        },
        claims: links.map((l) => ({
          claim_id: l.claim_id,
          stance: l.stance,
          status: l.claim_status,
          text: l.claim_text,
        })),
      };
      if (ctx.json) {
        emitJson(ctx, payload, 2);
        return 0;
      }
      head(ctx, `evidence ${e.id} — ${project.name}`);
      out(ctx, `  source: ${e.source_title || "(unknown)"} ${e.source_url ? `· ${e.source_url}` : ""}`);
      out(ctx, `  quote: ${e.quote}`);
      if (e.note) out(ctx, `  note: ${e.note}`);
      out(ctx, paint(C.dim, `  locator ${e.locator || "(none)"} · created ${e.created}`, ctx.color));
      if (!links.length) {
        out(ctx, paint(C.dim, "  claims: (none linked)", ctx.color));
      } else {
        table(ctx, links, ["claim", "stance", "status", "text"], ["claim_id", "stance", "claim_status", "claim_text"]);
      }
      return 0;
    }

    if (subAction === "list" || subAction === undefined) {
      return workspaceOrm(env)
        .then(async (ds): Promise<number> => {
          const evs = await ds.getRepository(Evidence).find({
            where: { projectId: project.id },
            relations: { source: true, claimEvidence: true },
            order: { created: "ASC" },
          });
          const rows = evs.map((e) => ({
            id: e.id,
            source: e.source?.title ?? "",
            locator: e.locator,
            quote: clip(e.quote, 60),
            used_by: e.claimEvidence?.length ?? 0,
          }));
          table(ctx, rows, ["id", "source", "locator", "quote", "used_by"], ["id", "source", "locator", "quote", "used_by"]);
          return 0;
        })
        .catch(e => reportFailure(env, env.pgUrl ? pgFailure() : `orm query failed: ${e?.message || e}`));
    }
  }

  if (sub === "claim") {
    if (subAction === "rescope") {
      const id = rest[1];
      const claim = await readOne(env, "SELECT project_id FROM claims WHERE id=?", [id]);
      if (!claim || claim.project_id !== project.id) { bad(ctx, await mutationNotFound(env, "claims", id, "claim")); return 1; }
      return runWrite(env, ds => writes_claimRescope(ds, id, args.flags.scope), row => "claim scope updated: " + row.id + " → " + JSON.stringify(row.scope));
    }
    if (subAction === "add") {
      if (rejectBare(ctx, args.flags, ["confidence", "text"])) return 2;
      if (args.flags.batch !== undefined) return runBatch(env, project, args.flags, "claim");
      let text: string, rawConfidence: unknown = args.flags.confidence, scope = args.flags.scope, unknown: string[] = [];
      const file = args.flags.file;
      if (file !== undefined) {
        const f = String(file || "");
        if (!f) { bad(ctx, "flag needs a value: --file <json>"); return 2; }
        if (rest.slice(1).join(" ") || args.flags.text !== undefined || args.flags.confidence !== undefined || scope !== undefined) {
          bad(ctx, "--file cannot combine with positional text / --text / --confidence" + (scope === undefined ? "" : " / --scope")); return 2;
        }
        const input = fileRow(ctx, f, "claim");
        if ("rc" in input) return input.rc;
        text = String(input.row.text); rawConfidence = input.row.confidence; scope = input.row.scope; unknown = input.unknown;
      } else {
        const raw = String(rawConfidence ?? "");
        if (raw !== "" && !/^[ABC]$/.test(raw)) {
          const n = Number(raw.replace(/%$/, ""));
          if (!Number.isFinite(n) || n < 0 || n > 100) {
            bad(ctx, '--confidence must be A|B|C or a number 0-1 / 0-100(%) (got: "' + clip(raw, 20) + '")'); return 2;
          }
        }
        text = rest.slice(1).join(" ") || String(args.flags.text || "");
        if (!text) { bad(ctx, 'missing claim text: research claim add "<text>"'); return 2; }
      }
      const supplied = file === undefined ? rawConfidence : String(rawConfidence ?? "");
      const confidence = String(supplied || (env.pgUrl ? await env.asyncStore.configValue("default_confidence", "B") : configGet(env.db, "default_confidence")));
      const channel = String(args.flags.channel || "");
      return runWrite(env,
        ds => writes_claimAdd(ds, project.id, text, confidence, force, channel, scope).then(r => unknown.length ? { ...r, row: { ...r.row, ignored_fields: unknown } } : r),
        row => "claim added: " + row.id + "  " + clip(text, 60) + (channel ? "  · channel " + channel : "") + "  · project " + project.name + (file === undefined ? "" : "  (from --file " + String(file) + ")")
      );
    }
    if (subAction === "link") {
      if (!rest[1] || !rest[2]) {
        bad(ctx, "usage: research claim link <claimId> <evidenceId> [--stance supports|refutes] [--by-source] [--verbose]");
        return 2;
      }
      // #148: name why auto_promote is off
      const lockedReason = async (claimId: string): Promise<string> => {
        const c = await readOne(env, "SELECT text FROM claims WHERE id=?", [claimId]);
        return String(c?.text ?? "").startsWith("[预测·") ? "prediction claim" : "arbitrated claim";
      };
      const stanceRaw = String(args.flags.stance || "supports");
      // P1-2 fix: --stance must be exactly supports|refutes; a bad value must
      // NOT silently rewrite claim status (cold-user report: nonsense → unverified).
      if (stanceRaw !== "supports" && stanceRaw !== "refutes") {
        bad(ctx, `--stance must be supports|refutes (got: "${stanceRaw}")`);
        return 2;
      }
      const stance = stanceRaw as "supports" | "refutes";
      // Report ④-3: --by-source sugar — hand a SOURCE id and every evidence
      // under it links in one shot (the three-id taxonomy forced a per-evidence
      // lookup round trip before this).
      // 0.84.0 评审 F2/F4（REVIEW-0.84.0 + tmp/review-0.84.0.md）：
      // link 后置评估抽成公共步骤——by-source 批量路径与单条路径同一语义；
      // duplicate 路径不再付全价网关评估（幂等重跑 3-5s/次的隐性税）。
      // #84: 模型置信度默认安静——审计行（events claim.eval）是唯一事实源；
      // 人类面只在 --verbose 展开三行（批量 30+ 时信号不被淹没）。
      const verbose = !!args.flags.verbose;
      const evalAndLog = async (claimId: string, claimStatus: string): Promise<{ label?: string; score?: number }> => {
        if (env.pgUrl) return {};
        try {
          // 0.86 M7-1 (Cordis P0-1): the model-eval gateway call goes through
          // ctx.ops.evalClaim — the service owns the ops domain; research no
          // longer reaches into ops source by relative require.
          const opsEval = (env as any).cordis?.ops;
          if (!opsEval) return {};
          const evRows = await readRows(env,
            `SELECT e.quote, ce.stance, s.title AS source_title
               FROM claim_evidence ce
               JOIN evidence e ON e.id = ce.evidence_id
               LEFT JOIN sources s ON s.id = e.source_id
              WHERE ce.claim_id = ?`, [claimId]) as any[];
          const evalResult = await opsEval.evalClaim({
            claim_text: (await readOne(env, "SELECT text FROM claims WHERE id=?", [claimId]) as any)?.text || "",
            claim_status: claimStatus,
            evidence: evRows,
          });
          if (evalResult.ok) {
            // 0.91a: bare INSERT gains bus emission (autocommit INSERT
            // returning == durable, so emit-after is post-commit) with the
            // exact payload snapshot the audit row carries.
            const evTs = new Date().toISOString();
            const evPayload = JSON.stringify({ model_confidence: evalResult.confidence_score, label: evalResult.confidence_label, mode: "auto-on-link", human_status: claimStatus });
            store.db.run(
              "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
              [`${Date.now().toString(36)}${Math.random().toString(36).slice(2,4)}`, evTs,
               process.env.YGL_SESSION || "cli", "claim.eval", "claim", claimId, evPayload, "info"]
            );
            // 0.91a review (direct-55b4ca85): emission is best-effort — a
            // throwing subscriber must never fail the (already durable) write.
            try { emitEvent({ kind: "claim.eval", entity: "claim", entityId: claimId, payload: evPayload, ts: evTs }); } catch { /* audit row is the source of truth */ }
            if (!ctx.json && verbose) {
              out(ctx, paint(C.dim, `  [模型] 置信度 ${evalResult.confidence_label} (${evalResult.confidence_score}/5) — ${evalResult.reasoning.slice(0, 60)}`, ctx.color));
            }
            return { label: evalResult.confidence_label, score: evalResult.confidence_score ?? undefined };
          }
        } catch { /* eval is best-effort, never blocks the link */ }
        return {};
      };
      if (args.flags["by-source"]) {
        const evs = await readRows(env,
          "SELECT id FROM evidence WHERE source_id=? AND project_id=? ORDER BY created",
          [rest[2], project.id]
        ) as any[];
        if (!evs.length) {
          const srcExists = await readOne(env, "SELECT id FROM sources WHERE id=? AND project_id=?", [rest[2], project.id]);
          bad(ctx, srcExists
            ? `source ${rest[2]} has no evidence yet — research evidence add ${rest[2]} --quote ".." first`
            : await mutationNotFound(env, "sources", rest[2], "source"));
          return 1;
        }
        return workspaceOrm(env)
          .then(async (ds): Promise<number> => {
            const existing = new Set(
              (await readRows(env, "SELECT evidence_id FROM claim_evidence WHERE claim_id=?", [rest[1]]) as any[])
                .map((x: any) => x.evidence_id)
            );
            // #84：批量面只在状态变化/预测跳晋级处打一行摘要（默认安静、--verbose 展开模型行）。
            const statusBefore = String((await readOne(env, "SELECT status FROM claims WHERE id=?", [rest[1]]) as any)?.status ?? "");
            let linked = 0, dups = 0, status = "", autoPromote: boolean | undefined;
            for (const ev of evs) {
              const r = await writes_claimLink(ds, rest[1], ev.id, stance);
              existing.has(ev.id) ? dups++ : linked++;
              status = r.status;
              autoPromote = r.auto_promote;
            }
            // F2：批量路径同样落 claim.eval（此前校准数据源盲区）；全 dup 时跳过（F4）
            let model: { label?: string; score?: number } = {};
            if (linked > 0) model = await evalAndLog(rest[1], status);
            if (ctx.json) emitJson(ctx, { claim: rest[1], source: rest[2], linked, duplicates: dups, status, ...(model.label ? { model_label: model.label, model_confidence: model.score } : {}) }, 2);
            else {
              ok(ctx, `linked ${linked} evidence from source ${rest[2]} (${dups} already) — claim status: ${status}`);
              if (linked > 0 && !ctx.json && (status !== statusBefore || autoPromote === false)) {
                const why = status !== statusBefore
                  ? `status changed: ${statusBefore || "∅"} → ${status}`
                  : `${await lockedReason(rest[1])} stays ${status} — auto-promote skipped`;
                out(ctx, paint(C.dim, `  [状态] ${why}`, ctx.color));
              }
            }
            return 0;
          })
          .catch(e => reportFailure(env, writeError(env, e)));
      }
      // F4 (0.110.x): cross-project link hint — the stored project_id is the
      // criterion (a link-time snapshot, not dynamic visibility); either end
      // with no project → no hint.
      const crossProject = await (async () => {
        const cp = await readOne(env, "SELECT p.name AS name FROM claims c JOIN projects p ON p.id=c.project_id WHERE c.id=?", [rest[1]]) as any;
        const ep = await readOne(env, "SELECT p.name AS name FROM evidence e JOIN projects p ON p.id=e.project_id WHERE e.id=?", [rest[2]]) as any;
        if (!cp?.name || !ep?.name || cp.name === ep.name) return null;
        return { claim: cp.name, evidence: ep.name };
      })();
      // F4：duplicate 检出在 link 前完成（幂等重跑跳过评估 + 回执如实标 duplicate）
      const wasDup = env.pgUrl ? false : !!await readOne(env, "SELECT 1 FROM claim_evidence WHERE claim_id=? AND evidence_id=?", [rest[1], rest[2]]);
      return workspaceOrm(env)
        .then((ds) => writes_claimLink(ds, rest[1], rest[2], stance))
        .then(async (r): Promise<number> => {
          // R15 深度集成：链接后自动触发置信度评估。0.84.0 修复两处——
          // ① await 落地：fire-and-forget 会被 CLI 短进程退出截断（事件从未落账）；
          // ② JSON 纯度：评估先结算再打回执，模型档位并入 JSON 对象（契约② stdout 单对象）。
          const duplicate = env.pgUrl ? r.duplicate === true : wasDup;
          const model = duplicate ? {} : await evalAndLog(rest[1], r.status);
          const modelLabel = model.label;
          const modelScore = model.score;
          // 0.82.1: prediction claims never auto-promote on link — the receipt
          // says so explicitly instead of showing a silently-unchanged status.
          const explicitSelection = args.flags.p !== undefined || args.flags.project !== undefined;
          const selectionNote = crossProject && !explicitSelection && project.name !== crossProject.claim && project.name !== crossProject.evidence
            ? `selection '${project.name}' owns neither end of this link; the link is cross-project because ids resolve workspace-wide — pin ownership explicitly with -p when both ends should be scoped`
            : undefined;
          if (ctx.json) {
            emitJson(ctx, { claim: rest[1], evidence: rest[2], stance, status: r.status, auto_promote: r.auto_promote, ...(duplicate ? { duplicate: true } : {}), ...(crossProject ? { cross_project: crossProject } : {}), ...(selectionNote ? { selection_note: selectionNote } : {}), ...(modelLabel ? { model_label: modelLabel, model_confidence: modelScore } : {}) }, 2);
          } else if (r.auto_promote === false) {
            const reason = await lockedReason(rest[1]);
            ok(ctx, `linked; ${reason} stays ${r.status} — auto-promote skipped (${reason === "prediction claim" ? "arbitration: claim resolve / deadline audit" : "re-derive: research claim unresolve " + rest[1]})`);
          } else {
            ok(ctx, `linked; claim status now: ${r.status}`);
          }
          if (crossProject && !ctx.json) {
            out(ctx, paint(C.yellow, `  跨项目：claim 属 '${crossProject.claim}'，evidence 属 '${crossProject.evidence}'（用 -p 分别解析）`, ctx.color));
          }
          return 0;
        })
        .catch(async (e: any): Promise<number> => {
          // Report ④-2: the three-id taxonomy (source/evidence/claim) makes
          // "evidence not found: X" ambiguous when X is actually a SOURCE id.
          // Detect that case and hand back the real evidence ids to use.
          const m = /^evidence not found: (.+)$/.exec(e?.message || "");
          if (m) {
            const evs = await readRows(env,
              "SELECT id FROM evidence WHERE source_id=? AND project_id=? ORDER BY created LIMIT 8",
              [m[1], project.id]
            ) as any[];
            if (evs.length) {
              bad(ctx, `${e.message} — that id is a SOURCE; its evidence: ${evs.map((x) => x.id).join(" ")} (or rerun with --by-source to link them all)`);
              return 1;
            }
            const srcExists = await readOne(env, "SELECT id FROM sources WHERE id=? AND project_id=?", [m[1], project.id]);
            if (srcExists) {
              bad(ctx, `${e.message} — that id is a SOURCE with no evidence yet: research evidence add ${m[1]} --quote ".." first`);
              return 1;
            }
          }
          bad(ctx, writeError(env, e));
          return 1;
        });
    }
    if (subAction === "resolve") {
      const id = rest[1];
      const as = String(args.flags.as || "");
      const valid = ["supported", "refuted", "contested", "unverified"];
      if (!id || !valid.includes(as)) {
        bad(ctx, "usage: research claim resolve <claimId> --as supported|refuted|contested|unverified [--note \"..\"]");
        return 2;
      }
      const c0 = await readOne(env, "SELECT id, status FROM claims WHERE id=? AND project_id=?", [id, project.id]);
      if (!c0) {
        bad(ctx, await mutationNotFound(env, "claims", id, "claim"));
        return 1;
      }
      const note = String(args.flags.note || "");
      return workspaceOrm(env)
        .then((ds) => writes_claimResolve(ds, id, as, note))
        .then((): number => {
          if (ctx.json) emitJson(ctx, { id, status: as, note }, 2);
          else ok(ctx, `claim ${id}: ${c0.status} → ${as}  (manual arbitration; new evidence links re-derive)`);
          return 0;
        })
        .catch(e => reportFailure(env, writeError(env, e)));
    }
    // 0.82.1 (user report ③): the repair channel for link side effects —
    // resets a claim to unverified. Covers predictions auto-promoted before
    // 0.82.1 AND any claim arbitrated too early (explicit un-arbitration).
    if (subAction === "unresolve") {
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research claim unresolve <claimId>");
        return 2;
      }
      const c0 = await readOne(env, "SELECT id, status FROM claims WHERE id=? AND project_id=?", [id, project.id]);
      if (!c0) {
        bad(ctx, await mutationNotFound(env, "claims", id, "claim"));
        return 1;
      }
      return workspaceOrm(env)
        .then((ds) => writes_claimUnresolve(ds, id))
        .then((r): number => {
          if (ctx.json) emitJson(ctx, { id, status: r.status, duplicate: r.duplicate }, 2);
          else ok(ctx, r.duplicate
            ? `claim ${id} already unverified (no change)`
            : `claim ${id}: ${c0.status} → unverified  (back in tracking; arbitration: claim resolve)`);
          return 0;
        })
        .catch(e => reportFailure(env, writeError(env, e)));
    }
    // Batch-nine P2-1 (user report): remove ONE claim↔evidence link. Before
    // this the only repair path was a raw `db sql` DELETE — it left the claim
    // status lying (still `supported` with zero evidence) and logged nothing.
    if (subAction === "unlink") {
      const [cid, eid] = [rest[1], rest[2]];
      if (!cid || !eid) {
        bad(ctx, "usage: research claim unlink <claimId> <evidenceId>");
        return 2;
      }
      const c0 = await readOne(env, "SELECT id FROM claims WHERE id=? AND project_id=?", [cid, project.id]);
      if (!c0) {
        bad(ctx, await mutationNotFound(env, "claims", cid, "claim"));
        return 1;
      }
      const e0 = await readOne(env, "SELECT id FROM evidence WHERE id=? AND project_id=?", [eid, project.id]);
      if (!e0) {
        bad(ctx, await mutationNotFound(env, "evidence", eid, "evidence"));
        return 1;
      }
      return workspaceOrm(env)
        .then((ds) => writes_claimUnlink(ds, cid, eid))
        .then((r): number => {
          if (ctx.json) {
            emitJson(ctx, { claim: r.claim, evidence: r.evidence, stance: r.stance, status: r.status, recalculated: r.recalculated }, 2);
          } else {
            ok(ctx, `unlinked ${r.stance} ${r.evidence} from claim ${r.claim}${r.recalculated ? ` — status now: ${r.status}` : " — prediction status kept (evidence is not arbitration)"}`);
          }
          return 0;
        })
        .catch(e => reportFailure(env, writeError(env, e)));
    }
    // R15.2: claim evaluate — decision model evaluates confidence from linked evidence
    if (subAction === "evaluate") {
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research claim evaluate <claimId>");
        return 2;
      }
      const claim = await readOne(env, "SELECT id, text, status, confidence FROM claims WHERE id=? AND project_id=?", [id, project.id]) as any;
      if (!claim) {
        bad(ctx, await mutationNotFound(env, "claims", id, "claim"));
        return 1;
      }
      const evidenceRows = await readRows(env,
        `SELECT e.quote, ce.stance, s.title AS source_title
           FROM claim_evidence ce
           JOIN evidence e ON e.id = ce.evidence_id
           LEFT JOIN sources s ON s.id = e.source_id
          WHERE ce.claim_id = ?`,
        [id]
      ) as any[];
      // 0.86 M7-1: manual evaluate also goes through ctx.ops.evalClaim.
      const opsEval = (env as any).cordis?.ops;
      return (async () => {
      const result = opsEval
        ? await opsEval.evalClaim({
            claim_text: claim.text,
            claim_status: claim.status,
            evidence: evidenceRows.map((e: any) => ({ quote: e.quote, stance: e.stance, source_title: e.source_title })),
          })
        : unavailableClaimEvaluation();
      // 0.84.0：判定落账——手动评估也写 claim.eval 事件，校准预测（模型 vs 人工）
      // 需要完整历史，否则每次判定蒸发在 stdout 里。
      if (result.ok) {
        const evTs = new Date().toISOString();
        const evPayload = JSON.stringify({ model_confidence: result.confidence_score, label: result.confidence_label, mode: "manual", human_status: claim.status, human_confidence: claim.confidence, evidence_count: evidenceRows.length });
        if (env.pgUrl) {
          // #176 W1: on PG the audit row goes through the transactional write service
          // (session + backend_binding guard, project lock, actor from the session).
          try {
            const verdict = {
              modelConfidence: result.confidence_score, label: result.confidence_label,
              humanStatus: claim.status, humanConfidence: claim.confidence, evidenceCount: evidenceRows.length,
            };
            await workspaceOrm(env).then((ds) => writes_claimEvaluateLog(ds, project.id, id, verdict));
          } catch (e) { return reportFailure(env, writeError(env, e)); }
        } else {
        store.db.run(
          "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
          [`${Date.now().toString(36)}${Math.random().toString(36).slice(2,4)}`, evTs,
           process.env.YGL_SESSION || "cli", "claim.eval", "claim", id, evPayload, "info"]
        );
        // 0.91a: bus emission joins the audit row (post-commit, same snapshot);
        // best-effort per direct-55b4ca85 — never fail the durable write
        try { emitEvent({ kind: "claim.eval", entity: "claim", entityId: id, payload: evPayload, ts: evTs }); } catch { /* audit row is the source of truth */ }
        }
      }
      if (ctx.json) {
        emitJson(ctx, {
          claim_id: id,
          claim_text: claim.text,
          current_status: claim.status,
          current_confidence: claim.confidence,
          model_confidence: result.confidence_score,
          model_label: result.confidence_label,
          evidence_count: evidenceRows.length,
          reasoning: result.reasoning,
        }, 2);
      } else {
        head(ctx, `claim evaluate: ${id}`);
        show(ctx, {
          断言: clip(claim.text, 60),
          当前状态: claim.status,
          当前置信度: claim.confidence,
          模型评分: result.confidence_score !== null ? `${result.confidence_score}/5` : "离线",
          模型置信度: result.confidence_label,
          证据数: evidenceRows.length,
        });
        out(ctx, paint(C.dim, `  ${result.reasoning}`, ctx.color));
      }
      return 0;
      })();
    }

    // 0.84.0: claim calibration — 模型置信度 vs 人工仲裁的档差读出。
    // 服务校准预测（claim.eval 事件历史 → 模型是否系统性低于人工一档）。
    if (subAction === "calibration") {
      const all = args.flags.all === true;
      const rows = await readRows(env,
        `SELECT c.id AS claim_id, c.status, e.payload
           FROM events e JOIN claims c ON c.id = e.entity_id
          WHERE e.kind = 'claim.eval'${all ? "" : " AND c.project_id = ?"}
          ORDER BY e.ts ASC, COALESCE(e.seq, 0) ASC, e.id ASC`,
        all ? [] : [project.id]);
      // With identical timestamps, the persisted event sequence breaks the tie.
      const latest = new Map<string, { status: string; label: string; modelConfidence: number; mode?: string }>();
      for (const r of rows) {
        const payload = (() => { try { return JSON.parse(r.payload); } catch { return null; } })();
        if (!payload || typeof payload.model_confidence !== "number" || !payload.label) continue;
        latest.set(r.claim_id, { status: r.status, label: payload.label, modelConfidence: payload.model_confidence, mode: payload.mode });
      }
      const HUMAN: Record<string, number | null> = { supported: 4, contested: 2, refuted: 1, unverified: null };
      const table2: any[] = [];
      let comparable = 0, lower1 = 0;
      for (const [cid, ev] of latest) {
        const hGrade = HUMAN[ev.status] ?? null;
        const mGrade = ev.label === "A" ? 4 : ev.label === "B" ? 3 : ev.label === "C" ? 2 : ev.label === "D" ? 1 : null;
        if (mGrade === null) continue;
        const gap = hGrade === null ? null : hGrade - mGrade;
        if (gap !== null) {
          comparable++;
          if (gap >= 1) lower1++;
        }
        table2.push({
          claim: cid,
          model: `${ev.label}(${ev.modelConfidence})`,
          human: ev.status,
          gap: gap === null ? "—" : gap > 0 ? `模型低${gap}档` : gap < 0 ? `模型高${-gap}档` : "同档",
          mode: ev.mode || "auto-on-link",
        });
      }
      const share = comparable ? +(100 * lower1 / comparable).toFixed(1) : null;
      if (ctx.json) {
        emitJson(ctx, {
          evaluated: table2.length, comparable, model_lower_1plus: lower1,
          share_pct: share, rows: table2,
        }, 2);
      } else {
        head(ctx, `claim calibration${all ? " — workspace" : ` — ${project.name}`}`);
        table(ctx, table2, ["claim", "model", "human", "gap", "mode"], ["claim", "model", "human", "gap", "mode"]);
        const verdict = share === null ? "无可比对样本（先 claim evaluate / link，再 claim resolve）"
          : `模型低≥1档：${lower1}/${comparable} = ${share}%（校准预测判据 ≥60%）`;
        out(ctx, `  ${verdict}`);
      }
      return 0;
    }

    
if (subAction === "show") {
      // F2 (0.110.3): single-claim full view — list only projected 7 columns;
      // reading one record's full row + both link directions required sql/ORM.
      const id = rest[1];
      if (!id) {
        bad(ctx, "usage: research claim show <claimId> [--json]");
        return 2;
      }
      const c = await readOne(env,
        "SELECT id, project_id, text, status, confidence, channel, scope, created, updated FROM claims WHERE id=? AND project_id=?",
        [id, project.id]
      ) as any;
      if (!c) {
        // distinguish workspace-visible-but-other-project from truly missing
        const other = await readOne(env, "SELECT project_id FROM claims WHERE id=?", [id]) as any;
        if (other) {
          const pname = (await readOne(env, "SELECT name FROM projects WHERE id=?", [other.project_id]))?.name || other.project_id;
          bad(ctx, `claim not found in project '${project.name}': ${id} (it belongs to project '${pname}' — use -p ${pname})`);
        } else {
          bad(ctx, `claim not found: ${id}`);
        }
        return 1;
      }
      const links = await readRows(env,
        `SELECT ce.evidence_id, ce.stance, e.quote, e.locator, e.note, e.created,
                s.id AS source_id, s.title AS source_title, s.url AS source_url
           FROM claim_evidence ce
           JOIN evidence e ON e.id=ce.evidence_id
           LEFT JOIN sources s ON s.id=e.source_id
          WHERE ce.claim_id=? ORDER BY e.created`,
        [id]
      ) as any[];
      // #241: a claim replaced by another one says so — the rel was accepted
      // long ago but nothing read it; show is the first reader.
      // #241 review: same-project condition as report/brief — a historic
      // cross-project rel must not mark the claim as replaced here.
      const supRow = await readOne(env,
        "SELECT r.dst_id FROM relations r JOIN claims c ON c.id=r.dst_id AND c.project_id=? WHERE r.src_type='claim' AND r.src_id=? AND r.dst_type='claim' AND r.rel='superseded-by' ORDER BY r.created DESC LIMIT 1",
        [project.id, id]
      ) as any;
      const supersededBy = supRow?.dst_id ? String(supRow.dst_id) : "";
      const payload = {
        id: c.id,
        project: project.name,
        text: c.text,
        status: c.status,
        confidence: c.confidence,
        channel: c.channel || "",
        scope: c.scope,
        created: c.created,
        updated: c.updated || "",
        ...(supersededBy ? { superseded_by: supersededBy } : {}),
        evidence: links.map((l) => ({
          evidence_id: l.evidence_id,
          stance: l.stance,
          quote: l.quote,
          locator: l.locator || "",
          note: l.note || "",
          source: { id: l.source_id, title: l.source_title || "", url: l.source_url || "" },
          created: l.created,
        })),
      };
      if (ctx.json) {
        emitJson(ctx, payload, 2);
        return 0;
      }
      head(ctx, `claim ${c.id} — ${project.name}`);
      out(ctx, `  status ${c.status} · confidence ${c.confidence} · channel ${c.channel || "(none)"}`);
      out(ctx, `  text: ${c.text}`);
      out(ctx, paint(C.dim, `  created ${c.created}${c.updated ? ` · updated ${c.updated}` : ""}`, ctx.color));
      if (supersededBy) out(ctx, `  superseded-by: ${supersededBy}  _（由新版替代；报告不再单列此条）_`);
      if (!links.length) {
        out(ctx, paint(C.dim, "  evidence: (none linked)", ctx.color));
      } else {
        table(ctx, links, ["evidence", "stance", "source", "locator", "quote"], ["evidence_id", "stance", "source_title", "locator", "quote"]);
      }
      return 0;
    }

    if (subAction === "list" || subAction === undefined) {
      return workspaceOrm(env)
        .then(async (ds): Promise<number> => {
          const cls = await ds.getRepository(Claim).find({
            where: { projectId: project.id },
            relations: { claimEvidence: true },
            order: { created: "ASC" },
          });
          // #241: which claims were replaced by another claim (superseded-by).
          // #241 review: only same-project rels mark a replacement (aligned
          // with report and brief). readRows routes by env.pgUrl — its asyncStore
          // converts placeholders per driver; a raw ds.query with a bare ? is
          // sqlite-only and failed the whole claim list on PG (G7 caught it).
          const supRows = (await readRows(env,
            "SELECT r.src_id, r.dst_id FROM relations r JOIN claims c ON c.id=r.dst_id AND c.project_id=? WHERE r.src_type='claim' AND r.dst_type='claim' AND r.rel='superseded-by'",
            [project.id]
          )) as Array<{ src_id: string; dst_id: string }>;
          const supBy = new Map(supRows.map((r) => [String(r.src_id), String(r.dst_id)]));
          const rows = cls.map((c) => ({
            id: c.id,
            text: clip(c.text, 60),
            status: c.status,
            confidence: c.confidence,
            // 0.91.0 单T2: channel joins the projection — it is the settlement
            // ledger's classification axis; hiding it here leaves the ledger
            // half-blind (null explicit, snake_case frozen).
            channel: (c as any).channel ?? null,
            scope: c.scope,
            sup: (c.claimEvidence ?? []).filter((ce) => ce.stance === "supports").length,
            ref: (c.claimEvidence ?? []).filter((ce) => ce.stance === "refutes").length,
            ...(supBy.has(String(c.id)) ? { superseded_by: supBy.get(String(c.id)) } : {}),
          }));
          if (ctx.json) {
            emitJson(ctx, rows, 2);
            return 0;
          }
          table(ctx, rows, ["id", "text", "status", "conf", "channel", "sup", "ref", "superseded"], ["id", "text", "status", "confidence", "channel", "sup", "ref", "superseded_by"]); // #241: replaced claims name their replacement
          return 0;
        })
        .catch(e => reportFailure(env, env.pgUrl ? pgFailure() : `orm query failed: ${e?.message || e}`));
    }
  }

  // ---------------------------------------------------------------- predict group
  // pred-val/backtest-pipeline: deadline audit of `[预测·N天]` claims.
  // Measures locally-measurable criteria, reports hit/miss/pending/manual —
  // never auto-resolves (arbitration stays human, frozen contract).
  if (sub === "predict") return runPredictions(env, project, args, subAction);

  // 0.91.0 (cold-run friction log): bare group = usage display (rc 0);
  // unknown subaction = usage ERROR (rc 2) — the frozen exit-code contract.
  if (action) {
    bad(ctx, `unknown research subcommand: ${action}`);
    // Contract ④
    if (ctx.json) return 2;
  }
  out(
    ctx,
    paint(
      C.dim,
      "  research: query add|attach|list · source add|fetch|list|search|show|rm · evidence add|list|show|assess|rm · claim add|link|unlink|resolve|unresolve|evaluate|calibration|list|show · predict list|score|audit",
      ctx.color
    )
  );
  return action ? 2 : 0;
}

/** #82 + #110：归档闸改为**只读白名单**（"非只读即拒"）——列举式黑名单已漏过
 *  claim unlink / claim unresolve（拆证据链、重算 status 也 rc0），故反转判定：
 *  只有下列 (sub, subAction) 组合被视为只读；其余一律按写面拒绝（含未来新增动词）。
 *  无 subAction 的裸列举一律只读（query/source/evidence/claim 的 list 默认形态）。 */
const READ_ONLY: Record<string, Set<string>> = {
  query: new Set(["list", ""]),
  source: new Set(["list", "search", "show", ""]),
  evidence: new Set(["list", "show", ""]),
  claim: new Set(["list", "show", "calibration", ""]),
  predict: new Set(["list", "score", "audit", ""]),
};
function isWriteSub(sub: string, subAction: string): boolean {
  const ro = READ_ONLY[sub];
  if (!ro) return true; // 未知 sub → 按写面处理（fail-closed）
  return !ro.has(String(subAction ?? ""));
}


