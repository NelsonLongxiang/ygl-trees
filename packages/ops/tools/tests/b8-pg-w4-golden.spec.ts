/**
 * #176 W4: real-PG golden search parity — the 9-cell acceptance matrix.
 *
 * 3 commands (kb search / node search / skill match) x 3 queries (Chinese, English,
 * compound) on ONE fixture, run on SQLite and on PG migrated from that same fixture,
 * with --json. This is the in-tree home of the matrix the supervisor seat
 * ran ad hoc on master e3d94b48 (issue #176, "W4 真 PG 搜索黄金对照", which used --limit 3 and
 * read the first three rows); until now the
 * only W4 suite in the tree was the offline source-shape gate (w4-pg-search-gate, 8
 * tests that never touch a database).
 *
 * What is compared per cell, and why:
 *  - the SET of ids returned: recall must be identical on both backends (whole result);
 *  - hit scores for kb search and (matched, title_matched) for nodes and skills;
 *  - the projection keys: identical (PG may add no key that SQLite lacks, and vice versa).
 * What is deliberately NOT required to be identical:
 *  - ORDER among rows that tie on (matched, title_matched): SQLite breaks ties on bm25 ASC,
 *    PG on ts_rank_cd DESC — registered as docs/pg-compat-drift.md #11. A top-3 taken across
 *    a tie rung can therefore list different ids; the test proves each displaced id is present
 *    on both sides on the same rung and prints the delta.
 *  - bm25 / ts_rank_cd values: different relevance formulas by construction.
 *
 * Fixture (verbatim from the supervisor's post) is written through the REAL write services
 * on SQLite (kb add / node add) so the FTS5 shadow tables and ngram are populated exactly
 * as a user workspace would have them. skill add has no PG write path yet, so skills are
 * seeded directly and their skills_fts shadow row is written with the same ngram() input
 * the skill write service uses. PG is then produced by the official migrateToPg.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { ngram } from "../../../core/text/src/text";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let dir = "", sqHome = "", pgHome = "", sqDbPath = "", target = "", dbName = "";
let admin: any, client: any;

const PROJECT = "w4-fixture";
const TREE = "w4-fixture";
const SESSION = "b8-w4-golden";

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_TREE", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};

function cli(backend: "pg" | "sqlite", args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20_000,
    env: {
      ...cleanEnv(),
      YGL_HOME: backend === "pg" ? pgHome : sqHome,
      ...(backend === "pg" ? { YGL_DB_URL: target } : {}),
      YGL_NO_UPDATE_CHECK: "1",
      ...overrides,
    },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

/** The six synthetic records of the supervisor's fixture. */
const RECORDS = [
  { key: "w4-zh",    title: "账单核对",          body: "本期账单金额与流水核对，差额为零" },
  { key: "w4-en",    title: "invoice review",    body: "invoice amount matches the settlement ledger" },
  { key: "w4-mix",   title: "账单 invoice 对照", body: "中英混合的账单 invoice 复核记录" },
  { key: "w4-zh2",   title: "账单摘要",          body: "账单 账单 账单" },
  { key: "w4-en2",   title: "invoice export",    body: "invoice invoice invoice" },
  { key: "w4-other", title: "独立计划",          body: "unrelated planning record" },
];
const QUERIES = ["账单", "invoice", "账单 invoice"];

describe.skipIf(!adminUrl)("#176 W4 real-PG golden search parity (9 cells)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-w4-golden-"));
    sqHome = join(dir, "sq-home"); mkdirSync(sqHome, { recursive: true });
    pgHome = join(dir, "pg-home"); mkdirSync(pgHome, { recursive: true });

    dbName = "b8_w4_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();

    // --- SQLite fixture, written by the real CLI so shadow tables are maintained. ---
    sqDbPath = join(sqHome, "ygl-trees.db");
    const run = (args: string[], o: Record<string, string> = {}) => { const r = cli("sqlite", args, { YGL_SESSION: SESSION, YGL_PROJECT: PROJECT, ...o }); expect(r.rc, r.text).toBe(0); return r; };
    // An empty YGL_HOME has no database yet; db init creates the schema, the FTS5 shadow
    // tables and the built-in skills (built-ins are excluded from skill match below).
    run(["db", "init", "--json"], { YGL_SESSION: "" });
    run(["project", "new", PROJECT, "-q", "w4 golden fixture", "--json"]);
    run(["tree", "new", TREE, "--json"]);
    run(["tree", "use", TREE, "--json"]);
    for (const rec of RECORDS) {
      run(["kb", "add", "--title", rec.title, "--body", rec.body, "--json"]);
      run(["node", "add", rec.key, "--name", rec.title, "--json"]);
    }
    // Skills: no PG write path for skill add, so seed the SQLite row and its FTS shadow row
    // with the same ngram() input the skill write service uses (name description tags).
    const db = new DB(sqDbPath, { lock: false });
    try {
      // db init imported the built-in skills; the supervisor's fixture has none, and one
      // built-in (ygl-trees-eval-gates) mentions "invoice" in its description. Both skill
      // match faces only read enabled=1, so disabling them keeps the comparison to the six.
      db.run("UPDATE skills SET enabled=0 WHERE name NOT LIKE ?", ["sk_%"]);
      for (const rec of RECORDS) {
        const id = "sk_" + rec.key;
        const desc = rec.title + " " + rec.body;
        db.run(
          "INSERT INTO skills(id,name,description,body,tags,version,origin,enabled,hits,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          [id, rec.key, desc, rec.body, "", "1.0.0", "manual", 1, 0, "", "2026-01-01", "2026-01-01"],
        );
        db.run("INSERT INTO skills_fts(id,name,description,tags,ngram) VALUES(?,?,?,?,?)", [id, rec.key, desc, "", ngram(rec.key + " " + desc + " ")]);
      }
    } finally { db.close(); }

    // --- PG from the same fixture via the official migration. ---
    const seed = new DB(sqDbPath, { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
    client = new Client({ connectionString: target }); await client.connect();
    // PG business reads need a binding; one config write establishes it (and nothing else).
    const bind = cli("pg", ["config", "set", "search.limit", "20", "--json"], { YGL_SESSION: SESSION, YGL_PROJECT: PROJECT });
    expect(bind.rc, bind.text).toBe(0);
  }, 90_000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const search = (backend: "pg" | "sqlite", cmd: "kb" | "node" | "skill", q: string, limit = 20) => {
    const subcommand = cmd === "skill" ? "match" : "search";
    const args = [cmd, subcommand, q, "--json"];
    // Node search has a fixed default of 20. KB and skills can also be checked at top 3.
    if (cmd !== "node") args.push("--limit", String(limit));
    const result = cli(backend, args, { YGL_SESSION: SESSION, YGL_PROJECT: PROJECT });
    expect(result.rc, backend + " " + result.text).toBe(0);
    const rows = JSON.parse(result.out);
    expect(Array.isArray(rows), backend + " JSON array").toBe(true);
    return rows as Record<string, unknown>[];
  };

  function compareRows(cmd: "kb" | "node" | "skill", rows: Record<string, unknown>[]) {
    return rows.map((row) => {
      const id = cmd === "node" ? row.key : row.id;
      expect(typeof id).toBe("string");
      const fields = { ...row };
      if (cmd === "kb") {
        // SQLite increments reuse during searches. Compare the field's shape and the hit score.
        expect(Number.isInteger(row.reuse)).toBe(true);
        expect(typeof row.score).toBe("string");
        expect(Number(row.score)).toBeLessThan(0);
        delete fields.reuse;
      } else {
        expect(Number.isInteger(row.matched)).toBe(true);
        expect(Number.isInteger(row.title_matched)).toBe(true);
        if (cmd === "skill") {
          expect(typeof row.bm25).toBe("number");
          delete fields.bm25;
        }
      }
      return {
        id: String(id),
        fields,
        keys: Object.keys(row).sort(),
        rank: cmd === "kb" ? [Number(row.score)] : [row.matched, row.title_matched],
      };
    });
  }

  for (const cmd of ["kb", "node", "skill"] as const) for (const q of QUERIES) {
    const label = cmd + (cmd === "skill" ? " match " : " search ") + JSON.stringify(q);
    it(label + " agrees on recall, projection and hit counts", () => {
      const pg = compareRows(cmd, search("pg", cmd, q));
      const sq = compareRows(cmd, search("sqlite", cmd, q));
      const expectedCount = q === "账单 invoice" ? 5 : 3;
      expect(sq).toHaveLength(expectedCount);
      const byId = (rows: typeof pg) => Object.fromEntries(rows.map((row) => [row.id, row]));
      const expected = byId(sq);
      expect(byId(pg), "all rows, matched by id").toEqual(expected);
      expect(pg.map((row) => row.rank), "hit-count order").toEqual(sq.map((row) => row.rank));

      const ranks = pg.slice(0, 3).map((row) => row.rank);
      const top = (backend: "pg" | "sqlite", rows: typeof pg) =>
        cmd === "node" ? rows.slice(0, 3) : compareRows(cmd, search(backend, cmd, q, 3));
      const pgTop = top("pg", pg), sqTop = top("sqlite", sq);
      for (const rows of [pgTop, sqTop]) {
        expect(rows.map((row) => row.rank), "top-3 hit-count order").toEqual(ranks);
        for (const row of rows) expect(row).toEqual(expected[row.id]);
      }
      // The last relevance sort can pick different rows with the same hit counts.
      const ids = (rows: typeof pg) => rows.map((row) => row.id).join(",");
      if (ids(pgTop) !== ids(sqTop)) {
        console.log("W4 top-3 " + label + ": SQLite=[" + ids(sqTop) + "] PG=[" + ids(pgTop) + "] ranks=" + JSON.stringify(ranks));
      }
    });
  }

  it("the fixture really exercises FTS on SQLite (no LIKE fallback) and PG has the same ngram index", async () => {
    const db = new DB(sqDbPath, { lock: false });
    try {
      expect((db.get("SELECT COUNT(*) AS n FROM kb_fts") as any).n).toBe(RECORDS.length);
      expect((db.get("SELECT COUNT(*) AS n FROM nodes_fts") as any).n).toBe(RECORDS.length);
      // 6 fixture rows plus the 12 built-ins db init imported (disabled above, invisible to match).
      expect((db.get("SELECT COUNT(*) AS n FROM skills_fts WHERE id LIKE 'sk_w4-%'") as any).n).toBe(RECORDS.length);
      expect((db.get("SELECT COUNT(*) AS n FROM skills WHERE enabled=1") as any).n).toBe(RECORDS.length);
    } finally { db.close(); }
    for (const t of ["kb_notes", "nodes", "skills"]) {
      const r = await client.query("SELECT COUNT(*)::int AS n FROM " + t + " WHERE ngram_tsv IS NOT NULL");
      expect(r.rows[0].n, t + " rows with ngram_tsv").toBeGreaterThan(0);
    }
  });

  it("reports the W4.2 boundary before setting up a PG workspace", () => {
    const emptyHome = mkdtempSync(join(dir, "claim-search-"));
    const refusal = cli("pg", ["research", "claim", "search", "账单", "--json"], { YGL_HOME: emptyHome });
    expect(refusal.rc, refusal.text).toBe(2);
    expect(JSON.parse(refusal.out)).toEqual({
      error: "Claim full-text search is unavailable on both SQLite and PostgreSQL. Use research claim list or show.",
    });
    expect(readdirSync(emptyHome)).toEqual([]);

    const doctor = cli("pg", ["doctor", "--json"], { YGL_SESSION: SESSION });
    expect(doctor.rc, doctor.text).toBe(0);
    expect(JSON.parse(doctor.out)).toContainEqual(expect.objectContaining({ name: "claims_fulltext", status: "skip" }));
  });
});
