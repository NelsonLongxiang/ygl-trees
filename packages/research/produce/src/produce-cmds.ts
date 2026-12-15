import { workspaceOrm } from "../../../core/database/src/orm-access";
/** produce group — evidence-backed outline → sections → report.
 *  Writes run on the TypeORM write service (src/writes.ts); reads stay on
 *  Store until their own migration batch. */
import * as fs from "node:fs";
import { Env } from "../../../core/database/src/types";
import { emitJson, ok, bad, out, head, table, paint, C } from "../../../core/text/src/fmt";
import { rejectBare } from "../../../core/text/src/flagcheck";
import { clip, nowIso, shortId } from "../../../core/text/src/text";
import { pgFailure, PgCapabilityError } from "../../../core/database/src/pg-workspace";

import { resolveProject, ambiguousProject, projectCount, projectSample, idNotFound, eventActor } from "../../../core/database/src/selection";
import { TASK_STATUSES as writes_TASK_STATUSES, artifactAdd as writes_artifactAdd, taskAdd as writes_taskAdd, taskAssign as writes_taskAssign, taskCancel as writes_taskCancel, taskSetStatus as writes_taskSetStatus } from "../../pipeline/src/writes";
import { relAdd, RelError } from "../../../ops/tools/src/rels";
import { configGetNumber, specOf } from "../../../core/database/src/config";
import { staleTasks, taskView, TaskView } from "../../pipeline/src/lifecycle";

const TASK_USAGE = 'usage: task add "<title>" [--note ...] [--owner <who>] | list [--status todo|doing|done|cancelled] [--owner <who>] | ' +
  "todo|doing|done|reopen <id> | cancel <id> --reason <why> | assign <id> <owner> | stale [--doing-days N] [--todo-days N] [--all]";

const ARTIFACT_LIST_SQL =
  "SELECT id,kind,title,version,format,created,LENGTH(content) AS size FROM artifacts WHERE project_id=? ORDER BY created, id";
const ARTIFACT_GET_SQL =
  "SELECT id,project_id,kind,title,format,content,version,created,updated,meta FROM artifacts WHERE id=?";
const ARTIFACT_OWNER_SQL =
  "SELECT p.name AS name FROM artifacts t JOIN projects p ON p.id=t.project_id WHERE t.id=?";

function normalizeArtifactSummary(r: any) {
  return {
    id: r.id, kind: r.kind, title: r.title, version: Number(r.version),
    format: r.format, created: r.created, size: Number(r.size),
  };
}

function normalizeArtifactRow(r: any) {
  return {
    id: r.id, project_id: r.project_id, kind: r.kind, title: r.title, format: r.format,
    content: r.content, version: Number(r.version), created: r.created, updated: r.updated, meta: r.meta,
  };
}

async function artifactNotFoundMsg(env: Env, id: string): Promise<string> {
  if (!env.pgUrl) return idNotFound(env.db, "artifacts", id, "artifact");
  const owner = (await env.asyncStore.queryOne(ARTIFACT_OWNER_SQL, [id]))?.name ?? null;
  return owner ? `artifact not found: ${id}  (it belongs to project '${owner}' — use -p ${owner})` : `artifact not found: ${id}`;
}

/** `task stale` (#220, #176 W1-K2): open tasks past their threshold — doing ≥ task.stale_doing_days, todo ≥ task.stale_todo_days. */
async function printStale(env: Env, tasks: TaskView[], args: any, scope: string): Promise<number> {
  const { ctx } = env;
  const days = async (flag: string, key: string): Promise<number | null> => {
    const v = args.flags[flag];
    if (v === undefined) {
      if (env.pgUrl) {
        const spec = specOf(key)!;
        const raw = await env.asyncStore.configValue(key, spec.def);
        const n = Number(raw);
        return Number.isFinite(n) ? n : Number(spec.def);
      }
      return configGetNumber(env.db, key);
    }
    if ((typeof v !== "string" && typeof v !== "number") || !/^\d+$/.test(String(v).trim())) return null;
    const n = Number(String(v).trim());
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const doing = await days("doing-days", "task.stale_doing_days"), todo = await days("todo-days", "task.stale_todo_days");
  if (doing === null || todo === null) { bad(ctx, `--doing-days / --todo-days must be whole days ≥ 0 — ${TASK_USAGE}`); return 2; }
  // #220 item 12: name somebody even without an owner — the session that last wrote an event on the task.
  const stale = staleTasks(tasks, Date.now(), doing, todo);
  const rows = [];
  for (const t of stale) {
    const last_actor = env.pgUrl
      ? ((await env.asyncStore.queryOne("SELECT actor FROM events WHERE entity_id=? ORDER BY seq DESC NULLS LAST, ts DESC, id DESC LIMIT 1", [t.id]))?.actor ?? "")
      : ((env.db.get("SELECT actor FROM events WHERE entity_id=? ORDER BY rowid DESC LIMIT 1", [t.id]) as any)?.actor ?? "");
    rows.push({ ...t, last_actor });
  }
  if (ctx.json) { emitJson(ctx, rows, 2); return 0; }
  head(ctx, `Stale tasks — ${scope} (doing ≥ ${doing}d, todo ≥ ${todo}d): ${rows.length}`);
  table(ctx, rows.map((r) => ({ ...r, age: `${r.age_days}d${r.status_at_source === "created" ? "*" : ""}`, who: r.owner || (r.last_actor ? `(last: ${r.last_actor})` : "—") })),
    ["id", "status", "age", "who", "title"], ["id", "status", "age", "who", "title"]);
  if (rows.some((r) => r.status_at_source === "created")) out(ctx, paint(C.dim, "  * age from created: the task predates status stamps (#220)", ctx.color));
  if (rows.length) out(ctx, paint(C.dim, "  next: finish it (task doing|done), or close it with a reason (task cancel <id> --reason …)", ctx.color));
  return 0;
}

export async function run(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const { ctx, store } = env;
  const errMsg = (e: any): string => (env.pgUrl && !(e instanceof PgCapabilityError) ? pgFailure() : e?.message || String(e));

  // R12: the `task` command group rides this router — translate its verbs
  // onto the task-* cases (doing/done/todo carry their status in rest[1]).
  if (env.group === "task") {
    const map: Record<string, string> = {
      add: "task-add", list: "task-list", doing: "task-status", done: "task-status", todo: "task-status", reopen: "task-status",
      cancel: "task-cancel", assign: "task-assign", stale: "task-stale",
    };
    if (!action || !map[action]) {
      bad(ctx, TASK_USAGE);
      return 2;
    }
    // usage checks that need no workspace (#175 ordering: rc2 before any DB read)
    if (action === "cancel" && (!rest[0] || typeof args.flags.reason !== "string" || !args.flags.reason.trim())) {
      bad(ctx, `task cancel needs <id> and --reason "<why>" — ${TASK_USAGE}`);
      return 2;
    }
    if (action === "assign" && (!rest[0] || !rest[1])) {
      bad(ctx, `task assign needs <id> <owner> — ${TASK_USAGE}`);
      return 2;
    }
    // `task stale --all` is workspace-wide (like doctor): no project selection needed.
    if (action === "stale" && args.flags.all === true) {
      try {
        const all = (env.pgUrl
          ? await env.asyncStore.query("SELECT id, project_id, title, meta, created FROM artifacts WHERE kind='task'", [])
          : store.db.all("SELECT id, project_id, title, meta, created FROM artifacts WHERE kind='task'")).map(taskView);
        return await printStale(env, all, args, "all projects");
      } catch (e: any) {
        bad(ctx, errMsg(e));
        return 1;
      }
    }
    if (map[action] === "task-status") rest = [rest[0], action === "reopen" ? "todo" : action];
    action = map[action];
  }

  if (env.group === "produce" && action === "show" && !rest[0]) {
    bad(ctx, "usage: produce show <artifactId> [--json]");
    return 2;
  }

  // -- project resolution (R16: flag > env > session > global; strict gate) --
  let project: any;
  const explicitProject = (args.flags.p ?? args.flags.project) ? String(args.flags.p ?? args.flags.project) : undefined;
  let sel: { name: string; id: string; source: string };
  try {
    sel = env.pgUrl
      ? { ...(await env.asyncStore.pgProjectSelection(explicitProject)), id: "" }
      : resolveProject(store.db, explicitProject);
    if (env.pgUrl && !sel.name) {
      bad(ctx, "no unambiguous project selected; pass --project <name> or run project use <name>");
      return (await env.asyncStore.projectList()).length > 1 ? 2 : 1;
    }
    if (!env.pgUrl && ambiguousProject(store.db, sel as any)) {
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
    project = await env.asyncStore.projectByName(sel.name);
  } catch (e: any) {
    bad(ctx, errMsg(e));
    return 1;
  }
  if (!project) {
    bad(ctx, `project not found: ${sel.name}`);
    return 1;
  }
  if (env.pgUrl) process.env.YGL_SELECTION_VIA = sel.source;
  process.env.YGL_SELECTION_PROJECT = project.name || "";
  // #82（监督席 direct-d41b913e ①：归档写闸漏）——produce 全部子命令都写项目（outline/section/
  // report/export/task），归档项目一律拒（读面在 project show/list）。restore 是唯一出口。
  if (String(project.status || "active") === "archived") {
    bad(ctx, `project ${project.name} is archived — run: ygl-trees project restore ${project.name}   (then retry)`);
    return 1;
  }
  const pid = project.id;

  const readBody = (): string => {
    if (args.flags.body) return String(args.flags.body);
    if (args.flags.f) return fs.readFileSync(String(args.flags.f), "utf8");
    return "";
  };

  switch (action) {
    case "outline": {
      try {
        // Only project-owned rows are inputs. Break creation-time ties by id on both databases.
        const claims = await env.asyncStore.query(
          "SELECT text, status FROM claims WHERE project_id=? ORDER BY created, id", [pid],
        );
        const ev = await env.asyncStore.query(
          "SELECT s.title AS source, e.quote FROM evidence e" +
            " JOIN sources s ON s.id=e.source_id AND s.project_id=e.project_id" +
            " WHERE e.project_id=? ORDER BY e.created, e.id", [pid],
        );
        const lines: string[] = [`# ${project.name}`, ""];
        if (project.question) lines.push(`> ${project.question}`, "");
        lines.push("## 结论要点", "");
        if (!claims.length) lines.push("_（尚无 claim，先跑 research claim add）_", "");
        claims.forEach((c: any, i: number) => {
          const mark = c.status === "supported" ? "[已证实]" : c.status === "refuted" ? "[已推翻]" : c.status === "contested" ? "[存争议]" : "[待验证]";
          lines.push(`${i + 1}. ${mark} ${c.text}`);
        });
        lines.push("", "## 证据基础", "");
        if (!ev.length) lines.push("_（尚无 evidence）_", "");
        ev.forEach((e: any, i: number) => lines.push(`- [${i + 1}] ${e.source}：${clip(e.quote, 80)}`));
        const content = lines.join("\n");
        const ds = await workspaceOrm(env);
        const result = await writes_artifactAdd(ds, pid, "outline", `${project.name} outline`, content);
        if (ctx.json) emitJson(ctx, result.row, 2);
        else {
          ok(ctx, `outline generated: ${result.row.id} (v${result.version})`);
          out(ctx, content);
        }
        return 0;
      } catch (e: any) {
        bad(ctx, errMsg(e));
        return 1;
      }
    }

    case "section": {
      const title = rest[0] || String(args.flags.title || "");
      const body = readBody();
      if (!title || !body) {
        bad(ctx, "usage: produce section <title> --body|-f <file>");
        return 2;
      }
      return workspaceOrm(env)
        .then((ds) => writes_artifactAdd(ds, pid, "section", title, body))
        .then((r): number => {
          if (ctx.json) emitJson(ctx, r.row, 2);
          else ok(ctx, `section saved: ${r.row.id} (v${r.version})`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, e?.message || String(e));
          return 1;
        });
    }

    // ── R12 engineering artifacts (0.32) ──
    case "spec": {
      const title = rest[0] || String(args.flags.title || "");
      const body = readBody();
      // Feedback confirmation ①: --design-type is a produce design flag; spec
      // silently swallowing it let a decision record land as a plain spec.
      if (args.flags["design-type"] !== undefined) {
        bad(ctx, "--design-type belongs to 'produce design' (spec does not take it; if this is a design decision, use: produce design <title> --design-type decision)");
        return 2;
      }
      if (!title || !body) {
        bad(ctx, "usage: produce spec <title> --body|-f <file>");
        return 2;
      }
      return workspaceOrm(env)
        .then((ds) => writes_artifactAdd(ds, pid, "spec", title, body))
        .then((r): number => {
          if (ctx.json) emitJson(ctx, r.row, 2);
          else ok(ctx, `spec saved: ${r.row.id} (v${r.version})`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, e?.message || String(e));
          return 1;
        });
    }

    case "design": {
      const title = rest[0] || String(args.flags.title || "");
      const body = readBody();
      const designType = String(args.flags["design-type"] || "arch");
      if (!title || !body) {
        bad(ctx, "usage: produce design <title> --body|-f <file> [--design-type ui-ux|arch|decision]");
        return 2;
      }
      if (!["ui-ux", "arch", "decision"].includes(designType)) {
        bad(ctx, "--design-type must be one of ui-ux|arch|decision");
        return 2;
      }
      // R12.1a ruling: ui-ux designs follow the DESIGN.md format
      // (google-labs-code); arch/decision follow the ADR style.
      return workspaceOrm(env)
        .then((ds) => writes_artifactAdd(ds, pid, "design", title, body, "markdown", JSON.stringify({ design_type: designType })))
        .then((r): number => {
          if (ctx.json) emitJson(ctx, r.row, 2);
          else ok(ctx, `design saved: ${r.row.id} (v${r.version}) [${designType}]`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, e?.message || String(e));
          return 1;
        });
    }

    // ── task group rides the produce router (`ygl-trees task ...`, R12) ──
    case "task-add": {
      if (rejectBare(ctx, args.flags, ["note", "node", "owner"])) return 2;
      const title = rest.join(" ");
      if (!title) {
        bad(ctx, 'usage: task add "<title>" [--note ...] [--owner <who>] [--node <tree>/<key>]');
        return 2;
      }
      const note = String(args.flags.note || "");
      const owner = args.flags.owner !== undefined ? String(args.flags.owner).trim() : "";
      const nodeRef = args.flags.node !== undefined ? String(args.flags.node) : "";
      return workspaceOrm(env)
        .then((ds) => writes_taskAdd(ds, pid, title, note, owner))
        .then((row): number | Promise<number> => {
          if (!nodeRef) {
            if (ctx.json) emitJson(ctx, row, 2);
            else ok(ctx, `task added: ${row.id}  ${title}  · project ${project.name}`);
            return 0;
          }
          // 0.81 ⑦: tasks join the relation fabric — `task add --node` links
          // the fresh task to a tree node (rel=tracked-by) in the same breath,
          // so task lists and node timelines stop being parallel pipelines.
          return relAdd(env, `node:${nodeRef}`, `task:${row.id}`, "tracked-by")
            .then((r): number => {
              if (ctx.json) emitJson(ctx, { ...row, node: nodeRef, relation: "tracked-by" }, 2);
              else ok(ctx, `task added: ${row.id}  ${title}  (tracked-by node:${nodeRef})`);
              return 0;
            });
        })
        .catch((e: any): number => {
          // A RelError is our own refusal text (node not found, …): show it on PG too instead of the masked driver line.
          bad(ctx, e instanceof RelError ? e.message : errMsg(e));
          return e instanceof RelError && e.code === 2 ? 2 : 1;
        });
    }

    case "task-list": {
      if (rejectBare(ctx, args.flags, ["status", "owner"])) return 2;
      const statusF = args.flags.status !== undefined ? String(args.flags.status) : "";
      if (statusF && !(writes_TASK_STATUSES as readonly string[]).includes(statusF)) {
        bad(ctx, `--status must be one of ${writes_TASK_STATUSES.join("|")}, got: ${statusF}`);
        return 2;
      }
      const ownerF = args.flags.owner !== undefined ? String(args.flags.owner) : "";
      const raw = env.pgUrl
        ? await env.asyncStore.query(
            "SELECT id, title, meta, created FROM artifacts WHERE project_id=? AND kind='task' ORDER BY created DESC, id DESC",
            [pid]
          )
        : store.db.all(
            "SELECT id, title, meta, created FROM artifacts WHERE project_id=? AND kind='task' ORDER BY created DESC",
            [pid]
          );
      const rows = raw.map(taskView)
        .filter((r: TaskView) => (!statusF || r.status === statusF) && (!ownerF || r.owner === ownerF));
      if (ctx.json) {
        emitJson(ctx, rows, 2);
        return 0;
      }
      head(ctx, `Tasks (${rows.length})`);
      table(ctx, rows, ["id", "status", "owner", "title"], ["id", "status", "owner", "title"]);
      return 0;
    }

    case "task-stale":
      try {
        const rows = (env.pgUrl
          ? await env.asyncStore.query("SELECT id, project_id, title, meta, created FROM artifacts WHERE project_id=? AND kind='task'", [pid])
          : store.db.all("SELECT id, project_id, title, meta, created FROM artifacts WHERE project_id=? AND kind='task'", [pid])).map(taskView);
        return await printStale(env, rows, args, `project ${project.name}`);
      } catch (e: any) {
        bad(ctx, errMsg(e));
        return 1;
      }

    case "task-cancel":
    case "task-assign": {
      const id = rest[0];
      if (!env.pgUrl) {
        const t = store.db.get("SELECT project_id FROM artifacts WHERE id=? AND kind='task'", [id]) as any;
        if (!t || t.project_id !== pid) {
          bad(ctx, idNotFound(env.db, "artifacts", id, "task"));
          return 1;
        }
      }
      return workspaceOrm(env)
        .then((ds) => action === "task-cancel" ? writes_taskCancel(ds, id, String(args.flags.reason), pid) : writes_taskAssign(ds, id, rest[1], pid))
        .then((r: any): number => {
          if (ctx.json) emitJson(ctx, r, 2);
          else if (r.duplicate) out(ctx, paint(C.yellow, `  ⚠ duplicate: task ${r.id} already ${action === "task-cancel" ? "cancelled" : `owned by ${r.owner}`}`, ctx.color));
          else ok(ctx, action === "task-cancel" ? `task ${r.id}: ${r.from} → cancelled (${r.cancel_reason})` : `task ${r.id}: owner ${r.from || "—"} → ${r.owner}`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, errMsg(e));
          return 1;
        });
    }

    case "task-status": {
      const id = rest[0];
      const status = rest[1];
      if (!id || !status) {
        bad(ctx, "usage: task doing|done|todo|reopen <taskId>");
        return 2;
      }
      if (!env.pgUrl) {
        const t = store.db.get("SELECT project_id FROM artifacts WHERE id=? AND kind='task'", [id]) as any;
        if (t && t.project_id !== pid) {
          bad(ctx, idNotFound(env.db, "artifacts", id, "task"));
          return 1;
        }
      }
      return workspaceOrm(env)
        .then((ds) => writes_taskSetStatus(ds, id, status, pid))
        .then((r): number => {
          if (ctx.json) emitJson(ctx, r, 2);
          else if ((r as any).duplicate) out(ctx, paint(C.yellow, `  ⚠ duplicate: task ${r.id} is already ${r.to} (nothing changed)`, ctx.color));
          else ok(ctx, `task ${r.id}: ${r.from} → ${r.to}`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, errMsg(e));
          return 1;
        });
    }

    case "report": {
      try {
        // Use the recorded event time in both databases. Migrated events may have no seq.
        const claimsAll = await env.asyncStore.query(
          `SELECT c.id, c.text, c.status, c.confidence,
                  (SELECT e.payload FROM events e WHERE e.kind='claim.eval' AND e.entity_id=c.id
                    ORDER BY e.ts DESC, e.seq DESC NULLS LAST, e.id DESC LIMIT 1) AS eval_payload
             FROM claims c WHERE c.project_id=? ORDER BY c.created, c.id`,
          [pid],
        );
        // #241: only same-project replacements suppress a claim.
        const supRows = await env.asyncStore.query(
          `SELECT r.src_id, r.dst_id FROM relations r
             JOIN claims src ON src.id=r.src_id
             JOIN claims dst ON dst.id=r.dst_id AND dst.project_id=src.project_id
            WHERE src.project_id=? AND r.src_type='claim' AND r.dst_type='claim' AND r.rel='superseded-by'
            ORDER BY r.src_id, r.dst_id`,
          [pid],
        );
        const supersededBy = new Map(supRows.map((r) => [String(r.src_id), String(r.dst_id)]));
        const claims = claimsAll.filter((c) => !supersededBy.has(String(c.id)));
        const evidence = await env.asyncStore.query(
          `SELECT e.id, s.title AS source, e.locator, e.quote FROM evidence e
             JOIN sources s ON s.id=e.source_id AND s.project_id=e.project_id
            WHERE e.project_id=? ORDER BY e.created, e.id`,
          [pid],
        );
        const sources = await env.asyncStore.query(
          "SELECT title, url, confidence FROM sources WHERE project_id=? AND relevance>=-1 ORDER BY relevance DESC, retrieved_at DESC, id",
          [pid],
        );
        // #240: render the latest body at the position of the first version of each title.
        const sections = await env.asyncStore.query(
          `SELECT a.title, a.content FROM artifacts a
             JOIN (SELECT title, MAX(version) AS version, MIN(created) AS first_created
                     FROM artifacts WHERE project_id=? AND kind='section' GROUP BY title) s
               ON a.title=s.title AND a.version=s.version
            WHERE a.project_id=? AND a.kind='section' ORDER BY s.first_created, a.created, a.id`,
          [pid, pid],
        );
        const links = await env.asyncStore.query(
          `SELECT l.claim_id, l.evidence_id FROM claim_evidence l JOIN claims c ON c.id=l.claim_id
            WHERE c.project_id=? ORDER BY l.claim_id, l.evidence_id`,
          [pid],
        );
        const linksByClaim = new Map<string, string[]>();
        for (const { claim_id, evidence_id } of links) {
          const ids = linksByClaim.get(claim_id);
          if (ids) ids.push(evidence_id);
          else linksByClaim.set(claim_id, [evidence_id]);
        }
        const evIndex = new Map(evidence.map((e: any, i: number) => [e.id, i + 1]));
        const L: string[] = [];
        L.push(`# ${project.name}`, "");
        L.push(`_generated ${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC by ygl-trees_`, "");
        if (project.question) L.push(`**研究问题**：${project.question}`, "");

        L.push("## 摘要", "");
        const supported = claims.filter((c: any) => c.status === "supported");
        const contested = claims.filter((c: any) => c.status === "contested");
        const unverified = claims.filter((c: any) => c.status === "unverified");
        L.push(
          `共 ${claims.length} 条断言（${supported.length} 条已证实、${contested.length} 条存争议、${unverified.length} 条待验证），` +
            `基于 ${evidence.length} 条证据、${sources.length} 个来源。`,
          ""
        );
        // #241: name each replaced claim once, with its replacement.
        for (const [oldId, newId] of supersededBy) {
          const oldClaim = claimsAll.find((c: any) => String(c.id) === oldId);
          if (!oldClaim) continue;
          L.push(`> 已由新版替代：${oldClaim.text} → \`${newId}\``, "");
        }

        L.push("## 主要结论", "");
        claims.forEach((c: any, i: number) => {
          const cites = (linksByClaim.get(c.id) ?? []).map((id) => `[${evIndex.get(id) ?? "?"}]`).join("");
          const mark =
            c.status === "supported" ? "✓" : c.status === "refuted" ? "✗" : c.status === "contested" ? "⚠" : "?";
          L.push(`${i + 1}. ${mark} ${c.text} ${cites ? ` ${cites}` : "_（无证据支撑）_"}  `);
          L.push(`   _置信度 ${c.confidence}，状态 ${c.status}_`);
          // R15 深度集成：如果决策模型已评估过（events 表有 claim.eval），附上模型评分
          try {
            if (c.eval_payload) {
              const p = JSON.parse(c.eval_payload);
              if (typeof p.model_confidence === "number") {
                L.push(`   _模型置信度 ${p.label}（${p.model_confidence}/5）_`);
              }
            }
          } catch { /* Historical model payloads may be malformed. */ }
        });
        L.push("");

        for (const s of sections) {
          L.push(`## ${s.title}`, "", s.content, "");
        }

        L.push("## 证据清单", "");
        evidence.forEach((e: any, i: number) => {
          L.push(`[${i + 1}] ${e.source}${e.locator ? ` · ${e.locator}` : ""} — ${e.quote}`);
        });
        L.push("");

        L.push("## 来源", "");
        for (const s of sources) {
          L.push(`- ${s.title}${s.url ? ` — ${s.url}` : ""} （置信度 ${s.confidence}）`);
        }
        L.push("", "## 局限与未决问题", "");
        const weak = claims.filter((c: any) => c.status !== "supported");
        if (!weak.length) L.push("_无_");
        else for (const c of weak) L.push(`- 待补证据：${c.text}`);

        const content = L.join("\n");
        const ds = await workspaceOrm(env);
        const r = await writes_artifactAdd(ds, pid, "report", `${project.name} report`, content);
        if (ctx.json) emitJson(ctx, r.row, 2);
        else {
          ok(ctx, `report generated: ${r.row.id} (v${r.version})`);
          out(ctx, content);
          out(ctx, paint(C.dim, `\n  hint: ygl-trees produce export ${r.row.id} report.md`, ctx.color));
        }
        return 0;
      } catch (e: any) {
        bad(ctx, errMsg(e));
        return 1;
      }
    }

    case "list":
      try {
        const rows = (env.pgUrl
          ? await env.asyncStore.query(ARTIFACT_LIST_SQL, [pid])
          : store.db.all(ARTIFACT_LIST_SQL, [pid])).map(normalizeArtifactSummary);
        table(ctx, rows, ["id", "kind", "title", "ver", "format", "size", "created"], [
          "id",
          "kind",
          "title",
          "version",
          "format",
          "size",
          "created",
        ]);
        return 0;
      } catch (e: any) {
        bad(ctx, errMsg(e));
        return 1;
      }

    case "show": {
      try {
        const raw = env.pgUrl
          ? await env.asyncStore.queryOne(ARTIFACT_GET_SQL, [rest[0]])
          : store.db.get(ARTIFACT_GET_SQL, [rest[0]]);
        if (!raw) {
          bad(ctx, await artifactNotFoundMsg(env, rest[0]));
          return 1;
        }
        const a = normalizeArtifactRow(raw);
        if (a.project_id !== pid) {
          bad(ctx, await artifactNotFoundMsg(env, a.id));
          return 1;
        }
        if (ctx.json) emitJson(ctx, a, 2);
        else {
          head(ctx, `${a.kind}: ${a.title} (v${a.version})`);
          out(ctx, a.content);
        }
        return 0;
      } catch (e: any) {
        bad(ctx, errMsg(e));
        return 1;
      }
    }

    case "export": {
      if (!rest[0]) {
        bad(ctx, "usage: produce export <artifactId> [<file>] [--json]");
        return 2;
      }
      // Same read projection as `produce show` on both backends (#176 W1-P1).
      const raw = env.pgUrl
        ? await env.asyncStore.queryOne(ARTIFACT_GET_SQL, [rest[0]])
        : store.db.get(ARTIFACT_GET_SQL, [rest[0]]);
      if (!raw) {
        bad(ctx, await artifactNotFoundMsg(env, rest[0]));
        return 1;
      }
      const a = normalizeArtifactRow(raw);
      if (a.project_id !== pid) {
        bad(ctx, await artifactNotFoundMsg(env, a.id));
        return 1;
      }
      const dest = rest[1] || `${a.kind}-${a.id}.md`;
      fs.writeFileSync(dest, a.content, "utf8");
      if (env.pgUrl) {
        // #176 W1-P2: same columns and values as Store.log(); PgAsyncDb rewrites ? to $n.
        await env.asyncStore.query(
          "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload) VALUES(?,?,?,?,?,?,?)",
          [shortId(["artifact.export", "artifact"], 12), nowIso(), eventActor(), "artifact.export", "artifact", a.id, String(dest)]
        );
      } else {
        store.log("artifact.export", "artifact", a.id, dest);
      }
      // #46: a write command's --json success path is ONE JSON object (frozen
      // contract); the human ack was leaking into the machine channel.
      if (ctx.json) {
        emitJson(ctx, { artifact_id: a.id, path: dest, chars: a.content.length, bytes: Buffer.byteLength(a.content, "utf8") }, 2);
      } else {
        ok(ctx, `written: ${dest} (${a.content.length} chars)`);
      }
      return 0;
    }

    case "":
      out(ctx, paint(C.dim, "  produce: outline | section <title> | report | list | show | export <id> <file>", ctx.color));
      return 0;
    default:
      bad(ctx, `unknown produce action: ${action}`);
      return 2;
  }
}
