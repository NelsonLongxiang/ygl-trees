/**
 * agent group — the entry point an AI agent calls to orient itself.
 *
 * `agent brief` answers three questions in one shot:
 *   where am I, what exists, what should I do next.
 */
import { Env } from "../../../core/database/src/types";
import { Store } from "../../../research/pipeline/src/reads";
import { withPgDashboardSnapshot } from "./webui-pg";
import { emitJson, ok, bad, out, head, table, paint, C } from "../../../core/text/src/fmt";
import { clip } from "../../../core/text/src/text";
import { resolveProject, ambiguousProject, projectCount, projectSample, sessionId } from "../../../core/database/src/selection";
import { UNLOCKED_WITHOUT_EVIDENCE_SQL, attachEvidenceAction, groupByTree } from "../../../techtree/model/src/evidence-gap";

/** Build the brief payload (where am I / what exists / what next).
 *  Shared by the `agent brief` command and the WebUI dashboard. */

/** G13 (#105)：next_actions 里的存名插值一律 POSIX 单引号词化——换行/分号/$() 在粘贴面即命令注入。
 *  单引号包住整词（换行留在引号内仍是一个 argv），内嵌 ' 转义为 '\''。 */
/** G13/#105（验证席复验 NO-GO 补正）：**注释不是安全边界**——`# 后面` 的存名里一个换行就能终结注释、
 *  让后续行成为独立命令。凡是要塞进 next_action 的存名（含注释段），一律先经本函数转义掉全部控制字符，
 *  保证每条 action 恒为单行（\\n / \\r / \\t / 其余 C0 → \\xNN）。
 *  含控制字符的名字因此**不往返**（粘贴后是字面 \\n，CLI 会以 tree not found 大声失败）——
 *  失败可诊断，注入不可容忍；需要真操作此类名字时用 db sql 面。 */
export function singleLine(value: string): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, (c) => {
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    if (c === "\t") return "\\t";
    return "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0");
  });
}

export function shellQuote(value: string): string {
  // G13/#106 REQUEST-fix：**不设 SAFE 捷径**——zsh 会把 =-首词做等号展开（`=ls` → /bin/ls），
  // 前导 - 会被当旗标。一律单引号词化，配合附着式 --tree='<v>' 使用。
  const v = String(value ?? "");
  return "'" + v.replace(/'/g, "'\\''") + "'";
}

/** 注释段专用 slug：只留 [A-Za-z0-9_.-]，其余 → _，截 24 —— 任何壳里都不构成语法（zsh 交互态 # 不是注释）。 */
export function commentSlug(value: string): string {
  return String(value ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 24);
}

export function buildBrief(env: Env, sel = resolveProject(env.store.db)): any {
  const { store } = env;
  const cur = sel.name || null;
  const stats = store.stats();
  // #321: skills promoted from a superseded / deprecated kb note are not recommended
  const retiredSkills = store.skillRetired();
  const skills = store.skillList().filter((sk: any) => !retiredSkills.has(String(sk.name))).slice(0, 5).map((sk: any) => ({...sk, description: String(sk.description||"").slice(0, 60) + (String(sk.description||"").length > 60 ? "…" : "")}));
  const notes = store.kbList().slice(0, 5);

  const payload: any = {
    workspace: env.home,
    // GitHub #14 ②: callers need to know WHICH database a brief was resolved
    // against — with `--db` the path used to be invisible.
    db: (env as any).dbFile ?? null,
    current_project: cur,
    selection_source: sel.source,
    session: sessionId(),
    counts: stats,
    top_skills: skills.map((s: any) => ({ name: s.name, description: clip(s.description, 120) })),
    recent_notes: notes.map((n: any) => ({ id: n.id, title: n.title, reuse: n.reuse })),
    next_actions: [] as string[],
  };

  let project: any = null;
  if (cur) project = store.projectByName(cur);

  // Report ③: selection-change awareness. tree.use / project.use events are
  // logged by every selection flip; a recent one the CLI session didn't make
  // itself usually means a parallel session re-pointed current_tree /
  // current_project — exactly the 0.76 "node not found" incident class.
  try {
  // 0.87.1: cutoff computed in JS as ISO — SQLite datetime('now') returns
  // space-format UTC, and text-comparing it against ISO ts rows is always
  // true ('T' > ' '), so the -10 minutes window never filtered anything.
  const selCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const recent = store.db.all(
    `SELECT kind, entity_id, ts, payload FROM events
        WHERE kind IN ('tree.use','project.use')
          AND ts >= ?
        ORDER BY rowid DESC LIMIT 5`,
    [selCutoff]
  ) as any[];
    if (recent.length) {
      payload.selection_changed = recent.map((r) => ({
        kind: r.kind,
        name: r.entity_id,
        session: (() => { try { return JSON.parse(r.payload || "{}").session || null; } catch { return null; } })(),
        ts: r.ts,
      }));
      const others = recent.filter((r) => {
        try { return (JSON.parse(r.payload || "{}").session || "cli") !== (process.env.YGL_SESSION || "cli"); } catch { return false; }
      });
      if (others.length) {
        payload.next_actions.unshift(
          `# 并行会话切换过选择: ${others.map((o) => `${o.kind === "tree.use" ? "tree" : "project"} ${commentSlug(o.entity_id)}`).join(", ")} — 命令请带 -t/-p 固定上下文`
        );
      }
    }
  } catch { /* events table optional in exotic setups */ }

  if (project) {
    const claimsAll = store.claimList(project.id);
    // #241: replaced claims do not count toward the brief's numbers — the
    // replacement does.
    const supRows = (store.db.all(
      "SELECT r.src_id FROM relations r JOIN claims c ON c.id=r.dst_id AND c.project_id=? WHERE r.src_type='claim' AND r.dst_type='claim' AND r.rel='superseded-by'",
      [project.id]
    ) ?? []) as Array<{ src_id: string }>;
    const supSet = new Set(supRows.map((r) => String(r.src_id)));
    const claims = claimsAll.filter((c: any) => !supSet.has(String(c.id)));
    const ev = store.evidenceList(project.id);
    const src = store.sourceList(project.id);
    const arts = store.artifactList(project.id);
    payload.project = {
      name: project.name,
      question: project.question || null,
      sources: src.length,
      evidence: ev.length,
      claims: claims.length,
      verified_claims: claims.filter((c: any) => c.status === "supported").length,
      artifacts: arts.length,
    };
    payload.unverified_claims = claims
      .filter((c: any) => c.status !== "supported")
      .map((c: any) => ({ id: c.id, text: clip(c.text, 80), status: c.status }));

    if (!src.length) payload.next_actions.push(`ygl-trees research source add --title "..." --url "..."`);
    if (src.length && !ev.length) payload.next_actions.push(`ygl-trees research evidence add <sourceId> --quote "..." `);
    if (ev.length && !claims.length) payload.next_actions.push(`ygl-trees research claim add "<断言>"`);
    if (claims.length) payload.next_actions.push(`ygl-trees research claim link <claimId> <evidenceId>`);
    if (claims.some((c: any) => c.status === "supported") && !arts.length)
      payload.next_actions.push(`ygl-trees produce report`);
    if (arts.some((a: any) => a.kind === "report"))
      payload.next_actions.push(`ygl-trees kb ingest <artifactId>   # 沉淀为长期知识`);
    if (!stats.skills) payload.next_actions.push(`ygl-trees skill import path/to/SKILL.md`);
  } else {
    payload.next_actions.push(`ygl-trees project new <name> -q "<研究问题>"`);
    payload.next_actions.push(`ygl-trees skill import path/to/SKILL.md`);
  }

  // Health: surface data problems an agent should fix first.
  const dirtyTrees = store.db.all(`SELECT t.name FROM trees t JOIN node_index i ON i.tree_id=t.id WHERE i.dirty=1`);
  // #105：裸 `node index` 会索引错树 → 显式 -t <tree>；树名经 shellQuote（换行/分号注入面）
  for (const t of dirtyTrees) payload.next_actions.push(`ygl-trees node index --tree=${shellQuote(singleLine(t.name))}   # tree ${commentSlug(t.name)} index is stale`);
  // #233: unlocked nodes with no evidence behind them — one line per tree (first key named, up to 3 trees), so the
  // same-round rule from the lifecycle skill reaches the agent at session start. Names are quoted like the line above.
  try {
    const gaps = groupByTree(store.db.all(UNLOCKED_WITHOUT_EVIDENCE_SQL) as Array<{ tree: string; key: string }>);
    for (const g of gaps.slice(0, 3))
      payload.next_actions.push(`${attachEvidenceAction(g.tree, g.keys[0])}   # tree ${commentSlug(g.tree)}: ${g.count} unlocked node(s) without evidence`);
    if (gaps.length > 3) payload.next_actions.push(`ygl-trees doctor --json   # node_evidence lists ${gaps.length - 3} more tree(s) with unlocked nodes without evidence`);
  } catch { /* trees/relations tables optional in exotic setups */ }
  const dupGroups = store.db.all(
    `SELECT 'claims' t, COUNT(*) c FROM (SELECT 1 FROM claims GROUP BY project_id, text HAVING COUNT(*)>1)
     UNION ALL SELECT 'queries', COUNT(*) FROM (SELECT 1 FROM queries GROUP BY project_id, text HAVING COUNT(*)>1)
     UNION ALL SELECT 'evidence', COUNT(*) FROM (SELECT 1 FROM evidence GROUP BY source_id, quote HAVING COUNT(*)>1)
     UNION ALL SELECT 'kb_notes', COUNT(*) FROM (SELECT 1 FROM kb_notes GROUP BY title, body HAVING COUNT(*)>1)`
  );
  if (dupGroups.some((g: any) => g.c > 0)) payload.next_actions.push(`ygl-trees db dups   # duplicate content rows exist`);
  return payload;
}

/** One renderer for both backends: SQLite reads the sync FTS5 face, PG the tsvector face (#176 W4). */
function runMatchSync(env: Env, rest: string[], args: any): number {
  return runMatch({ ...env, store: { skillMatch: (q: string, limit?: number, all?: boolean) => env.store.skillMatch(q, limit, all) as any[] } }, rest, args) as number;
}

function runMatch(env: Env, rest: string[], args: any): number | Promise<number> {
  const { ctx, store } = env;
  const q = rest.join(" ");
  if (!q) {
    bad(ctx, 'usage: agent match "<task description>"');
    return 2;
  }
  // #321: skills promoted from a superseded / deprecated note are hidden unless --all
  const includeRetired = args.flags.all === true || args.flags.all === "true";
  const render = (rows: any[]) => {
    const retiredText = (h: any): string => (h.superseded_by ? `来源笔记已被 ${h.superseded_by} 取代` : h.deprecated ? `来源笔记已作废${h.deprecated_reason ? `：${h.deprecated_reason}` : ""}` : "");
    const hits = rows.map((h) => ({ ...h, score: Number(h.score ?? 0) }));
    const payload = { query: q, matches: hits.map((h: any) => ({ name: h.name, score: h.score, description: h.description, ...(retiredText(h) ? { retired: retiredText(h) } : {}) })) };
    if (ctx.json) {
      emitJson(ctx, payload, 2);
      return 0;
    }
    if (!hits.length) {
      out(ctx, paint(C.dim, "  no skill matched", ctx.color));
      return 0;
    }
    head(ctx, `Best skill for: ${q}`);
    const top = hits[0];
    out(ctx, `  ${paint(C.bold, top.name, ctx.color)}`);
    if (retiredText(top)) out(ctx, paint(C.yellow, `  ${retiredText(top)}`, ctx.color));
    out(ctx, `  ${top.description}`);
    out(ctx, paint(C.dim, `\n  load L2:  ygl-trees skill show ${top.name}`, ctx.color));
    if (hits.length > 1) {
      out(ctx, paint(C.dim, "  runners-up:", ctx.color));
      for (const h of hits.slice(1)) out(ctx, `    ${h.name} (${h.score.toFixed(2)})${retiredText(h) ? `  [${retiredText(h)}]` : ""}`);
    }
    return 0;
  };
  const rows = store.skillMatch(q, Number(args.flags.limit || 3), includeRetired);
  return rows instanceof Promise ? rows.then(render) : render(rows);
}

export function run(env: Env, action: string, rest: string[], args: any): number | Promise<number> {
  if (env.pgUrl && action === "match") {
    return runMatch({ ...env, store: { skillMatch: (q: string, limit?: number, all?: boolean) => env.asyncStore.skillMatch(q, limit, all) } }, rest, args);
  }
  if (env.pgUrl && action === "brief") {
    return withPgDashboardSnapshot(env, async db => runLocal({ ...env, db, store: new Store(db), dbFile: undefined }, action, rest, args));
  }
  return runLocal(env, action, rest, args);
}

function runLocal(env: Env, action: string, rest: string[], args: any): number {
  const { ctx, store } = env;

  switch (action) {
    case "ask":
    case "?": {
      // v2: natural language interface — keyword routing to other commands
      const question = rest.join(" ");
      if (!question) {
        bad(ctx, 'usage: ygl-trees agent ask "<question>"');
        out(ctx, '  examples: ask "what projects" | ask "search AI" | ask "健康"');
        return 2;
      }
      const q = question.toLowerCase();
      type Route = { pattern: RegExp; label: string; group: string; action: string; extra?: string[] };
      const routes: Route[] = [
        { pattern: /what.*project|项目列表|所有项目/, label: "project list", group: "project", action: "list" },
        { pattern: /search|搜索|检索|找/, label: "kb search", group: "kb", action: "search",
          extra: [question.replace(/.*?(search|搜索|检索|找)\s*/i, "").replace(/["']/g, "")] },
        { pattern: /tree|树/, label: "node list", group: "node", action: "list" },
        { pattern: /health|健康|doctor|检查/, label: "doctor", group: "doctor", action: "" },
        { pattern: /skill|技能/, label: "skill list", group: "skill", action: "list" },
        { pattern: /task|任务/, label: "task list", group: "task", action: "list" },
        { pattern: /metric|指标/, label: "agent metrics", group: "agent", action: "metrics" },
      ];
      let matched = false;
      for (const r of routes) {
        if (r.pattern.test(q)) {
          if (!ctx.json) out(ctx, paint(C.dim, `  → ${r.label}`, ctx.color));
          // F1 fix (a2a review): parent holds .ygllock → child self-deadlocks.
          // Fix: child gets YGL_TEST=1 to skip lock (parent already holds it —
          // no concurrent write risk for read-only routing).
          const cmdParts = [r.group, r.action, ...(r.extra || [])].filter(Boolean);
          const { execSync } = require("node:child_process") as typeof import("node:child_process");
          const self = process.argv[1];
          try {
            const result = execSync(
              `${JSON.stringify(process.execPath)} ${JSON.stringify(self)} --no-color ${ctx.json ? "--json " : ""}${cmdParts.map(c => JSON.stringify(c)).join(" ")}`,
              { env: { ...process.env, YGL_TEST: "1" }, encoding: "utf8", timeout: 10000 }
            );
            // F2 fix: --json mode outputs only the inner result (contract ④)
            if (ctx.json) {
              const payload = JSON.parse(result.trim());
              if (!payload || typeof payload !== "object") throw new Error("routed command did not return a JSON object or array");
              emitJson(ctx, payload); return 0;
            }
            out(ctx, result.trim());
            return 0;
          } catch (e: any) {
            if (ctx.json) { emitJson(ctx, { error: String(e?.message || e).slice(0, 200) }); return 1; }
            bad(ctx, String(e?.stdout || e?.message || e).slice(0, 200));
            return 1;
          }
        }
      }
      // Default: brief
      if (!ctx.json) out(ctx, paint(C.dim, "  → agent brief (no specific match)", ctx.color));
      const payload = buildBrief(env);
      if (ctx.json) { emitJson(ctx, payload, 2); return 0; }
      // Reuse brief rendering
      return runLocal(env, "brief", [], args);
    }
    case "metrics": {
      // R11 cold-start research → automated measurement. Health/efficiency
      // metrics for the workspace — one command answers "how good is this
      // workbench?" with quantified data.
      const t0 = Date.now();
      const brief = buildBrief(env);
      const briefMs = Date.now() - t0;

      // Knowledge metrics
      const kbTotal = (env.db.get("SELECT COUNT(*) AS n FROM kb_notes") as any)?.n || 0;
      const kbRecent = (env.db.get(
        "SELECT COUNT(*) AS n FROM kb_notes WHERE created > datetime('now', '-7 days')"
      ) as any)?.n || 0;

      // Research metrics
      const claims = (env.db.get("SELECT COUNT(*) AS n FROM claims") as any)?.n || 0;
      const claimsVerified = (env.db.get(
        "SELECT COUNT(*) AS n FROM claims WHERE status='supported'"
      ) as any)?.n || 0;
      const evidence = (env.db.get("SELECT COUNT(*) AS n FROM evidence") as any)?.n || 0;
      const sources = (env.db.get("SELECT COUNT(*) AS n FROM sources") as any)?.n || 0;

      // Skill metrics
      const skills = store.skillList();
      const skillHits = skills.reduce((s: number, x: any) => s + (x.hits || 0), 0);

      // Tree metrics
      const trees = env.db.all("SELECT id, name FROM trees") as any[];
      let nodesTotal = 0, nodesUnlocked = 0;
      for (const t of trees) {
        const r = env.db.get(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN ns.status='unlocked' THEN 1 ELSE 0 END) AS unlocked FROM nodes n LEFT JOIN node_state ns ON ns.node_id=n.id AND ns.context='default' WHERE n.tree_id=?",
          [t.id]
        ) as any;
        nodesTotal += r?.total || 0;
        nodesUnlocked += r?.unlocked || 0;
      }

      // Event metrics
      const events7d = (env.db.get(
        "SELECT COUNT(*) AS n FROM events WHERE ts > datetime('now', '-7 days')"
      ) as any)?.n || 0;

      const metrics = {
        cold_start: {
          brief_ms: briefMs,
          next_actions: brief.next_actions?.length || 0,
          skills_available: skills.length,
        },
        knowledge: {
          total_notes: kbTotal,
          recent_7d: kbRecent,
          growth_rate_7d: kbTotal > 0 ? Math.round(kbRecent / kbTotal * 100) : 0,
        },
        research: {
          sources, evidence, claims,
          verified_claims: claimsVerified,
          verification_rate: claims > 0 ? Math.round(claimsVerified / claims * 100) : 0,
          evidence_per_claim: claims > 0 ? (evidence / claims).toFixed(1) : "0",
        },
        skills: {
          total: skills.length,
          total_hits: skillHits,
          avg_hits: skills.length > 0 ? (skillHits / skills.length).toFixed(1) : "0",
        },
        trees: {
          total_trees: trees.length,
          nodes: nodesTotal,
          unlocked: nodesUnlocked,
          unlock_rate: nodesTotal > 0 ? Math.round(nodesUnlocked / nodesTotal * 100) : 0,
        },
        activity: { events_7d: events7d },
        doctor: "run `doctor` for health checks",
      };

      if (ctx.json) {
        emitJson(ctx, metrics, 2);
        return 0;
      }
      head(ctx, "ygl-trees metrics");
      out(ctx, `  冷启动     brief ${metrics.cold_start.brief_ms}ms · ${metrics.cold_start.next_actions} next actions · ${metrics.cold_start.skills_available} skills`);
      out(ctx, `  知识       ${metrics.knowledge.total_notes} notes (${metrics.knowledge.recent_7d} in 7d, ${metrics.knowledge.growth_rate_7d}% growth)`);
      out(ctx, `  研究       ${metrics.research.sources} sources · ${metrics.research.evidence} evidence · ${metrics.research.verified_claims}/${metrics.research.claims} verified (${metrics.research.verification_rate}%)`);
      out(ctx, `  技能       ${metrics.skills.total} skills · ${metrics.skills.total_hits} hits (avg ${metrics.skills.avg_hits})`);
      out(ctx, `  科技树     ${metrics.trees.total_trees} trees · ${metrics.trees.unlocked}/${metrics.trees.nodes} unlocked (${metrics.trees.unlock_rate}%)`);
      out(ctx, `  活动       ${metrics.activity.events_7d} events in 7d`);
      return 0;
    }
    case "brief": {
      // R16.3: agent brief is project-scoped — strict gate (multi-project
      // workspace + global/none source → fail closed). buildBrief itself
      // stays ungated: the WebUI uses it for its unselected state panel.
      const gate = resolveProject(
        store.db,
        args.flags.p ?? args.flags.project ? String(args.flags.p ?? args.flags.project) : undefined
      );
      if (ambiguousProject(store.db, gate)) {
        bad(
          ctx,
          `ambiguous project: ${projectCount(store.db)} projects in workspace; pass --project <name> or run ygl-trees project use <name>; projects: ${projectSample(store.db).join(", ")}`
        );
        return 2;
      }
      if (gate.name && !gate.id) {
        bad(ctx, `project not found: ${gate.name}`);
        return 1;
      }
      const payload = buildBrief(env, gate);
      const cur = payload.current_project;
      const stats = payload.counts;
      // #321: the human view lists the same skills the JSON payload does — none whose source note is superseded / deprecated
      const retiredForBrief = store.skillRetired();
      const skills = store.skillList().filter((sk: any) => !retiredForBrief.has(String(sk.name))).slice(0, 5).map((sk: any) => ({...sk, description: String(sk.description||"").slice(0, 60) + (String(sk.description||"").length > 60 ? "…" : "")}));

      if (ctx.json) {
        emitJson(ctx, payload, 2);
        return 0;
      }

      head(ctx, "ygl-trees brief");
      out(ctx, `  workspace   ${env.home}`);
      out(ctx, `  project     ${cur || paint(C.dim, "(none)", ctx.color)}`);
      out(ctx, paint(C.dim, `  scenarios   docs/scenarios.md — 按用途选走法（工程/预测/调研/知识/治理/采纳）`, ctx.color));
      if (payload.project) {
        const p = payload.project;
        out(
          ctx,
          `  progress    sources ${p.sources} · evidence ${p.evidence} · claims ${p.verified_claims}/${p.claims} verified · artifacts ${p.artifacts}`
        );
      }
      out(ctx, `  counts      skills ${stats.skills} · kb ${stats.kb_notes} · jobs ${stats.jobs} · events ${stats.events}`);
      if (skills.length) {
        out(ctx, paint(C.bold, "\n  available skills", ctx.color));
        for (const s of skills) out(ctx, `  - ${s.name}  ${paint(C.dim, clip(s.description, 90), ctx.color)}`);
      }
      out(ctx, paint(C.bold, "\n  next actions", ctx.color));
      for (const a of payload.next_actions) out(ctx, `  → ${a}`);
      return 0;
    }

    case "match":
      return runMatchSync(env, rest, args);
    case "log": {
      // R10.5: --level filter (info|warn|error), --run aggregation,
      // --usage token spend summary over eval events
      const level = String(args.flags.level || "");
      const run = String(args.flags.run || "");
      if (args.flags.usage) {
        const rows = env.db.all(`SELECT payload FROM events WHERE kind IN ('eval.gate','eval.ready')`);
        let inputTokens = 0, outputTokens = 0, calls = 0;
        for (const r of rows) {
          try {
            const j = JSON.parse(r.payload || "{}");
            const u = j.usage || {};
            if (u.inputTokens || u.outputTokens) {
              inputTokens += Number(u.inputTokens) || 0;
              outputTokens += Number(u.outputTokens) || 0;
              calls++;
            }
          } catch { /* malformed legacy payload */ }
        }
        const summary = { calls, inputTokens, outputTokens };
        if (ctx.json) {
          emitJson(ctx, summary, 2);
          return 0;
        }
        head(ctx, "eval token spend");
        out(ctx, `  calls ${calls} · input ${inputTokens} tok · output ${outputTokens} tok`);
        return 0;
      }
      let sql = "SELECT * FROM events WHERE 1=1";
      const params: any[] = [];
      if (level) {
        sql += " AND level=?";
        params.push(level);
      }
      if (run) {
        sql += " AND payload LIKE ?";
        params.push(`%"run":"${run}"%`);
      }
      sql += " ORDER BY rowid DESC LIMIT ?";
      params.push(Number(args.flags.limit || 30));
      const rows = env.db.all(sql, params);
      if (ctx.json) {
        emitJson(ctx, rows, 2);
        return 0;
      }
      table(ctx, rows, ["ts", "level", "kind", "entity", "id", "payload"], [
        "ts", "level", "kind", "entity", "entity_id", "payload",
      ]);
      return 0;
    }

    case "":
      out(ctx, paint(C.dim, "  agent: brief | match \"<task>\" | log", ctx.color));
      return 0;
    default:
      bad(ctx, `unknown agent action: ${action}`);
      return 2;
  }
}
