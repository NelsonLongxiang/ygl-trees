/**
 * #176 W1 S3: Offline SQLite-vs-PG parity tests for `kb ingest <artifactId>`.
 * Runs the real `kbIngestArtifact` write service and `kb` CLI handler against both
 * SQLite and a PG-dialect SQLite-backed mock DataSource (no live PostgreSQL required).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { openOrmConnection } from "../../../core/database/src/orm-connection";
import { createEntitySelection, sealEntityCatalog } from "../../../core/database/src/entity-catalog";
import { CORE_ENTITY_MANIFEST } from "../../../core/database/src/entity-manifest";
import { CORE_ENTITY_REGISTRATIONS } from "../../../core/database/src/entities";
import { RESEARCH_ENTITY_MANIFEST } from "../../../research/pipeline/src/entity-manifest";
import { RESEARCH_ENTITY_REGISTRATIONS } from "../../../research/pipeline/src/entities";
import { kbIngestArtifact, PgWriteError } from "../../../research/pipeline/src/writes";
import { run as runKb } from "../src/cmds";

const FAKE_PG_URL = "postgres://fixture:pw@127.0.0.1:5432/ygl_ingest_test";

function makePgMock(db: DB, opts: { generatedNgramTsv?: boolean } = {}) {
  const generated = opts.generatedNgramTsv ?? true;
  // Add PG-only columns (`ngram`, `ngram_tsv`) onto SQLite `kb_notes` so PG SQL executes against real tables.
  try { db.exec("ALTER TABLE kb_notes ADD COLUMN ngram TEXT DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE kb_notes ADD COLUMN ngram_tsv TEXT DEFAULT ''"); } catch {}
  db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES('backend_binding',?)",
    [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(FAKE_PG_URL), bound_at: new Date().toISOString() })],
  );

  const runSql = (sql: string, params: any[] = []): any[] => {
    const trimmed = sql.trim();
    if (/information_schema\.columns/i.test(trimmed)) {
      if (/column_name='ngram_tsv'/i.test(trimmed)) {
        return generated ? [{ is_generated: "ALWAYS" }] : [{ is_generated: "NEVER" }];
      }
      const tables = Array.isArray(params[0]) ? params[0] : [String(params[0] || "")];
      const out: Array<{ table_name: string; column_name: string }> = [];
      for (const tbl of tables) {
        const info = db.all(`PRAGMA table_info(${tbl})`) as Array<{ name: string }>;
        for (const r of info) out.push({ table_name: tbl, column_name: r.name });
      }
      return out;
    }
    // Translate PG positional params ($1, $2, ...) & strip FOR SHARE/FOR UPDATE clauses.
    let q = trimmed.replace(/\s+FOR\s+(?:SHARE|UPDATE)\b/gi, "");
    const bound: any[] = [];
    q = q.replace(/\$(\d+)/g, (_, idx) => {
      bound.push(params[Number(idx) - 1]);
      return "?";
    });
    if (/^\s*SELECT\b/i.test(q) || /\bRETURNING\b/i.test(q)) {
      return db.all(q, bound) as any[];
    }
    db.run(q, bound);
    return [];
  };

  const mgr: any = {
    connection: { options: { type: "postgres", url: FAKE_PG_URL } },
    query: async (sql: string, params: any[] = []) => runSql(sql, params),
    insert: async (_entity: any, row: any) => {
      db.run(
        "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
        [row.id, row.ts, row.actor, row.kind, row.entity, row.entityId, row.payload, row.level],
      );
    },
  };
  const ds: any = {
    options: { type: "postgres", url: FAKE_PG_URL },
    query: async (sql: string, params: any[] = []) => runSql(sql, params),
    transaction: async (fn: (m: any) => Promise<any>) => {
      db.exec("BEGIN");
      try {
        const res = await fn(mgr);
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { ds, mgr };
}

function seedArtifact(db: DB, id: string, title: string, content: string, kind = "report") {
  const now = new Date().toISOString();
  db.run("INSERT OR IGNORE INTO projects(id,name,question,status,created,updated) VALUES('p1','proj','','active',?,?)", [now, now]);
  db.run(
    "INSERT INTO artifacts(id,project_id,kind,title,content,version,created) VALUES(?,'p1',?,?,?,1,?)",
    [id, kind, title, content, now],
  );
}

function captureCtx(json = true) {
  let payload: any = null;
  let errorMsg: string | null = null;
  const ctx: any = {
    json,
    color: false,
    quiet: false,
    emitJson: (p: unknown) => { payload = p; },
    failJson: (msg: string) => { errorMsg = msg; payload = { error: msg }; },
  };
  return { ctx, get payload() { return payload; }, get errorMsg() { return errorMsg; } };
}

describe("#176 W1 S3: kb ingest on PostgreSQL (offline parity)", () => {
  let dir = "";
  let prevSession: string | undefined;
  let prevDsh: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ygl-kb-pg-ingest-"));
    prevSession = process.env.YGL_SESSION;
    prevDsh = process.env.DSH_SESSION_ID;
    process.env.YGL_SESSION = "s3-test";
    delete process.env.DSH_SESSION_ID;
  });

  afterEach(() => {
    if (prevSession === undefined) delete process.env.YGL_SESSION; else process.env.YGL_SESSION = prevSession;
    if (prevDsh === undefined) delete process.env.DSH_SESSION_ID; else process.env.DSH_SESSION_ID = prevDsh;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("matches SQLite row shape, duplicate scope retention, --force, and missing-artifact error across CLI handler", async () => {
    const sqliteFile = join(dir, "sqlite.db");
    const pgFile = join(dir, "pg-mock.db");
    const sqDb = new DB(sqliteFile, { lock: false });
    const pgDb = new DB(pgFile, { lock: false });
    const sqConn = await openOrmConnection(
      { dialect: "sqlite", file: sqliteFile },
      sealEntityCatalog(
        createEntitySelection([CORE_ENTITY_MANIFEST, RESEARCH_ENTITY_MANIFEST]),
        [...CORE_ENTITY_REGISTRATIONS, ...RESEARCH_ENTITY_REGISTRATIONS],
      ),
      () => false,
    );
    const sqDs = sqConn.dataSource;
    const { ds: pgDs } = makePgMock(pgDb);

    try {
      seedArtifact(sqDb, "art-001", "Dual Backend Finding", "Body with 中文 content", "report");
      seedArtifact(pgDb, "art-001", "Dual Backend Finding", "Body with 中文 content", "report");

      const makeEnv = (mode: "sqlite" | "pg", cap: ReturnType<typeof captureCtx>): any => ({
        ctx: cap.ctx,
        home: dir,
        file: mode === "sqlite" ? sqliteFile : "",
        pgUrl: mode === "pg" ? FAKE_PG_URL : undefined,
        db: mode === "sqlite" ? sqDb : undefined,
        store: undefined,
        orm: {
          getOrm: async () => sqDs,
          getPgOrm: async () => pgDs,
        },
      });

      const invoke = async (mode: "sqlite" | "pg", rest: string[], flags: Record<string, any> = {}) => {
        const cap = captureCtx(true);
        const rc = await runKb(makeEnv(mode, cap), "ingest", rest, { _: ["kb", "ingest", ...rest], flags });
        return { rc, json: cap.payload, raw: JSON.stringify(cap.payload) };
      };

      // 1. Fresh ingest: identical row projection (excluding generated id/timestamps) and single kb.add event.
      const sqFirst = await invoke("sqlite", ["art-001"], { scope: "dept:ops" });
      const pgFirst = await invoke("pg", ["art-001"], { scope: "dept:ops" });
      expect(sqFirst.rc).toBe(0);
      expect(pgFirst.rc).toBe(0);
      const shape = (row: any) => ({
        title: row.title, body: row.body, source_url: row.source_url, origin: row.origin,
        tags: row.tags, confidence: row.confidence, reuse: row.reuse,
        content_hash: row.content_hash, scope: row.scope, duplicate: row.duplicate,
      });
      expect(shape(pgFirst.json)).toEqual(shape(sqFirst.json));
      expect(pgFirst.json).toMatchObject({
        title: "Dual Backend Finding",
        body: "Body with 中文 content",
        origin: "artifact:art-001",
        tags: "report",
        confidence: "B",
        reuse: 0,
        scope: "dept:ops",
      });
      expect(pgFirst.json.duplicate).toBeUndefined();
      expect(pgFirst.json.ngram).toBeUndefined();
      expect(pgFirst.json.ngram_tsv).toBeUndefined();
      expect(sqDb.all("SELECT id FROM events WHERE kind='kb.add'")).toHaveLength(1);
      expect(pgDb.all("SELECT id FROM events WHERE kind='kb.add'")).toHaveLength(1);

      // 2. Duplicate ingest with different --scope: returns duplicate:true, keeps original id & scope, zero extra events.
      const sqDup = await invoke("sqlite", ["art-001"], { scope: "restricted" });
      const pgDup = await invoke("pg", ["art-001"], { scope: "restricted" });
      expect(sqDup.rc).toBe(0);
      expect(pgDup.rc).toBe(0);
      expect(sqDup.json).toMatchObject({ id: sqFirst.json.id, scope: "dept:ops", duplicate: true });
      expect(pgDup.json).toMatchObject({ id: pgFirst.json.id, scope: "dept:ops", duplicate: true });
      expect(sqDb.all("SELECT id FROM events WHERE kind='kb.add'")).toHaveLength(1);
      expect(pgDb.all("SELECT id FROM events WHERE kind='kb.add'")).toHaveLength(1);

      // 3. --force creates a distinct note with the new scope and logs a second kb.add event.
      const sqForce = await invoke("sqlite", ["art-001"], { force: true, scope: "bench:shared" });
      const pgForce = await invoke("pg", ["art-001"], { force: true, scope: "bench:shared" });
      expect(sqForce.rc).toBe(0);
      expect(pgForce.rc).toBe(0);
      expect(sqForce.json.id).not.toBe(sqFirst.json.id);
      expect(pgForce.json.id).not.toBe(pgFirst.json.id);
      expect(pgForce.json).toMatchObject({ origin: "artifact:art-001", scope: "bench:shared" });
      expect(pgForce.json.duplicate).toBeUndefined();
      expect(sqDb.all("SELECT id FROM events WHERE kind='kb.add'")).toHaveLength(2);
      expect(pgDb.all("SELECT id FROM events WHERE kind='kb.add'")).toHaveLength(2);

      // 4. Missing artifact: identical rc=1 and exact error message on both backends, zero extra rows.
      const sqMiss = await invoke("sqlite", ["no-such-art"]);
      const pgMiss = await invoke("pg", ["no-such-art"]);
      expect(sqMiss.rc).toBe(1);
      expect(pgMiss.rc).toBe(1);
      expect(pgMiss.json).toEqual(sqMiss.json);
      expect(pgMiss.json.error).toBe("artifact not found: no-such-art");
      expect(pgDb.all("SELECT id FROM kb_notes")).toHaveLength(2);

      // 5. Invalid --scope: identical rc=2 on both backends.
      const sqBadScope = await invoke("sqlite", ["art-001"], { scope: "invalid" });
      const pgBadScope = await invoke("pg", ["art-001"], { scope: "invalid" });
      expect(sqBadScope.rc).toBe(2);
      expect(pgBadScope.rc).toBe(2);
      expect(pgBadScope.json).toEqual(sqBadScope.json);
    } finally {
      await sqConn.close();
      sqDb.close();
      pgDb.close();
    }
  });

  it("refuses PG ingest when session is missing or kb_notes.ngram_tsv is not GENERATED ALWAYS (zero writes)", async () => {
    const pgDb = new DB(join(dir, "pg-guard.db"), { lock: false });
    try {
      seedArtifact(pgDb, "art-guard", "Guard Note", "Guard Body", "spec");

      // Missing session -> PgWriteError, zero writes.
      const { ds: pgDs } = makePgMock(pgDb, { generatedNgramTsv: true });
      delete process.env.YGL_SESSION;
      await expect(kbIngestArtifact(pgDs, "art-guard")).rejects.toThrow(PgWriteError);
      await expect(kbIngestArtifact(pgDs, "art-guard")).rejects.toThrow(/YGL_SESSION or DSH_SESSION_ID/);
      expect(pgDb.all("SELECT id FROM kb_notes")).toHaveLength(0);

      // Non-generated ngram_tsv -> PgWriteError, zero writes.
      process.env.YGL_SESSION = "s3-test";
      const { ds: badSearchDs } = makePgMock(pgDb, { generatedNgramTsv: false });
      await expect(kbIngestArtifact(badSearchDs, "art-guard")).rejects.toThrow(PgWriteError);
      await expect(kbIngestArtifact(badSearchDs, "art-guard")).rejects.toThrow(/kb_notes\.ngram_tsv/);
      expect(pgDb.all("SELECT id FROM kb_notes")).toHaveLength(0);
    } finally {
      pgDb.close();
    }
  });

  it("rolls back kb_notes, kb_fts, and events atomically on SQLite when event insert fails mid-transaction", async () => {
    const sqliteFile = join(dir, "sqlite-rollback.db");
    const sqDb = new DB(sqliteFile, { lock: false });
    const sqConn = await openOrmConnection(
      { dialect: "sqlite", file: sqliteFile },
      sealEntityCatalog(
        createEntitySelection([CORE_ENTITY_MANIFEST, RESEARCH_ENTITY_MANIFEST]),
        [...CORE_ENTITY_REGISTRATIONS, ...RESEARCH_ENTITY_REGISTRATIONS],
      ),
      () => false,
    );
    try {
      seedArtifact(sqDb, "art-rb", "SQLite Rollback Note", "rollback content", "report");
      sqDb.exec(
        "CREATE TRIGGER sq_kbingest_abort BEFORE INSERT ON events WHEN NEW.kind='kb.add' AND NEW.payload='SQLite Rollback Note' BEGIN SELECT RAISE(ABORT, 'fixture sqlite event failure'); END",
      );
      await expect(kbIngestArtifact(sqConn.dataSource, "art-rb", false, "dept:ops")).rejects.toThrow(/fixture sqlite event failure/);
      expect(sqDb.all("SELECT id FROM kb_notes WHERE title='SQLite Rollback Note'")).toEqual([]);
      expect(sqDb.all("SELECT id FROM kb_fts WHERE title='SQLite Rollback Note'")).toEqual([]);
      expect(sqDb.all("SELECT id FROM events WHERE kind='kb.add' AND payload='SQLite Rollback Note'")).toEqual([]);
    } finally {
      await sqConn.close();
      sqDb.close();
    }
  });
});
