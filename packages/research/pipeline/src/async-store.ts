/**
 * AsyncResearchStore — B1 second-batch async read facade (research domain).
 * Same delegate pattern as AsyncTreeStore: wraps sync Store reads with
 * async signatures, backed by AsyncDb. Write methods stay on Store/writes.ts.
 *
 * @module @ygl/research-pipeline/async-store
 */
import { DB } from "../../../core/database/src/db";
import { ngram, pgTsQuery } from "../../../core/text/src/text";
import { AsyncDb, getAsyncDb, assertSyncDelegationAllowed } from "../../../core/database/src/asyncdb";
import { Store, Row } from "./reads";

export class AsyncResearchStore {
  private readonly sync: Store | null;
  private readonly adb: AsyncDb;

  /** B7：传 PG URL 字符串 → PG 直连面（sync 委托面由 guard() 关闭——sqlite-only）。 */
  constructor(db: DB | string, sqliteSnapshot?: "explicit-sqlite") {
    if (typeof db === "string") {
      this.sync = null;
      this.adb = getAsyncDb(null, db);
    } else {
      this.sync = new Store(db);
      this.adb = getAsyncDb(db, sqliteSnapshot ? "" : undefined);
    }
  }

  /** #77③: delegated sync calls are sqlite-only（PG 模式 sync=null，直接点名）。 */
  private guard(): void {
    if (this.sync === null) {
      throw new Error("AsyncResearchStore: this face delegates to the sync SQLite Store and is unavailable in PG mode (YGL_DB_URL); PG-direct faces: db stats / doctor / webui");
    }
    assertSyncDelegationAllowed(this.adb, "AsyncResearchStore");
  }

  // ================================================================ projects
  async projectByName(name: string): Promise<Row | null> {
    if (this.adb.dialect === "pg") return this.adb.get("SELECT * FROM projects WHERE name=?", [name]);
    this.guard(); return this.sync!.projectByName(name);
  }
  async projectResolve(name?: string): Promise<Row> { this.guard(); return this.sync!.projectResolve(name); }

  async pgProjectSelection(flag?: string): Promise<{ name: string; source: "flag" | "env" | "session" | "only" | "none" }> {
    if (flag) return { name: flag, source: "flag" };
    if (process.env.YGL_PROJECT) return { name: process.env.YGL_PROJECT, source: "env" };
    const selected = await this.metaGet("current_project@" + (process.env.YGL_SESSION || process.env.DSH_SESSION_ID || ""));
    if (selected) return { name: selected, source: "session" };
    const rows = await this.adb.all("SELECT name FROM projects LIMIT 2");
    return rows.length === 1 ? { name: rows[0].name, source: "only" } : { name: "", source: "none" };
  }
  async projectList(): Promise<Row[]> {
    if (this.adb.dialect === "pg") return this.adb.all("SELECT p.name,p.status,(SELECT COUNT(*)::int FROM sources s WHERE s.project_id=p.id) AS sources,(SELECT COUNT(*)::int FROM claims c WHERE c.project_id=p.id) AS claims,(SELECT COUNT(*)::int FROM artifacts a WHERE a.project_id=p.id) AS artifacts,p.updated FROM projects p ORDER BY p.updated DESC");
    this.guard(); return this.sync!.projectList();
  }

  async kbGet(id: string): Promise<Row | null> {
    return this.adb.get("SELECT id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated FROM kb_notes WHERE id=? OR title=? ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END, id LIMIT 1", [id, id, id]);
  }

  async kbList(scope?: string, includeRetired = false): Promise<Row[]> {
    const idOrder = this.adb.dialect === "pg" ? 'id COLLATE "C" ASC' : "id ASC";
    const rows = (await this.adb.all("SELECT id,title,tags,confidence,reuse,updated" + (scope === undefined ? "" : ",scope") + " FROM kb_notes" + (scope === undefined ? "" : " WHERE scope=?") + ` ORDER BY reuse DESC, updated DESC, ${idOrder}`, scope === undefined ? [] : [scope])) as Row[];
    const retired = await this.kbRetired();
    if (!retired.size) return rows;
    return includeRetired ? rows.map((r) => this.markRetiredRow(r, retired)) : rows.filter((r) => !retired.has(String(r.id)));
  }

  async kbRetired(): Promise<Map<string, { by: string; reason?: string }>> {
    if (this.adb.dialect === "pg") return this.pgKbRetired();
    this.guard(); return this.sync!.kbRetired();
  }

  async kbSupersedes(id: string): Promise<string[]> {
    if (this.adb.dialect === "pg") {
      const rows = (await this.adb.all(
        "SELECT src_id FROM relations WHERE src_type='kb' AND dst_type='kb' AND rel='superseded-by' AND dst_id=? ORDER BY created, id",
        [id]
      )) as Row[];
      return rows.map((r) => String(r.src_id));
    }
    this.guard(); return this.sync!.kbSupersedes(id);
  }

  async kbLinks(id: string): Promise<Row[]> {
    if (this.adb.dialect === "pg") {
      return this.adb.all(
        `SELECT l.rel, CASE WHEN l.to_id=? THEN k2.title ELSE k1.title END AS other
           FROM kb_links l
           JOIN kb_notes k1 ON k1.id=l.from_id
           JOIN kb_notes k2 ON k2.id=l.to_id
          WHERE l.from_id=? OR l.to_id=?`,
        [id, id, id]
      );
    }
    this.guard(); return this.sync!.kbLinks(id);
  }

  async configValue(key: string, fallback: string): Promise<string> {
    const r = await this.adb.get("SELECT value FROM config WHERE key=?", [key]);
    return r?.value || fallback;
  }

  async metaGet(key: string): Promise<string> {
    return (await this.adb.get("SELECT value FROM meta WHERE key=?", [key]))?.value || "";
  }

  async close(): Promise<void> {
    if (this.adb.dialect === "pg") await (this.adb as import("../../../core/database/src/asyncdb").PgAsyncDb).close();
  }

  // ================================================================ queries
  async queryList(projectId: string): Promise<Row[]> {
    return this.adb.all("SELECT * FROM queries WHERE project_id=? ORDER BY created DESC", [projectId]);
  }

  // ================================================================ sources
  async sourceList(projectId: string, minRelevance?: number): Promise<Row[]> {
    this.guard(); return this.sync!.sourceList(projectId, minRelevance);
  }
  /** #176 W1: search sources.ngram_tsv in the selected project and use the
   *  SQLite-style title/abstract fallback when FTS finds nothing. Ranking
   *  differences are recorded in docs/pg-compat-drift.md. */
  async sourceSearch(projectId: string, q: string): Promise<Row[]> {
    if (this.adb.dialect === "pg") {
      const tokens = this.searchTokens(q);
      if (tokens.length) {
        const rows = await this.aggregateTsv(
          "sources", "sources s ON s.id=f.id", "s.project_id=?", [projectId], "s.title", tokens, 50,
          (r) => ({ id: r.id, title: r.__title, url: r.__url, relevance: r.__relevance, confidence: r.__confidence, tags: r.__tags }),
          ", s.title AS __title, s.url AS __url, s.relevance AS __relevance, s.confidence AS __confidence, s.tags AS __tags",
        );
        // Store.fts() falls back when no row matched any token; keep the same recall.
        if (rows.length) return rows;
      }
      // SQLite fallback: title LIKE ? OR abstract LIKE ? (ASCII case folded on PG).
      const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const lower = "abcdefghijklmnopqrstuvwxyz";
      const pattern = "%" + String(q || "").replace(/[A-Z]/g, (ch) => ch.toLowerCase()) + "%";
      return this.adb.all(
        `SELECT id, title, url, relevance, confidence FROM sources WHERE project_id=?
           AND (translate(title, '${upper}', '${lower}') LIKE ? ESCAPE '' OR translate(abstract, '${upper}', '${lower}') LIKE ? ESCAPE '') LIMIT 50`,
        [projectId, pattern, pattern],
      );
    }
    this.guard(); return this.sync!.sourceSearch(projectId, q);
  }
  async sourceGet(id: string): Promise<Row | null> {
    if (this.adb.dialect === "pg") return this.adb.get("SELECT id,project_id,url,title,url_hash,content_hash,abstract,content,engine,relevance,confidence,tags,retrieved_at,created FROM sources WHERE id=?", [id]);
    this.guard(); return this.sync!.sourceGet(id);
  }

  // ================================================================ evidence
  async evidenceList(projectId: string): Promise<Row[]> { this.guard(); return this.sync!.evidenceList(projectId); }

  // ================================================================ claims
  async claimList(projectId: string): Promise<Row[]> { this.guard(); return this.sync!.claimList(projectId); }

  // ================================================================ artifacts
  async artifactList(projectId: string): Promise<Row[]> { this.guard(); return this.sync!.artifactList(projectId); }
  async artifactGet(id: string): Promise<Row | null> { this.guard(); return this.sync!.artifactGet(id); }

  // ================================================================ skills
  /** #176 W1-S1: skill list/show are read-only and their tables (skills/skill_refs/relations) are mirrored to PG.
   *  Match stays on the SQLite FTS5 face until W4 (tsvector) — it is not part of this slice. */
  async skillList(scope?: string): Promise<Row[]> {
    if (this.adb.dialect === "pg") return this.adb.all("SELECT name,description,version,enabled,hits,tags,updated" + (scope === undefined ? "" : ",scope") + " FROM skills" + (scope === undefined ? "" : " WHERE scope=?") + " ORDER BY hits DESC, updated DESC", scope === undefined ? [] : [scope]);
    this.guard(); return this.sync!.skillList(scope);
  }
  async skillGet(name: string): Promise<Row | null> {
    if (this.adb.dialect === "pg") {
      const found = await this.adb.get("SELECT * FROM skills WHERE name=? OR id=?", [name, name]);
      if (!found) return null;
      // PG's skills table is wider than SQLite's (search-only columns); keep the row's key set the same on both faces.
      const { ngram: _ngram, ngram_tsv: _tsv, ...skill } = found;
      const support_refs = await this.adb.all("SELECT DISTINCT dst_type AS type,dst_id AS id FROM relations WHERE src_type='skill' AND src_id=? AND rel='promoted-with' ORDER BY dst_type,dst_id", [skill.name]);
      return { ...skill, support_refs };
    }
    this.guard(); return this.sync!.skillGet(name);
  }
  async skillRefs(skillId: string): Promise<Row[]> {
    if (this.adb.dialect === "pg") return this.adb.all("SELECT id,path,LENGTH(content) AS size FROM skill_refs WHERE skill_id=? ORDER BY path", [skillId]);
    this.guard(); return this.sync!.skillRefs(skillId);
  }
  async skillMatch(q: string, limit?: number, includeRetired = false): Promise<Row[]> {
    // #176 W4: PG face runs the same semantics as Store.skillMatch over the skills
    // base table (skills.ngram_tsv, generated by db migrate/sync/pg-upgrade):
    // per-token tsvector match, per-token candidate rows aggregated by hits, the
    // enabled=1 filter, the LIKE boost on name, and the retired filter (skills
    // whose origin note is superseded/deprecated stay hidden unless --all). The
    // usage bump (UPDATE skills SET hits=hits+1) stays SQLite-only: search is a
    // read face on PG (same rule as the webui FTS precedent), recorded in
    // docs/pg-compat.md as a deliberate drift.
    if (this.adb.dialect === "pg") return this.pgSkillMatch(q, Number(limit ?? 5), includeRetired);
    this.guard(); return this.sync!.skillMatch(q, limit, includeRetired);
  }

  /** #176 W4: PG kb search over kb_notes.ngram_tsv. Semantics mirror Store.kbSearch:
   *  same ngram token normalization, same retired filter (kbRetired reads the
   *  relations/events tables, which exist on PG), same row shape, minus the
   *  reuse bump (read face stays read-only on PG). */
  async kbSearch(q: string, limit = 20, scope?: string, includeRetired = false): Promise<Row[]> {
    if (this.adb.dialect === "pg") return this.pgKbSearch(q, Number(limit), scope, includeRetired);
    this.guard(); return this.sync!.kbSearch(q, limit, scope, includeRetired);
  }

  /** Shared token normalization with search.ts: same ngram(), dedup, drop empties. */
  private searchTokens(q: string): string[] {
    return Array.from(new Set(String(ngram(String(q || "")) || "").split(/\s+/).filter(Boolean)));
  }

  /** One dialect's per-token candidate query for a base-table tsvector column. */
  private async tsvCandidates(table: string, join: string, where: string, params: unknown[], boostExpr: string, tokens: string[], limit: number, cols?: string): Promise<Array<{ id: string; rank: number; row: Row }>> {
    const conds = [where, `f.ngram_tsv @@ to_tsquery('simple', ?)`].filter(Boolean).join(" AND ");
    const out: Array<{ id: string; rank: number; row: Row }> = [];
    for (const t of tokens) {
      // One token may carry punctuation (invoice-review); pgTsQuery turns it into a
      // legal tsquery and returns "" when nothing searchable is left.
      const clean = pgTsQuery(t);
      if (!clean) continue;
      const rows = await this.adb.all(
        `SELECT f.id AS id, ts_rank_cd(f.ngram_tsv, to_tsquery('simple', ?)) AS rank${boostExpr ? `, ${boostExpr} AS boost_text` : ""}${cols ?? (table === "kb_notes" ? ", k.title AS __title, k.tags AS __tags, k.confidence AS __confidence, k.reuse AS __reuse, k.origin AS __origin" : table === "skills" ? ", s.name AS __name, s.description AS __description, s.version AS __version" : ", n.key AS __key, n.name AS __name, n.tier AS __tier")}`
          + ` FROM ${table} f JOIN ${join} WHERE ${conds} ORDER BY rank DESC LIMIT ?`,
        [clean, ...params, clean, limit],
      );
      for (const r of rows as any[]) out.push({ id: String(r.id), rank: Number(r.rank ?? 0), row: r as Row });
    }
    return out;
  }

  private async pgKbSearch(q: string, limit: number, scope: string | undefined, includeRetired: boolean): Promise<Row[]> {
    const tokens = this.searchTokens(q);
    const retired = await this.pgKbRetired();
    const want = limit;
    if (!includeRetired) limit = limit + retired.size;
    if (!tokens.length) return [];
    const where = scope === undefined ? "" : "k.scope=?";
    const params = scope === undefined ? [] : [scope];
    const rows = await this.aggregateTsv(
      "kb_notes", "kb_notes k ON k.id=f.id", where, params, "k.title", tokens, limit,
      (r) => ({ id: r.id, title: r.__title, tags: r.__tags, confidence: r.__confidence, reuse: r.__reuse, origin: r.__origin, ...(scope === undefined ? {} : { scope }) }),
    );
    const out = (includeRetired ? rows : rows.filter((r) => !retired.has(String(r.id)))).slice(0, want);
    return includeRetired ? out.map((r) => this.markRetiredRow(r, retired)) : out;
  }

  private async pgSkillMatch(q: string, limit: number, includeRetired: boolean): Promise<Row[]> {
    const tokens = this.searchTokens(q);
    const retired = await this.pgSkillRetired();
    const want = limit;
    const raw = includeRetired ? limit : limit + retired.size;
    let rows = tokens.length ? await this.aggregateTsv(
      "skills", "skills s ON s.id=f.id", "s.enabled=1", [], "s.name", tokens, raw,
      // Same projection as the SQLite skillMatch face; the hit count is `matched`.
      (r) => ({ id: r.id, name: r.__name, description: r.__description, version: r.__version }),
    ) : [];
    if (!rows.length) {
      // Match the SQLite LIKE fallback: fold ASCII case and treat backslash literally.
      const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const lower = "abcdefghijklmnopqrstuvwxyz";
      const pattern = '%' + q.replace(/[A-Z]/g, ch => ch.toLowerCase()) + '%';
      rows = await this.adb.all(
        `SELECT id, name, description FROM skills WHERE enabled=1
           AND (translate(name, '${upper}', '${lower}') LIKE ? ESCAPE ''
             OR translate(description, '${upper}', '${lower}') LIKE ? ESCAPE '') LIMIT ?`,
        [pattern, pattern, raw],
      );
    }
    const out = (includeRetired ? rows : rows.filter((r) => !retired.has(String(r.name)))).slice(0, want);
    return includeRetired
      ? out.map((r) => { const hit = retired.get(String(r.name)); return !hit ? r : hit.by ? { ...r, superseded_by: hit.by } : { ...r, deprecated: true, ...(hit.reason ? { deprecated_reason: hit.reason } : {}) }; })
      : out;
  }

  /** Aggregate per-token PG hits into Store.fts() ordering: hits DESC, boost DESC, rank DESC. */
  private async aggregateTsv(table: string, join: string, where: string, params: unknown[], boostExpr: string, tokens: string[], limit: number, project: (r: any) => Row, cols?: string): Promise<Row[]> {
    const agg = new Map<string, { hits: number; rank: number; title: Row[string]; row: Row }>();
    const candidates = await this.tsvCandidates(table, join, where, params, boostExpr, tokens, limit, cols);
    for (const c of candidates) {
      const prev = agg.get(c.id);
      if (prev) {
        prev.hits += 1;
        prev.rank += c.rank;
      } else {
        agg.set(c.id, { hits: 1, rank: c.rank, title: c.row.boost_text, row: project(c.row) });
      }
    }
    if (!agg.size) return [];

    // SQLite checks every distinct query token against each candidate's title,
    // even when that token did not produce a full-text hit for the candidate.
    // Fold ASCII case only and keep LIKE wildcards and literal backslashes.
    const titles = [...agg.values()];
    const boosts = await this.adb.all(
      `SELECT (SELECT count(*)::int FROM unnest(?::text[]) AS token(pattern)
                  WHERE translate(candidate.title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
                        COLLATE "C" LIKE token.pattern ESCAPE '') AS boost
         FROM unnest(?::text[]) WITH ORDINALITY AS candidate(title, pos)
        ORDER BY candidate.pos`,
      [tokens.map((token) => "%" + token + "%"), titles.map((candidate) => candidate.title)],
    );
    return titles.map((candidate, i) => ({ ...candidate, boost: Number(boosts[i].boost) }))
      .sort((a, b) => b.hits - a.hits || b.boost - a.boost || b.rank - a.rank)
      .slice(0, limit)
      .map((a) => ({ ...a.row, score: -a.hits, bm25: -a.rank, matched: a.hits, title_matched: a.boost }) as Row);
  }

  private markRetiredRow(r: Row, retired: Map<string, { by: string; reason?: string }>): Row {
    const hit = retired.get(String(r.id));
    if (!hit) return r;
    return hit.by ? { ...r, superseded_by: hit.by } : { ...r, deprecated: true, ...(hit.reason ? { deprecated_reason: hit.reason } : {}) };
  }

  /** kbRetired on PG: same relation/event rules as Store.kbRetired (rows exist on PG). */
  private async pgKbRetired(): Promise<Map<string, { by: string; reason?: string }>> {
    const m = new Map<string, { by: string; reason?: string }>();
    const rows = (await this.adb.all(
      "SELECT src_id, dst_id, rel, created FROM relations WHERE src_type='kb' AND dst_type='kb' AND (rel='superseded-by' OR (rel='deprecated' AND src_id=dst_id)) ORDER BY created, id"
    )) as Row[];
    const deprecatedAt = new Map<string, string>();
    for (const r of rows) {
      const id = String(r.src_id);
      if (r.rel === "superseded-by") m.set(id, { by: String(r.dst_id) });
      else if (!m.has(id)) { m.set(id, { by: "" }); deprecatedAt.set(id, String(r.created)); }
    }
    if (deprecatedAt.size) {
      const evs = (await this.adb.all("SELECT ts, entity_id, payload FROM events WHERE kind='kb.deprecate' ORDER BY ts, id")) as Row[];
      for (const e of evs) {
        const id = String(e.entity_id);
        const hit = m.get(id);
        if (!hit || hit.by) continue;
        let at = String(deprecatedAt.get(id) || "");
        if (at && String(e.ts) < at) continue;
        try { const p = JSON.parse(String(e.payload || "{}")); const reason = String(p?.reason ?? ""); if (reason) m.set(id, { by: "", reason }); } catch { /* keep bare */ }
      }
    }
    return m;
  }

  /** skillRetired on PG: skills promoted from a retired kb note (origin LIKE 'kb:%'). */
  private async pgSkillRetired(): Promise<Map<string, { by: string; reason?: string }>> {
    const m = new Map<string, { by: string; reason?: string }>();
    const retired = await this.pgKbRetired();
    if (!retired.size) return m;
    const rows = (await this.adb.all("SELECT name, origin FROM skills WHERE origin LIKE 'kb:%'")) as Row[];
    for (const r of rows) {
      const hit = retired.get(String(r.origin).slice(3));
      if (hit) m.set(String(r.name), hit);
    }
    return m;
  }

  // ================================================================ events
  async tail(limit?: number): Promise<Row[]> { this.guard(); return this.sync!.tail(limit); }

  // ================================================================ writes used by command handlers
  /** #78: command handlers call this on the async facade. It stays a delegate to the
   *  sync Store write (transactional writes live in writes.ts; this is the query status flip). */
  async queryDone(id: string): Promise<void> {
    this.guard(); return this.sync!.queryDone(id);
  }

  // ================================================================ stats
  async stats(): Promise<Record<string, number>> {
    const t = async (name: string) => ((await this.adb.get(`SELECT COUNT(*) AS c FROM ${name}`))?.c ?? 0) as number;
    return {
      skills: await t("skills"),
      skill_refs: await t("skill_refs"),
      projects: await t("projects"),
      queries: await t("queries"),
      sources: await t("sources"),
      query_sources: await t("query_sources"),
      evidence: await t("evidence"),
      claims: await t("claims"),
      claim_evidence: await t("claim_evidence"),
      kb_notes: await t("kb_notes"),
      kb_links: await t("kb_links"),
      relations: await t("relations"),
      artifacts: await t("artifacts"),
      workspace_identity: await t("workspace_identity"),
      jobs: await t("jobs"),
      runs: await t("runs"),
      events: await t("events"),
      node_edges: await t("node_edges"),
      node_conditions: await t("node_conditions"),
      verifier_packs: await t("verifier_packs"),
      verifier_instances: await t("verifier_instances"),
      verifier_runs: await t("verifier_runs"),
      verifier_leases: await t("verifier_leases"),
      verifier_op_receipts: await t("verifier_op_receipts"),
    };
  }

  // ================================================================ raw async
  async query(sql: string, params: unknown[] = []): Promise<Row[]> { return this.adb.all(sql, params); }
  async queryOne(sql: string, params: unknown[] = []): Promise<Row | null> { return this.adb.get(sql, params); }
}
