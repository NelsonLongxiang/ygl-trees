import { requireOrm } from "../../../core/database/src/orm-access";
import * as path from "node:path";
import * as fs from "node:fs";
import { Env, lastFlagOf } from "../../../core/database/src/types";
import { PgAsyncDb, redactPgUrl } from "../../../core/database/src/asyncdb";
import { createHash, randomUUID } from "node:crypto";
import { emitJson, ok, bad, warn, out, head, table, paint, C, show, ack } from "../../../core/text/src/fmt";
import { admissionGate, clearDeadAdmission, clearLockDir, dbPath, pidAlive, takeoverLockDir, SCHEMA_VERSION, DB } from "../../../core/database/src/db";
import { syncToPg, migrateToPg, migrateAndArchiveSqlite, unarchiveSqlite, initializePgWorkspace, upgradePgSchema, PgUpgradeError } from "./pgsync";
import { checkPgWorkspace, currentPgSchema, ensurePgBinding, PgCapabilityError, pgTargetHash, pgFailure, requirePgColumns, requirePgSchemaBinding, requirePgSchemaVersion, verifyPgBinding } from "../../../core/database/src/pg-workspace";
import { exportableRows, isSecretKey, redactSecretEvents } from "./config";
import { skillUpsertIn, logEvent } from "../../../research/pipeline/src/writes";
import { parseFrontmatter } from "../../../core/text/src/text";


/**
 * Cold-start: import the built-in skills that ship with this package, so a
 * fresh workspace immediately has capability discovery (agent match) working.
 * Resolves skills/ relative to the CLI installation (repo root or npm package).
 */
async function autoImportBuiltinSkills(env: any, dbFile: string): Promise<{ imported: number; failed: string[]; ms: number }> {
  const fs2 = require("node:fs");
  const path2 = require("node:path");
  // probe upward from this module to find skills/ (same approach as repoRoot)
  let skillsDir: string | null = null;
  let dir: string = __dirname;
  for (let i = 0; i < 6; i++, dir = path2.dirname(dir)) {
    const candidate = path2.join(dir, "skills");
    if (fs2.existsSync(candidate)) {
      const entries = fs2.readdirSync(candidate).filter((e: string) =>
        fs2.existsSync(path2.join(candidate, e, "SKILL.md"))
      );
      if (entries.length > 0) {
        skillsDir = candidate;
        break;
      }
    }
  }
  if (!skillsDir) {
    // Fail-loud (was silent return 0): the npm package MUST ship skills/ —
    // if we can't find them, the user deserves to know why agent match
    // returns nothing. This is a packaging bug indicator, not a valid state.
    if (env.ctx && !env.ctx.json) {
      out(env.ctx, paint(C.yellow, "  ! built-in skills: 0 found (skills/ not shipped or not in package)", env.ctx.color));
      out(env.ctx, paint(C.dim, "    this is a packaging bug — skills/ should be in the npm tarball", env.ctx.color));
    }
    return { imported: 0, failed: [], ms: 0 };
  }
  const ds = await requireOrm(env).getOrm(dbFile);
  // Parse every SKILL.md OUTSIDE the transaction (file IO must not hold it).
  const parsed: Array<{ name: string; input: any }> = [];
  for (const entry of fs2.readdirSync(skillsDir)) {
    const skillFile = path2.join(skillsDir, entry, "SKILL.md");
    if (!fs2.existsSync(skillFile)) continue;
    try {
      const raw = fs2.readFileSync(skillFile, "utf8");
      const { meta, body } = parseFrontmatter(raw);
      parsed.push({
        name: meta.name || entry,
        input: {
          name: meta.name || entry,
          description: meta.description || "",
          body,
          tags: (meta.tags || "").toString(),
          version: meta.version || "0.1.0",
          origin: `builtin:${entry}`,
        },
      });
    } catch {
      /* unreadable/malformed SKILL.md: counted as failed below */
      parsed.push({ name: entry, input: null as any });
    }
  }
  // 0.110.x: ONE transaction for the cold-start import (was one per skill:
  // 85-86s on this host). Each skill keeps its own savepoint so one bad skill
  // rolls back alone; the summary event records the whole batch (not N rows).
  const failed: string[] = [];
  let count = 0;
  const started = Date.now();
  await ds.transaction(async (mgr: any) => {
    let i = 0;
    for (const cand of parsed) {
      i++;
      if (!cand.input) {
        failed.push(cand.name);
        continue;
      }
      const sp = `sk_${i}`;
      await mgr.query(`SAVEPOINT ${sp}`);
      try {
        await skillUpsertIn(mgr, cand.input, { emit: false });
        await mgr.query(`RELEASE SAVEPOINT ${sp}`);
        count++;
      } catch (e: any) {
        await mgr.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await mgr.query(`RELEASE SAVEPOINT ${sp}`);
        failed.push(cand.name);
      }
    }
    await logEvent(
      mgr,
      "skill.import",
      "skills",
      "builtin",
      JSON.stringify({ imported: count, failed }),
      failed.length ? "warn" : "info",
    );
  });
  return { imported: count, failed, ms: Date.now() - started };
}

export async function run(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const { ctx, db, home } = env;
  // #91：--db 数组形（tree run 分叶绑库）——单值面统一 lastFlagOf 取末位。
  const file = lastFlagOf(args.flags.db) || dbPath(home);
  // B7：PG 模式（boot 已收口到 stats/path 两动作）——file 显示 PG URL、export 等 SQLite 面点名拒。
  const pgMode = db === null || db === undefined;

  switch (action) {
    case "init": {
      if (pgMode) {
        try {
          const result = await initializePgWorkspace(home, env.pgUrl!, env.version || "0.0.0", file);
          ack(ctx, result, result.created ? "PostgreSQL workspace initialized" : "PostgreSQL workspace already initialized");
          return 0;
        } catch (e) {
          bad(ctx, e instanceof PgCapabilityError ? e.message : pgFailure());
          return 1;
        }
      }
      fs.mkdirSync(home, { recursive: true });
      const d = env.db;
      d.metaSet("created", new Date().toISOString());
      d.metaSet("schema_version", String(require("../../../core/database/src/db").SCHEMA_VERSION));
      if (!ctx.json) {
        ok(ctx, `workspace ready: ${home}`);
        ok(ctx, `database:        ${file}`);
      }
      // Cold-start fix (0.48): a fresh workspace has ZERO skills, so agent match
      // returns nothing and a cold user thinks the tool has no capabilities.
      // Auto-import the built-in skills that ship with this package.
      return autoImportBuiltinSkills(env, file).then(async (r: any) => {
        const secs = (r.ms / 1000).toFixed(1);
        if (ctx.json) emitJson(ctx, { created: true, db: file, imported: r.imported, failed: r.failed, ms: r.ms });
        else if (r.imported > 0) ok(ctx, `built-in skills:  ${r.imported} imported in ${secs}s (agent match ready)`);
        else warn(ctx, "built-in skills:  0 imported — skills/ directory not found in package");
        if (r.failed.length && !ctx.json) warn(ctx, `built-in skills:  ${r.failed.length} failed: ${r.failed.join(", ")}`);
        // Partial import is a failure signal (fdc757f6 pre-audit ④): callers
        // must not read rc=0 as "cold-start is fully ready" when skills dropped.
        return r.failed.length ? 1 : 0;
      });
    }
    case "path":
      if (pgMode) {
        const pgTarget = String(process.env.YGL_DB_URL || lastFlagOf(args.flags.db));
        if (ctx.json) emitJson(ctx, { dialect: "pg", url: redactPgUrl(pgTarget) }, 2);
        else out(ctx, "pg: " + redactPgUrl(pgTarget));
        return 0;
      }
      if (ctx.json) emitJson(ctx, { path: file }, 2);
      else out(ctx, file);
      return 0;
    case "unlock": {
      const gate = admissionGate(file);
      if (gate.state !== "absent") {
        const cleared = clearDeadAdmission(file);
        const result = { lock: gate.dir, holder: gate.pid || null, cleared, reason: "admission owner " + gate.state };
        if (ctx.json) emitJson(ctx, result, 2);
        else out(ctx, JSON.stringify(result));
        return cleared ? 0 : 1;
      }
      // Real-user report ②: residual .ygllock after a crash left users with
      // an "rmdir" instruction and no safety net. `db unlock` checks pid
      // liveness — dead/absent holder clears, a LIVE holder is refused
      // (that is a parallel session or webui serve, not garbage) unless --force.
      const lockDir = `${file}.ygllock`;
      let holder = "";
      try { holder = fs.readFileSync(`${lockDir}/pid`, "utf8").trim(); } catch { /* */ }
      if (!fs.existsSync(lockDir)) {
        if (ctx.json) emitJson(ctx, { lock: lockDir, holder: null, cleared: false, reason: "no lock present" }, 2);
        else ok(ctx, `no lock present: ${lockDir}`);
        return 0;
      }
      if (holder && pidAlive(holder) && !args.flags.force) {
        // Self-check: OUR OWN boot may hold this lock — that is not a
        // parallel session, and refusing here would deadlock the command
        // against itself. Clear it; the process exits right after anyway.
        const self = Number(holder) === process.pid;
        // 0.79.1: echo the holder's self-reported command line (R297 report —
        // guessing "serve?" sent users to kill the wrong process).
        let holderCmd = "";
        try { holderCmd = fs.readFileSync(`${lockDir}/cmd`, "utf8").trim(); } catch { /* */ }
        const msg = self
          ? `lock is held by THIS process (pid ${holder}) — acquired during boot; clearing.`
          : `lock held by LIVE process (pid: ${holder}${holderCmd ? ` — ${holderCmd}` : ""}) — refusing to clear.`;
        if (self) {
          try {
            fs.rmSync(lockDir, { recursive: true, force: true });
            if (ctx.json) emitJson(ctx, { lock: lockDir, holder, cleared: true, reason: "self (acquired during boot)" }, 2);
            else ok(ctx, `lock cleared: ${lockDir}  (self — acquired during boot)`);
            return 0;
          } catch { /* fall through to the generic clear below */ }
        }
        if (ctx.json) emitJson(ctx, { lock: lockDir, holder, holder_cmd: holderCmd || null, cleared: false, reason: "holder alive (use --force to override)" }, 2);
        else {
          bad(ctx, msg);
          out(ctx, paint(C.yellow, `  that is a parallel CLI session (serve never takes the write lock) — retry after it exits;`, ctx.color));
          out(ctx, paint(C.yellow, `  the lock self-heals then. --force overrides (corruption risk if writes are in flight).`, ctx.color));
        }
        return 1;
      }
      try {
        if (!takeoverLockDir(lockDir)) throw new Error("directory still exists after retries (Windows handle?)");
        const why = !holder || !pidAlive(holder) ? `stale (pid ${holder || "?"} dead)` : "forced";
        if (ctx.json) emitJson(ctx, { lock: lockDir, holder: holder || null, cleared: true, reason: why }, 2);
        else ok(ctx, `lock cleared: ${lockDir}  (${why})`);
        return 0;
      } catch (e: any) {
        if (ctx.json) emitJson(ctx, { error: `remove failed: ${e?.message || e}` }, 2);
        else bad(ctx, `remove failed: ${e?.message || e}`);
        return 1;
      }
    }
    case "snapshot": {
      if (pgMode) return snapshotPgWorkspace(env, file, rest, args.flags.out);
      // B5（PG §5 / 护栏④）：快照产物 = 文件 + sha256 + **脱敏来源**。
      // 来源字段只含 kind/host_db_basename/captured_at —— 绝不带 YGL_SESSION
      // （会话 id 是隐私面；快照会在归档/报告间流转）。
      const { createHash } = require("node:crypto");
      const bytes = fs.readFileSync(file);
      const sha = "sha256:" + createHash("sha256").update(bytes).digest("hex");
      const snapDir = path.join(path.dirname(file), "verify", "snapshots");
      fs.mkdirSync(snapDir, { recursive: true });
      const target = path.join(snapDir, sha.replace(/^sha256:/, "") + ".sqlite");
      if (!fs.existsSync(target)) fs.copyFileSync(file, target);
      const outPath = args.flags.out !== undefined ? String(args.flags.out) : target;
      if (args.flags.out !== undefined) {
        // 显式 --out：落调用方指定路径（内容寻址副本身仍留在 snapshots/）
        fs.copyFileSync(file, outPath);
      }
      const payload = {
        path: outPath,
        sha256: sha,
        bytes: bytes.length,
        source: {
          kind: "sqlite-workspace",
          db_basename: path.basename(file), // 去目录、去会话
          captured_at: new Date().toISOString(),
        },
      };
      // 护栏④自检：payload 里不得出现会话 id / 凭证样式
      const blob = JSON.stringify(payload);
      if (/session-[0-9a-f]{8,}/.test(blob) || /(?:password|passwd|secret|token)\s*[:=]/i.test(blob)) {
        if (ctx.json) emitJson(ctx, { error: "snapshot payload tripped the desensitization guard (session id or credential-shaped field)" });
        else bad(ctx, "snapshot payload tripped the desensitization guard");
        return 2;
      }
      if (ctx.json) emitJson(ctx, payload, 2);
      else ack(ctx, payload, `snapshot ${payload.sha256.slice(0, 19)}… (${(bytes.length / 1024).toFixed(1)} KB) at ${outPath}`);
      return 0;
    }
    case "stats": {
      const s = await env.asyncStore.stats();
      if (ctx.json) {
        emitJson(ctx, s, 2);
        return 0;
      }
      head(ctx, "Database");
      // B7: PG 直连面无 SQLite 文件——dialect/url 代替 file/size。
      show(ctx, pgMode ? { dialect: "pg", url: redactPgUrl(String(process.env.YGL_DB_URL || lastFlagOf(args.flags.db))), ...s } : { file, size_kb: (fs.statSync(file).size / 1024).toFixed(1), ...s });
      return 0;
    }
    case "export-markdown": {
      // v2: auto-generated workspace report in markdown
      const lines: string[] = [];
      lines.push(`# ygl-trees Workspace Report`);
      lines.push(`> Generated: ${new Date().toISOString()}`);
      lines.push("");

      // Metrics
      const counts: Record<string, number> = {};
      for (const t of ["projects","sources","evidence","claims","kb_notes","skills","trees","nodes","artifacts","events"]) {
        try { counts[t] = (db.get(`SELECT COUNT(*) as n FROM ${t}`) as any)?.n || 0; } catch { counts[t] = 0; }
      }
      lines.push(`## Summary`);
      lines.push("");
      lines.push(`| Entity | Count |`);
      lines.push(`|---|---|`);
      const labels: Record<string,string> = {projects:"项目",sources:"来源",evidence:"证据",claims:"断言",kb_notes:"知识",skills:"技能",trees:"树",nodes:"节点",artifacts:"产出",events:"事件"};
      for (const [k,v] of Object.entries(counts)) lines.push(`| ${labels[k]||k} | ${v} |`);
      lines.push("");

      // Projects
      lines.push(`## Projects`);
      const projects = db.all("SELECT name, question, created FROM projects ORDER BY created DESC LIMIT 10") as any[];
      for (const p of projects) {
        lines.push(`- **${p.name}**: ${p.question || "(no question)"}`);
      }
      lines.push("");

      // Recent claims
      lines.push(`## Recent Claims`);
      const claims = db.all("SELECT text, status, confidence FROM claims ORDER BY created DESC LIMIT 10") as any[];
      for (const c of claims) {
        lines.push(`- [${c.status}] ${String(c.text).slice(0, 80)}... (${c.confidence})`);
      }
      lines.push("");

      // Knowledge
      lines.push(`## Knowledge Notes`);
      const kb = db.all("SELECT title, tags, confidence FROM kb_notes ORDER BY created DESC LIMIT 10") as any[];
      for (const k of kb) {
        lines.push(`- **${String(k.title).slice(0, 50)}** ${k.tags ? `(${k.tags})` : ""} [${k.confidence}]`);
      }
      lines.push("");

      // Trees
      lines.push(`## Trees`);
      const trees = db.all("SELECT name FROM trees") as any[];
      for (const t of trees) {
        const nodes = (db.get("SELECT COUNT(*) as n FROM nodes WHERE tree_id=(SELECT id FROM trees WHERE name=?)", [t.name]) as any)?.n || 0;
        lines.push(`- **${t.name}** (${nodes} nodes)`);
      }
      lines.push("");
      lines.push(`---`);
      lines.push(`*Auto-generated by ygl-trees db export-markdown*`);

      const md = lines.join("\n");
      const outPath = rest[0];
      if (outPath) {
        fs.writeFileSync(outPath, md);
        ok(ctx, `markdown report saved: ${outPath} (${md.length} chars)`);
      } else {
        if (ctx.json) { emitJson(ctx, { markdown: md, chars: md.length }, 2); return 0; }
        out(ctx, md);
      }
      return 0;
    }
    case "time-travel": {
      // v2: query workspace state at a past moment using entity created_at
      const when = rest[0];
      if (!when) {
        bad(ctx, 'usage: db time-travel "YYYY-MM-DD HH:MM" (or "YYYY-MM-DD")');
        return 2;
      }
      const ts = when.includes(" ") ? when : when + " 23:59:59";
      const tables = ["projects", "sources", "evidence", "claims", "kb_notes", "skills", "trees", "nodes", "artifacts", "events"];
      const counts: Record<string, number> = {};
      for (const t of tables) {
        try {
          const r = db.get(`SELECT COUNT(*) as n FROM ${t} WHERE created <= ?`, [ts]) as any;
          counts[t] = r?.n || 0;
        } catch { counts[t] = 0; }
      }
      // node unlock state at that time (via events)
      let unlockedAt = 0;
      try {
        const r = db.get(
          `SELECT COUNT(DISTINCT entity_id) as n FROM events WHERE kind='node.unlock' AND ts <= ?`, [ts]
        ) as any;
        unlockedAt = r?.n || 0;
      } catch { /* */ }
      if (ctx.json) { emitJson(ctx, { timestamp: ts, counts, unlocked_nodes: unlockedAt }, 2); return 0; }
      head(ctx, `Workspace at ${ts}`);
      const labels: Record<string, string> = {
        projects: "项目", sources: "来源", evidence: "证据", claims: "断言",
        kb_notes: "知识", skills: "技能", trees: "树", nodes: "节点",
        artifacts: "产出", events: "事件",
      };
      for (const [k, v] of Object.entries(counts)) {
        out(ctx, `  ${String(labels[k] || k).padEnd(6)} ${String(v).padStart(5)}`);
      }
      out(ctx, `  已解锁  ${String(unlockedAt).padStart(5)}`);
      return 0;
    }
    case "timeline": {
      // v2: workspace growth timeline — events per day with entity milestones
      // 0.81 ⑧: --actor <a> / --session <s> narrow the stream for multi-agent
      // reconciliation (actor column / payload.session); a filtered run also
      // shows a raw tail so 对账 doesn't need db sql.
      const actorF = String(args.flags.actor || "");
      const sessionF = String(args.flags.session || "");
      const conds: string[] = [];
      const params: any[] = [];
      if (actorF) { conds.push("actor=?"); params.push(actorF); }
      if (sessionF) { conds.push(`payload LIKE ?`); params.push(`%"session":"${sessionF}"%`); }
      const where = conds.length ? ` WHERE ${conds.join(" AND ")}` : "";
      const days = db.all(`
        SELECT date(ts) as day, COUNT(*) as events,
          SUM(CASE WHEN kind LIKE 'project%' THEN 1 ELSE 0 END) as projects,
          SUM(CASE WHEN kind LIKE 'source%' THEN 1 ELSE 0 END) as sources,
          SUM(CASE WHEN kind LIKE 'claim%' THEN 1 ELSE 0 END) as claims,
          SUM(CASE WHEN kind LIKE 'kb%' THEN 1 ELSE 0 END) as kb,
          SUM(CASE WHEN kind LIKE 'node%' THEN 1 ELSE 0 END) as nodes
        FROM events${where} GROUP BY date(ts) ORDER BY day
      `, params) as any[];
      if (!days.length) { ok(ctx, "no events yet"); return 0; }
      const tail = conds.length
        ? (db.all(`SELECT ts, actor, kind, entity_id FROM events${where} ORDER BY rowid DESC LIMIT 20`, params) as any[])
        : [];
      // F2 fix: --json outputs pure JSON (frozen contract ④)
      if (ctx.json) {
        emitJson(ctx, { timeline: days, total: days.reduce((s2: number, d: any) => s2 + d.events, 0), ...(tail.length ? { tail } : {}) }, 2);
        return 0;
      }
      const maxEvents = Math.max(...days.map(d => d.events));
      head(ctx, `Workspace Timeline${actorF ? ` · actor=${actorF}` : ""}${sessionF ? ` · session=${sessionF}` : ""}`);
      let totalP = 0, totalS = 0, totalC = 0, totalK = 0, totalN = 0;
      for (const d of days) {
        totalP += d.projects; totalS += d.sources; totalC += d.claims;
        totalK += d.kb; totalN += d.nodes;
        const barLen = Math.round(d.events / maxEvents * 30);
        const bar = "█".repeat(barLen);
        const milestones: string[] = [];
        if (d.projects > 0) milestones.push(`+${d.projects}项目`);
        if (d.sources > 0) milestones.push(`+${d.sources}来源`);
        if (d.claims > 0) milestones.push(`+${d.claims}断言`);
        if (d.kb > 0) milestones.push(`+${d.kb}知识`);
        if (d.nodes > 0) milestones.push(`+${d.nodes}节点`);
        out(ctx, `  ${d.day} ${bar.padEnd(32)} ${String(d.events).padStart(5)} events  ${milestones.join(" ")}`);
      }
      out(ctx, "");
      out(ctx, paint(C.dim, `  累计: ${totalP}项目 · ${totalS}来源 · ${totalC}断言 · ${totalK}知识 · ${totalN}节点变更`, ctx.color));
      if (tail.length) {
        out(ctx, "");
        out(ctx, paint(C.dim, `  最近 ${tail.length} 条（按时间倒序）:`, ctx.color));
        for (const t of tail) out(ctx, `  ${String(t.ts).slice(0, 19)}  ${String(t.actor).padEnd(12)} ${String(t.kind).padEnd(14)} ${String(t.entity_id || "")}`);
      }
      return 0;
    }
    case "workspace": {
      // v2: multi-workspace management — each workspace is a YGL_HOME directory
      const sub = rest[0] || "list";
      const wsRoot = path.join(env.home, ".."); // parent of current workspace
      if (sub === "list") {
        const dirs = fs.existsSync(wsRoot) ? fs.readdirSync(wsRoot).filter((d: string) =>
          fs.existsSync(path.join(wsRoot, d, "ygl-trees.db"))
        ) : [];
        const cur = path.basename(env.home);
        head(ctx, "Workspaces (parent: " + wsRoot + ")");
        for (const d of dirs) {
          out(ctx, (d === cur ? "  * " : "    ") + d);
        }
        out(ctx, "");
        out(ctx, paint(C.dim, "  * = current | switch: YGL_HOME=<path> ygl-trees <cmd>", ctx.color));
        return 0;
      }
      if (sub === "create") {
        const name = rest[1];
        if (!name) { bad(ctx, "usage: db workspace create <name>"); return 2; }
        const dir = path.join(wsRoot, name);
        if (fs.existsSync(path.join(dir, "ygl-trees.db"))) {
          ok(ctx, `workspace already exists: ${name}`);
          return 0;
        }
        fs.mkdirSync(dir, { recursive: true });
        ok(ctx, `workspace created: ${dir}`);
        out(ctx, paint(C.dim, `  init: YGL_HOME=${dir} ygl-trees db init`, ctx.color));
        return 0;
      }
      bad(ctx, "usage: db workspace list | create <name>");
      return 2;
    }
    case "obsidian": {
      // v2 feature: export workspace as Obsidian-compatible markdown vault
      const outDir = rest[0] || path.join(env.home, "obsidian-export");
      fs.mkdirSync(path.join(outDir, "projects"), { recursive: true });
      fs.mkdirSync(path.join(outDir, "knowledge"), { recursive: true });
      fs.mkdirSync(path.join(outDir, "skills"), { recursive: true });
      fs.mkdirSync(path.join(outDir, "trees"), { recursive: true });
      fs.mkdirSync(path.join(outDir, "claims"), { recursive: true });
      let count = 0;
      const safe = (t: string) => String(t).replace(/[\/:*?"<>|]/g, "_").slice(0, 50);
      for (const p of db.all("SELECT * FROM projects") as any[]) {
        fs.writeFileSync(path.join(outDir, "projects", safe(p.name) + ".md"),
          `---
type: project
id: ${p.id}
---

# ${p.name}

${p.question || ""}
`);
        count++;
      }
      for (const n of db.all("SELECT * FROM kb_notes") as any[]) {
        fs.writeFileSync(path.join(outDir, "knowledge", safe(n.title) + ".md"),
          `---
type: knowledge
tags: ${n.tags || ""}
confidence: ${n.confidence}
---

# ${n.title}

${n.body}
`);
        count++;
      }
      for (const sk of db.all("SELECT * FROM skills WHERE enabled=1") as any[]) {
        fs.writeFileSync(path.join(outDir, "skills", safe(sk.name) + ".md"),
          `---
type: skill
version: ${sk.version}
---

# ${sk.name}

${String(sk.body).slice(0, 500)}
`);
        count++;
      }
      for (const t of db.all("SELECT * FROM trees") as any[]) {
        const nodes = db.all("SELECT * FROM nodes WHERE tree_id=?", [t.id]) as any[];
        let c = `---
type: tree
---

# ${t.name} (${nodes.length} nodes)

`;
        for (const n of nodes) c += `- **${n.key}** (${n.kind}, tier ${n.tier})
`;
        fs.writeFileSync(path.join(outDir, "trees", safe(t.name) + ".md"), c);
        count++;
      }
      for (const cl of db.all("SELECT * FROM claims") as any[]) {
        const links = db.all("SELECT e.quote FROM claim_evidence ce JOIN evidence e ON ce.evidence_id=e.id WHERE ce.claim_id=?", [cl.id]) as any[];
        let c2 = `---
type: claim
status: ${cl.status}
confidence: ${cl.confidence}
---

# ${cl.id}

${cl.text}

## Evidence
`;
        for (const l of links) c2 += `- > ${String(l.quote).slice(0, 100)}
`;
        fs.writeFileSync(path.join(outDir, "claims", cl.id + ".md"), c2);
        count++;
      }
      ok(ctx, `obsidian vault exported: ${count} files → ${outDir}`);
      return 0;
    }
    case "export": {
      if (!rest[0]) {
        bad(ctx, "usage: db export <file.sql> [--lean]");
        return 2;
      }
      const dest = rest[0];
      // --lean: skip derived-table data (node_closure / node_index are
      // rebuilt by `node index`; their DDL still ships).
      const lean = args.flags.lean === true || args.flags.lean === "true";
      const skip = lean ? new Set(["node_closure", "node_index"]) : new Set<string>();
      // #176 W2-S1: PG-direct export — materialize the PG mirror into an
      // in-memory SQLite with the authoritative schema, then reuse the same
      // dump builder, so the artifact replays into sqlite3 exactly like a
      // SQLite-side dump (b8/T4a materialize precedent).
      if (pgMode) return exportPgDump(env, ctx, dest, lean, skip);
      // Order respects FK dependencies so the dump replays into a fresh db.
      const dataTables = [
        "meta", "config", "skills", "skill_refs", "projects", "queries", "sources", "query_sources", "evidence",
        "claims", "claim_evidence", "artifacts", "kb_notes", "kb_links",
        "trees", "nodes", "node_edges", "node_closure", "node_conditions", "node_state", "node_index",
        "relations", "jobs", "runs", "events", "schema_migrations", "patrol_checks", "patrol_findings", "command_receipts",
        "verifier_packs", "verifier_instances", "verifier_runs", "verifier_leases", "verifier_op_receipts",
      ];
      const lines: string[] = [
        "-- ygl-trees full dump",
        "-- replay: sqlite3 new.db < dump.sql   (foreign_keys toggled below)",
        "PRAGMA foreign_keys=OFF;",
      ];
      // FTS5 shadow tables (skills_fts_data, …_idx, …) don't carry the
      // sqlite_ prefix; replaying their CREATE after CREATE VIRTUAL TABLE
      // would collide with the ones the virtual table creates itself.
      // DR 修单（总工席派）：影子表组仍排除，但 **CREATE VIRTUAL TABLE 本体必须随 dump**——
      // 否则回放后五张检索表不存在（external-content/常规 fts5 一致适用）。数据行随后
      // 由 fts 段补齐（常规 fts5 的行可以直接 INSERT 回去）。
      const FTS_TABLES = ["skills_fts", "sources_fts", "evidence_fts", "kb_fts", "nodes_fts"];
      const isShadow = (n: string) => FTS_TABLES.some((f) => n !== f && n.startsWith(f + "_"));
      const ftsDdl: string[] = [];
      for (const r of db.all(
        "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"
      )) {
        if (isShadow(r.name)) continue; // 影子组：虚拟表自建，重复 CREATE 会撞
        if ((FTS_TABLES as string[]).includes(r.name)) { ftsDdl.push(r.sql + ";"); continue; }
        lines.push(r.sql + ";");
      }
      const counts: string[] = [];
      for (const t of dataTables) {
        if (skip.has(t)) {
          counts.push(`${t}:skipped`);
          continue;
        }
        const rows = exportableRows(db, t, false, { safeIntegers: true });
        for (const r of rows) {
          const cols = Object.keys(r);
          const vals = cols.map((c) => sqlLit(r[c])).join(",");
          lines.push(`INSERT OR REPLACE INTO ${t}(${cols.join(",")}) VALUES(${vals});`);
        }
        counts.push(`${t}:${rows.length}`);
      }
      // fts 段：虚拟表 DDL 在基表数据之后建（无 FK 依赖），数据行回填，
      // 保证往返后检索面可用（kbSearch/skillMatch/sourceSearch 等）。
      lines.push(...ftsDdl);
      for (const t of FTS_TABLES) {
        const rows = db.all(`SELECT * FROM ${t}`, [], { safeIntegers: true });
        for (const r of rows) {
          const cols = Object.keys(r);
          const vals = cols.map((c) => sqlLit(r[c])).join(",");
          lines.push(`INSERT OR REPLACE INTO ${t}(${cols.join(",")}) VALUES(${vals});`);
        }
        counts.push(`${t}:${rows.length}`);
      }
      lines.push("PRAGMA foreign_keys=ON;");
      // atomic: a truncated SQL dump restores as data loss — never half-write
      const { writeFileAtomic } = require("@deepseek-ai/dsh-atomic-write");
      return writeFileAtomic(dest, lines.join("\n") + "\n", {} as any).then((): number => {
        ack(ctx, { path: dest, bytes: fs.statSync(dest).size, tables: dataTables.length - skip.size }, `dumped to ${dest}`);
        if (!ctx.json) out(ctx, paint(C.dim, `  ${counts.join("  ")}`, ctx.color));
        return 0;
      });
    }
    case "import": {
      if (!pgMode) {
        bad(ctx, `unknown db action: ${action}`);
        if (!ctx.json) out(ctx, paint(C.dim, DB_USAGE, ctx.color));
        return 2;
      }
      const src = rest[0];
      if (rest.length !== 1 || args.flags.fresh !== undefined) {
        bad(ctx, "usage: db import <file.sql> (PG-direct, empty target)");
        return 2;
      }
      const replay = new DB(":memory:");
      try {
        try {
          replayDumpInto(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(src)), replay);
        } catch {
          bad(ctx, "db import requires a complete, readable ygl-trees SQL dump matching this version's schema");
          return 2;
        }
        // Migrate an empty target using the existing non-destructive path.
        const result = await migrateToPg(replay, env.pgUrl!);
        // #464 review 7585447496: post-commit diagnostics travel with the
        // success receipt — the import itself has committed.
        const diag = (result.constraints as { diag?: string }).diag;
        const extra = diag ? { diagnostics: diag } : {};
        ack(ctx, { path: src, tables: result.tables, server_version: result.server_version, fulltext: result.fulltext, ...extra }, `restored ${src} to PG`);
        return 0;
      } finally {
        replay.close();
      }
    }
    case "reset": {
      db.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        if (fs.existsSync(file + suffix)) fs.unlinkSync(file + suffix);
      }
      ok(ctx, `removed ${file}`);
      return 0;
    }
    case "sql": {
      const sql = rest.join(" ");
      // 0.104.0 (batch nine P2): a bare `db sql` used to exit 0 silently,
      // which reads as "nothing matched" instead of "you forgot the statement".
      // The usage line also carries the id-vs-key refs that cost reviewers a
      // round trip: edge columns are integer ids, node text lives in nodes.key.
      if (!sql) {
        bad(
          ctx,
          'usage: db sql "<query>"   (refs are integer ids: edges.parent_id/child_id → nodes.id — join and alias nodes.key, e.g. SELECT n.key AS node_key FROM edges e JOIN nodes n ON n.id=e.parent_id)'
        );
        return 2;
      }
      // better-sqlite3 (single driver, #51) rejects .all() on statements that
      // return no data; the wasm driver used to return []. Keep the ad-hoc
      // power tool usable for INSERT/UPDATE/DELETE too.
      let rows: any[];
      try {
        rows = db.all(sql);
      } catch (e: any) {
        if (!/does not return data/i.test(String(e?.message || e))) throw e;
        const r = db.run(sql);
        rows = [{ changes: r.changes }];
      }
      table(ctx, rows);
      return 0;
    }
    case "dups": {
      // Rows sharing identical base content (incl. pre-v3 duplicates kept
      // alive by salted hashes during migration).
      const checks: Array<[string, string]> = [
        ["claims", "project_id || '|' || text"],
        ["queries", "project_id || '|' || text"],
        ["evidence", "source_id || '|' || quote"],
        ["kb_notes", "title || '|' || body"],
        ["jobs", "title"],
      ];
      const found: any[] = [];
      for (const [t, grp] of checks) {
        const rows = db.all(
          `SELECT ${grp} AS g, COUNT(*) AS c FROM ${t} GROUP BY g HAVING c>1 ORDER BY c DESC LIMIT 20`
        );
        for (const r of rows) found.push({ table: t, count: r.c, content: String(r.g).replace(/\s+/g, " ").slice(0, 70) });
      }
      if (ctx.json) {
        emitJson(ctx, found, 2);
        return 0;
      }
      if (!found.length) {
        ok(ctx, "no duplicate content rows");
        return 0;
      }
      head(ctx, `Duplicate content (${found.length})`);
      table(ctx, found, ["table", "count", "content"], ["table", "count", "content"]);
      return 1;
    }
    case "sync": {
      if (rest[0] !== "pg") {
        bad(ctx, 'usage: db sync pg <url> [--tables a,b]   (url or env YGL_PG_URL)');
        return 2;
      }
      const url = rest[1] || process.env.YGL_PG_URL || "";
      if (!url) {
        bad(ctx, "missing postgres url — pass it or set YGL_PG_URL (keeps credentials out of shell history)");
        return 2;
      }
      const only = args.flags.tables ? String(args.flags.tables).split(",").map((s: string) => s.trim()).filter(Boolean) : undefined;
      return syncToPg(db, url, only)
        .then((r): number => {
          if (ctx.json) {
            emitJson(ctx, r, 2);
            return 0;
          }
          ok(ctx, `mirrored ${r.tables.length} table(s) to PostgreSQL (${r.fulltext})`);
          out(ctx, paint(C.dim, `  ${r.server_version.split(" (")[0]}`, ctx.color));
          out(ctx, paint(C.dim, `  ${r.tables.map((t) => `${t.table}:${t.rows}`).join("  ")}`, ctx.color));
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, `sync failed: ${e?.message || e}`);
          return 1;
        });
    }
    case "bind-pg": {
      // #176: Explicit read-only-safe PG binding entry — establishes/verifies meta.backend_binding + pg-binding.json with zero business writes.
      if (!pgMode) {
        bad(ctx, "db bind-pg requires PG mode: set YGL_DB_URL to the migrated PG target (no SQLite fallback)");
        return 2;
      }
      if (rest.length) {
        bad(ctx, "usage: db bind-pg [--read-only]   (target from YGL_DB_URL; no positional arguments)");
        return 2;
      }
      if (args.flags["read-only"] !== undefined && args.flags["read-only"] !== true) {
        bad(ctx, "db bind-pg --read-only is a boolean flag and takes no value");
        return 2;
      }
      const url = String(env.pgUrl || process.env.YGL_DB_URL || "");
      const version = String((env as any).version || "0.0.0");
      let pg: any;
      try { pg = require("pg"); } catch { bad(ctx, "pg driver not installed — run: pnpm add pg (optional dependency)"); return 1; }
      return (async (): Promise<number> => {
        const client = new pg.Client({ connectionString: url });
        try {
          await client.connect();
          const r = await ensurePgBinding(client, home, url, version, SCHEMA_VERSION, {
            sqliteFile: dbPath(home),
            readOnly: true,
          });
          if (ctx.json) emitJson(ctx, r);
          else if (r.created) ok(ctx, `PG backend binding created (${r.url_hash.slice(0, 19)}…) · ${r.binding_file}`);
          else ok(ctx, `PG backend binding verified (${r.url_hash.slice(0, 19)}…) · ${r.binding_file}`);
          return 0;
        } catch (e: any) {
          bad(ctx, e instanceof PgCapabilityError ? `bind-pg refused: ${e.message}` : `bind-pg failed: ${pgFailure()}`);
          return 1;
        } finally {
          await client.end().catch(() => undefined);
        }
      })();
    }
    case "upgrade": {
      // #176 W5b: the PG upgrade track. SQLite workspaces upgrade themselves on open.
      if (!pgMode) {
        bad(ctx, "db upgrade applies the PG upgrade track: set YGL_DB_URL to the migrated PG target (SQLite workspaces upgrade automatically on open)");
        return 2;
      }
      if (rest.length) {
        bad(ctx, "usage: db upgrade   (target from YGL_DB_URL; no arguments)");
        return 2;
      }
      const url = String(process.env.YGL_DB_URL || "");
      let pg: any;
      try { pg = require("pg"); } catch { bad(ctx, "pg driver not installed — run: pnpm add pg (optional dependency)"); return 1; }
      return (async (): Promise<number> => {
        const client = new pg.Client({ connectionString: url });
        try {
          await client.connect();
          // A bound database must belong to this target: refuse to upgrade someone else's binding.
          const meta = await client.query("SELECT 1 AS hit FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='meta'");
          if (meta.rows.length) {
            const b = await client.query("SELECT value FROM meta WHERE key=$1", ["backend_binding"]);
            const binding = JSON.parse(b.rows[0]?.value || "null");
            if (binding && (binding.mode !== "pg" || binding.url_hash !== pgTargetHash(url))) throw new PgUpgradeError("PG database backend_binding belongs to a different target; no changes made");
          }
          const r = await upgradePgSchema(client, SCHEMA_VERSION);
          if (ctx.json) emitJson(ctx, r);
          else if (r.duplicate) ok(ctx, `PG schema already at v${r.to}; nothing to do`);
          else ok(ctx, `PG schema v${r.from} → v${r.to}: ${r.steps.length} step(s), ${r.indexes_created.length} index(es) created${r.indexes_created.length ? " (" + r.indexes_created.join(", ") + ")" : ""}`);
          return 0;
        } catch (e: any) {
          bad(ctx, e instanceof PgUpgradeError ? `upgrade refused: ${e.message}` : `upgrade failed: ${pgFailure()}`);
          return 1;
        } finally {
          await client.end().catch(() => undefined);
        }
      })();
    }
    case "unarchive": {
      if (rest.length) { bad(ctx, "usage: db unarchive"); return 2; }
      const archive = new DB(file, { lock: true, managed: false, reopenArchive: true });
      try {
        const result = unarchiveSqlite(archive);
        ack(ctx, result, result.archive_removed ? "SQLite archive reopened; this copy is writable again" : "SQLite source is not archived; nothing to remove");
        return 0;
      } catch (error) {
        bad(ctx, error instanceof PgCapabilityError ? error.message : "SQLite unarchive failed; no changes made");
        return 1;
      } finally { archive.close(); }
    }
    case "migrate": {
      if (rest[0] !== "pg") {
        bad(ctx, "usage: db migrate pg <url> [--fresh]   (url or env YGL_PG_URL)");
        return 2;
      }
      const url = rest[1] || process.env.YGL_PG_URL || "";
      if (!url) {
        bad(ctx, "missing postgres url — pass it or set YGL_PG_URL");
        return 2;
      }
      const fresh = args.flags.fresh === true || args.flags.fresh === "true";
      return migrateAndArchiveSqlite(db, url, fresh)
        .then((r): number => {
          if (ctx.json) {
            emitJson(ctx, r, 2);
            return 0;
          }
          ok(ctx, `migrated ${r.tables.length} table(s) into PostgreSQL and archived the SQLite source read-only`);
          out(ctx, paint(C.dim, `  ${r.server_version.split(" (")[0]} · FK ${r.constraints.fk} · UNIQUE ${r.constraints.unique} · ${r.fulltext}`, ctx.color));
          out(ctx, paint(C.dim, `  ${r.tables.map((t) => `${t.table}:${t.rows}`).join("  ")}`, ctx.color));
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, `migrate failed: ${e?.message || e}`);
          return 1;
        });
    }
    case "":
      out(ctx, paint(C.dim, DB_USAGE, ctx.color));
      return 0;
    default:
      // Contract ④: usage text only outside --json
      bad(ctx, `unknown db action: ${action}`);
      if (!ctx.json) out(ctx, paint(C.dim, DB_USAGE, ctx.color));
      return 2;
  }
}

const DB_USAGE =
  "  db: init | unarchive | stats | path | unlock | snapshot | export <file.sql> [--lean] | import <file.sql> (PG) | export-markdown | obsidian [dir] | time-travel <date> | timeline | workspace list | sync pg <url> | migrate pg <url> [--fresh] | bind-pg [--read-only] (PG: YGL_DB_URL) | upgrade (PG: YGL_DB_URL) | dups | reset | sql \"<sql>\"";


/**
 * #176 W2-S1: PG-direct `db export`. The PG face of this repo is a one-way
 * mirror of the SQLite library, so an export from PG is honest only if the
 * artifact replays into sqlite3 exactly like a SQLite-side dump. This
 * materializes the mirror into an in-memory SQLite carrying the authoritative
 * schema (the b8/T4a materialize precedent), then rebuilds the dump with the
 * same builder the SQLite path uses — one dump shape, one replay contract.
 */
export interface PgDumpGap { table: string; reason: string }

/**
 * #176 W2-S1: materialize the PG mirror into the in-memory SQLite that carries
 * the authoritative schema. Exported so the mirror-gap path is testable without
 * a live PG (a fake `q` that throws for one table must still produce a dump with
 * that table recorded as absent and every other table written).
 */
export async function materializePgMirror(
  q: { all: (sql: string, params?: unknown[]) => Promise<any[]> },
  mem: any,
  dataTables: string[],
  skip: Set<string>,
  strict = false,
): Promise<{ counts: string[]; absent: string[]; gaps: PgDumpGap[] }> {
  const counts: string[] = [];
  const absent: string[] = [];
  const gaps: PgDumpGap[] = [];
  for (const t of dataTables) {
    if (skip.has(t)) { counts.push(`${t}:skipped`); continue; }
    const cols = (mem.all(`PRAGMA table_info(${t})`) as any[]).map((c) => String(c.name));
    let rows: any[];
    try {
      rows = await q.all(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM ${t}`);
    } catch (e: any) {
      if (strict) throw new PgCapabilityError(`PG snapshot could not read required table ${t}`);
      // The mirror may not carry every table/column a schema version has —
      // say so per table instead of failing the whole dump.
      gaps.push({ table: t, reason: String(e?.message || e).slice(0, 120) });
      absent.push(t);
      counts.push(`${t}:absent`);
      continue;
    }
    if (!rows.length) { counts.push(`${t}:0`); continue; }
    const st = mem.db.prepare(`INSERT OR REPLACE INTO ${t}(${cols.map((c) => `"${c}"`).join(",")}) VALUES(${cols.map(() => "?").join(",")})`);
    for (const r of rows) st.run(cols.map((c) => (r[c] === undefined ? null : r[c])));
    counts.push(`${t}:${rows.length}`);
  }
  return { counts, absent, gaps };
}

async function exportPgDump(env: any, ctx: any, dest: string, lean: boolean, skip: Set<string>): Promise<number> {
  const { PgAsyncDb } = await import("../../../core/database/src/asyncdb");
  const { DB } = await import("../../../core/database/src/db");
  const pgTarget = String(process.env.YGL_DB_URL || "");
  const pg = new PgAsyncDb(pgTarget);
  const mem = new DB(":memory:"); // authoritative schema via the same migrate path as db init
  try {
    mem.run("PRAGMA foreign_keys=OFF");
    const dataTables = [
      "meta", "config", "skills", "skill_refs", "projects", "queries", "sources", "query_sources", "evidence",
      "claims", "claim_evidence", "artifacts", "kb_notes", "kb_links",
      "trees", "nodes", "node_edges", "node_closure", "node_conditions", "node_state", "node_index",
      "relations", "jobs", "runs", "events", "schema_migrations", "patrol_checks", "patrol_findings", "command_receipts",
      "verifier_packs", "verifier_instances", "verifier_runs", "verifier_leases", "verifier_op_receipts",
    ];
    const result = await pg.readSnapshot((q) => materializePgMirror(q, mem, dataTables, skip));
    for (const g of result.gaps) warn(ctx, `export: PG mirror gap — ${g.table}: ${g.reason}`);
    const lines = buildDumpLines(mem, lean, [
      "-- ygl-trees full dump (materialized from the PG mirror)",
      "-- source: " + redactPgUrl(pgTarget),
      "-- replay: sqlite3 new.db < dump.sql   (foreign_keys toggled below)",
      "PRAGMA foreign_keys=OFF;",
    ]);
    const { writeFileAtomic } = require("@deepseek-ai/dsh-atomic-write");
    return writeFileAtomic(dest, lines.join("\n") + "\n", {} as any).then((): number => {
      ack(ctx, {
        path: dest,
        bytes: fs.statSync(dest).size,
        tables: dataTables.length - skip.size,
        source: "pg-mirror",
        absent: result.absent,
        gaps: result.gaps,
      }, `dumped to ${dest}`);
      if (!ctx.json) out(ctx, paint(C.dim, `  ${result.counts.join("  ")}`, ctx.color));
      return 0;
    });
  } finally {
    try { mem.close(); } catch { /* the dump is already written; mem is scratch */ }
    try { await pg.close(); } catch { /* a failed PG close must not mask the dump */ }
  }
}

/** Capture a PG workspace into a standalone SQLite file for the verifier. */
export async function populatePgSnapshot(env: Env, file: string, mem: DB): Promise<void> {
  const { home } = env;
  const url = env.pgUrl!;
  const local = checkPgWorkspace(home, url, file);
  const pg = new PgAsyncDb(url);
  try {
    await pg.readSnapshot(async q => {
      const db = { query: q.all };
      const schema = await currentPgSchema(db);
      requirePgSchemaBinding(local, schema);
      // Resolve all unqualified table references inside this same transaction.
      await q.get("SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(?) || ', pg_temp', true)", [schema]);
      await requirePgSchemaVersion(db, SCHEMA_VERSION);
      const tables = mem.all("PRAGMA table_list").filter(r => r.schema === "main" && r.type === "table" && !r.name.startsWith("sqlite_")).map(r => String(r.name)).sort();
      const columns = Object.fromEntries(tables.map(t => [t, mem.all(`PRAGMA table_info(${t})`).map(c => String(c.name))]));
      await requirePgColumns(db, columns);
      if (local || await q.get("SELECT 1 FROM meta WHERE key='backend_binding'")) {
        const bound = await verifyPgBinding(db, url);
        // Schema-bound workspaces require the same identity on both sides. Older
        // bind-pg workspaces record only the target hash and remain readable.
        if (local?.schema !== undefined && bound.schema !== schema) {
          throw new PgCapabilityError("PG database binding has no matching schema identity. No changes made.");
        }
      }
      mem.exec("PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM schema_migrations");
      await materializePgMirror(q, mem, tables, new Set(), true);
      // The PG ngram inputs are already normalized by the same write paths as SQLite FTS.
      const fts = [
        ["skills", "skills_fts", "id,name,description,tags,ngram"],
        ["sources", "sources_fts", "id,title,abstract,content,ngram"],
        ["evidence", "evidence_fts", "id,quote,ngram"],
        ["kb_notes", "kb_fts", "id,title,tags,ngram"],
        ["nodes", "nodes_fts", "id,key,name,tags,ngram"],
      ];
      for (const [table, shadow, fields] of fts) {
        const cols = fields.split(",");
        const insert = mem.db.prepare(`INSERT INTO ${shadow}(${fields}) VALUES(${cols.map(() => "?").join(",")})`);
        for (const row of await q.all(`SELECT ${fields} FROM ${table}`)) insert.run(cols.map(c => row[c]));
      }
      for (const { key } of mem.all("SELECT key FROM config")) if (isSecretKey(key)) mem.run("DELETE FROM config WHERE key=?", [key]);
      redactSecretEvents(mem);
      mem.exec("DELETE FROM meta WHERE key='backend_binding' OR key GLOB 'current_project@*' OR key GLOB 'current_tree@*'");
      if (mem.all("PRAGMA foreign_key_check").length) throw new PgCapabilityError("PG snapshot contains invalid references");
      mem.exec("COMMIT");
    });
  } finally {
    await pg.closeStrict();
  }
}

async function snapshotPgWorkspace(env: Env, file: string, rest: string[], outFlag: unknown): Promise<number> {
  const { ctx, home } = env;
  if (rest.length || (outFlag !== undefined && (typeof outFlag !== "string" || !outFlag.trim()))) {
    bad(ctx, "usage: db snapshot [--out <file>]");
    return 2;
  }
  const dest = typeof outFlag === "string" ? outFlag : undefined;
  if (dest && (/session-[0-9a-f]{8,}|(?:password|passwd|secret|token)\s*[:=]|postgres(?:ql)?:\/\//i.test(dest))) {
    bad(ctx, "snapshot payload tripped the desensitization guard");
    return 2;
  }
  if (dest && /^(pg-binding\.json|ygl-trees\.db(?:-wal|-shm|-journal)?)$/i.test(path.basename(dest))) {
    bad(ctx, "snapshot output conflicts with a workspace control file; choose a separate filename");
    return 2;
  }

  const staged: string[] = [];
  const discard = () => {
    for (const candidate of staged) fs.rmSync(candidate, { force: true });
  };
  try {
    const mem = new DB(":memory:", { managed: true });
    let bytes: Buffer;
    try {
      await populatePgSnapshot(env, file, mem);

      const dir = path.join(home, "verify", "snapshots");
      fs.mkdirSync(dir, { recursive: true });
      const candidate = path.join(dir, `.ygl-snapshot-${randomUUID()}.tmp`);
      fs.closeSync(fs.openSync(candidate, "wx", 0o600));
      staged.push(candidate);
      mem.run("VACUUM INTO ?", [candidate]);
      bytes = fs.readFileSync(candidate);
    } finally {
      mem.closeStrict();
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    const canonical = path.join(home, "verify", "snapshots", hash + ".sqlite");
    const outPath = dest ?? canonical;
    const payload = {
      path: outPath, sha256: "sha256:" + hash, bytes: bytes.length,
      source: { kind: "pg-workspace", db_basename: path.basename(file), captured_at: new Date().toISOString() },
    };
    if (/session-[0-9a-f]{8,}|(?:password|passwd|secret|token)\s*[:=]/i.test(JSON.stringify(payload))) {
      bad(ctx, "snapshot payload tripped the desensitization guard");
      discard();
      return 2;
    }
    let explicit: string | undefined;
    if (dest && path.resolve(dest) !== path.resolve(canonical)) {
      explicit = path.join(path.dirname(path.resolve(dest)), `.ygl-snapshot-${randomUUID()}.tmp`);
      const fd = fs.openSync(explicit, "wx", 0o600);
      staged.push(explicit);
      try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
    }
    const publish = () => {
      try { fs.linkSync(staged[0], canonical); }
      catch (e: any) {
        if (e.code !== "EEXIST" || !fs.lstatSync(canonical).isFile() || !fs.readFileSync(canonical).equals(bytes)) throw e;
      }
      if (explicit) fs.renameSync(explicit, outPath);
      discard();
      if (!ctx.json) ack(ctx, payload, `snapshot ${payload.sha256.slice(0, 19)}… (${(bytes.length / 1024).toFixed(1)} KB) at ${outPath}`);
    };
    if (env.stagePublication) env.stagePublication({ publish, discard });
    else publish();
    if (ctx.json) emitJson(ctx, payload, 2);
    return 0;
  } catch (e) {
    try { discard(); } catch { console.error("could not remove staged db snapshot"); }
    bad(ctx, e instanceof PgCapabilityError ? e.message : "PG snapshot failed; check the selected workspace and output path");
    return 1;
  }
}

// Only the data statements emitted by db export can reach SQLite's parser.
// The surrounding schema comes from this executable, including on PG restores.
const DUMP_INSERT = /^INSERT OR REPLACE INTO (\w+)\((\w+(?:,\w+)*)\) VALUES\((.*)\)$/s;
const DUMP_VALUE = /NULL|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|'(?:[^']*'')*[^']*'/y;

function dumpValues(text: string): Array<string | null> {
  const values: Array<string | null> = [];
  let offset = 0;
  for (;;) {
    DUMP_VALUE.lastIndex = offset;
    const match = DUMP_VALUE.exec(text);
    if (!match) throw new Error("expected a dump literal");
    const value = match[0];
    values.push(value === "NULL" ? null : value.startsWith("'") ? value.slice(1, -1).replace(/''/g, "'") : value);
    if (DUMP_VALUE.lastIndex === text.length) return values;
    if (text[DUMP_VALUE.lastIndex] !== ",") throw new Error("expected a dump separator");
    offset = DUMP_VALUE.lastIndex + 1;
  }
}

export function replayDumpInto(sql: string, db: DB): void {
  const body = /^-- ygl-trees full dump[^\r\n]*\r?\n(?:-- [^\r\n]*\r?\n)*PRAGMA foreign_keys=OFF;/.exec(sql);
  if (!body || sql.includes("\0")) throw new Error("invalid dump header");
  const schema = new Map<string, { name: string; type: string }>();
  const shadows = new Set(db.all("PRAGMA table_list").filter(r => r.type === "shadow").map(r => r.name));
  for (const r of db.all("SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")) {
    if (!shadows.has(r.name)) schema.set(r.sql, { name: r.name, type: r.type });
  }
  const expectedTables = new Set([...schema.values()].filter(r => r.type === "table").map(r => r.name));
  const declaredTables = new Set<string>();
  // Separate statements on unquoted semicolons. Doubled quotes escape literal quotes.
  const token = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[^'";]+|;/gy;
  let start = body[0].length;
  let ended = false;
  token.lastIndex = start;
  db.run("PRAGMA foreign_keys=OFF");
  for (let match = token.exec(sql); match; match = token.exec(sql)) {
    if (match[0] !== ";") continue;
    const statement = sql.slice(start, match.index).trim();
    start = token.lastIndex;
    if (statement === "PRAGMA foreign_keys=ON") {
      ended = true;
      break;
    }
    const entry = schema.get(statement.replace(/\r\n/g, "\n"));
    if (entry) {
      if (entry.type === "table") declaredTables.add(entry.name);
      continue;
    }
    const row = DUMP_INSERT.exec(statement);
    if (!row || !declaredTables.has(row[1])) throw new Error("unsupported dump statement");
    if (row[1] === "workspace_identity") throw new Error("dump cannot carry workspace identity rows");
    const columns = row[2].split(",");
    const values = dumpValues(row[3]);
    if (columns.length !== values.length) throw new Error("invalid dump row width");
    db.run(`INSERT OR REPLACE INTO "${row[1]}" (${columns.map(c => `"${c}"`).join(",")}) VALUES (${values.map(() => "?").join(",")})`, values);
  }
  // v19 and earlier dumps predate workspace_identity. All other required tables keep the existing check.
  expectedTables.delete("workspace_identity");
  declaredTables.delete("workspace_identity");
  if (!ended || sql.slice(start).trim() || declaredTables.size !== expectedTables.size) {
    throw new Error("incomplete dump");
  }
  if (db.all("PRAGMA foreign_key_check").length) throw new Error("invalid dump references");
  db.run("PRAGMA foreign_keys=ON");
  // A restore creates its own target binding and verifier registry identity.
  db.run("DELETE FROM meta WHERE key IN ('backend_binding', 'verifier.registry_id', 'verifier.registry_incarnation')");
}


/** Shared dump builder: DDL from sqlite_master (FTS5 shadow rules apply),
 *  then the data tables in FK order, then the FTS data backfill. Reads the
 *  database it is given — SQLite path passes the open workspace, PG path the
 *  materialized in-memory copy. */
function buildDumpLines(db: any, lean: boolean, header: string[]): string[] {
  const skip = lean ? new Set(["node_closure", "node_index"]) : new Set<string>();
  const dataTables = [
    "meta", "config", "skills", "skill_refs", "projects", "queries", "sources", "query_sources", "evidence",
    "claims", "claim_evidence", "artifacts", "kb_notes", "kb_links",
    "trees", "nodes", "node_edges", "node_closure", "node_conditions", "node_state", "node_index",
    "relations", "jobs", "runs", "events", "schema_migrations", "patrol_checks", "patrol_findings", "command_receipts",
    "verifier_packs", "verifier_instances", "verifier_runs", "verifier_leases", "verifier_op_receipts",
  ];
  const lines = [...header];
  const FTS_TABLES = ["skills_fts", "sources_fts", "evidence_fts", "kb_fts", "nodes_fts"];
  const isShadow = (n: string) => FTS_TABLES.some((f) => n !== f && n.startsWith(f + "_"));
  const ftsDdl: string[] = [];
  for (const r of db.all("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")) {
    if (isShadow(r.name)) continue;
    if ((FTS_TABLES as string[]).includes(r.name)) { ftsDdl.push(r.sql + ";"); continue; }
    lines.push(r.sql + ";");
  }
  const counts: string[] = [];
  for (const t of dataTables) {
    if (skip.has(t)) { counts.push(`${t}:skipped`); continue; }
    const rows = exportableRows(db, t, false, { safeIntegers: true });
    for (const r of rows) {
      const cols = Object.keys(r);
      const vals = cols.map((c) => sqlLit(r[c])).join(",");
      lines.push(`INSERT OR REPLACE INTO ${t}(${cols.join(",")}) VALUES(${vals});`);
    }
    counts.push(`${t}:${rows.length}`);
  }
  lines.push(...ftsDdl);
  for (const t of FTS_TABLES) {
    const rows = db.all(`SELECT * FROM ${t}`, [], { safeIntegers: true });
    for (const r of rows) {
      const cols = Object.keys(r);
      const vals = cols.map((c) => sqlLit(r[c])).join(",");
      lines.push(`INSERT OR REPLACE INTO ${t}(${cols.join(",")}) VALUES(${vals});`);
    }
    counts.push(`${t}:${rows.length}`);
  }
  lines.push("PRAGMA foreign_keys=ON;");
  return lines;
}

function sqlLit(v: any): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}
