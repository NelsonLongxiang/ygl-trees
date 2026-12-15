/**
 * #176 W1: offline PG gate & runtime equivalence for `research source fetch` and
 * `research evidence assess` (runs on any host without a local PostgreSQL server).
 */
import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { Event } from "../../../core/database/src/entities";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { Store } from "../../../research/pipeline/src/reads";
import { run as runResearch } from "../../../research/pipeline/src/cmds";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

describe("#176 W1 source fetch & evidence assess PG gate and runtime equivalence", () => {
  it("bin.ts opens source fetch and evidence assess on PG_RESEARCH with preflight, column checks, and write-binding only on fetch", () => {
    const src = readFileSync(resolve(ROOT, "apps/cli/src/bin.ts"), "utf8");
    expect(src).toContain('(action === "source" && ["search", "fetch"].includes(args._[2] || ""))');
    expect(src).toContain('(action === "evidence" && args._[2] === "assess")');
    expect(src).toContain("source add/fetch/list/show/search/rm | evidence add/list/show/assess/rm");
    expect(src).toContain('["add", "fetch", "attach", "done", "link", "unlink", "resolve", "unresolve", "rescope", "rm"]');
    // Preflight returns rc 2 without contacting PG for missing/invalid args.
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const preflightHome = mkdtempSync(join(ROOT, "tmp/research-fa-preflight-"));
    try {
      const env = { ...process.env, YGL_HOME: preflightHome, YGL_DB_URL: "postgres://user:secret@127.0.0.1:1/ygl", YGL_SESSION: "preflight-s", YGL_NO_UPDATE_CHECK: "1" };
      const rFetch = spawnSync(process.execPath, [BIN, "research", "source", "fetch", "ftp://bad", "--json"], { cwd: ROOT, env, encoding: "utf8" });
      expect(rFetch.status).toBe(2);
      expect(JSON.parse(rFetch.stdout).error).toContain("usage: research source fetch");
      expect(rFetch.stdout + rFetch.stderr).not.toContain("secret");
      const rAssess = spawnSync(process.execPath, [BIN, "research", "evidence", "assess", "--json"], { cwd: ROOT, env, encoding: "utf8" });
      expect(rAssess.status).toBe(2);
      expect(JSON.parse(rAssess.stdout).error).toContain("usage: research evidence assess");
    } finally {
      rmSync(preflightHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("source fetch reuses sourceAdd on PG (with zero writes on HTTP failure) and evidence assess matches SQLite offline JSON byte-for-byte", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/research-fetch-assess-pg-"));
    const sqHome = join(dir, "sq-home");
    mkdirSync(sqHome, { recursive: true });
    const prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "pg-fa-session";
    const pgUrl = "postgres://stub@127.0.0.1:1/ygl";

    const srv = createServer((req, res) => {
      if (req.url === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><head><title>Fetched Title</title><meta name=\"description\" content=\"short abstract\"></head><body><p>" + "hello world research content ".repeat(30) + "</p></body></html>");
      } else {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("server error");
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;

    try {
      // Seed real SQLite workspace first so we can compare `evidence assess` output verbatim.
      const sqEnv = { ...process.env, YGL_HOME: sqHome, YGL_SESSION: "pg-fa-session", YGL_EVAL_OFFLINE: "1", YGL_NO_UPDATE_CHECK: "1" };
      for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT"]) delete (sqEnv as any)[k];
      const runSq = (args: string[]) => {
        const r = spawnSync(process.execPath, [BIN, ...args, "--json"], { cwd: ROOT, env: sqEnv, encoding: "utf8" });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        return JSON.parse(r.stdout);
      };
      runSq(["db", "init"]);
      const p1 = runSq(["project", "new", "alpha"]);
      const p2 = runSq(["project", "new", "beta"]);
      runSq(["project", "use", "alpha"]);
      const s1 = runSq(["research", "source", "add", "--title", "Fixture Source", "--url", "https://example.test/s1", "--content", "exact evidence quote here"]);
      const e1 = runSq(["research", "evidence", "add", s1.id, "--quote", "exact evidence quote here"]);
      const sqAssess = runSq(["research", "evidence", "assess", e1.id]);

      // Build PG-dialect replay mirror on top of a copy of the SQLite schema + PG ngram columns.
      const sqlite = new DB(join(sqHome, "ygl-trees.db"), { lock: false });
      sqlite.exec("ALTER TABLE sources ADD COLUMN ngram TEXT NOT NULL DEFAULT ''");
      sqlite.exec("ALTER TABLE sources ADD COLUMN ngram_tsv TEXT NOT NULL DEFAULT ''");
      sqlite.run(
        "INSERT OR REPLACE INTO meta(key,value) VALUES('backend_binding', ?)",
        [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(pgUrl) })],
      );
      sqlite.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_project@pg-fa-session', 'alpha')");

      const insertedEvents: Array<{ kind: string; entity: string; entityId: string }> = [];
      const seenSql: string[] = [];
      const pgColumns: Record<string, string[]> = {
        sources: ["id", "project_id", "url", "title", "url_hash", "content_hash", "abstract", "content", "engine", "relevance", "confidence", "tags", "retrieved_at", "created", "ngram", "ngram_tsv"],
        events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"],
        projects: ["id", "name", "status"],
      };

      const replay = (sql: string, params: any[] = []) => {
        seenSql.push(sql);
        if (sql.includes("?")) throw new Error("unrewritten ? placeholder on PG: " + sql);
        if (/sources_fts|evidence_fts/i.test(sql)) throw new Error("SQLite FTS shadow touched on PG: " + sql);
        if (/information_schema\.columns/i.test(sql)) {
          if (/is_generated/i.test(sql)) return [{ is_generated: "ALWAYS" }];
          const tables = Array.isArray(params[0]) ? params[0] : [];
          const out: Array<{ table_name: string; column_name: string }> = [];
          for (const t of tables) for (const c of pgColumns[t] || []) out.push({ table_name: t, column_name: c });
          return out;
        }
        const sqParams: any[] = [];
        const sq = sql
          .replace(/\s+FOR\s+(?:UPDATE|SHARE)\b/gi, "")
          .replace(/\$(\d+)/g, (_m, n) => {
            sqParams.push(params[Number(n) - 1]);
            return "?";
          });
        if (/\bRETURNING\b/i.test(sq) || /^\s*SELECT\b/i.test(sq)) return sqlite.all(sq, sqParams);
        sqlite.run(sq, sqParams);
        return [];
      };

      const asyncStore = new AsyncResearchStore(pgUrl);
      (asyncStore as any).adb = new PgAsyncDb(pgUrl, () => ({
        async connect() {},
        async end() {},
        async query(sql: string, params: any[] = []) { return { rows: replay(sql, params) }; },
      }) as any);

      const fakeMgr: any = {
        connection: { options: { type: "postgres", url: pgUrl } },
        async insert(entity: unknown, row: any) {
          if (entity === Event) insertedEvents.push({ kind: row.kind, entity: row.entity, entityId: row.entityId });
        },
        async query(sql: string, params: any[] = []) { return replay(sql, params); },
      };
      const fakeDs: any = {
        options: { type: "postgres", url: pgUrl },
        async transaction(fn: (mgr: any) => Promise<any>) { return fn(fakeMgr); },
      };

      const callPg = async (action: string, rest: string[], flags: Record<string, any> = {}) => {
        let out: any, err = "";
        const ctx: any = { json: true, color: false, quiet: false, emitJson: (p: unknown) => { out = p; }, failJson: (m: string) => { err = m; } };
        const env: any = {
          ctx,
          db: null,
          store: new Store(sqlite),
          asyncStore,
          pgUrl,
          orm: { getOrm: () => { throw new Error("sqlite ORM must not be called in PG mode"); }, getPgOrm: async () => fakeDs },
          home: dir,
          group: "research",
          args: { flags },
        };
        const chunks: string[] = [];
        const origLog = console.log.bind(console);
        console.log = (...xs: any[]) => { chunks.push(xs.map(String).join(" ")); };
        try {
          const rc = await runResearch(env, action, rest, { flags, _: ["research", action, ...rest] });
          const parsed = out ?? (chunks.length ? JSON.parse(chunks.join("\n")) : undefined);
          return { rc, out: parsed, err };
        } finally {
          console.log = origLog;
        }
      };

      // 1. source fetch HTTP 500 -> rc 1, zero sources written.
      const sourcesBefore = (sqlite.get("SELECT COUNT(*) AS n FROM sources") as any).n;
      const failFetch = await callPg("source", ["fetch", `http://127.0.0.1:${port}/boom`], { p: "alpha" });
      expect(failFetch.rc).toBe(1);
      expect((sqlite.get("SELECT COUNT(*) AS n FROM sources") as any).n).toBe(sourcesBefore);

      // 2. source fetch 200 HTML -> writes through sourceAdd with ngram + source.add event + URL idempotency.
      const okUrl = `http://127.0.0.1:${port}/page`;
      const fetched = await callPg("source", ["fetch", okUrl], { p: "alpha", tags: "web", confidence: "A" });
      expect(fetched.rc).toBe(0);
      expect(fetched.out).toMatchObject({ title: "Fetched Title", url: okUrl, engine: "fetch", confidence: "A", tags: "web" });
      expect((sqlite.get("SELECT ngram FROM sources WHERE id=?", [fetched.out.id]) as any).ngram).toContain("fetched title");
      expect(insertedEvents.some((e) => e.kind === "source.add" && e.entityId === fetched.out.id)).toBe(true);

      const dupFetch = await callPg("source", ["fetch", okUrl], { p: "alpha" });
      expect(dupFetch.rc).toBe(0);
      expect(dupFetch.out).toMatchObject({ id: fetched.out.id, duplicate: true });

      // 3. evidence assess on PG returns exact same offline JSON as SQLite, zero events, named cross-project error.
      const eventsBefore = insertedEvents.length;
      const pgAssess = await callPg("evidence", ["assess", e1.id], { p: "alpha" });
      expect(pgAssess.rc).toBe(0);
      expect(pgAssess.out).toEqual(sqAssess);
      expect(insertedEvents.length).toBe(eventsBefore);

      const foreign = await callPg("evidence", ["assess", e1.id], { p: p2.name });
      expect(foreign.rc).toBe(1);
      expect(String(foreign.out?.error || foreign.err)).toContain(`belongs to project '${p1.name}'`);
      const missing = await callPg("evidence", ["assess", "ev_absent"], { p: "alpha" });
      expect(missing.rc).toBe(1);
      expect(String(missing.out?.error || missing.err)).toContain("evidence not found: ev_absent");

      expect(seenSql.length).toBeGreaterThan(0);
      sqlite.close();
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      if (prevSession === undefined) delete process.env.YGL_SESSION;
      else process.env.YGL_SESSION = prevSession;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    }
  });
});
