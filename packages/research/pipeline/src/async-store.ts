/**
 * AsyncResearchStore — B1 second-batch async read facade (research domain).
 * Same delegate pattern as AsyncTreeStore: wraps sync Store reads with
 * async signatures, backed by AsyncDb. Write methods stay on Store/writes.ts.
 *
 * @module @ygl/research-pipeline/async-store
 */
import { DB } from "../../../core/database/src/db";
import { AsyncDb, getAsyncDb, assertSyncDelegationAllowed } from "../../../core/database/src/asyncdb";
import { Store, Row } from "./reads";

export class AsyncResearchStore {
  private readonly sync: Store | null;
  private readonly adb: AsyncDb;

  /** B7：传 PG URL 字符串 → PG 直连面（sync 委托面由 guard() 关闭——sqlite-only）。 */
  constructor(db: DB | string) {
    if (typeof db === "string") {
      this.sync = null;
      this.adb = getAsyncDb(null, db);
    } else {
      this.sync = new Store(db);
      this.adb = getAsyncDb(db);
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
    return this.adb.get("SELECT id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated FROM kb_notes WHERE id=? OR title=?", [id, id]);
  }

  async kbList(scope?: string): Promise<Row[]> {
    return this.adb.all("SELECT id,title,tags,confidence,reuse,updated" + (scope === undefined ? "" : ",scope") + " FROM kb_notes" + (scope === undefined ? "" : " WHERE scope=?") + " ORDER BY reuse DESC, updated DESC", scope === undefined ? [] : [scope]);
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
  async sourceSearch(projectId: string, q: string): Promise<Row[]> {
    this.guard(); return this.sync!.sourceSearch(projectId, q);
  }
  async sourceGet(id: string): Promise<Row | null> {
    if (this.adb.dialect === "pg") return this.adb.get("SELECT id,project_id,url,title,url_hash,content_hash,abstract,content,engine,relevance,confidence,tags,retrieved_at,created FROM sources WHERE id=?", [id]);
    this.guard(); return this.sync!.sourceGet(id);
  }

  // ================================================================ evidence
  async evidenceList(projectId: string): Promise<Row[]> { this.guard(); return this.sync!.evidenceList(projectId); }

  // ================================================================ claims
  /** #176 W1-P1: predict list/score only need this projection and it is read-only; the claims table is mirrored. */
  async claimList(projectId: string): Promise<Row[]> {
    if (this.adb.dialect === "pg") return this.adb.all("SELECT id,text,status,confidence,created,channel FROM claims WHERE project_id=? ORDER BY created", [projectId]);
    this.guard(); return this.sync!.claimList(projectId);
  }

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
      const skill = await this.adb.get("SELECT * FROM skills WHERE name=? OR id=?", [name, name]);
      if (!skill) return null;
      const support_refs = await this.adb.all("SELECT DISTINCT dst_type AS type,dst_id AS id FROM relations WHERE src_type='skill' AND src_id=? AND rel='promoted-with' ORDER BY dst_type,dst_id", [skill.name]);
      return { ...skill, support_refs };
    }
    this.guard(); return this.sync!.skillGet(name);
  }
  async skillRefs(skillId: string): Promise<Row[]> {
    if (this.adb.dialect === "pg") return this.adb.all("SELECT id,path,LENGTH(content) AS size FROM skill_refs WHERE skill_id=? ORDER BY path", [skillId]);
    this.guard(); return this.sync!.skillRefs(skillId);
  }
  async skillMatch(q: string, limit?: number, includeRetired?: boolean): Promise<Row[]> { this.guard(); return this.sync!.skillMatch(q, limit, includeRetired); }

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
