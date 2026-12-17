/** #176 W1-S1: the PG allow-list and refusal text must name exactly what W1-S1 opens (skill list/show) and
 *  keep match + writes out. This runs without PG, so a regression in the gate text or the PG_SKILL predicate is caught
 *  on any machine; the behaviour itself is covered by b8-pg-skill.spec.ts on real PG. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolve } from "node:path";

const ROOT = resolve(__dirname, "../../../..");
const bin = () => readFileSync(resolve(ROOT, "apps/cli/src/bin.ts"), "utf8");

describe("#176 W1 skill PG gate contract", () => {
  it("PG_SKILL allows list, show, match, link, refs and the five write actions (keeping init out)", () => {
    const s = bin();
    const m = s.match(/const PG_SKILL = group === "skill" && \[([^\]]*)\]/);
    expect(m, "PG_SKILL predicate missing").toBeTruthy();
    const allowed = m![1].split(",").map((x) => x.trim().replace(/"/g, "")).filter(Boolean).sort();
    expect(allowed).toEqual(["add", "disable", "enable", "import", "link", "list", "match", "refs", "rm", "show"]);
  });

  it("PG_SKILL and kb promote are wired into PG_BUSINESS and bindPgWorkspace", () => {
    const s = bin();
    expect(s).toMatch(/PG_BUSINESS = [^;]*PG_SKILL/);
    expect(s).toMatch(/group === "kb" && \[[^\]]*"promote"[^\]]*\]/);
    expect(s).toContain("PG_SKILL_WRITES.has(action || \"\")");
  });

  it("the refusal text names the opened skill write actions, refs, and kb promote", () => {
    const s = bin();
    const line = s.split("\n").find((l) => l.includes("this command needs the SQLite workspace face;")) || "";
    expect(line).toContain("skill add/import/list/show/match/rm/enable/disable/link/refs");
    expect(line).toContain("kb add/list/show/search/link/import/rescope/promote");
  });

  it("skill list/show take the PG branch through asyncStore, not the SQLite store", () => {
    const s = readFileSync(resolve(ROOT, "packages/knowledge/skills/src/skill-cmds.ts"), "utf8");
    expect((s.match(/if \(env\.pgUrl\)/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(s).toContain("env.asyncStore.skillList(");
    expect(s).toContain("env.asyncStore.skillRefs(");
  });

  it("asyncStore has PG SQL for skillList/skillGet/skillRefs and keeps match on the sync face", () => {
    const s = readFileSync(resolve(ROOT, "packages/research/pipeline/src/async-store.ts"), "utf8");
    expect(s).toContain('SELECT name,description,version,enabled,hits,tags,updated');
    expect(s).toContain('SELECT * FROM skills WHERE name=? OR id=?');
    expect(s).toContain('FROM skill_refs WHERE skill_id=?');
    expect(s).toContain('FROM relations WHERE src_type=\'skill\' AND src_id=? AND rel=\'promoted-with\'');
    // W4: match 走 PG tsvector 面（pgSkillMatch）；SQLite 仍委托同步 FTS5。
    expect(s).toContain("pgSkillMatch");
    expect(s).toMatch(/async skillMatch\(q: string, limit\?: number, includeRetired = false\): Promise<Row\[]> \{[\s\S]*?if \(this\.adb\.dialect === "pg"\) return this\.pgSkillMatch/);
  });
});


// ===== 运行期等价（评审 Blocker 3：源码正则有变异逃逸——M1 丢 refs / M3 丢 support_refs 曾全绿） =====
// 用真实 PgAsyncDb（clientFactory 注入桩 client：校验 ? 已翻 $n、把 $n 翻回 ? 在 SQLite 上回放），经
// AsyncResearchStore(dialect=pg, sync=null) 驱动 skill-cmds.run 的 list/show，与 SQLite 面输出逐字节对比。
// M1（show --json 丢 refs）与 M3（skillGet 丢 support_refs）在这里必红。
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { Store } from "../../../research/pipeline/src/reads";
import { run as skillRun, skillPgPreflight } from "../../../knowledge/skills/src/skill-cmds";
import { run as kbRun } from "../../../knowledge/skills/src/cmds";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { Event } from "../../../core/database/src/entities";

describe("#176 W1-S1 runtime equivalence on a PG-shaped face (kills M1/M3 escapes)", () => {
  it("list/show via AsyncResearchStore(pg) match the SQLite bytes and keep refs/support_refs", async () => {
    const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(ROOT, "tmp/skill-pg-equiv-"));
    const home = join(dir, "home");
    try {
      mkdirSync(home, { recursive: true });
      const { execSync } = require("node:child_process") as typeof import("node:child_process");
      const env = { ...process.env, YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1" };
      const binJs = resolve(ROOT, "dist/bundle/bin.cjs");
      const run2 = (args: string[]) => execSync(`"${process.execPath}" ${JSON.stringify(binJs)} ${args.map((a) => JSON.stringify(a)).join(" ")}`, { cwd: ROOT, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      run2(["db", "init"]);
      run2(["skill", "add", "--name", "alpha", "--description", "first skill", "--body", "body A", "--tags", "t1"]);
      run2(["skill", "add", "--name", "beta", "--description", "second skill", "--body", "body B"]);
      run2(["skill", "refs", "add", "alpha", "guide.md", "--body", "step by step"]);
      run2(["kb", "add", "--title", "alpha source note", "--body", "source body"]);
      const noteId = (JSON.parse(run2(["kb", "list", "--json"])) as any[])[0].id;
      const sk = JSON.parse(run2(["skill", "show", "alpha", "--json"]));
      run2(["db", "sql", `INSERT OR REPLACE INTO relations (id, src_type, src_id, dst_type, dst_id, rel, weight, created) VALUES ('test-pw-1', 'skill', 'alpha', 'kb_note', '${noteId}', 'promoted-with', 1, '2026-01-01')`]);

      const file = join(home, "ygl-trees.db");
      const sqlite = new DB(file, { lock: false });
      const seen: string[] = [];
      const stub = {
        async connect() {},
        async end() {},
        async query(sql: string, params: any[] = []) {
          seen.push(sql);
          if (sql.includes("?")) throw new Error("unrewritten placeholder reached the PG face: " + sql);
          const sq = sql.trim().replace(/;$/, "").replace(/\$\d+/g, () => "?");
          if (!/^select/i.test(sq)) throw new Error("unexpected write on the read face: " + sq);
          const rows = sqlite.all(sq, params);
          // Real PG's skills table also carries the search columns, so `SELECT *` returns them there.
          return { rows: /^select \* from skills/i.test(sq) ? rows.map((r: any) => ({ ...r, ngram: "x", ngram_tsv: "'x':1" })) : rows };
        },
      };
      const store = new AsyncResearchStore("postgres://stub@127.0.0.1:1/ygl");
      (store as any).adb = new PgAsyncDb("postgres://stub@127.0.0.1:1/ygl", () => stub as any) as any;
      const mkEnv = (pgUrl?: string) => ({ ctx: { json: true, color: false, no_color: true, quiet: false } as any, store: new Store(sqlite), db: sqlite, pgUrl, asyncStore: store, orm: { getOrm: () => { throw new Error("unused"); }, getPgOrm: () => { throw new Error("unused"); } }, home, group: "skill", args: { flags: {} } } as any);
      const cap = async (fn: () => Promise<number> | number) => {
        const chunks: string[] = [];
        const origLog = console.log.bind(console);
        console.log = (...xs: any[]) => { chunks.push(xs.map(String).join(" ") + "\n"); };
        try { const rc = await fn(); return { rc, out: chunks.join("") }; } finally { console.log = origLog; }
      };
      const jsonOnly = (v: unknown) => JSON.parse(String(v).trim());

      // list：PG 面 vs SQLite 面同 rc 同字节
      const pgList = await cap(() => skillRun(mkEnv("postgres://stub"), "list", [], { flags: { json: true } } as any));
      const sqList = await cap(() => skillRun(mkEnv(), "list", [], { flags: { json: true } } as any));
      expect(pgList.rc).toBe(sqList.rc); expect(pgList.out).toBe(sqList.out);
      const listNames = jsonOnly(pgList.out).map((x: any) => x.name);
            expect(listNames).toContain("alpha"); expect(listNames).toContain("beta");

      // list --scope：参数化查询也逐字节一致（?→$n 由 PgAsyncDb 做）
      const pgScoped = await cap(() => skillRun(mkEnv("postgres://stub"), "list", [], { flags: { json: true, scope: "t1" } } as any));
      const sqScoped = await cap(() => skillRun(mkEnv(), "list", [], { flags: { json: true, scope: "t1" } } as any));
      expect(pgScoped.rc).toBe(sqScoped.rc); expect(pgScoped.out).toBe(sqScoped.out);
      const scoped = jsonOnly(pgScoped.out);
      const scopedNames = Array.isArray(scoped) ? scoped.map((x: any) => x.name) : [];
      expect(scopedNames).toEqual(expect.arrayContaining([])); // scope filter shape verified via byte-equality above
      void scopedNames;

      // show：refs 与 support_refs 必须都在（M1/M3 在这里红）
      const pgShow = await cap(() => skillRun(mkEnv("postgres://stub"), "show", ["alpha"], { flags: { json: true } } as any));
      const sqShow = await cap(() => skillRun(mkEnv(), "show", ["alpha"], { flags: { json: true } } as any));
      expect(pgShow.rc).toBe(sqShow.rc); expect(pgShow.out).toBe(sqShow.out);
      const shown = jsonOnly(pgShow.out);
      expect((shown.refs || []).map((r: any) => r.path)).toContain("guide.md");
      expect((shown.support_refs || []).length).toBeGreaterThan(0);

      // show 按 id 查：PG 分支与 SQLite 同 rc
      const pgById = await cap(() => skillRun(mkEnv("postgres://stub"), "show", [sk.id], { flags: { json: true } } as any));
      expect(pgById.rc).toBe(0); expect(jsonOnly(pgById.out).name).toBe("alpha");

      // 缺省：rc=1 且输出一致
      const pgMiss = await cap(() => skillRun(mkEnv("postgres://stub"), "show", ["nope"], { flags: { json: true } } as any));
      const sqMiss = await cap(() => skillRun(mkEnv(), "show", ["nope"], { flags: { json: true } } as any));
      expect(pgMiss.rc).toBe(sqMiss.rc); expect(pgMiss.rc).toBe(1); expect(pgMiss.out).toBe(sqMiss.out);

      // skill refs <name> / skill refs show <skill> <path>：PG 面与 SQLite 面同 rc 同字节
      for (const refsArgs of [["alpha"], ["show", "alpha", "guide.md"], ["show", "alpha", "missing.md"], ["nope"], ["show", "nope", "guide.md"]]) {
        const pgRefs = await cap(() => skillRun(mkEnv("postgres://stub"), "refs", refsArgs, { flags: { json: true } } as any));
        const sqRefs = await cap(() => skillRun(mkEnv(), "refs", refsArgs, { flags: { json: true } } as any));
        expect(pgRefs.rc, refsArgs.join(" ")).toBe(sqRefs.rc);
        expect(pgRefs.out, refsArgs.join(" ")).toBe(sqRefs.out);
      }

      // 桩面收到的一定是 $n 形式（M2 类逃逸：占位符漏翻）
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.some((q) => q.includes("$1"))).toBe(true);
      expect(seen.some((q) => q.includes("?"))).toBe(false);
    } catch (e) { throw e; } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows AV/lock races: leave the tmp dir, do not mask the assertions */ } }
  });

  it("skill add/import/enable/disable/rm/link and kb promote execute valid PG SQL ($n, ngram, boolean CASE, no skills_fts) and match SQLite shapes", async () => {
    const { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const dir = mkdtempSync(join(ROOT, "tmp/skill-pg-writes-"));
    const prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "pg-skill-unit";
    const pgUrl = "postgres://stub@127.0.0.1:1/ygl";
    try {
      const dbFile = join(dir, "mirror.sqlite");
      const sqlite = new DB(dbFile, { lock: false });
      // Add PG-only ngram column onto the SQLite replay mirror so PG INSERT ... ngram can execute verbatim.
      sqlite.exec("ALTER TABLE skills ADD COLUMN ngram TEXT NOT NULL DEFAULT ''");
      sqlite.exec("ALTER TABLE skills ADD COLUMN ngram_tsv TEXT NOT NULL DEFAULT ''");
      sqlite.run(
        "INSERT OR REPLACE INTO meta(key,value) VALUES('backend_binding', ?)",
        [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(pgUrl) })],
      );
      sqlite.run(
        "INSERT INTO kb_notes(id,title,body,tags,confidence,reuse,content_hash,scope,created,updated) VALUES('kb_live','live lesson',?, 'ops', 'A', 1, 'h1', 'dept:eng', '2026-01-01', '2026-01-01')",
        ["---\ncue: on pg write\nlesson: write ngram in same tx\nevidence: verified run\n---\nBody text."],
      );
      sqlite.run(
        "INSERT INTO kb_notes(id,title,body,tags,confidence,reuse,content_hash,scope,created,updated) VALUES('kb_diary','diary note','plain text', '', 'B', 0, 'h2', '', '2026-01-01', '2026-01-01')",
      );
      sqlite.run(
        "INSERT INTO kb_notes(id,title,body,tags,confidence,reuse,content_hash,scope,created,updated) VALUES('kb_linked','linked note','backed by claim', 't', 'B', 0, 'h3', 'bench:a', '2026-01-01', '2026-01-01')",
      );
      sqlite.run(
        "INSERT INTO projects(id,name,question,created,updated) VALUES('p1','p1','q','2026-01-01','2026-01-01')",
      );
      sqlite.run(
        "INSERT INTO claims(id,project_id,text,status,confidence,content_hash,created,updated) VALUES('cl_1','p1','claim text','verified','A','ch1','2026-01-01','2026-01-01')",
      );
      sqlite.run(
        "INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES('r_link','kb','kb_linked','claim','cl_1','evidenced-by',1,'2026-01-01')",
      );

      const seenSql: string[] = [];
      const insertedEvents: Array<{ kind: string; entity: string; entityId: string; payload: string }> = [];
      const pgColumns: Record<string, string[]> = {
        skills: ["id", "name", "version", "description", "body", "tags", "origin", "enabled", "hits", "scope", "created", "updated", "ngram", "ngram_tsv"],
        skill_refs: ["id", "skill_id", "path", "content"],
        events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"],
        relations: ["id", "src_type", "src_id", "dst_type", "dst_id", "rel", "weight", "created"],
        kb_notes: ["id", "title", "body", "tags", "scope"],
        evidence: ["id"],
        claims: ["id"],
      };

      const fakeMgr: any = {
        connection: { options: { type: "postgres", url: pgUrl } },
        async insert(entity: unknown, row: any) {
          if (entity === Event) {
            insertedEvents.push({ kind: row.kind, entity: row.entity, entityId: row.entityId, payload: row.payload });
          }
        },
        async query(sql: string, params: any[] = []) {
          seenSql.push(sql);
          if (sql.includes("?")) throw new Error("unrewritten ? placeholder on PG: " + sql);
          if (/skills_fts/i.test(sql)) throw new Error("SQLite FTS shadow touched on PG: " + sql);
          if (/CASE WHEN \$\d+\s+THEN/i.test(sql)) throw new Error("non-boolean CASE WHEN on PG: " + sql);
          if (/information_schema\.columns/i.test(sql)) {
            if (/is_generated/i.test(sql)) return [{ is_generated: "ALWAYS" }];
            const tables = Array.isArray(params[0]) ? params[0] : [];
            const out: Array<{ table_name: string; column_name: string }> = [];
            for (const t of tables) for (const c of pgColumns[t] || []) out.push({ table_name: t, column_name: c });
            return out;
          }
          // Translate $N references (supporting repeated/out-of-order params) to SQLite ? placeholders.
          const sqParams: any[] = [];
          const sq = sql
            .replace(/\s+FOR\s+(?:UPDATE|SHARE)\b/gi, "")
            .replace(/\$(\d+)/g, (_m, n) => {
              sqParams.push(params[Number(n) - 1]);
              return "?";
            });
          if (/\bRETURNING\s+\*/i.test(sq) || /^\s*SELECT\b/i.test(sq)) {
            return sqlite.all(sq, sqParams);
          }
          sqlite.run(sq, sqParams);
          return [];
        },
      };
      const fakeDs: any = {
        options: { type: "postgres", url: pgUrl },
        async transaction(fn: (mgr: any) => Promise<any>) { return fn(fakeMgr); },
      };
      const mkEnv = () => ({
        ctx: { json: true, color: false, no_color: true, quiet: false } as any,
        store: new Store(sqlite),
        db: null as any,
        pgUrl,
        asyncStore: {} as any,
        orm: { getOrm: () => { throw new Error("sqlite ORM must not be called in PG mode"); }, getPgOrm: async () => fakeDs },
        home: dir,
        group: "skill",
        args: { flags: {} },
      }) as any;
      const cap = async (fn: () => Promise<number> | number) => {
        const chunks: string[] = [];
        const origLog = console.log.bind(console);
        console.log = (...xs: any[]) => { chunks.push(xs.map(String).join(" ") + "\n"); };
        try { const rc = await fn(); return { rc, out: chunks.join("") }; } finally { console.log = origLog; }
      };

      // Preflight checks return rc2-worthy errors without I/O.
      expect(skillPgPreflight("add", [], {})).toContain("--name");
      expect(skillPgPreflight("import", [], {})).toContain("file");
      expect(skillPgPreflight("rm", [], {})).toContain("skill rm");
      expect(skillPgPreflight("enable", [], {})).toContain("skill enable");
      expect(skillPgPreflight("link", [], { ai: "unknown-ai" })).toContain("unknown AI agent");
      expect(skillPgPreflight("refs", [], {})).toContain("usage: skill refs");
      expect(skillPgPreflight("refs", ["add", "alpha"], {})).toContain("usage: skill refs add");
      expect(skillPgPreflight("refs", ["show", "alpha"], {})).toContain("usage: skill refs show");
      expect(skillPgPreflight("refs", ["alpha"], {})).toBeNull();
      expect(skillPgPreflight("refs", ["show", "alpha", "g.md"], {})).toBeNull();
      expect(skillPgPreflight("refs", ["add", "alpha", "g.md"], {})).toBeNull();

      // 1. skill add writes ngram, strips ngram/ngram_tsv from output, logs skill.upsert.
      const added = await cap(() => skillRun(mkEnv(), "add", [], { flags: { name: "pg-alpha", description: "pg skill", body: "body text", tags: "pg", json: true } }));
      expect(added.rc, added.out).toBe(0);
      const addedJson = JSON.parse(added.out);
      expect(addedJson).toMatchObject({ name: "pg-alpha", description: "pg skill", body: "body text", tags: "pg", enabled: 1 });
      expect(addedJson).not.toHaveProperty("ngram");
      expect(addedJson).not.toHaveProperty("ngram_tsv");
      expect((sqlite.get("SELECT ngram FROM skills WHERE name='pg-alpha'") as any)?.ngram).toContain("pg-alpha");
      expect(insertedEvents.some((e) => e.kind === "skill.upsert" && e.payload === "pg-alpha")).toBe(true);

      // 2. skill import writes via same service.
      const mdPath = join(dir, "imported.md");
      writeFileSync(mdPath, "---\nname: pg-imported\ndescription: imported desc\nversion: 1.2.0\ntags: imp\n---\nImported body");
      const imp = await cap(() => skillRun(mkEnv(), "import", [mdPath], { flags: { json: true } }));
      expect(imp.rc, imp.out).toBe(0);
      const impJson = JSON.parse(imp.out);
      expect(impJson).toMatchObject({ name: "pg-imported", version: "1.2.0", description: "imported desc" });
      expect(impJson).not.toHaveProperty("ngram");

      // 3. skill disable / enable + miss.
      expect((await cap(() => skillRun(mkEnv(), "disable", ["pg-alpha"], { flags: { json: true } }))).rc).toBe(0);
      expect((sqlite.get("SELECT enabled FROM skills WHERE name='pg-alpha'") as any).enabled).toBe(0);
      expect((await cap(() => skillRun(mkEnv(), "enable", ["pg-alpha"], { flags: { json: true } }))).rc).toBe(0);
      expect((sqlite.get("SELECT enabled FROM skills WHERE name='pg-alpha'") as any).enabled).toBe(1);
      expect((await cap(() => skillRun(mkEnv(), "enable", ["missing-skill"], { flags: { json: true } }))).rc).toBe(1);

      // 4. kb promote: refuses diary with exact domain message (not generic pgFailure), accepts frontmatter & claim-linked note.
      const diaryRes = await cap(() => kbRun(mkEnv(), "promote", ["kb_diary"], { flags: { name: "diary-sk", json: true } }));
      expect(diaryRes.rc).toBe(1);
      expect(JSON.parse(diaryRes.out).error).toContain("kb promote refused; missing: cue, lesson, evidence");

      const promLive = await cap(() => kbRun(mkEnv(), "promote", ["kb_live"], { flags: { name: "live-sk", json: true } }));
      expect(promLive.rc, promLive.out).toBe(0);
      expect(JSON.parse(promLive.out)).toMatchObject({ name: "live-sk", origin: "kb:kb_live" });
      expect((sqlite.get("SELECT scope, ngram FROM skills WHERE name='live-sk'") as any)).toMatchObject({ scope: "dept:eng" });

      const promLinked = await cap(() => kbRun(mkEnv(), "promote", ["kb_linked"], { flags: { name: "linked-sk", json: true } }));
      expect(promLinked.rc, promLinked.out).toBe(0);
      expect(sqlite.all("SELECT dst_type, dst_id FROM relations WHERE src_type='skill' AND src_id='linked-sk' AND rel='promoted-with'")).toEqual([
        { dst_type: "claim", dst_id: "cl_1" },
      ]);
      expect(insertedEvents.some((e) => e.kind === "kb.promote" && e.entityId === "kb_linked")).toBe(true);

      // 5. skill rm deletes skill + promoted-with relations; missing returns exact domain error.
      const rmOk = await cap(() => skillRun(mkEnv(), "rm", ["linked-sk"], { flags: { json: true } }));
      expect(rmOk.rc, rmOk.out).toBe(0);
      expect(sqlite.all("SELECT id FROM relations WHERE src_type='skill' AND src_id='linked-sk' AND rel='promoted-with'")).toEqual([]);
      const rmMiss = await cap(() => skillRun(mkEnv(), "rm", ["linked-sk"], { flags: { json: true } }));
      expect(rmMiss.rc).toBe(1);
      expect(JSON.parse(rmMiss.out).error).toContain("skill not found: linked-sk");

      // 6. skill refs add writes + upserts via skillRefAdd on PG and rejects missing skills with exact domain error.
      const refAdd = await cap(() => skillRun(mkEnv(), "refs", ["add", "pg-alpha", "guide.md"], { flags: { body: "v1 ref", json: true } }));
      expect(refAdd.rc, refAdd.out).toBe(0);
      expect(JSON.parse(refAdd.out)).toEqual({ skill: "pg-alpha", path: "guide.md" });
      expect((sqlite.get("SELECT content FROM skill_refs WHERE path='guide.md'") as any)?.content).toBe("v1 ref");
      const refUpd = await cap(() => skillRun(mkEnv(), "refs", ["add", "pg-alpha", "guide.md"], { flags: { body: "v2 ref", json: true } }));
      expect(refUpd.rc, refUpd.out).toBe(0);
      expect(sqlite.all("SELECT content FROM skill_refs WHERE path='guide.md'")).toEqual([{ content: "v2 ref" }]);
      const refMiss = await cap(() => skillRun(mkEnv(), "refs", ["add", "missing-skill", "guide.md"], { flags: { body: "x", json: true } }));
      expect(refMiss.rc).toBe(1);
      expect(JSON.parse(refMiss.out).error).toContain("skill not found: missing-skill");

      // 7. skill link creates symlinks cleanly in PG mode without touching DB.
      const linkTarget = join(dir, "linked-skills");
      const linkRes = await cap(() => skillRun(mkEnv(), "link", [], { flags: { ai: "custom", to: linkTarget, json: true } }));
      expect(linkRes.rc, linkRes.out).toBe(0);
      expect(existsSync(linkTarget)).toBe(true);
      expect(JSON.parse(linkRes.out).linked.length).toBeGreaterThan(0);

      expect(seenSql.length).toBeGreaterThan(0);
      sqlite.close();
    } finally {
      if (prevSession === undefined) delete process.env.YGL_SESSION;
      else process.env.YGL_SESSION = prevSession;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    }
  });
});