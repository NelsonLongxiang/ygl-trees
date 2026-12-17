import { sqliteOrm, workspaceOrm } from "../../../core/database/src/orm-access";
import { pgFailure, PgCapabilityError } from "../../../core/database/src/pg-workspace";
/** skill group — the L1/L2/L3 registry agents query before acting.
 *  Writes run on the TypeORM write service (src/writes.ts). */
import * as fs from "node:fs";
import * as path from "node:path";
import { Env } from "../../../core/database/src/types";
import { emitJson, ok, bad, out, head, table, show, paint, C, ack } from "../../../core/text/src/fmt";
import { parseFrontmatter } from "../../../core/text/src/text";
import { rejectBare } from "../../../core/text/src/flagcheck";

import { skillDel as writes_skillDel, skillEnabled as writes_skillEnabled, skillRefAdd as writes_skillRefAdd, skillUpsert as writes_skillUpsert, validateScope as writes_validateScope } from "../../../research/pipeline/src/writes";

const KNOWN_LINK_AGENTS = new Set(["pi", "claude", "cursor", "windsurf"]);

/** #176 W1: I/O-free preflight for skill PG commands so usage errors return rc2 before touching PG. */
export function skillPgPreflight(action: string, rest: string[], flags: Record<string, any> = {}): string | null {
  switch (action) {
    case "import":
      return rest[0] ? null : "missing file";
    case "add":
      return flags.f || flags.name ? null : "missing --name";
    case "rm":
      return rest[0] ? null : "usage: skill rm <name>";
    case "enable":
    case "disable":
      return rest[0] ? null : `usage: skill ${action} <name>`;
    case "show":
      return rest[0] ? null : "missing skill name";
    case "match":
      return rest.join(" ") ? null : "missing query";
    case "refs":
      if (rest[0] === "add") return rest[1] && rest[2] ? null : "usage: skill refs add <skill> <path> [--body|-f]";
      if (rest[0] === "show") return rest[1] && rest[2] ? null : "usage: skill refs show <skill> <path>";
      return rest[0] ? null : "usage: skill refs <name> | skill refs add <skill> <path> | skill refs show <skill> <path>";
    case "link": {
      const aiName = String(flags.ai || "").toLowerCase();
      if (!flags.to && aiName && aiName !== "custom" && !KNOWN_LINK_AGENTS.has(aiName)) {
        return `unknown AI agent: ${aiName}`;
      }
      return null;
    }
    default:
      return null;
  }
}

export async function run(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const { ctx, store } = env;
  const name = rest[0];

  const need = (v: string, what: string) => {
    if (!v) {
      bad(ctx, `missing ${what}`);
      return false;
    }
    return true;
  };

  switch (action) {
    case "import": {
      if (!need(name, "file")) return 2;
      let raw: string;
      try { raw = fs.readFileSync(name, "utf8"); }
      catch (e: any) { bad(ctx, e?.message || String(e)); return 1; }
      const { meta, body } = parseFrontmatter(raw);
      const spec = {
        name: meta.name || path.basename(name, ".md"),
        description: meta.description || "",
        body,
        tags: (meta.tags || "").toString(),
        version: meta.version || "0.1.0",
        origin: name,
      };
      return workspaceOrm(env)
        .then((ds) => writes_skillUpsert(ds, spec))
        .then((row): number => {
          if (ctx.json) emitJson(ctx, row, 2);
          else {
            ok(ctx, `imported skill: ${row.name} (${row.version})`);
            out(ctx, paint(C.dim, `  L1: ${String(row.description).slice(0, 120)}`, ctx.color));
          }
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, env.pgUrl ? (e instanceof PgCapabilityError || e?.rc === 2 ? e.message : pgFailure()) : e?.message || String(e));
          return typeof e?.rc === "number" ? e.rc : 1;
        });
    }
    case "init": {
      // v2: create a new skill from template — guides the author
      const name = String(args.flags.name || rest[0] || "");
      if (!name) {
        bad(ctx, "usage: skill init <name> [--description ...] [--body ...]");
        bad(ctx, "  creates a skill with frontmatter template; edit body with skill show + update");
        return 2;
      }
      const desc = String(args.flags.description || "");
      const body = String(args.flags.body || `# ${name}

## When to use
(describe when this skill should activate)

## What to do
(step-by-step instructions)

## Examples
(concrete command examples)
`);
      const tags = String(args.flags.tags || "");
      return sqliteOrm(env)
        .then((ds) => writes_skillUpsert(ds, { name, description: desc, body, tags, version: "0.1.0" }))
        .then((r: any) => {
          ok(ctx, `skill created: ${name} v0.1.0`);
          out(ctx, paint(C.dim, `  edit: ygl-trees skill show ${name}`, ctx.color));
          out(ctx, paint(C.dim, `  add refs: ygl-trees skill refs add ${name} <path> --body "..."`, ctx.color));
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, String(e?.message || e));
          return 1;
        });
    }
    case "refs":
    case "references": {
      const sub = rest[0];
      const pgErr = (e: any): number => {
        bad(ctx, env.pgUrl ? (e instanceof PgCapabilityError || e?.rc === 2 ? e.message : pgFailure()) : e?.message || String(e));
        return typeof e?.rc === "number" ? e.rc : 1;
      };
      if (sub === "add") {
        const skillName = rest[1], p = rest[2];
        if (!skillName || !p) { bad(ctx, "usage: skill refs add <skill> <path> [--body|-f]"); return 2; }
        let content = "";
        if (args.flags.body) content = String(args.flags.body);
        else if (args.flags.f) {
          try { content = fs.readFileSync(String(args.flags.f), "utf8"); }
          catch (e: any) { bad(ctx, e?.message || String(e)); return 1; }
        }
        return workspaceOrm(env)
          .then((ds) => writes_skillRefAdd(ds, skillName, p, content))
          .then((): number => { ack(ctx, { skill: skillName, path: p }, `ref saved: ${skillName}/${p}`); return 0; })
          .catch(pgErr);
      }
      if (sub === "show") {
        if (!rest[1] || !rest[2]) { bad(ctx, "usage: skill refs show <skill> <path>"); return 2; }
        const renderShow = (r: any): number => {
          if (ctx.json) { emitJson(ctx, { skill: rest[1], path: rest[2], content: r?.content ?? null }, 2); return 0; }
          out(ctx, r ? r.content : paint(C.red, "  ref not found", ctx.color));
          return 0;
        };
        if (env.pgUrl) {
          return env.asyncStore.skillGet(rest[1]).then(async (skill) => {
            if (!skill) { bad(ctx, `skill not found: ${rest[1]}`); return 1; }
            return renderShow(await env.asyncStore.queryOne("SELECT content FROM skill_refs WHERE skill_id=? AND path=?", [(skill as any).id, rest[2]]));
          }).catch(pgErr);
        }
        const skill = store.skillGet(rest[1]);
        if (!skill) { bad(ctx, `skill not found: ${rest[1]}`); return 1; }
        return renderShow(store.db.get("SELECT content FROM skill_refs WHERE skill_id=? AND path=?", [(skill as any).id, rest[2]]));
      }
      // bare `skill refs <name>`: list references (L3 progressive disclosure)
      const skillName = rest[0];
      if (!skillName) { bad(ctx, "usage: skill refs <name> | skill refs add <skill> <path> | skill refs show <skill> <path>"); return 2; }
      const renderList = (refs: any[]): number => {
        if (ctx.json) { emitJson(ctx, refs, 2); return 0; }
        head(ctx, `Skill: ${skillName}`);
        if (!refs.length) {
          out(ctx, paint(C.dim, "  (no references — add with: skill refs add <name> <path> --body ...)", ctx.color));
          return 0;
        }
        for (const r of refs) {
          out(ctx, `  ${r.path}`);
          if (r.body) out(ctx, paint(C.dim, `    ${String(r.body).slice(0, 80)}`, ctx.color));
        }
        return 0;
      };
      if (env.pgUrl) {
        return env.asyncStore.skillGet(skillName).then(async (sk) => {
          if (!sk) { bad(ctx, `skill not found: ${skillName}`); return 1; }
          return renderList(await env.asyncStore.query("SELECT id,skill_id,path,content FROM skill_refs WHERE skill_id=? ORDER BY path", [(sk as any).id]));
        }).catch(pgErr);
      }
      const sk = store.skillGet(skillName);
      if (!sk) { bad(ctx, `skill not found: ${skillName}`); return 1; }
      return renderList(env.db.all("SELECT * FROM skill_refs WHERE skill_id=? ORDER BY path", [(sk as any).id]) as any[]);
    }
    case "add": {
      const n = args.flags.name ? String(args.flags.name) : "";
      const file = args.flags.f ? String(args.flags.f) : "";
      if (file) return run(env, "import", [file], args);
      if (!need(n, "--name")) return 2;
      let body = "";
      if (args.flags.body) body = String(args.flags.body);
      else if (args.flags["body-file"]) {
        try { body = fs.readFileSync(String(args.flags["body-file"]), "utf8"); }
        catch (e: any) { bad(ctx, e?.message || String(e)); return 1; }
      }
      const spec = {
        name: n,
        description: String(args.flags.description || ""),
        body,
        tags: String(args.flags.tags || ""),
        version: String(args.flags.version || "0.1.0"),
      };
      return workspaceOrm(env)
        .then((ds) => writes_skillUpsert(ds, spec))
        .then((row): number => {
          ack(ctx, row, `skill saved: ${row.name}`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, env.pgUrl ? (e instanceof PgCapabilityError || e?.rc === 2 ? e.message : pgFailure()) : e?.message || String(e));
          return typeof e?.rc === "number" ? e.rc : 1;
        });
    }
    case "list":
      if (rejectBare(ctx, args.flags, ["scope"])) return 2;
      let scope: string | undefined;
      if (args.flags.scope !== undefined) {
        try { scope = writes_validateScope(args.flags.scope); } catch (e: any) { bad(ctx, e.message); return 2; }
      }
      // #176 W1-S1: PG 只读面——list 走 asyncStore（三张表已镜像），SQLite 路径逐字不变
      if (env.pgUrl) {
        return env.asyncStore.skillList(scope).then((rows) => {
          table(ctx, rows, ["name", "ver", "on", "hits", "tags", "updated"], [
            "name",
            "version",
            "enabled",
            "hits",
            "tags",
            "updated",
          ]);
          return 0;
        }).catch((e: any) => { bad(ctx, e instanceof PgCapabilityError ? e.message : pgFailure()); return 1; });
      }
      table(ctx, store.skillList(scope), ["name", "ver", "on", "hits", "tags", "updated"], [
        "name",
        "version",
        "enabled",
        "hits",
        "tags",
        "updated",
      ]);
      return 0;
    case "link": {
      // One-command symlink: skills/ → AI agent's skill directory.
      // Supported targets:
      //   (default)     ./.agents/skills/          (project-level, DSH/Claude)
      //   --global      ~/.agents/skills/          (user-level, DSH/Claude)
      //   --ai pi       ~/.pi/agent/skills/        (Pi agent)
      //   --ai claude   ~/.claude/skills/          (Claude Code)
      //   --ai cursor   ~/.cursor/skills/          (Cursor IDE)
      //   --ai custom --to <path>                  (any directory)
      const os = require("node:os");
      const globalFlag = args?.flags?.global === true;
      const aiName = String(args?.flags?.ai || "").toLowerCase();
      const customTo = String(args?.flags?.to || "");

      // AI agent skill directory registry
      const AI_SKILL_DIRS: Record<string, () => string> = {
        pi: () => path.join(os.homedir(), ".pi", "agent", "skills"),
        claude: () => path.join(os.homedir(), ".claude", "skills"),
        cursor: () => path.join(os.homedir(), ".cursor", "skills"),
        windsurf: () => path.join(os.homedir(), ".windsurf", "skills"),
      };

      let targetDir: string;
      if (customTo) {
        // --ai custom --to <path>
        targetDir = path.resolve(customTo);
      } else if (aiName && AI_SKILL_DIRS[aiName]) {
        // --ai <known-agent>
        targetDir = AI_SKILL_DIRS[aiName]();
      } else if (aiName && aiName !== "custom") {
        // --ai <unknown> → error with suggestions
        bad(ctx, `unknown AI agent: ${aiName}`);
        out(ctx, `  supported: ${Object.keys(AI_SKILL_DIRS).join(", ")} | custom (with --to <path>)`);
        return 2;
      } else {
        // default or --global
        targetDir = globalFlag
          ? path.join(os.homedir(), ".agents", "skills")
          : path.join(process.cwd(), ".agents", "skills");
      }

      // skills/: cwd checkout first, then the installed package (#148)
      const probe = (start: string): string | null => {
        for (let dir = start, i = 0; i < 6; i++, dir = path.dirname(dir)) {
          const candidate = path.join(dir, "skills");
          if (fs.existsSync(candidate)) {
            const entries = fs.readdirSync(candidate).filter((e: string) =>
              fs.existsSync(path.join(candidate, e, "SKILL.md"))
            );
            if (entries.length > 0) return candidate;
          }
        }
        return null;
      };
      const skillsDir = probe(process.cwd()) ?? probe(__dirname);
      if (!skillsDir) {
        bad(ctx, `no skills/ directory found (probed from ${process.cwd()} and the package)`);
        return 1;
      }

      // Create target directory
      fs.mkdirSync(targetDir, { recursive: true });

      // Link each skill
      const linked: string[] = [];
      const skipped: string[] = [];
      for (const entry of fs.readdirSync(skillsDir)) {
        if (!fs.existsSync(path.join(skillsDir, entry, "SKILL.md"))) continue;
        const linkPath = path.join(targetDir, entry);
        if (fs.existsSync(linkPath)) {
          skipped.push(entry);
          continue;
        }
        try {
          fs.symlinkSync(path.resolve(skillsDir, entry), linkPath, "junction");
          linked.push(entry);
        } catch (e: any) {
          skipped.push(`${entry} (error: ${String(e.message).slice(0, 40)})`);
        }
      }

      if (ctx.json) {
        emitJson(ctx, { target: targetDir, linked, skipped }, 2);
        return 0;
      }
      head(ctx, `skill link → ${targetDir}`);
      if (linked.length) {
        ok(ctx, `linked ${linked.length} skill(s):`);
        for (const l of linked) out(ctx, `  ${l}`);
      }
      if (skipped.length) {
        out(ctx, paint(C.yellow, `  skipped ${skipped.length} (already exist or error):`, ctx.color));
        for (const s of skipped) out(ctx, paint(C.dim, `  ${s}`, ctx.color));
      }
      if (!linked.length && !skipped.length) {
        out(ctx, paint(C.dim, "  (no skills found to link)", ctx.color));
      }
      return 0;
    }
    case "show": {
      if (!need(name || "", "skill name")) return 2;
      const renderSkill = (s: any, refs: any[]): number => {
        if (ctx.json) { emitJson(ctx, { ...s, refs }, 2); return 0; }
        head(ctx, `SKILL ${s.name}  v${s.version}`);
        show(ctx, { id: s.id, enabled: s.enabled, tags: s.tags || "-", origin: s.origin || "-", hits: s.hits, support_refs: JSON.stringify(s.support_refs || []) });
        out(ctx, paint(C.bold, "\n  [L1] description — what + when to trigger", ctx.color));
        out(ctx, wrap(s.description || "(empty)"));
        out(ctx, paint(C.bold, "\n  [L2] body — loaded when activated", ctx.color));
        out(ctx, wrap(s.body || "(empty)"));
        if (refs.length) {
          out(ctx, paint(C.bold, "\n  [L3] references — load on demand", ctx.color));
          table(ctx, refs, ["path", "size"], ["path", "size"]);
          out(ctx, paint(C.dim, `  hint: ygl-trees skill refs show ${s.name} <path>`, ctx.color));
        }
        return 0;
      };
      // #176 W1-S1: PG 只读面——get + refs 走 asyncStore（含 support_refs，与 SQLite 同形）
      if (env.pgUrl) {
        return env.asyncStore.skillGet(name).then(async (s) => {
          if (!s) { bad(ctx, `skill not found: ${name}`); return 1; }
          return renderSkill(s, await env.asyncStore.skillRefs(s.id));
        }).catch((e: any) => { bad(ctx, e instanceof PgCapabilityError ? e.message : pgFailure()); return 1; });
      }
      const s = store.skillGet(name);
      if (!s) { bad(ctx, `skill not found: ${name}`); return 1; }
      return renderSkill(s, store.skillRefs(s.id));
    }
    case "match": {
      const q = rest.join(" ");
      if (!need(q, "query")) return 2;
      // #321: skills promoted from a superseded / deprecated note are hidden unless --all
      // #176 W4: PG 走 asyncStore.skillMatch（skills.ngram_tsv tsvector），SQLite 走同步 FTS5 面；retired/--all 语义两侧一致。
      const hits = env.pgUrl
        ? await env.asyncStore.skillMatch(q, Number(args.flags.limit || 5), args.flags.all === true || args.flags.all === "true")
        : store.skillMatch(q, Number(args.flags.limit || 5), args.flags.all === true || args.flags.all === "true");
      if (ctx.json) {
        emitJson(ctx, hits, 2);
        return 0;
      }
      if (!hits.length) {
        out(ctx, paint(C.dim, "  no skill matched — consider writing one from the current project", ctx.color));
        return 0;
      }
      head(ctx, `Skills matching: ${q}`);
      for (const h of hits) {
        out(ctx, `  ${paint(C.bold, h.name, ctx.color)}  ${paint(C.dim, `score ${(h.score ?? 0).toFixed(2)}`, ctx.color)}`);
        if (h.superseded_by || h.deprecated) out(ctx, paint(C.yellow, h.superseded_by ? `  来源笔记已被 ${h.superseded_by} 取代` : `  来源笔记已作废${h.deprecated_reason ? `：${h.deprecated_reason}` : ""}`, ctx.color));
        out(ctx, wrap(h.description, 6));
      }
      return 0;
    }
    case "rm":
      if (!name) {
        bad(ctx, "usage: skill rm <name>");
        return 2;
      }
      return workspaceOrm(env)
        .then((ds) => writes_skillDel(ds, name))
        .then((): number => {
          ack(ctx, { removed: name }, `removed skill: ${name}`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, env.pgUrl ? (e instanceof PgCapabilityError || e?.rc === 2 ? e.message : pgFailure()) : e?.message || String(e));
          return typeof e?.rc === "number" ? e.rc : 1;
        });
    case "enable":
    case "disable": {
      if (!name) {
        bad(ctx, `usage: skill ${action} <name>`);
        return 2;
      }
      const on = action === "enable";
      return workspaceOrm(env)
        .then((ds) => writes_skillEnabled(ds, name, on))
        .then((hit): number => {
          if (!hit) {
            bad(ctx, `skill not found: ${name}`);
            return 1;
          }
          ack(ctx, { name, enabled: on }, `${on ? "enabled" : "disabled"} ${name}`);
          return 0;
        })
        .catch((e: any): number => {
          bad(ctx, env.pgUrl ? (e instanceof PgCapabilityError || e?.rc === 2 ? e.message : pgFailure()) : e?.message || String(e));
          return typeof e?.rc === "number" ? e.rc : 1;
        });
    }
    case "":
      out(
        ctx,
        paint(C.dim, "  skill: import|add|list|show|match|rm|enable|disable|refs", ctx.color)
      );
      return 0;
    default:
      bad(ctx, `unknown skill action: ${action}`);
      return 2;
  }
}

function wrap(text: string, indent = 4): string {
  const pad = " ".repeat(indent);
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => pad + l)
    .join("\n");
}
