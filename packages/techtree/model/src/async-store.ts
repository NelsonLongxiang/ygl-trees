/**
 * AsyncTreeStore — B1 first-batch async read facade (PG plan).
 *
 * Wraps the sync TreeStore read methods with async signatures, backed by
 * the AsyncDb interface. SQLite is zero-cost (Promise.resolve wrap); PG
 * (B2/B3) implements the same AsyncDb without touching call sites.
 *
 * Write paths stay on TreeStore/writes.ts (transactional services) —
 * conventions §五 boundary unchanged.
 *
 * @module @ygl/techtree-model/async-store
 */
import { DB } from "../../../core/database/src/db";
import { AsyncDb, SqliteAsyncDb, getAsyncDb, assertSyncDelegationAllowed, type SnapshotQueries, type PgAsyncDb } from "../../../core/database/src/asyncdb";
import { TreeStore, Row } from "./reads";
import { ngram, pgTsQuery } from "../../../core/text/src/text";
import { recordSelectionVia, sessionId, type Selection } from "../../../core/database/src/selection";

/**
 * #176 W1-T3: copy one tree's rows into an in-memory SQLite workspace so the synchronous TreeStore judgement
 * (canUnlock / ready / pathTo / ancestors / descendants) runs unchanged on PG data — one implementation, no
 * dialect drift in the gate logic. Rows are read in creation order (`created, id`), the same rule as
 * pg-compat-drift #10. Only the columns the SQLite schema knows are copied (PG search columns are dropped).
 * Events are copied only for kinds that `op=telemetry` conditions of this tree count.
 */
export async function materializeTree(adb: AsyncDb, treeId: string, evalNode?: string): Promise<DB> {
  const mem = new DB(":memory:");
  mem.run("PRAGMA foreign_keys=OFF");
  const colsOf = (table: string): string[] => (mem.all(`PRAGMA table_info(${table})`) as Row[]).map((c) => String(c.name));
  const copy = async (table: string, where: string, params: unknown[], order = ""): Promise<void> => {
    const cols = colsOf(table);
    const rows = await adb.all(`SELECT ${cols.map((c) => `"${c}"`).join(",")} FROM ${table} WHERE ${where}${order}`, params);
    if (!rows.length) return;
    const st = mem.db.prepare(`INSERT INTO ${table}(${cols.map((c) => `"${c}"`).join(",")}) VALUES(${cols.map(() => "?").join(",")})`);
    for (const r of rows) st.run(cols.map((c) => (r as Row)[c] ?? null));
  };
  try {
    await copy("trees", "id=?", [treeId]);
    await copy("nodes", "tree_id=?", [treeId], " ORDER BY created, id");
    await copy("node_edges", "tree_id=?", [treeId], " ORDER BY created, id");
    await copy("node_closure", "tree_id=?", [treeId]);
    await copy("node_conditions", "node_id IN (SELECT id FROM nodes WHERE tree_id=?)", [treeId], " ORDER BY created, id");
    await copy("node_state", "tree_id=?", [treeId]);
    await copy("node_index", "tree_id=?", [treeId]);
    if (evalNode !== undefined) {
      const node = new TreeStore(mem).nodeGet(treeId, evalNode);
      if (node) {
        await copy("relations", "(src_type='node' AND src_id=?) OR (dst_type='node' AND dst_id=?)", [node.id, node.id], " ORDER BY created, id LIMIT 12");
        const related = (mem.all("SELECT src_type, src_id, dst_type, dst_id FROM relations") as Row[]).map((row) =>
          row.src_type === "node" && row.src_id === node.id
            ? { type: row.dst_type, id: row.dst_id }
            : { type: row.src_type, id: row.src_id });
        for (const [type, table] of [["claim", "claims"], ["evidence", "evidence"], ["kb", "kb_notes"], ["source", "sources"], ["node", "nodes"]]) {
          const ids = [...new Set(related.filter((row) => row.type === type).map((row) => row.id))];
          if (type === "node") {
            for (let i = ids.length - 1; i >= 0; i--) if (mem.get("SELECT id FROM nodes WHERE id=?", [ids[i]])) ids.splice(i, 1);
          }
          if (ids.length) await copy(table, `id IN (${ids.map(() => "?").join(",")})`, ids);
        }
      }
    }
    const kinds = new Set<string>();
    for (const c of mem.all("SELECT value FROM node_conditions WHERE op='telemetry'") as Row[]) {
      const m = /^([A-Za-z0-9_.\/-]+)/.exec(String(c.value).trim());
      if (m) kinds.add(m[1]);
    }
    if (kinds.size) await copy("events", `kind IN (${[...kinds].map(() => "?").join(",")})`, [...kinds], " ORDER BY ts, id");
  } catch (e) {
    mem.close(); // a failed copy must not leak the in-memory handle
    throw e;
  }
  return mem;
}

/** PG twin of selection.resolveTree: flag > env > session chain > global > only > none. */
async function pgTreeSelection(q: SnapshotQueries, explicit?: string): Promise<Selection> {
  if (explicit) return { name: explicit, id: "", source: "flag" };
  if (process.env.YGL_TREE) return { name: process.env.YGL_TREE, id: "", source: "env" };
  const parts = sessionId().split("/").filter(Boolean);
  const chain = parts.length ? parts.map((_, i) => `current_tree@${parts.slice(0, parts.length - i).join("/")}`) : ["current_tree@default"];
  for (const key of [...chain, "current_tree"]) {
    const row = await q.get("SELECT value FROM meta WHERE key=?", [key]);
    if (row?.value) return { name: String(row.value), id: "", source: key === "current_tree" ? "global" : "session" };
  }
  const rows = await q.all("SELECT name FROM trees LIMIT 2");
  return rows.length === 1 ? { name: rows[0].name, id: "", source: "only" } : { name: "", id: "", source: "none" };
}

export class PgExportSelectionError extends Error {}

/** The caller owns the PG connection. Selection and all definition reads share its snapshot. */
export async function exportPgTree(adb: PgAsyncDb, explicit?: string): Promise<ReturnType<TreeStore["exportTree"]>> {
  return adb.readSnapshot(async (q) => {
    const { name } = recordSelectionVia(await pgTreeSelection(q, explicit));
    if (!name) throw new PgExportSelectionError("no tree selected; use --tree to select a tree");
    const rows = await q.all("SELECT id FROM trees WHERE name=? OR id=? LIMIT 2", [name, name]);
    if (!rows.length) throw new PgExportSelectionError(`tree not found: ${name}`);
    if (rows.length !== 1) throw new PgExportSelectionError(`ambiguous tree selector: ${name}`);
    const treeId = String(rows[0].id);
    const mem = new DB(":memory:");
    let data: ReturnType<TreeStore["exportTree"]>;
    try {
      mem.run("PRAGMA foreign_keys=OFF");
      const colsOf = (table: string): string[] => (mem.all(`PRAGMA table_info(${table})`) as Row[]).map((c) => String(c.name));
      const grab = async (table: string, alias: string, from: string, params: unknown[]): Promise<number> => {
        const cols = colsOf(table);
        const prefix = alias ? `"${alias}".` : "";
        const rows = await q.all(`SELECT ${cols.map((c) => `${prefix}"${c}"`).join(", ")} FROM ${from}`, params);
        if (!rows.length) return 0;
        const st = mem.db.prepare(`INSERT INTO ${table}(${cols.map((c) => `"${c}"`).join(",")}) VALUES(${cols.map(() => "?").join(",")})`);
        for (const r of rows) st.run(cols.map((c) => r[c] ?? null));
        return rows.length;
      };
      if (!(await grab("trees", "", "trees WHERE id=?", [treeId]))) throw new PgExportSelectionError(`tree not found: ${name}`);
      await grab("nodes", "", 'nodes WHERE tree_id=? ORDER BY tier, key COLLATE "C", id', [treeId]);
      await grab("node_edges", "e", 'node_edges e JOIN nodes p ON p.id=e.parent_id JOIN nodes c ON c.id=e.child_id WHERE e.tree_id=? ORDER BY p.key COLLATE "C", c.key COLLATE "C", e.rel, e.mode, e.id', [treeId]);
      await grab("node_conditions", "c", 'node_conditions c JOIN nodes n ON n.id=c.node_id WHERE n.tree_id=? ORDER BY n.key COLLATE "C", c.kind, c.op, c.value, c.name, c.id', [treeId]);
      await grab("node_index", "", "node_index WHERE tree_id=?", [treeId]);
      data = new TreeStore(mem).exportTree(treeId);
    } catch (error) {
      try { mem.close(); } catch { /* Retain the first read or projection failure. */ }
      throw error;
    }
    mem.close();
    return data;
  });
}

export class AsyncTreeStore {
  private readonly sync: TreeStore;
  private readonly adb: AsyncDb;

  constructor(db: DB, adb?: AsyncDb) {
    this.sync = new TreeStore(db);
    this.adb = adb ?? getAsyncDb(db);
  }

  /** Release the PG connection (no-op on SQLite). The CLI process cannot exit while it is open. */
  async close(): Promise<void> {
    if (this.adb.dialect === "pg") await (this.adb as import("../../../core/database/src/asyncdb").PgAsyncDb).close();
  }

  /** #176 W1-T1: PG business mode (YGL_DB_URL) — the PG branches below return the SQLite row shapes. */
  get pg(): boolean {
    return this.adb.dialect === "pg";
  }

  /** #77③: every delegated method calls this first — PG mode has no sync face. */
  private guard(): void {
    assertSyncDelegationAllowed(this.adb, "AsyncTreeStore");
  }

  // ================================================================ trees

  async treeByName(name: string): Promise<Row | null> {
    if (this.pg) return this.adb.get("SELECT * FROM trees WHERE name=? OR id=?", [name, name]);
    this.guard(); return this.sync.treeByName(name);
  }

  async treeResolve(name?: string): Promise<Row> {
    if (!this.pg) { this.guard(); return this.sync.treeResolve(name); }
    const key = name || (await this.treeSelection()).name;
    if (!key) throw new Error("no tree selected; run: ygl-trees tree new <name>");
    const t = await this.treeByName(key);
    if (!t) throw new Error(`tree not found: ${key}`);
    return t;
  }



  /** PG twin of selection.resolveProject for the tree-use mismatch hint: flag > env > session chain. */
  async pgProjectSelection(flag?: string): Promise<{ id: string; name: string; source: string }> {
    let name = flag || process.env.YGL_PROJECT || "";
    let source = flag ? "flag" : name ? "env" : "none";
    if (!name) {
      const parts = sessionId().split("/").filter(Boolean);
      const chain = parts.length ? parts.map((_, i) => `current_project@${parts.slice(0, parts.length - i).join("/")}`) : ["current_project@default"];
      for (const key of chain) { const v = await this.metaGet(key); if (v) { name = v; source = "session"; break; } }
    }
    const row = name ? await this.projectByName(name) : null;
    return { id: row ? String(row.id) : "", name, source };
  }

  async metaGet(key: string): Promise<string> {
    const r = await this.adb.get("SELECT value FROM meta WHERE key=?", [key]);
    return r ? String(r.value) : "";
  }

  async metaSet(key: string, value: string): Promise<void> {
    if (!this.pg) { this.guard(); (this.sync.db as any).metaSet(key, value); return; }
    await this.adb.all("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value]);
  }

  async treeCount(): Promise<number> {
    const r = await this.adb.get(this.pg ? "SELECT COUNT(*)::int AS n FROM trees" : "SELECT COUNT(*) AS n FROM trees");
    return Number(r?.n ?? 0);
  }

  async projectByName(name: string): Promise<Row | null> {
    return this.adb.get("SELECT id, name FROM projects WHERE name=?", [name]);
  }

  async projectNameById(id: string): Promise<string | null> {
    const r = await this.adb.get("SELECT name FROM projects WHERE id=?", [id]);
    return r ? String(r.name) : null;
  }

  async treeStats(treeId: string): Promise<{ nodes: number; edges: number; unlocked: number }> {
    const c = this.pg ? "::int" : "";
    const r = await this.adb.get(
      `SELECT (SELECT COUNT(*)${c} FROM nodes n WHERE n.tree_id=?) AS nodes,
              (SELECT COUNT(*)${c} FROM node_edges e WHERE e.tree_id=?) AS edges,
              (SELECT COUNT(*)${c} FROM node_state s WHERE s.tree_id=? AND s.status='unlocked') AS unlocked`,
      [treeId, treeId, treeId]);
    return { nodes: Number(r?.nodes ?? 0), edges: Number(r?.edges ?? 0), unlocked: Number(r?.unlocked ?? 0) };
  }

  /** Selection change telemetry (tree.use / project.use), same row shape on both dialects. */
  async logSelection(kind: "tree.use" | "project.use", name: string): Promise<{ ts: string; payload: string }> {
    const ts = new Date().toISOString();
    const payload = JSON.stringify({ name, session: process.env.YGL_SESSION || "cli" });
    await this.adb.all(
      "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
      [`ev${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, ts, process.env.YGL_SESSION || "cli", kind, kind === "tree.use" ? "tree" : "project", name, payload, "info"]);
    return { ts, payload };
  }

  async trees(): Promise<Row[]> {
    return this.adb.all("SELECT * FROM trees ORDER BY created");
  }

  // ================================================================ nodes

  async nodesOfTree(treeId: string): Promise<Row[]> {
    return this.adb.all("SELECT * FROM nodes WHERE tree_id=? ORDER BY created", [treeId]);
  }

  async nodeByKey(treeId: string, key: string): Promise<Row | null> {
    return this.adb.get("SELECT * FROM nodes WHERE tree_id=? AND key=?", [treeId, key]);
  }

  async edgesOf(treeId: string): Promise<Row[]> {
    return this.adb.all("SELECT * FROM node_edges WHERE tree_id=? ORDER BY created", [treeId]);
  }

  async conditionsOf(treeId: string, nodeKey?: string): Promise<Row[]> {
    if (nodeKey) {
      return this.adb.all(
        "SELECT c.* FROM node_conditions c JOIN nodes n ON n.id=c.node_id WHERE n.tree_id=? AND n.key=? ORDER BY c.created",
        [treeId, nodeKey]);
    }
    return this.adb.all(
      "SELECT c.* FROM node_conditions c JOIN nodes n ON n.id=c.node_id WHERE n.tree_id=? ORDER BY c.created",
      [treeId]);
  }

  // ================================================================ reads (delegate)

  async treeList(): Promise<Row[]> {
    if (this.pg) {
      return this.adb.all(
        `SELECT t.name, t.note,
                (SELECT COUNT(*)::int FROM nodes n WHERE n.tree_id=t.id) AS nodes,
                (SELECT COUNT(*)::int FROM node_edges e WHERE e.tree_id=t.id) AS edges,
                (SELECT dirty FROM node_index i WHERE i.tree_id=t.id) AS dirty,
                t.created
           FROM trees t ORDER BY t.created DESC`);
    }
    this.guard(); return this.sync.treeList();
  }
  async treeSelection(name?: string): Promise<{ name: string | null; source: string }> {
    if (this.pg) return recordSelectionVia(await pgTreeSelection(this.adb, name));
    this.guard(); return this.sync.treeSelection(name);
  }
  async nodeGet(treeId: string, keyOrId: string): Promise<Row | null> {
    if (this.pg) {
      const r = await this.adb.get("SELECT * FROM nodes WHERE tree_id=? AND (key=? OR id=?)", [treeId, keyOrId, keyOrId]);
      if (!r) return null;
      const { ngram: _n, ngram_tsv: _t, ...rest } = r as any;
      return rest;
    }
    this.guard(); return this.sync.nodeGet(treeId, keyOrId);
  }
  async nodeInOtherTrees(keyOrId: string, excludeTreeId: string): Promise<{ tree: string; key: string }[]> {
    if (this.pg) {
      return this.adb.all(
        `SELECT t.name AS tree, n.key FROM nodes n JOIN trees t ON t.id=n.tree_id
          WHERE n.tree_id<>? AND (n.key=? OR n.id=?) LIMIT 5`,
        [excludeTreeId, keyOrId, keyOrId]) as any;
    }
    this.guard(); return this.sync.nodeInOtherTrees(keyOrId, excludeTreeId);
  }
  async nodeStateOf(treeId: string, keyOrId: string, context = "default"): Promise<{ state: string; unlocked_at: string | null }> {
    if (this.pg) {
      const r = await this.adb.get(
        `SELECT st.status AS state, CASE WHEN st.status='unlocked' THEN st.updated ELSE NULL END AS unlocked_at
           FROM nodes n LEFT JOIN node_state st ON st.node_id=n.id AND st.context=?
          WHERE n.tree_id=? AND (n.key=? OR n.id=?)`,
        [context, treeId, keyOrId, keyOrId]) as any;
      return { state: r?.state || "locked", unlocked_at: r?.unlocked_at || null };
    }
    this.guard(); return this.sync.nodeStateOf(treeId, keyOrId, context);
  }
  async parents(treeId: string, keyOrId: string): Promise<Row[]> {
    if (this.pg) {
      const n = await this.nodeGet(treeId, keyOrId);
      if (!n) return [];
      return this.adb.all(
        `SELECT p.key, p.name, e.rel, e.mode, e.required, e.min_level, e.weight, e.note
           FROM node_edges e JOIN nodes p ON p.id=e.parent_id
          WHERE e.child_id=? ORDER BY e.required DESC, p.key COLLATE "C"`,
        [n.id]);
    }
    this.guard(); return this.sync.parents(treeId, keyOrId);
  }
  async children(treeId: string, keyOrId: string): Promise<Row[]> {
    if (this.pg) {
      const n = await this.nodeGet(treeId, keyOrId);
      if (!n) return [];
      return this.adb.all(
        `SELECT c.key, c.name, e.rel, e.mode, e.required, e.min_level, e.weight
           FROM node_edges e JOIN nodes c ON c.id=e.child_id
          WHERE e.parent_id=? ORDER BY e.required DESC, c.key COLLATE "C"`,
        [n.id]);
    }
    this.guard(); return this.sync.children(treeId, keyOrId);
  }
  async ancestors(treeId: string, keyOrId: string, depth?: number): Promise<Row[]> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.ancestors(treeId, keyOrId, depth));
    this.guard(); return this.sync.ancestors(treeId, keyOrId, depth);
  }
  async descendants(treeId: string, keyOrId: string): Promise<Row[]> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.descendants(treeId, keyOrId));
    this.guard(); return this.sync.descendants(treeId, keyOrId);
  }
  async condList(treeId: string, keyOrId: string): Promise<Row[]> {
    if (this.pg) {
      const n = await this.nodeGet(treeId, keyOrId);
      if (!n) return [];
      return this.adb.all(
        `SELECT id,name,kind,expr,op,value,required,effect,weight FROM node_conditions WHERE node_id=? ORDER BY required DESC, name COLLATE "C"`,
        [n.id]);
    }
    this.guard(); return this.sync.condList(treeId, keyOrId);
  }
  /** #176 W1: the eval context package (parent/ancestor chains, conditions, unlock set, state bag).
   *  PG reads it from an in-memory copy of the one tree — same read-only projection as canUnlock/ready. */
  async evalContext(treeId: string, keyOrId: string, stateBag: Record<string, any>, context?: string): Promise<Row> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.evalContext(treeId, keyOrId, stateBag, context), keyOrId);
    this.guard(); return this.sync.evalContext(treeId, keyOrId, stateBag, context);
  }
  /** #176 W1: nodes blocked only by eval gates — PG from the same in-memory tree copy. */
  async evalCandidates(treeId: string, context?: string, state?: Record<string, any>): Promise<Row[]> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.evalCandidates(treeId, context, state));
    this.guard(); return this.sync.evalCandidates(treeId, context, state);
  }
  async nodeSearch(treeId: string, q: string, limit = 20): Promise<Row[]> {
    // #176 W4: PG face queries the nodes base table directly (nodes.ngram_tsv is
    // generated by db migrate/sync/pg-upgrade; see NGRAM_INPUT.nodes in pgsync).
    // Same semantics as TreeStore.nodeSearch: shared ngram tokens, per-token
    // ts_rank_cd candidates, per-node hits aggregation, the key/name LIKE boost,
    // ordering hits DESC → boost DESC → ts_rank_cd DESC (higher is more relevant;
    // the SQLite face orders bm25 ASC), and the projection
    // {key, name, tier, matched, title_matched}. Rows tied on hits and boost may
    // come out in a different order than SQLite (pg-compat-drift #11).
    // No materialize: the query is a
    // single-table read, so no in-memory copy is needed.
    if (this.pg) {
      const tokens: string[] = Array.from(new Set(String(ngram(String(q || "")) || "").split(/\s+/).filter(Boolean)));
      if (!tokens.length) return [];
      const agg = new Map<string, { row: Row; hits: number; rank: number; boost: number }>();
      for (const t of tokens) {
        // One token may carry punctuation (invoice-review); pgTsQuery turns it into a
        // legal tsquery and returns "" when nothing searchable is left.
        const clean = pgTsQuery(t);
        if (!clean) continue;
        const rows = await this.adb.all(
          `SELECT n.id, n.key, n.name, n.tier, ts_rank_cd(n.ngram_tsv, to_tsquery('simple', ?)) AS rank
             FROM nodes n
            WHERE n.tree_id=? AND n.ngram_tsv @@ to_tsquery('simple', ?)
            ORDER BY rank DESC LIMIT ?`,
          [clean, treeId, clean, Number(limit)],
        );
        for (const r of rows as any[]) {
          const id = String(r.id);
          const prev = agg.get(id);
          if (prev) { prev.hits += 1; prev.rank += Number(r.rank ?? 0); }
          else agg.set(id, { row: { key: r.key, name: r.name, tier: r.tier } as Row, hits: 1, rank: Number(r.rank ?? 0), boost: 0 });
        }
        const like = `%${t.toLowerCase()}%`;
        const boostRows = await this.adb.all(
          `SELECT n.key, n.name FROM nodes n
            WHERE n.tree_id=? AND (lower(n.key) LIKE ? OR lower(n.name) LIKE ?) LIMIT ?`,
          [treeId, like, like, Number(limit)],
        );
        const keys = new Set([...agg.keys()]);
        for (const h of boostRows as any[]) {
          const hit = [...agg.values()].find((a) => a.row.key === String(h.key));
          if (hit) hit.boost += 1;
          else keys.size; // boost only counts for candidates, same as SQLite
        }
      }
      return [...agg.values()]
        .sort((a, b) => b.hits - a.hits || b.boost - a.boost || b.rank - a.rank)
        .slice(0, Number(limit))
        .map((a) => ({ key: a.row.key, name: a.row.name, tier: a.row.tier, matched: a.hits, title_matched: a.boost }));
    }
    this.guard(); return this.sync.nodeSearch(treeId, q, limit);
  }
  async pathTo(treeId: string, targetKey: string, context?: string): Promise<{ order: string[]; total_cost: number }> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.pathTo(treeId, targetKey, context));
    this.guard(); return this.sync.pathTo(treeId, targetKey, context);
  }
  async validate(treeId: string): Promise<string[]> { this.guard(); return this.sync.validate(treeId); }

  /** PG: run a synchronous TreeStore read against an in-memory copy of one tree (see materializeTree). */
  private async onTreeCopy<T>(treeId: string, fn: (t: TreeStore) => T, evalNode?: string): Promise<T> {
    const mem = await materializeTree(this.adb, treeId, evalNode);
    try { return fn(new TreeStore(mem)); } finally { mem.close(); }
  }

  async nodeList(treeId: string, context = "default"): Promise<Row[]> {
    if (this.pg) {
      // COLLATE "C" = SQLite's BINARY order for keys; counts cast so JSON carries numbers, not bigint strings.
      return this.adb.all(
        `SELECT n.key, n.name, n.kind, n.tier, n.cost, n.tags,
                (SELECT COUNT(*)::int FROM node_edges e WHERE e.child_id=n.id AND e.required=1) AS req_parents,
                (SELECT COUNT(*)::int FROM node_edges e WHERE e.parent_id=n.id) AS children,
                COALESCE(st.status,'locked') AS state,
                CASE WHEN st.status='unlocked' THEN st.updated ELSE NULL END AS unlocked_at
           FROM nodes n
           LEFT JOIN node_state st ON st.node_id=n.id AND st.context=?
          WHERE n.tree_id=? ORDER BY n.tier, n.key COLLATE "C"`,
        [context, treeId]);
    }
    this.guard(); return this.sync.nodeList(treeId, context);
  }

  async canUnlock(treeId: string, keyOrId: string, context?: string, state?: Record<string, any>): Promise<unknown> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.canUnlock(treeId, keyOrId, context, state));
    this.guard(); return this.sync.canUnlock(treeId, keyOrId, context, state);
  }

  async ready(treeId: string, context?: string, state?: Record<string, any>): Promise<Row[]> {
    if (this.pg) return this.onTreeCopy(treeId, (t) => t.ready(treeId, context, state));
    this.guard(); return this.sync.ready(treeId, context, state);
  }

  async exportTree(treeId: string): Promise<unknown> {
    this.guard(); return this.sync.exportTree(treeId);
  }

  /** #176 W1-T5: tree-scoped node growth timeline (read-only on both SQLite and PG). */
  async nodeTimeline(treeId: string, limit = 30): Promise<Row[]> {
    if (this.pg) {
      return this.adb.all(
        `SELECT e.ts, e.kind, e.payload FROM events e
          WHERE e.entity = 'node'
            AND e.entity_id IN (SELECT id FROM nodes WHERE tree_id = ?)
          ORDER BY e.ts DESC, e.seq DESC NULLS LAST, e.id DESC LIMIT ?`,
        [treeId, limit]
      );
    }
    this.guard();
    return this.sync.db.all(
      `SELECT e.ts, e.kind, e.payload FROM events e
        WHERE e.entity = 'node'
          AND e.entity_id IN (SELECT id FROM nodes WHERE tree_id = ?)
        ORDER BY e.ts DESC, e.seq DESC, e.id DESC LIMIT ?`,
      [treeId, limit]
    );
  }

  /** #176 W1-T6: cross-tree eval conditions for `node cond --due` (read-only on both SQLite and PG). */
  async dueEvalConditions(): Promise<Row[]> {
    if (this.pg) {
      return this.adb.all(
        `SELECT nc.id, nc.name, nc.op, nc.value, n.key AS node_key, n.id AS node_id, t.id AS tree_id, t.name AS tree
           FROM node_conditions nc
           JOIN nodes n ON n.id = nc.node_id
           JOIN trees t ON t.id = n.tree_id
          WHERE nc.op LIKE 'eval%'
          ORDER BY t.name COLLATE "C", n.key COLLATE "C", nc.id COLLATE "C"`,
        []
      );
    }
    this.guard();
    return this.sync.db.all(
      `SELECT nc.id, nc.name, nc.op, nc.value, n.key AS node_key, n.id AS node_id, t.id AS tree_id, t.name AS tree
         FROM node_conditions nc
         JOIN nodes n ON n.id = nc.node_id
         JOIN trees t ON t.id = n.tree_id
        WHERE nc.op LIKE 'eval%'
        ORDER BY t.name, n.key, nc.id`
    );
  }

  // ================================================================ raw async (for new code)

  /** Direct async query — for B1+ new code paths that should not add sync reads. */
  async query(sql: string, params: unknown[] = []): Promise<Row[]> {
    return this.adb.all(sql, params);
  }

  /** Direct async single-row — same contract as DB.get. */
  async queryOne(sql: string, params: unknown[] = []): Promise<Row | null> {
    return this.adb.get(sql, params);
  }
}
