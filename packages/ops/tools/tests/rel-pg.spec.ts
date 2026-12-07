/**
 * #176 W1-L1: `rel add/rm/list/prune` dual-backend parity (SQLite + PG dialect contract).
 *
 * Verifies:
 * - I/O-free `relPreflight` validation (`rc=2` usage errors before DB open)
 * - `toDialectSql` placeholder translation
 * - PG-dialect SQL contract (zero raw `?`, `$1..$n` positional binds, `ON CONFLICT DO NOTHING RETURNING *`,
 *   `pg_advisory_xact_lock` for claim/kb `superseded-by`, dialect-aware `kbSupersedeGuard`)
 * - Full `rel add/list/rm/prune` (including `--dry-run`, duplicate, cross-project hint, claim/kb `superseded-by`
 *   guards, kb `deprecated` self-relation guard, and orphan pruning) parity between SQLite and PG dialect.
 *
 * Real-PG CLI acceptance runs in `packages/ops/tools/tests/b8-pg-rel.spec.ts` (G7).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../../core/database/src/db";
import type { Ctx } from "../../../core/text/src/fmt";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";
import { relAdd, relPreflight, relRm, run as relRun, toDialectSql } from "../src/rels";
import { isPgRelWrite } from "../src/rel-preflight";

function makePgDialectShim(db: DB, url = "postgres://u:p@127.0.0.1:5432/ygl_rel_test") {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const execSql = (sql: string, params: unknown[] = []): any[] => {
    executed.push({ sql, params });
    if (sql.includes("?")) throw new Error(`PG SQL must not contain raw '?' placeholders: ${sql}`);
    if (sql.includes("pg_advisory_xact_lock")) return [{ pg_advisory_xact_lock: "" }];
    const sqliteSql = sql.replace(/\$(\d+)/g, "?");
    if (/ON CONFLICT\s*\([^)]+\)\s*DO NOTHING\s*RETURNING\s*\*/i.test(sqliteSql)) {
      const insertSql = sqliteSql
        .replace(/^INSERT INTO/i, "INSERT OR IGNORE INTO")
        .replace(/\s+ON CONFLICT\s*\([^)]+\)\s*DO NOTHING\s*RETURNING\s*\*/i, "");
      const info = db.db.prepare(insertSql).run(params);
      if (Number(info?.changes ?? 0) === 0) return [];
      return db.all("SELECT * FROM relations WHERE id=?", [params[0]]);
    }
    if (/^\s*SELECT\b/i.test(sqliteSql)) {
      return db.all(sqliteSql, params as any[]);
    }
    db.db.prepare(sqliteSql).run(params);
    return [];
  };
  const mgr: any = {
    connection: { options: { type: "postgres", url } },
    async query(sql: string, params: unknown[] = []) {
      return execSql(sql, params);
    },
  };
  const ds: any = {
    options: { type: "postgres", url },
    async query(sql: string, params: unknown[] = []) {
      return execSql(sql, params);
    },
    async transaction(fn: (m: any) => Promise<any>) {
      db.db.exec("BEGIN");
      try {
        const res = await fn(mgr);
        db.db.exec("COMMIT");
        return res;
      } catch (e) {
        db.db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { ds, executed };
}

function seedWorkspace(db: DB) {
  const now = "2026-12-01T00:00:00Z";
  db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", ["p1", "alpha", "q1", "active", now, now]);
  db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", ["p2", "beta", "q2", "active", now, now]);
  db.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t1", "p1", "main-tree", "", now]);
  db.run("INSERT INTO nodes(id,tree_id,key,name,kind,tier,created) VALUES(?,?,?,?,?,?,?)", ["n1", "t1", "root", "Root Node", "tech", 0, now]);
  db.run("INSERT INTO claims(id,project_id,text,status,confidence,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["c1", "p1", "claim one", "unverified", "B", "hc1", now, now]);
  db.run("INSERT INTO claims(id,project_id,text,status,confidence,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["c2", "p1", "claim two", "unverified", "B", "hc2", now, now]);
  db.run("INSERT INTO claims(id,project_id,text,status,confidence,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["c3", "p1", "claim three", "unverified", "B", "hc3", now, now]);
  db.run("INSERT INTO claims(id,project_id,text,status,confidence,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["c_beta", "p2", "beta claim", "unverified", "B", "hcb", now, now]);
  db.run("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,?,?,?,?,?,?,?,?)", ["tk1", "p1", "task", "Task One", "markdown", "", 1, now, now, "{}"]);
  db.run("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,?,?,?,?,?,?,?,?)", ["tk_beta", "p2", "task", "Task Beta", "markdown", "", 1, now, now, "{}"]);
  db.run("INSERT INTO kb_notes(id,title,body,origin,scope,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["k1", "KB One", "b1", "artifact:tk1", "", "hk1", now, now]);
  db.run("INSERT INTO kb_notes(id,title,body,origin,scope,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["k2", "KB Two", "b2", "artifact:tk1", "", "hk2", now, now]);
  db.run("INSERT INTO kb_notes(id,title,body,origin,scope,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["k_beta", "KB Beta", "b3", "artifact:tk_beta", "", "hkb", now, now]);
  db.run("INSERT INTO kb_notes(id,title,body,origin,scope,content_hash,created,updated) VALUES(?,?,?,?,?,?,?,?)", ["k_scoped", "KB Scoped", "b4", "", "other-scope", "hks", now, now]);
  db.run("INSERT INTO skills(id,name,description,created,updated) VALUES(?,?,?,?,?)", ["s1", "skill-one", "desc", now, now]);
}

function captureCtx() {
  let payload: any = undefined;
  const ctx: Ctx = {
    json: true,
    color: false,
    quiet: true,
    emitJson: (p: unknown) => { payload = p; },
    failJson: (message: string) => { payload = { error: message }; },
  };
  return { ctx, json: () => payload };
}

describe("#176 W1-L1: rel preflight & dialect helpers", () => {
  it("translates ? placeholders to $1..$n only in PG mode", () => {
    expect(toDialectSql("SELECT * FROM relations WHERE src_type=? AND src_id=?", true)).toBe(
      "SELECT * FROM relations WHERE src_type=$1 AND src_id=$2"
    );
    expect(toDialectSql("SELECT * FROM relations WHERE src_type=? AND src_id=?", false)).toBe(
      "SELECT * FROM relations WHERE src_type=? AND src_id=?"
    );
  });

  it("relPreflight validates usage without I/O and catches bad refs/args/flags", () => {
    expect(relPreflight("add", ["claim:c1", "node:root"], {})).toBeNull();
    expect(relPreflight("rm", ["claim:c1", "node:root"], { rel: "evidenced-by" })).toBeNull();
    expect(relPreflight("list", [], { src: "claim:c1", dst: "node:root", rel: "related" })).toBeNull();
    expect(relPreflight("", [], {})).toBeNull();
    expect(relPreflight("prune", [], { "dry-run": true })).toBeNull();

    expect(relPreflight("add", ["claim:c1"], {})).toMatch(/usage: rel add/);
    // Legacy contract (examples/demo.sh:297): extra positional args after <src> <dst> are ignored, not rc=2.
    expect(relPreflight("add", ["node:pb1", "claim:x", "related"], {})).toBeNull();
    expect(relPreflight("rm", ["claim:c1", "node:root", "extra"], {})).toBeNull();
    expect(relPreflight("add", ["notaref", "node:root"], {})).toMatch(/bad reference/);
    expect(relPreflight("add", ["bogus:123", "node:root"], {})).toMatch(/unknown reference type/);
    expect(relPreflight("add", ["claim:", "node:root"], {})).toMatch(/missing id/);
    expect(relPreflight("add", ["claim:c1", "node:root"], { rel: "" })).toMatch(/--rel needs/);
    expect(relPreflight("list", ["stray"], {})).toMatch(/usage: rel list/);
    expect(relPreflight("list", [], { src: "badref" })).toMatch(/bad reference/);
    expect(relPreflight("list", [], { dst: true })).toMatch(/--dst needs/);
    expect(relPreflight("prune", ["stray"], {})).toMatch(/usage: rel prune/);
    expect(relPreflight("prune", [], { "dry-run": "yes" })).toMatch(/--dry-run takes no value/);
    expect(relPreflight("bogus", [], {})).toMatch(/usage: rel/);
  });

  it("isPgRelWrite classifies add/rm/prune(apply) as writes and list/bare/prune(--dry-run) as read-only", () => {
    expect(isPgRelWrite("add", {})).toBe(true);
    expect(isPgRelWrite("rm", {})).toBe(true);
    expect(isPgRelWrite("prune", {})).toBe(true);
    expect(isPgRelWrite("prune", { "dry-run": true })).toBe(false);
    expect(isPgRelWrite("prune", { dry: true })).toBe(false);
    expect(isPgRelWrite("list", {})).toBe(false);
    expect(isPgRelWrite("", {})).toBe(false);
    expect(isPgRelWrite(undefined, {})).toBe(false);
  });
});

describe("#176 W1-L1: rel add/list/rm/prune SQLite vs PG-dialect parity", () => {
  const ormFixture = createWorkspaceOrmFixture();
  let dir = "";
  let sqliteDb: DB;
  let pgBackingDb: DB;
  let prevSession: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ygl-rel-pg-"));
    sqliteDb = new DB(join(dir, "sqlite.db"), { lock: false });
    pgBackingDb = new DB(join(dir, "pg-backing.db"), { lock: false });
    seedWorkspace(sqliteDb);
    seedWorkspace(pgBackingDb);
    prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "w1-l1-parity";
  });

  afterEach(async () => {
    await ormFixture.closeOrm();
    sqliteDb.close();
    pgBackingDb.close();
    if (prevSession === undefined) delete process.env.YGL_SESSION;
    else process.env.YGL_SESSION = prevSession;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function makeEnvs() {
    const { ds: pgDs, executed } = makePgDialectShim(pgBackingDb);
    const makeSqliteEnv = (ctx: any): any => ({
      home: dir,
      dbFile: join(dir, "sqlite.db"),
      ctx,
      db: sqliteDb,
      orm: ormFixture,
    });
    const makePgEnv = (ctx: any): any => ({
      home: dir,
      dbFile: join(dir, "unused.db"),
      pgUrl: "postgres://u:p@127.0.0.1:5432/ygl_rel_test",
      ctx,
      db: null,
      orm: {
        getOrm: async () => { throw new Error("PG path must never open SQLite ORM"); },
        getPgOrm: async () => pgDs,
      },
    });
    return { makeSqliteEnv, makePgEnv, executed };
  }

  it("add (including duplicate, cross-project hint, node/task/skill), list, rm, and prune match across SQLite and PG", async () => {
    const { makeSqliteEnv, makePgEnv, executed } = makeEnvs();

    // 1. rel add node:root task:tk1
    const sAdd = captureCtx();
    const pAdd = captureCtx();
    expect(await relRun(makeSqliteEnv(sAdd.ctx), "add", ["node:root", "task:tk1"], { flags: { rel: "tracked-by" } })).toBe(0);
    expect(await relRun(makePgEnv(pAdd.ctx), "add", ["node:root", "task:tk1"], { flags: { rel: "tracked-by" } })).toBe(0);
    expect(pAdd.json()).toMatchObject({ src: "node:n1", dst: "task:tk1", rel: "tracked-by", duplicate: false });
    expect(sAdd.json()).toMatchObject({ src: "node:n1", dst: "task:tk1", rel: "tracked-by", duplicate: false });
    expect(executed.some((e) => e.sql.includes("ON CONFLICT (src_type,src_id,dst_type,dst_id,rel) DO NOTHING RETURNING *"))).toBe(true);

    // 2. duplicate rel add returns duplicate: true with rc=0
    const sDup = captureCtx();
    const pDup = captureCtx();
    expect(await relRun(makeSqliteEnv(sDup.ctx), "add", ["node:root", "task:tk1"], { flags: { rel: "tracked-by" } })).toBe(0);
    expect(await relRun(makePgEnv(pDup.ctx), "add", ["node:root", "task:tk1"], { flags: { rel: "tracked-by" } })).toBe(0);
    expect(pDup.json().duplicate).toBe(true);
    expect(sDup.json().duplicate).toBe(true);

    // 3. cross-project hint matches on both backends
    const sXp = captureCtx();
    const pXp = captureCtx();
    expect(await relRun(makeSqliteEnv(sXp.ctx), "add", ["claim:c1", "claim:c_beta"], { flags: { rel: "related" } })).toBe(0);
    expect(await relRun(makePgEnv(pXp.ctx), "add", ["claim:c1", "claim:c_beta"], { flags: { rel: "related" } })).toBe(0);
    expect(pXp.json().cross_project).toEqual({ src: "alpha", dst: "beta" });
    expect(sXp.json().cross_project).toEqual({ src: "alpha", dst: "beta" });

    // 4. rel list with filters returns identical rows
    const sList = captureCtx();
    const pList = captureCtx();
    expect(await relRun(makeSqliteEnv(sList.ctx), "list", [], { flags: { src: "node:root", rel: "tracked-by" } })).toBe(0);
    expect(await relRun(makePgEnv(pList.ctx), "list", [], { flags: { src: "node:root", rel: "tracked-by" } })).toBe(0);
    expect(pList.json()).toEqual(sList.json());
    expect(pList.json()).toEqual([{
      src: "node:n1",
      dst: "task:tk1",
      rel: "tracked-by",
      src_display: "Root Node",
      dst_display: "Task One",
    }]);

    // 5. rel rm removes link; removing again returns rc=1
    const sRm = captureCtx();
    const pRm = captureCtx();
    expect(await relRun(makeSqliteEnv(sRm.ctx), "rm", ["claim:c1", "claim:c_beta"], { flags: { rel: "related" } })).toBe(0);
    expect(await relRun(makePgEnv(pRm.ctx), "rm", ["claim:c1", "claim:c_beta"], { flags: { rel: "related" } })).toBe(0);
    expect(pRm.json()).toEqual(sRm.json());

    const sRm2 = captureCtx();
    const pRm2 = captureCtx();
    expect(await relRun(makeSqliteEnv(sRm2.ctx), "rm", ["claim:c1", "claim:c_beta"], { flags: { rel: "related" } })).toBe(1);
    expect(await relRun(makePgEnv(pRm2.ctx), "rm", ["claim:c1", "claim:c_beta"], { flags: { rel: "related" } })).toBe(1);
    expect(pRm2.json().error).toEqual(sRm2.json().error);

    // 6. orphan prune --dry-run and apply
    sqliteDb.run("DELETE FROM artifacts WHERE id=?", ["tk1"]);
    pgBackingDb.run("DELETE FROM artifacts WHERE id=?", ["tk1"]);

    const sDry = captureCtx();
    const pDry = captureCtx();
    expect(await relRun(makeSqliteEnv(sDry.ctx), "prune", [], { flags: { "dry-run": true } })).toBe(0);
    expect(await relRun(makePgEnv(pDry.ctx), "prune", [], { flags: { "dry-run": true } })).toBe(0);
    expect(pDry.json().pruned).toBe(0);
    expect(pDry.json().dry_run).toBe(true);
    expect(pDry.json().rows).toHaveLength(1);
    expect(sDry.json().rows).toHaveLength(1);

    const sPrune = captureCtx();
    const pPrune = captureCtx();
    expect(await relRun(makeSqliteEnv(sPrune.ctx), "prune", [], { flags: {} })).toBe(0);
    expect(await relRun(makePgEnv(pPrune.ctx), "prune", [], { flags: {} })).toBe(0);
    expect(pPrune.json().pruned).toBe(1);
    expect(sPrune.json().pruned).toBe(1);
    expect(pgBackingDb.all("SELECT * FROM relations")).toHaveLength(0);
    expect(sqliteDb.all("SELECT * FROM relations")).toHaveLength(0);
    expect(pgBackingDb.all("SELECT * FROM events WHERE kind='rel.prune'")).toHaveLength(1);
    expect(executed.every((e) => !e.sql.includes("?"))).toBe(true);
  });

  it("enforces claim/kb superseded-by guards and kb deprecated self-relation guard identically on PG", async () => {
    const { makeSqliteEnv, makePgEnv, executed } = makeEnvs();
    const sEnv = makeSqliteEnv(captureCtx().ctx);
    const pEnv = makePgEnv(captureCtx().ctx);

    // Claim superseded-by: valid chain c1 -> c2
    await relAdd(sEnv, "claim:c1", "claim:c2", "superseded-by");
    await relAdd(pEnv, "claim:c1", "claim:c2", "superseded-by");
    expect(executed.some((e) => e.sql.includes("pg_advisory_xact_lock") && e.params[0] === "ygl:rel:superseded-by:claim")).toBe(true);

    // Claim superseded-by: cross-project rejected
    await expect(relAdd(sEnv, "claim:c2", "claim:c_beta", "superseded-by")).rejects.toThrow(/crosses projects/);
    await expect(relAdd(pEnv, "claim:c2", "claim:c_beta", "superseded-by")).rejects.toThrow(/crosses projects/);

    // Claim superseded-by: second replacement rejected
    await expect(relAdd(sEnv, "claim:c1", "claim:c3", "superseded-by")).rejects.toThrow(/already has a superseded-by/);
    await expect(relAdd(pEnv, "claim:c1", "claim:c3", "superseded-by")).rejects.toThrow(/already has a superseded-by/);

    // Claim superseded-by: cycle rejected
    await expect(relAdd(sEnv, "claim:c2", "claim:c1", "superseded-by")).rejects.toThrow(/close a cycle/);
    await expect(relAdd(pEnv, "claim:c2", "claim:c1", "superseded-by")).rejects.toThrow(/close a cycle/);

    // KB superseded-by: valid k1 -> k2, cross-project & cross-scope rejected, cycle rejected (uses dialect-aware kbSupersedeGuard)
    await relAdd(sEnv, "kb:k1", "kb:k2", "superseded-by");
    await relAdd(pEnv, "kb:k1", "kb:k2", "superseded-by");
    expect(executed.some((e) => e.sql.includes("pg_advisory_xact_lock") && e.params[0] === "ygl:rel:superseded-by:kb")).toBe(true);
    await expect(relAdd(sEnv, "kb:k2", "kb:k_beta", "superseded-by")).rejects.toThrow(/crosses projects/);
    await expect(relAdd(pEnv, "kb:k2", "kb:k_beta", "superseded-by")).rejects.toThrow(/crosses projects/);
    await expect(relAdd(sEnv, "kb:k2", "kb:k_scoped", "superseded-by")).rejects.toThrow(/crosses scopes/);
    await expect(relAdd(pEnv, "kb:k2", "kb:k_scoped", "superseded-by")).rejects.toThrow(/crosses scopes/);
    await expect(relAdd(sEnv, "kb:k2", "kb:k1", "superseded-by")).rejects.toThrow(/close a cycle/);
    await expect(relAdd(pEnv, "kb:k2", "kb:k1", "superseded-by")).rejects.toThrow(/close a cycle/);

    // KB deprecated non-self rejected
    await expect(relAdd(sEnv, "kb:k1", "kb:k2", "deprecated")).rejects.toThrow(/self-relation/);
    await expect(relAdd(pEnv, "kb:k1", "kb:k2", "deprecated")).rejects.toThrow(/self-relation/);

    expect(executed.every((e) => !e.sql.includes("?"))).toBe(true);
  });

  it("rel rm/list handle missing targets cleanly with rc=1 on both backends", async () => {
    const { makeSqliteEnv, makePgEnv } = makeEnvs();
    const sMiss = captureCtx();
    const pMiss = captureCtx();
    expect(await relRun(makeSqliteEnv(sMiss.ctx), "list", [], { flags: { src: "claim:missing" } })).toBe(1);
    expect(await relRun(makePgEnv(pMiss.ctx), "list", [], { flags: { src: "claim:missing" } })).toBe(1);
    expect(pMiss.json().error).toEqual(sMiss.json().error);
    expect(pMiss.json().error).toContain("claim not found: missing");
  });

  it("PG list orders newest-created first (ORDER BY created DESC,id DESC) and never falls back to global current_tree", async () => {
    const { makeSqliteEnv, makePgEnv, executed } = makeEnvs();
    // M8: explicit DESC ordering by created timestamp on PG
    pgBackingDb.run("INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES(?,?,?,?,?,?,1,?)", ["r_old", "claim", "c1", "claim", "c2", "related", "2026-01-01T00:00:00Z"]);
    pgBackingDb.run("INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES(?,?,?,?,?,?,1,?)", ["r_new", "claim", "c2", "claim", "c3", "related", "2026-12-01T00:00:00Z"]);
    const pList = captureCtx();
    expect(await relRun(makePgEnv(pList.ctx), "list", [], { flags: {} })).toBe(0);
    expect(pList.json().map((r: any) => r.src)).toEqual(["claim:c2", "claim:c1"]);
    expect(executed.some((e) => /ORDER BY created DESC,\s*id DESC/i.test(e.sql))).toBe(true);

    // M9: with 2 trees and only global current_tree set (no YGL_TREE, no session key), SQLite resolves it but PG refuses without querying global current_tree
    const now = "2026-12-01T00:00:00Z";
    sqliteDb.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t2", "p1", "second-tree", "", now]);
    pgBackingDb.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t2", "p1", "second-tree", "", now]);
    sqliteDb.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_tree','main-tree')");
    pgBackingDb.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_tree','main-tree')");
    const prevTree = process.env.YGL_TREE;
    delete process.env.YGL_TREE;
    try {
      const sAdd = captureCtx();
      const pAdd = captureCtx();
      executed.length = 0;
      expect(await relRun(makeSqliteEnv(sAdd.ctx), "add", ["node:root", "task:tk1"], { flags: { rel: "tracked-by" } })).toBe(0);
      expect(await relRun(makePgEnv(pAdd.ctx), "add", ["node:root", "task:tk1"], { flags: { rel: "tracked-by" } })).toBe(1);
      expect(pAdd.json().error).toContain("no current tree");
      expect(executed.some((e) => e.sql.includes("'current_tree'") || e.params?.[0] === "current_tree")).toBe(false);
    } finally {
      if (prevTree !== undefined) process.env.YGL_TREE = prevTree;
    }
  });

  it("SQLite subsession inherits parent session tree selection over global current_tree and when global is absent", async () => {
    const { makeSqliteEnv } = makeEnvs();
    const now = "2026-12-01T00:00:00Z";
    sqliteDb.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t2", "p1", "beta-tree", "", now]);
    sqliteDb.run("INSERT INTO nodes(id,tree_id,key,name,kind,tier,created) VALUES(?,?,?,?,?,?,?)", ["n_beta_root", "t2", "root", "Beta Root", "tech", 1, now]);
    sqliteDb.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_tree@lead','main-tree')");
    sqliteDb.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_tree','beta-tree')");
    const prevTree = process.env.YGL_TREE;
    const prevSession = process.env.YGL_SESSION;
    delete process.env.YGL_TREE;
    process.env.YGL_SESSION = "lead/job1";
    try {
      // With global pointing to beta-tree, child session lead/job1 must inherit parent lead -> main-tree (n1, not n_beta_root)
      const add1 = captureCtx();
      expect(await relRun(makeSqliteEnv(add1.ctx), "add", ["node:root", "kb:k1"], { flags: { rel: "related" } })).toBe(0);
      expect(add1.json().src).toBe("node:n1");

      // With global current_tree removed, child session lead/job1 still inherits parent lead -> main-tree
      sqliteDb.run("DELETE FROM meta WHERE key='current_tree'");
      const list1 = captureCtx();
      expect(await relRun(makeSqliteEnv(list1.ctx), "list", [], { flags: { src: "node:root" } })).toBe(0);
      expect(list1.json()).toHaveLength(1);
      expect(list1.json()[0].src).toBe("node:n1");
    } finally {
      if (prevTree !== undefined) process.env.YGL_TREE = prevTree;
      else delete process.env.YGL_TREE;
      if (prevSession !== undefined) process.env.YGL_SESSION = prevSession;
      else delete process.env.YGL_SESSION;
    }
  });

  it("PG subsession inherits parent session tree selection via sessionChain without falling back to global current_tree", async () => {
    const { makePgEnv, executed } = makeEnvs();
    const now = "2026-12-01T00:00:00Z";
    pgBackingDb.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t2", "p1", "beta-tree", "", now]);
    pgBackingDb.run("INSERT INTO nodes(id,tree_id,key,name,kind,tier,created) VALUES(?,?,?,?,?,?,?)", ["n_beta_root", "t2", "root", "Beta Root", "tech", 1, now]);
    pgBackingDb.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_tree@lead','main-tree')");
    pgBackingDb.run("INSERT OR REPLACE INTO meta(key,value) VALUES('current_tree','beta-tree')");
    const prevTree = process.env.YGL_TREE;
    const prevSession = process.env.YGL_SESSION;
    delete process.env.YGL_TREE;
    process.env.YGL_SESSION = "lead/job1";
    try {
      executed.length = 0;
      const pAdd = captureCtx();
      expect(await relRun(makePgEnv(pAdd.ctx), "add", ["node:root", "kb:k1"], { flags: { rel: "related" } })).toBe(0);
      expect(pAdd.json().src).toBe("node:n1");
      expect(executed.some((e) => e.params?.[0] === "current_tree@lead/job1")).toBe(true);
      expect(executed.some((e) => e.params?.[0] === "current_tree@lead")).toBe(true);
      expect(executed.some((e) => e.params?.[0] === "current_tree")).toBe(false);

      // Unrelated subsession with no ancestor selection must still fail without falling back to global current_tree
      process.env.YGL_SESSION = "other/job2";
      executed.length = 0;
      const pFail = captureCtx();
      expect(await relRun(makePgEnv(pFail.ctx), "add", ["node:root", "kb:k2"], { flags: { rel: "related" } })).toBe(1);
      expect(pFail.json().error).toContain("no current tree");
      expect(executed.some((e) => e.params?.[0] === "current_tree")).toBe(false);
    } finally {
      if (prevTree !== undefined) process.env.YGL_TREE = prevTree;
      else delete process.env.YGL_TREE;
      if (prevSession !== undefined) process.env.YGL_SESSION = prevSession;
      else delete process.env.YGL_SESSION;
    }
  });

  it("PG ON CONFLICT DO NOTHING race returns duplicate:true without writing a second event", async () => {
    // M16: simulate concurrent writer inserting the relation between pre-check SELECT and INSERT ON CONFLICT
    pgBackingDb.run("INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES(?,?,?,?,?,?,1,?)", ["r_race", "claim", "c1", "claim", "c2", "related", "2026-12-01T00:00:00Z"]);
    const { ds } = makePgDialectShim(pgBackingDb);
    let skippedFirstSelect = false;
    const racingDs: any = {
      options: ds.options,
      async transaction(fn: (m: any) => Promise<any>) {
        return ds.transaction(async (mgr: any) => {
          const racingMgr = {
            connection: mgr.connection,
            async query(sql: string, params: unknown[] = []) {
              if (!skippedFirstSelect && sql.startsWith("SELECT * FROM relations WHERE src_type=")) {
                skippedFirstSelect = true;
                return [];
              }
              return mgr.query(sql, params);
            },
          };
          return fn(racingMgr);
        });
      },
    };
    const res = await relAdd(
      { home: dir, dbFile: join(dir, "unused.db"), pgUrl: "postgres://u:p@127.0.0.1:5432/ygl_rel_test", ctx: captureCtx().ctx, db: null, orm: { getOrm: async () => { throw new Error("unexpected"); }, getPgOrm: async () => racingDs } } as any,
      "claim:c1",
      "claim:c2",
      "related"
    );
    expect(res.duplicate).toBe(true);
    expect(res.row.id).toBe("r_race");
    expect(pgBackingDb.all("SELECT * FROM events WHERE kind='rel.add'")).toHaveLength(0);
  });
});
