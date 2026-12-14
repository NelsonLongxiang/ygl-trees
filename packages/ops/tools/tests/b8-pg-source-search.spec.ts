/**
 * #176 W1-R2: `research source search` on real PostgreSQL (official migration).
 *
 * The SQLite path searches the FTS5 shadow table; PG searches the generated
 * `sources.ngram_tsv` column. Both derive from the same `ngram` text, so the same
 * fixture must give the same answer on both backends. One SQLite seed is migrated
 * to PG (the migration recomputes `sources.ngram` from title/abstract/content/tags, exactly
 * as the `source add` write does), then every query runs on both and is compared:
 *  - through the real CLI (`--json`: id, title, rel, conf, tags, score);
 *  - in-process on the store, for the full row contract (score, bm25, matched,
 *    title_matched) and the documented ranking differences.
 * Supply an isolated admin URL; the suite creates/drops its own random database.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { ngram, sha1 } from "../../../core/text/src/text";
import { migrateToPg } from "../src/pgsync";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", sqHome = "", sqDbPath = "", target = "", dbName = "";
let admin: any, client: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const withPg = target && overrides.YGL_DB_URL !== "";
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1", ...(withPg ? { YGL_DB_URL: target } : {}), ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
const json = (r: ReturnType<typeof cli>) => { expect(r.rc, r.text).toBe(0); return JSON.parse(r.out); };
const state = async () => (await client.query("SELECT (SELECT COUNT(*)::int AS n FROM events) AS events, (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM sources s) AS sources")).rows[0];

/** Built per call: the paths come from beforeAll, after the describe body has run. */
const PG_OPTS = () => ({ YGL_SESSION: "src-search", YGL_PROJECT: "srcp" });
const SQ_OPTS = () => ({ YGL_DB_URL: "", YGL_HOME: sqHome, YGL_PROJECT: "srcp" });
const search = (q: string, onPg: boolean) => json(cli(["research", "source", "search", q, "--json"], onPg ? PG_OPTS() : SQ_OPTS()));

const byId = <T extends { id: string }>(rows: T[]): T[] => [...rows].sort((a, b) => a.id.localeCompare(b.id));

/** Raw store rows from either backend. */
async function searchStore(q: string, onPg: boolean): Promise<any[]> {
  if (onPg) {
    const store = new AsyncResearchStore(target);
    try { return await store.sourceSearch("p1", q); } finally { await store.close(); }
  }
  const db = new DB(sqDbPath, { lock: false });
  try { return await new AsyncResearchStore(db, "explicit-sqlite").sourceSearch("p1", q); } finally { db.close(); }
}

describe.skipIf(!adminUrl)("B8 #176 W1 source search on PG (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-source-search-"));
    home = join(dir, "home"); mkdirSync(home, { recursive: true });
    dbName = "b8_source_search_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();
    // The SQLite twin keeps the seed file, so both backends read the same rows.
    sqHome = join(dir, "sq-home"); mkdirSync(sqHome, { recursive: true });
    sqDbPath = join(sqHome, "ygl-trees.db");
    // Only the source-add write service maintains the FTS5 shadow table (writes.ts ftsShadow), so the
    // seed writes the same shadow row with the same ngram() input. Without it SQLite answers from
    // its LIKE fallback and the comparison would never exercise its FTS path.
    // sources.url_hash is NOT NULL, and (project_id, url_hash) is UNIQUE: the write
    // side stores sha1(url) and makes a repeated URL idempotent, so each row uses its own.
    const seed = new DB(sqDbPath, { lock: false });
    try {
      seed.exec("INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p1','srcp','q','active','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p2','other','q','active','2026-01-01','2026-01-01')");
      // Title hit, abstract-only hit, a title carrying two query tokens (title boost),
      // an unrelated row, and the same words in ANOTHER project (must never be returned).
      seed.run(`INSERT INTO sources (id,project_id,url,url_hash,title,abstract,engine,relevance,confidence,tags,retrieved_at,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ["s_title", "p1", "https://example.test/ledger", sha1("https://example.test/ledger"), "Ledger reconciliation guide", "", "manual", 4, "A", "finance", "2026-01-02", "2026-01-02"]);
      seed.run("INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", ["s_title", "Ledger reconciliation guide", "", "", ngram("Ledger reconciliation guide   finance")]);
      seed.run(`INSERT INTO sources (id,project_id,url,url_hash,title,abstract,engine,relevance,confidence,tags,retrieved_at,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ["s_abs", "p1", "https://example.test/invoice", sha1("https://example.test/invoice"), "Quarterly notes", "how the ledger totals reconcile with the bank", "manual", 3, "B", "", "2026-01-03", "2026-01-03"]);
      seed.run("INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", ["s_abs", "Quarterly notes", "how the ledger totals reconcile with the bank", "", ngram("Quarterly notes how the ledger totals reconcile with the bank")]);
      seed.run(`INSERT INTO sources (id,project_id,url,url_hash,title,abstract,engine,relevance,confidence,tags,retrieved_at,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ["s_both", "p1", "https://example.test/both", sha1("https://example.test/both"), "Ledger reconciliation checklist", "", "manual", 2, "C", "", "2026-01-04", "2026-01-04"]);
      seed.run("INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", ["s_both", "Ledger reconciliation checklist", "", "", ngram("Ledger reconciliation checklist ")]);
      seed.run(`INSERT INTO sources (id,project_id,url,url_hash,title,abstract,engine,relevance,confidence,tags,retrieved_at,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ["s_off", "p1", "https://example.test/off", sha1("https://example.test/off"), "Unrelated hiring plan \u005c archive", "", "manual", 5, "A", "", "2026-01-05", "2026-01-05"]);
      seed.run("INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", ["s_off", "Unrelated hiring plan \u005c archive", "", "", ngram("Unrelated hiring plan \u005c archive")]);
      seed.run(`INSERT INTO sources (id,project_id,url,url_hash,title,abstract,engine,relevance,confidence,tags,retrieved_at,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ["s_foreign", "p2", "https://example.test/foreign", sha1("https://example.test/foreign"), "Ledger reconciliation in another project", "", "manual", 5, "A", "", "2026-01-06", "2026-01-06"]);
      seed.run("INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", ["s_foreign", "Ledger reconciliation in another project", "", "", ngram("Ledger reconciliation in another project ")]);
      await migrateToPg(seed, target);
    } finally { seed.close(); }
    client = new Client({ connectionString: target }); await client.connect();
    // PG business reads require meta.backend_binding; one PG write command establishes it.
    const bind = cli(["config", "set", "search.limit", "20", "--json"], { YGL_SESSION: "b8-source-search" });
    expect(bind.rc, bind.text).toBe(0);
  }, 60000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("returns the same rows and hit scores as SQLite for a title hit", () => {
    const pg = search("ledger", true), sq = search("ledger", false);
    expect(byId(pg)).toEqual(byId(sq));
    // Three rows of this project match; the other project and the unrelated row do not.
    expect([...pg].map((r: any) => r.id).sort()).toEqual(["s_abs", "s_both", "s_title"]);
    // Title-substring hits outrank the abstract-only hit on both backends.
    for (const rows of [pg, sq]) {
      expect(rows.at(-1)?.id).toBe("s_abs");
    }
    // score is the same negative hit count on both backends.
    for (const r of pg) expect(Number(r.score)).toBeLessThanOrEqual(-1);
  });

  it("returns the full row contract on both backends: identical except the registered title_matched count", async () => {
    // The fixture checks matching and presentation. The ranking engines and
    // title boost counts can differ, as documented in pg-compat-drift.md #14.
    const SAME = ["id", "title", "url", "relevance", "confidence", "tags", "score", "matched"];
    for (const q of ["ledger", "reconciliation checklist", "bank", "quarterly ledger totals reconcile"]) {
      const pg = byId(await searchStore(q, true)), sq = byId(await searchStore(q, false));
      expect(pg.map((r) => r.id), q).toEqual(sq.map((r) => r.id));
      expect(pg.length, q).toBeGreaterThan(0);
      const tokens = new Set(String(ngram(q)).split(/\s+/).filter(Boolean)).size;
      for (let i = 0; i < pg.length; i++) {
        for (const key of SAME) {
          expect(String(pg[i][key]), q + " / " + pg[i].id + " / " + key).toBe(String(sq[i][key]));
        }
        expect(typeof pg[i].bm25, q + " / bm25").toBe(typeof sq[i].bm25);
        // Both sides agree on WHETHER the title matched, and the counters stay in range.
        expect(pg[i].title_matched > 0, q + " / " + pg[i].id + " / title flag").toBe(sq[i].title_matched > 0);
        expect(sq[i].title_matched, q + " / sqlite counter").toBeLessThanOrEqual(tokens);
        expect(pg[i].title_matched, q + " / pg counter").toBeLessThanOrEqual(pg[i].matched);
      }
    }
    const q = "quarterly ledger totals reconcile";
    expect((await searchStore(q, false)).find((r) => r.id === "s_abs")?.title_matched).toBe(1);
    expect((await searchStore(q, true)).find((r) => r.id === "s_abs")?.title_matched).toBe(4);
    // A single matched token gives the same title boost in this fixture.
    for (const q of ["ledger", "bank", "hiring"]) {
      const pg = byId(await searchStore(q, true)), sq = byId(await searchStore(q, false));
      expect(pg.map((r) => [r.id, r.matched, r.title_matched, r.score]), q).toEqual(sq.map((r) => [r.id, r.matched, r.title_matched, r.score]));
    }
  });

  it("keeps project scoping and matches SQLite on fallback and empty results", () => {
    expect(search("ledger", true).map((r: any) => r.id)).not.toContain("s_foreign");
    // "hiring" reaches the unrelated row, so it proves the misses below are real misses.
    expect(search("hiring", true).map((r: any) => r.id)).toEqual(["s_off"]);
    for (const q of ["HIRIN", "\u005c"]) {
      const pg = search(q, true);
      expect(pg, q).toEqual(search(q, false));
      expect(pg, q).toMatchObject([{ id: "s_off", score: "-", tags: "" }]);
    }
    for (const q of ["zzz-no-such-word", "procurement"]) {
      expect(search(q, true), q).toEqual([]);
      expect(search(q, false), q).toEqual([]);
    }
  });

  it("is read-only on PG: no event row, no change to sources", async () => {
    const before = await state();
    search("ledger", true);
    await searchStore("reconciliation checklist", true);
    expect(await state()).toEqual(before);
  });

  it("refuses what it must: no session, missing text, and no project are command outcomes", () => {
    const noSession = cli(["research", "source", "search", "ledger", "--json"], { YGL_PROJECT: "srcp" });
    expect(noSession.rc).toBe(2);
    expect(noSession.text).toContain("YGL_SESSION");
    const missing = cli(["research", "source", "search", "--json"], PG_OPTS());
    expect(missing.rc).toBe(2);
    expect(missing.text).toContain("missing search text");
    const noProject = cli(["research", "source", "search", "ledger", "--json"], { YGL_SESSION: "src-search" });
    expect([1, 2]).toContain(noProject.rc);
    expect(noProject.text).toContain("project");
  });
});