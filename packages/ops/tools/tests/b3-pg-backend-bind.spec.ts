/**
 * PgTsvectorBackend parameter binding (#479 review).
 *
 * The SQL carries one placeholder for the WHERE match, one for the ts_rank_cd
 * ranking and one for LIMIT. The B3 golden spec checks the generated SQL with a
 * recording stub, which never notices an under-bound statement, so the token was
 * passed once for two placeholders since b557a4b5. These cases count placeholders
 * against bound values (no database needed) and, when B8_TEST_PG_ADMIN_URL is set,
 * execute the statement on a real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { PgTsvectorBackend, SqliteFts5Backend } from "../../../core/database/src/search";
import { ngram, pgTsQuery } from "../../../core/text/src/text";

const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const CASES: Array<{ q: string; where?: string; params?: unknown[] }> = [
  { q: "账单" },
  { q: "invoice" },
  { q: "账单 invoice" },
  { q: "invoice-review" },
  { q: "不存在的词xyz" },
  { q: "invoice", where: "n.kind=?", params: ["note"] },
];

function countPlaceholders(sql: string): number {
  return (sql.match(/\?/g) || []).length;
}

describe("PgTsvectorBackend binds one value per placeholder", () => {
  for (const c of CASES) {
    it(JSON.stringify(c.q) + (c.where ? " with a where clause" : "") + " binds as many values as placeholders", async () => {
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const backend = new PgTsvectorBackend(async (sql, params) => {
        calls.push({ sql, params });
        return [];
      }, "notes_fts", "notes n ON n.id=f.id", c.where, c.params);
      await backend.search(c.q, 10);
      const queries = backend.tokens(c.q).map(pgTsQuery).filter(Boolean);
      expect(queries.length).toBeGreaterThan(0);
      expect(calls).toHaveLength(queries.length);
      for (const [index, call] of calls.entries()) {
        expect(countPlaceholders(call.sql)).toBe(call.params.length);
        // the WHERE match and the ranking must receive the same legal tsquery
        const tokens = (call.sql.match(/to_tsquery\('simple', \?\)/g) || []).length;
        expect(tokens).toBe(2);
        const query = queries[index];
        expect(call.params).toEqual([query, ...(c.params ?? []), query, 10]);
      }
    });
  }

  it("skips a token that has nothing searchable instead of sending an empty tsquery", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const backend = new PgTsvectorBackend(async (sql, params) => {
      calls.push({ sql, params });
      return [];
    }, "notes_fts", "notes n ON n.id=f.id");
    expect(await backend.search("---", 10)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

const realPg = adminUrl
  ? describe
  : describe.skip;

realPg("PgTsvectorBackend on a real PostgreSQL (B8 entry)", () => {
  let client: Client | undefined;
  let sqliteDb: DatabaseSync | undefined;
  let dir = "";
  // One SQLite fixture for the whole block: the tmpdir guard (#227) fails the run on leftovers.
  let sqlite: SqliteFts5Backend;
  let pg: PgTsvectorBackend;
  const dbName = "b3_backend_" + process.pid.toString(36);

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try { await admin.query('CREATE DATABASE "' + dbName + '"'); } finally { await admin.end(); }
    const target = new URL(adminUrl);
    target.pathname = "/" + dbName;
    client = new Client({ connectionString: target.toString() });
    await client.connect();
    await client.query("CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, ngram_tsv tsvector)");
    // PgTsvectorBackend's SQL refers to the tsvector through the bare alias `_tsv`, so the
    // table it is given must expose a `_tsv` column: a view over notes provides it.
    await client.query("CREATE VIEW notes_search AS SELECT id, ngram_tsv AS _tsv FROM notes");
    const seed: Array<[string, string]> = [
      ["n1", "账单核对"],
      ["n2", "invoice review"],
      ["n3", "账单 invoice 对照"],
      ["n4", "无关笔记"],
    ];
    for (const [id, title] of seed) {
      await client.query("INSERT INTO notes (id, title, ngram_tsv) VALUES ($1, $2, to_tsvector('simple', $3))", [id, title, ngram(title)]);
    }

    dir = mkdtempSync(join(tmpdir(), "b3-backend-"));
    const db = new DatabaseSync(join(dir, "b3.db"));
    db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, body TEXT)");
    db.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(id UNINDEXED, title, ngram, tokenize='unicode61')");
    for (const [id, title] of [["n1", "账单核对"], ["n2", "invoice review"], ["n3", "账单 invoice 对照"], ["n4", "无关笔记"]]) {
      db.prepare("INSERT INTO notes (id, title, body) VALUES (?, ?, ?)").run(id, title, "");
      db.prepare("INSERT INTO notes_fts (id, title, ngram) VALUES (?, ?, ?)").run(id, title, ngram(title));
    }
    // The FTS backend takes a prepare()/all() face, not node:sqlite itself (same adapter as the B3 golden spec).
    sqlite = new SqliteFts5Backend(
      {
        prepare: (sql) => {
          const st = db.prepare(sql);
          return { all: (params: unknown[]) => st.all(...(params as never[])), finalize: () => { try { st.finalize?.(); } catch { /* already finalised */ } } };
        },
      },
      "notes_fts",
      "notes n ON n.id=f.id",
    );
    sqliteDb = db;
    pg = new PgTsvectorBackend(queryFn, "notes_search", "notes n ON n.id=f.id");
  }, 60_000);

  afterAll(async () => {
    if (client) { await client.end(); }
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try { await admin.query('DROP DATABASE IF EXISTS "' + dbName + '"'); } finally { await admin.end(); }
    sqliteDb?.close();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }, 60_000);

  // queryFn converts ? to $n the same way the product's PG driver does.
  const queryFn = async (sql: string, params: unknown[]) => {
    let i = 0;
    const text = sql.replace(/\?/g, () => "$" + ++i);
    return (await client!.query(text, params as never)).rows;
  };

  it("binds SELECT rank before two WHERE filters on PostgreSQL", async () => {
    // The unfiltered query matches n2 and n3. The filters must leave only n2,
    // and the rank must still use the search token rather than a filter value.
    const filtered = new PgTsvectorBackend(
      queryFn, "notes_search", "notes n ON n.id=f.id", "n.id = ? AND n.id <> ?", ["n2", "n4"],
    );
    const hits = await filtered.search("invoice", 10);
    expect(hits.map((hit) => hit.id)).toEqual(["n2"]);
    expect(hits[0].score).toBeLessThan(0);
  });

  for (const q of ["账单", "invoice", "账单 invoice", "invoice-review", "不存在的词xyz"]) {
    it(JSON.stringify(q) + " executes and matches the SQLite hit set", async () => {
      const want = (await sqlite.search(q, 10)).map((h) => h.id).sort();
      const got = (await pg.search(q, 10)).map((h) => h.id).sort();
      expect(got).toEqual(want);
      // "不存在的词xyz" is the golden set's deliberate zero-hit query; every other query must hit.
      if (q === "不存在的词xyz") expect(want).toEqual([]);
      else expect(want.length).toBeGreaterThan(0);
    }, 60_000);
  }
});

