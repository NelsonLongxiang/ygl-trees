/**
 * Transactional TypeORM write service — the write path for the research /
 * kb / job domains (docs/conventions.md §五 ruling).
 *
 * Every write wraps THE WHOLE side-effect trio in one ds.transaction:
 *   idempotency (content_hash / url_hash pre-check) + base-row insert +
 *   FTS5 shadow insert (raw SQL — virtual tables are not entities) +
 *   events audit row. The Store era performed these as separate statements;
 *   an FTS failure used to orphan the base row — the transaction closes
 *  that hole.
 *
 * Return shapes are EXPLICIT snake_case plain objects, byte-compatible with
 * the raw-SQL era (the frozen output contract): callers feed them straight
 * into writeResult()/ack(). Event kind strings match Store.log exactly so
 * `agent log` history stays homogeneous.
 */
import { randomBytes } from "node:crypto";
import { DataSource, EntityManager } from "typeorm";
import { validateScope } from "../../../core/text/src/scope";
export { validateScope } from "../../../core/text/src/scope";
import { Claim, Evidence, Query, QuerySource, Source } from "./entities";
import { Event } from "../../../core/database/src/entities";
import { contentHash, ngram, nowIso, parseFrontmatter, sha1, shortId } from "../../../core/text/src/text";
import { ormDialect } from "../../../core/database/src/orm";
import { insertOrFetch } from "../../../core/database/src/upsert";
import { deriveL1 } from "./reads";
import { pgTargetHash, PgCapabilityError, requirePgColumns } from "../../../core/database/src/pg-workspace";
import { currentSelectionVia, eventActor } from "../../../core/database/src/selection";
// 0.91a (Cordis review direct-032bf3b4): static import — the old
// `require()`-in-try/catch form silently dies under ESM hosts (vitest),
// the exact disease M7-3 fixed in database/plugin.ts. The bus is core→core
// with zero dependency cycle, so a static import costs nothing at load.
import { emitEvent, YglEvent } from "../../../core/text/src/eventbus";

/** 0.91a: run a write transaction with post-commit event flush.
 *
 * The events-table INSERT stays INSIDE the transaction (the audit row must
// roll back with the write), but the cross-domain bus emission moves to
// AFTER ds.transaction resolves — TypeORM only resolves on commit, so
// subscribers can never observe an event whose row is not durable. A
 * rollback (fn throws → transaction rejects) discards the pending bag:
 * zero ghost events by construction (acceptance ① of the batch). */
export async function runTx<T>(ds: DataSource, fn: (mgr: EntityManager) => Promise<T>, diagnostics?: { txnAttempts: number }): Promise<T> {
  // Batch-16 (user high-concurrency kb import): concurrent writers can exhaust
  // busy_timeout; a transaction that failed to ACQUIRE the lock rolls back
  // cleanly, so retry the whole body a few times with jittered backoff.
  // Content-level dedupe (hash checks inside the bodies) keeps this idempotent.
  let attempt = 0;
  for (;;) {
    const pending: YglEvent[] = [];
    try {
      if (diagnostics) diagnostics.txnAttempts++;
      const result = await ds.transaction(async (mgr) => {
        if (ormDialect(mgr) === "sqlite") {
          // Reserve the single writer before dedupe reads establish a WAL snapshot.
          // This updates no rows; contention is handled before the callback has effects.
          await mgr.query("UPDATE meta SET value=value WHERE 0");
        }
        (mgr as any).__yglPendingEvents = pending;
        return fn(mgr);
      });
      // 0.91a review (direct-55b4ca85): never block the write path — a throwing
      // subscriber must not surface out of a COMMITTED transaction (the write is
      // durable; only the notification is lost, same contract as the old
      // require-in-catch form).
      try {
        for (const ev of pending) emitEvent(ev);
      } catch { /* bus subscribers are best-effort — write already committed */ }
      return result;
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (attempt < 4 && /SQLITE_BUSY|database is locked/i.test(msg)) {
        attempt++;
        await new Promise((r) => setTimeout(r, 40 * 2 ** attempt + Math.random() * 60));
        continue;
      }
      throw e;
    }
  }
}

/** 0.89 (PG-A ②): FTS5 shadow tables are SQLite-only virtual tables — the PG
 * mirror carries full-text as a tsvector column recomputed at sync time. Gate
 * every shadow write so the same transaction body runs on both dialects (the
 * B-segment dual-write would otherwise crash on missing _fts relations). */
async function ftsShadow(mgr: EntityManager, sql: string, params: unknown[]): Promise<void> {
  if (ormDialect(mgr) !== "sqlite") return;
  await mgr.query(sql, params as any[]);
}

export interface WriteResult {
  row: Record<string, any>;
  dup: boolean;
}

export async function logEvent(mgr: EntityManager, kind: string, entity: string, entityId: string, payload: any, level: "info" | "warn" | "error" = "info"): Promise<void> {
  // R10.3: object payloads carry the run id so `agent log --run` can
  // reconstruct one CLI invocation; R10.2 severity is pre-mapped here.
  let obj = typeof payload === "string" ? payload : payload ?? "";
  const run = process.env.YGL_RUN_ID || "";
  if (run && typeof obj === "object") obj = { ...obj, run };
  // K3 0.106.0: which selection layer authorized this write — audit rows should
  // answer "why this project", not just "what changed". Only recorded when the
  // command actually resolved a selection (library callers see no field).
  const via = currentSelectionVia();
  if (via && typeof obj === "object") obj = { ...(obj as Record<string, unknown>), via };
  const p = typeof obj === "string" ? obj : JSON.stringify(obj);
  await mgr.insert(Event, {
    id: shortId([kind, entity], 12),
    ts: nowIso(),
    actor: eventActor(),
    kind,
    entity,
    entityId,
    payload: p,
    level,
  });
  // 0.91a: snapshot the payload at log time (callers may mutate objects
  // after the call) and stash it on the transaction-scoped pending bag —
  // runTx flushes to the bus after commit. Outside runTx (no pending bag)
  // emit immediately: a bare INSERT in autocommit mode is already durable.
  const snap: YglEvent = { kind, entity, entityId, payload: String(payload), ts: new Date().toISOString() };
  const pending: YglEvent[] | undefined = (mgr as any).__yglPendingEvents;
  if (pending) pending.push(snap);
  else emitEvent(snap);
}

// ================================================================ queries

export async function queryAdd(
  ds: DataSource,
  projectId: string,
  text: string,
  engine = "",
  force = false
): Promise<WriteResult> {
  const hash = contentHash(text, force);
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") {
      await requirePgColumns(mgr, { queries: ["id", "project_id", "text", "engine", "status", "note", "content_hash", "created"], events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"] });
      await assertPgWriteTarget(mgr);
      await assertPgProjectWritable(mgr, projectId);
      const r = await insertOrFetch({ table: "queries", cols: ["id", "project_id", "text", "engine", "status", "note", "content_hash", "created"], values: [shortId(["q", projectId, text], 10), projectId, text, engine, "pending", "", hash, nowIso()], conflictCols: ["project_id", "content_hash"] }, { dialect: "pg", all: (sql, params) => mgr.query(sql, params) });
      if (!r.row) throw new Error("query upsert returned no row");
      if (!r.duplicate) await logEvent(mgr, "query.add", "query", r.row.id, text);
      const q = r.row;
      return { row: { id: q.id, project_id: q.project_id, text: q.text, engine: q.engine, status: q.status, note: q.note, content_hash: q.content_hash, created: q.created }, dup: r.duplicate };
    }
    const ex = await mgr.findOne(Query, { where: { projectId, contentHash: hash } });
    if (ex) return { row: mapQuery(ex), dup: true };
    const q = new Query();
    q.id = shortId(["q", projectId, text], 10);
    q.projectId = projectId;
    q.text = text;
    q.engine = engine;
    q.status = "pending";
    q.note = "";
    q.contentHash = hash;
    q.created = nowIso();
    await mgr.save(q);
    await logEvent(mgr, "query.add", "query", q.id, text);
    return { row: mapQuery(q), dup: false };
  });
}

function mapQuery(q: Query): Record<string, any> {
  return {
    id: q.id, project_id: q.projectId, text: q.text, engine: q.engine,
    status: q.status, note: q.note, content_hash: q.contentHash, created: q.created,
  };
}

// ================================================================ sources

export interface SourceSpec {
  title: string; url: string; abstract?: string; content?: string; engine?: string;
  relevance?: number; confidence?: string; tags?: string;
}

/** #83 单事务体：sourceAdd 与 sourceAddBatch（--batch jsonl）共用。 */
/** Fixed-column rows share insertion across dialects; SQLite dedupe remains before id/time generation. */
async function insertResearch(mgr: EntityManager, table: string, row: Record<string, any>, conflictCols: string[]) {
  const cols = Object.keys(row), values = Object.values(row);
  if (ormDialect(mgr) === "postgres") {
    const result = await insertOrFetch({ table, cols, values, conflictCols }, { dialect: "pg", all: (sql, params) => mgr.query(sql, params) });
    if (!result.row) throw new Error(table + " upsert returned no row");
    return result as { row: Record<string, any>; duplicate: boolean };
  }
  await mgr.query("INSERT INTO " + table + " (" + cols.join(",") + ") VALUES (" + cols.map(() => "?").join(",") + ")", values);
  return { row, duplicate: false };
}

async function sourceAddCore(mgr: EntityManager, projectId: string, o: SourceSpec): Promise<WriteResult & { created: boolean }> {
  const pg = ormDialect(mgr) === "postgres", url = o.url || "", urlHash = sha1(url || o.title || "");
  if (pg) { await assertPgWriteTarget(mgr); await assertPgProjectWritable(mgr, projectId); await assertPgSearch(mgr, "sources"); }
  else {
    const found = (await mgr.query("SELECT * FROM sources WHERE project_id=? AND url_hash=?", [projectId, urlHash]))[0];
    if (found) return { row: sourceReceipt(found), created: false, dup: true };
  }
  const title = o.title || url || "untitled", abstract = o.abstract || "", content = o.content || "", tags = o.tags || "";
  const pgNow = pg ? nowIso() : "", id = shortId(["src", projectId, urlHash], 10), retrieved = pgNow || nowIso(), created = pgNow || nowIso();
  const row = { id, project_id: projectId, url, title, url_hash: urlHash, content_hash: sha1(content || abstract), abstract, content, engine: o.engine || "", relevance: o.relevance ?? 0, confidence: o.confidence || "B", tags, retrieved_at: retrieved, created };
  const result = await insertResearch(mgr, "sources", pg ? { ...row, ngram: ngram(title + " " + abstract + " " + content + " " + tags) } : row, ["project_id", "url_hash"]);
  if (!result.duplicate) {
    await ftsShadow(mgr, "INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", [id, title, abstract, content, ngram(title + " " + abstract + " " + content + " " + tags)]);
    await logEvent(mgr, "source.add", "source", result.row.id, result.row.title);
  }
  return { row: sourceReceipt(result.row), created: !result.duplicate, dup: result.duplicate };
}

export async function sourceAdd(
  ds: DataSource,
  projectId: string,
  o: SourceSpec,
  queryRef = ""
): Promise<WriteResult & { created: boolean }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) !== "postgres" || !queryRef) return sourceAddCore(mgr, projectId, o);
    await assertPgWriteTarget(mgr);
    const qs = await mgr.query("SELECT id,text FROM queries WHERE (id=$1 OR text=$1) AND project_id=$2 FOR SHARE", [queryRef, projectId]);
    if (!qs.length) throw new PgWriteError("query not found in selected project: " + queryRef);
    const result = await sourceAddCore(mgr, projectId, o);
    const linked = await mgr.query("INSERT INTO query_sources(query_id,source_id,note,created) VALUES($1,$2,'',$3) ON CONFLICT(query_id,source_id) DO NOTHING RETURNING query_id", [qs[0].id, result.row.id, nowIso()]);
    if (linked.length) await logEvent(mgr, "query.attach", "query", qs[0].id, result.row.id);
    return result;
  });
}

/** #83（评审席 direct-f5453873 裁点）：--batch jsonl 全批拒——全部行在单个事务内落库，
 *  任一运行时失败整批回滚（不落半批）；内容级重复按 duplicate 计数（幂等语义，非错误）。 */
export async function sourceAddBatch(
  ds: DataSource,
  projectId: string,
  specs: SourceSpec[]
): Promise<{ results: (WriteResult & { created: boolean })[] }> {
  return runTx(ds, async (mgr) => {
    const results: (WriteResult & { created: boolean })[] = [];
    for (const o of specs) results.push(await sourceAddCore(mgr, projectId, o));
    return { results };
  });
}

function sourceReceipt(s: Record<string, any>): Record<string, any> {
  return { id: s.id, project_id: s.project_id, url: s.url, title: s.title, url_hash: s.url_hash, content_hash: s.content_hash, abstract: s.abstract, content: s.content, engine: s.engine, relevance: s.relevance, confidence: s.confidence, tags: s.tags, retrieved_at: s.retrieved_at };
}

// ================================================================ evidence

/** A stored-source quotation mismatch, not a backend capability failure. */
export class QuoteMismatchError extends Error {
  constructor(message: string) { super(message); this.name = "QuoteMismatchError"; }
}

/** Layout whitespace is ignored; all other characters remain exact. */
function verifyQuote(content: string | null | undefined, quote: string, sourceId: string, unverified: boolean): boolean {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const original = normalize(content || "");
  if (unverified || !original) return false;
  const fragment = normalize(quote);
  if (!fragment || !original.includes(fragment)) throw new QuoteMismatchError("quote does not occur in stored source content: " + sourceId + "; use a literal quote or explicitly --unverified for paraphrase/translation");
  return true;
}


async function previousQuoteVerification(mgr: EntityManager, evidenceId: string, bypass: boolean): Promise<boolean> {
  if (bypass) return false;
  const ph = ormDialect(mgr) === "postgres" ? "$1" : "?";
  const rows = await mgr.query("SELECT payload FROM events WHERE kind='evidence.add' AND entity_id=" + ph + " ORDER BY ts DESC,id DESC LIMIT 1", [evidenceId]);
  try { return JSON.parse(rows[0]?.payload || "null")?.quote_verified === true; } catch { return false; }
}

function evidenceReceipt(e: Record<string, any>, quote_verified: boolean): Record<string, any> {
  return { id: e.id, project_id: e.project_id ?? e.projectId, source_id: e.source_id ?? e.sourceId, quote: e.quote, note: e.note, locator: e.locator, content_hash: e.content_hash ?? e.contentHash, created: e.created, quote_verified };
}

/** Single transaction body shared by individual and all-or-nothing batch writes. */
async function evidenceAddCore(mgr: EntityManager, projectId: string, sourceId: string, quote: string, note: string, locator: string, force: boolean, unverified: boolean): Promise<WriteResult> {
  const hash = contentHash(quote, force), pg = ormDialect(mgr) === "postgres";
  if (pg) { await assertPgWriteTarget(mgr); await assertPgProjectWritable(mgr, projectId); await assertPgSearch(mgr, "evidence"); await requirePgColumns(mgr, { sources: ["id", "project_id", "content"] }); }
  const src = pg ? (await mgr.query("SELECT id,project_id,content FROM sources WHERE id=$1 FOR SHARE", [sourceId]))[0] : await mgr.findOne(Source, { where: { id: sourceId, projectId } });
  if (!src || (pg && src.project_id !== projectId)) throw pg ? new PgWriteError("source not found in selected project: " + sourceId) : new Error("source not found: " + sourceId);
  const existing = pg ? (await mgr.query("SELECT * FROM evidence WHERE source_id=$1 AND content_hash=$2", [sourceId, hash]))[0] : await mgr.findOne(Evidence, { where: { sourceId, contentHash: hash } });
  if (existing) return { row: evidenceReceipt(existing, await previousQuoteVerification(mgr, existing.id, unverified)), dup: true };
  const quote_verified = verifyQuote(src.content, quote, sourceId, unverified), id = shortId(["ev", sourceId, quote], 10);
  const row = { id, project_id: projectId, source_id: sourceId, quote, note, locator, content_hash: hash, created: nowIso() };
  const result = await insertResearch(mgr, "evidence", pg ? { ...row, ngram: ngram(quote) } : row, ["source_id", "content_hash"]);
  const e = result.row;
  if (!result.duplicate) {
    await ftsShadow(mgr, "INSERT INTO evidence_fts(id,quote,ngram) VALUES(?,?,?)", [e.id, quote, ngram(quote)]);
    await logEvent(mgr, "evidence.add", "evidence", e.id, { payload_version: 1, evidence_id: e.id, source_id: sourceId, quote: quote.slice(0, 60), quote_verified, unverified });
  }
  return { row: evidenceReceipt(e, result.duplicate ? await previousQuoteVerification(mgr, e.id, unverified) : quote_verified), dup: result.duplicate };
}

export async function evidenceAdd(
  ds: DataSource,
  projectId: string,
  sourceId: string,
  quote: string,
  note = "",
  locator = "",
  force = false,
  unverified = false
): Promise<WriteResult> {
  return runTx(ds, mgr => evidenceAddCore(mgr, projectId, sourceId, quote, note, locator, force, unverified));
}

export async function evidenceAddBatch(
  ds: DataSource,
  projectId: string,
  rows: { source_id: string; quote: string; note?: string; locator?: string; __line?: number }[],
  force = false,
  unverified = false
): Promise<{ results: WriteResult[] }> {
  return runTx(ds, async mgr => {
    const results: WriteResult[] = [];
    for (const [index, r] of rows.entries()) {
      try { results.push(await evidenceAddCore(mgr, projectId, r.source_id, r.quote, r.note || "", r.locator || "", force, unverified)); }
      catch (error: any) {
        const message = ormDialect(mgr) === "postgres" && !(error instanceof PgCapabilityError) && !(error instanceof QuoteMismatchError) ? "PG operation failed" : error?.message || String(error);
        if (error instanceof QuoteMismatchError) throw new QuoteMismatchError("line " + (r.__line ?? index + 1) + ": " + message);
        throw new PgCapabilityError("line " + (r.__line ?? index + 1) + ": " + message);
      }
    }
    return { results };
  });
}

// ================================================================ claims


async function lockClaimScope(mgr: EntityManager, projectId: string, text: string): Promise<void> {
  if (ormDialect(mgr) !== "postgres") return;
  await requirePgColumns(mgr, { claims: ["id", "project_id", "text", "scope", "updated"] });
  await assertPgWriteTarget(mgr);
  await assertPgProjectWritable(mgr, projectId);
  // Cover absent rows and forced hashes as well as ordinary unique-key duplicates.
  await mgr.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [projectId, text]);
}

async function claimAddCore(mgr: EntityManager, projectId: string, text: string, confidence: string, force: boolean, channel: string, scope: string): Promise<WriteResult> {
  const conflict = (await stateRows(mgr, "SELECT id FROM claims WHERE project_id=? AND text=? AND scope<>? LIMIT 1", [projectId, text, scope]))[0];
  if (conflict) throw Object.assign(new PgWriteError("claim " + conflict.id + " already has this text with a different scope; use research claim rescope " + conflict.id + " --scope <s>"), { rc: 1 });
  if (!force) {
    const existing = await mgr.findOne(Claim, { where: { projectId, contentHash: sha1(text) } })
      ?? await mgr.findOne(Claim, { where: { projectId, text }, order: { created: "ASC", id: "ASC" } });
    if (existing) return { row: mapClaim(existing), dup: true };
  }
  const c = mgr.create(Claim, {
    id: shortId(["cl", projectId, text], 10), projectId, text, status: "unverified", confidence,
    channel: channel || "", scope, contentHash: contentHash(text, force), created: nowIso(), updated: nowIso(),
  });
  await mgr.save(c);
  await logEvent(mgr, "claim.add", "claim", c.id, text.slice(0, 60));
  return { row: mapClaim(c), dup: false };
}

export async function claimAdd(ds: DataSource, projectId: string, text: string, confidence = "B", force = false, channel = "", scopeRaw?: unknown): Promise<WriteResult> {
  return (await claimAddBatch(ds, projectId, [{ text, confidence, scope: scopeRaw }], force, channel)).results[0];
}

/** Validate every grant before the atomic batch opens its transaction. */
export async function claimAddBatch(ds: DataSource, projectId: string, rows: { text: string; confidence?: string; scope?: unknown }[], force = false, channel = "", defaultConfidence = "B", scopeRaw?: unknown): Promise<{ results: WriteResult[] }> {
  const fallback = validateScope(scopeRaw);
  const checked = rows.map(row => ({ ...row, scope: row.scope === undefined ? fallback : validateScope(row.scope) }));
  return runTx(ds, async mgr => {
    // Match the lock order across batches whose input order differs.
    for (const text of [...new Set(checked.map(row => row.text))].sort()) await lockClaimScope(mgr, projectId, text);
    const results: WriteResult[] = [];
    for (const row of checked) results.push(await claimAddCore(mgr, projectId, row.text, row.confidence || defaultConfidence, force, channel, row.scope));
    return { results };
  });
}

function mapClaim(c: Claim): Record<string, any> {
  return {
    id: c.id, project_id: c.projectId, text: c.text, status: c.status,
    confidence: c.confidence, content_hash: c.contentHash, created: c.created,
    channel: c.channel || "", scope: c.scope,
  };
}

async function rescope(ds: DataSource, id: string, scopeRaw: unknown, table: "claims" | "kb_notes"): Promise<WriteResult> {
  if (scopeRaw === undefined) throw Object.assign(new Error("rescope requires an explicit scope"), { rc: 2 });
  const scope = validateScope(scopeRaw), claim = table === "claims", kind = claim ? "claim" : "kb";
  return runTx(ds, async mgr => {
    const pg = ormDialect(mgr) === "postgres";
    const missing = () => Object.assign(pg ? new PgWriteError((claim ? "claim" : "kb note") + " not found: " + id) : new Error((claim ? "claim" : "kb note") + " not found: " + id), { rc: 1 });
    if (claim) {
      const initial = (await stateRows(mgr, "SELECT project_id,text FROM claims WHERE id=?", [id]))[0];
      if (!initial) throw missing();
      await lockClaimScope(mgr, initial.project_id, initial.text);
    } else if (pg) { await requirePgColumns(mgr, { kb_notes: ["id", "scope", "updated"] }); await assertPgWriteTarget(mgr); }
    const found = (await stateRows(mgr, "SELECT * FROM " + table + " WHERE id=?" + (pg ? " FOR UPDATE" : ""), [id]))[0];
    if (!found) throw missing();
    const { ngram: _ngram, ngram_tsv: _tsv, ...row } = found;
    if (row.scope === scope) return { row, dup: true };
    if (!claim && !pg) {
      // #321: a superseded-by pair must stay inside one scope; rescoping one end would strand the other (the old note
      // stays hidden while its replacement leaves the grant). Undo the pair first (kb unsupersede), then rescope.
      const pairs = (await mgr.query(
        `SELECT r.src_id AS old, r.dst_id AS new, k.scope AS other_scope, CASE WHEN r.src_id=? THEN r.dst_id ELSE r.src_id END AS other
           FROM relations r JOIN kb_notes k ON k.id = CASE WHEN r.src_id=? THEN r.dst_id ELSE r.src_id END
          WHERE r.src_type='kb' AND r.dst_type='kb' AND r.rel='superseded-by' AND r.src_id<>r.dst_id AND (r.src_id=? OR r.dst_id=?) AND k.scope<>?`,
        [id, id, id, id, scope]
      )) as Array<{ old: string; new: string; other: string; other_scope: string }>;
      if (pairs.length) {
        const p = pairs[0];
        throw Object.assign(new Error(
          `kb rescope would split a superseded-by pair: kb ${p.old} → kb ${p.new}, but kb ${p.other} is in scope ${p.other_scope || "(unattributed)"} and ${id} would move to ${scope || "(unattributed)"} — a replacement must stay inside one scope (undo with: ygl-trees kb unsupersede ${p.old}, rescope both, then supersede again)`
        ), { rc: 2 });
      }
    }
    const updated = nowIso();
    await stateRows(mgr, "UPDATE " + table + " SET scope=?,updated=? WHERE id=?", [scope, updated, id]);
    await logEvent(mgr, kind + ".rescope", claim ? "claim" : "kb_note", id, { old_scope: row.scope, new_scope: scope });
    return { row: { ...row, scope, updated }, dup: false };
  });
}

export function claimRescope(ds: DataSource, id: string, scope: unknown): Promise<WriteResult> { return rescope(ds, id, scope, "claims"); }

export async function claimLink(
  ds: DataSource,
  claimId: string,
  evidenceId: string,
  stance: "supports" | "refutes" = "supports"
): Promise<{ status: string; auto_promote: boolean; duplicate?: boolean }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgClaimMutation(mgr, claimId, evidenceId);
    // Resolve both ends before writing: a bad/foreign id must surface as a
    // named not-found, not as a raw FOREIGN KEY constraint failure.
    const c = (await stateRows(mgr, `SELECT id, text FROM claims WHERE id=?`, [claimId])) as any[];
    if (!c.length) throw new Error(`claim not found: ${claimId}`);
    const e = (await stateRows(mgr, `SELECT id FROM evidence WHERE id=?`, [evidenceId])) as any[];
    if (!e.length) throw new Error(`evidence not found: ${evidenceId}`);
    const duplicate = ormDialect(mgr) === "postgres" && (await mgr.query("SELECT 1 FROM claim_evidence WHERE claim_id=$1 AND evidence_id=$2", [claimId, evidenceId])).length > 0;
    await stateRows(mgr,
      `INSERT INTO claim_evidence(claim_id,evidence_id,stance) VALUES(?,?,?)
       ON CONFLICT(claim_id,evidence_id) DO UPDATE SET stance=excluded.stance`,
      [claimId, evidenceId, stance]
    );
    // 0.82.1 (user report ③): prediction claims (`[预测·…]` prefix) must NOT
    // auto-promote on link — predict audit treats supported/refuted as
    // human-arbitrated (terminal), so a mere evidence link would kick the
    // prediction out of the tracking table before its deadline. Evidence
    // linking is evidence gathering; arbitration stays an explicit
    // `claim resolve` (frozen contract, same discipline as predict audit).
    const text = String(c[0]?.text ?? "");
    if (text.startsWith("[预测·")) {
      // GitHub #14 ①: reuse the single status recomputation (prediction prefix
      // keeps its arbitrated status and updated stamp untouched).
      const r = await recomputeClaimStatus(mgr, claimId);
      await logEvent(mgr, "claim.link", "claim", claimId, `${stance} ${evidenceId} (prediction: auto-promote skipped)`);
      return { status: r.status, auto_promote: false, ...(duplicate ? { duplicate: true } : {}) };
    }
    // GitHub #14 ①: one implementation for the status derivation — the old
    // inline copy here drifted from recomputeClaimStatus (it skipped `updated`).
    // Q3: an arbitrated claim is locked (recalculated:false) — the receipt must
    // say so instead of claiming an auto-promotion that did not happen.
    const r = await recomputeClaimStatus(mgr, claimId);
    await logEvent(mgr, "claim.link", "claim", claimId, `${stance} ${evidenceId}`);
    return { status: r.status, auto_promote: r.recalculated, ...(duplicate ? { duplicate: true } : {}) };
  });
}

/** Internal SQL here is fixed text without literal question marks; parameters remain bound. */
function stateRows(mgr: EntityManager, sql: string, params: unknown[] = []): Promise<any[]> {
  let i = 0;
  return mgr.query(ormDialect(mgr) === "postgres" ? sql.replace(/\?/g, () => "$" + ++i) : sql, params);
}

async function preparePgDeletion(mgr: EntityManager, table: "sources" | "evidence", id: string): Promise<void> {
  await requirePgColumns(mgr, { sources: ["id", "project_id", "title", "ngram", "ngram_tsv"], evidence: ["id", "project_id", "source_id", "quote", "ngram", "ngram_tsv"], claims: ["id", "project_id", "text", "status", "updated"], claim_evidence: ["claim_id", "evidence_id", "stance"], events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"] });
  await assertPgWriteTarget(mgr);
  const owner = await mgr.query("SELECT project_id FROM " + table + " WHERE id=$1", [id]);
  if (!owner.length) throw new PgWriteError((table === "sources" ? "source" : "evidence") + " not found: " + id);
  await assertPgProjectWritable(mgr, owner[0].project_id);
  const locked = await mgr.query("SELECT id FROM " + table + " WHERE id=$1 FOR UPDATE", [id]);
  if (!locked.length) throw new PgWriteError((table === "sources" ? "source" : "evidence") + " not found: " + id);
  const evidence = table === "sources" ? await mgr.query("SELECT id FROM evidence WHERE source_id=$1 ORDER BY id FOR UPDATE", [id]) : [{ id }];
  const ids = evidence.map((e: any) => e.id);
  if (ids.length) {
    // All link/unlink writers acquire the evidence fence before their claim lock.
    // Once fenced, the reference set cannot grow; lock every affected claim in stable order.
    await mgr.query("SELECT c.id FROM claims c WHERE c.id IN (SELECT ce.claim_id FROM claim_evidence ce WHERE ce.evidence_id=ANY($1)) ORDER BY c.id FOR UPDATE", [ids]);
  }
}

async function preparePgClaimMutation(mgr: EntityManager, claimId: string, evidenceId?: string): Promise<void> {
  await requirePgColumns(mgr, { claims: ["id", "project_id", "text", "status", "updated", "channel"], claim_evidence: ["claim_id", "evidence_id", "stance"], events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"] });
  await assertPgWriteTarget(mgr);
  const owner = await mgr.query("SELECT project_id FROM claims WHERE id=$1", [claimId]);
  if (!owner.length) throw new PgWriteError("claim not found: " + claimId);
  await assertPgProjectWritable(mgr, owner[0].project_id);
  if (evidenceId) {
    const sourceOwner = await mgr.query("SELECT project_id FROM evidence WHERE id=$1", [evidenceId]);
    if (sourceOwner.length) await assertPgProjectWritable(mgr, sourceOwner[0].project_id);
  }
  // Evidence before claims: deletion can fence new links, then lock affected claims in id order.
  if (evidenceId) {
    const e = await mgr.query("SELECT id FROM evidence WHERE id=$1 FOR SHARE", [evidenceId]);
    if (!e.length) throw new PgWriteError("evidence not found: " + evidenceId);
  }
  const c = await mgr.query("SELECT id FROM claims WHERE id=$1 FOR UPDATE", [claimId]);
  if (!c.length) throw new PgWriteError("claim not found: " + claimId);
}

/** Predictions preserve state; ordinary claims honor the last effective arbitration before deriving links. */
async function recomputeClaimStatus(mgr: EntityManager, claimId: string): Promise<{ status: string; recalculated: boolean }> {
  const c = (await stateRows(mgr, `SELECT id, text FROM claims WHERE id=?`, [claimId])) as any[];
  if (!c.length) throw new Error(`claim not found: ${claimId}`);
  if (String(c[0]?.text ?? "").startsWith("[预测·")) {
    const cur = (await stateRows(mgr, `SELECT status FROM claims WHERE id=?`, [claimId])) as any[];
    return { status: String(cur?.[0]?.status ?? "unverified"), recalculated: false };
  }
  // Q3 (r29, 0.110.x): arbitration lock — an explicit `claim resolve` is a
  // human decision on top of the evidence graph; later link/unlink operations
  // must not silently re-derive it away. The events table is the truth source
  // (no schema v13): latest event wins; `claim.unresolve` explicitly releases
  // the lock (derive from links again). Prediction claims already keep status.
  let arb: any[];
  if (ormDialect(mgr) === "postgres") {
    const candidates = await mgr.query("SELECT kind,payload,seq FROM events WHERE entity='claim' AND entity_id=$1 AND kind IN ('claim.resolve','claim.unresolve') AND ts=(SELECT MAX(ts) FROM events WHERE entity='claim' AND entity_id=$1 AND kind IN ('claim.resolve','claim.unresolve'))", [claimId]);
    if (candidates.length > 1 && (candidates.some((e: any) => e.seq == null) || new Set(candidates.map((e: any) => String(e.seq))).size !== candidates.length)) {
      throw new PgWriteError("历史仲裁事件顺序不可确定: tied timestamp with missing or duplicate events.seq; nothing was recalculated");
    }
    arb = candidates.sort((a: any, b: any) => BigInt(a.seq ?? 0) > BigInt(b.seq ?? 0) ? -1 : BigInt(a.seq ?? 0) < BigInt(b.seq ?? 0) ? 1 : 0).slice(0, 1);
  } else {
    arb = await mgr.query("SELECT kind,payload FROM events WHERE kind IN ('claim.resolve','claim.unresolve') AND entity='claim' AND entity_id=? ORDER BY ts DESC,rowid DESC LIMIT 1", [claimId]);
  }
  if (arb.length && String(arb[0].kind) === "claim.resolve") {
    const status = String(arb[0].payload || "").split(/[\s|]/)[0] || "unverified";
    return { status, recalculated: false };
  }
  const sup = (await stateRows(mgr,
    `SELECT COUNT(*) AS c FROM claim_evidence WHERE claim_id=? AND stance='supports'`, [claimId]
  )) as any[];
  const ref = (await stateRows(mgr,
    `SELECT COUNT(*) AS c FROM claim_evidence WHERE claim_id=? AND stance='refutes'`, [claimId]
  )) as any[];
  const sN = Number(sup?.[0]?.c ?? 0);
  const rN = Number(ref?.[0]?.c ?? 0);
  const status = sN && rN ? "contested" : sN ? "supported" : rN ? "refuted" : "unverified";
  await mgr.update(Claim, { id: claimId }, { status, updated: nowIso() } as any);
  return { status, recalculated: true };
}

/** Batch-nine P2-1: remove ONE claim↔evidence link — the symmetric counterpart
 *  of claimLink. Without it the only repair path was a raw `db sql` DELETE,
 *  which leaves the claim status lying (still `supported` with zero evidence)
 *  and leaves no audit event. */
export async function claimUnlink(
  ds: DataSource,
  claimId: string,
  evidenceId: string
): Promise<{ claim: string; evidence: string; stance: string; status: string; recalculated: boolean }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgClaimMutation(mgr, claimId, evidenceId);
    const c = (await stateRows(mgr, `SELECT id FROM claims WHERE id=?`, [claimId])) as any[];
    if (!c.length) throw new Error(`claim not found: ${claimId}`);
    const e = (await stateRows(mgr, `SELECT id FROM evidence WHERE id=?`, [evidenceId])) as any[];
    if (!e.length) throw new Error(`evidence not found: ${evidenceId}`);
    const link = (await stateRows(mgr,
      `SELECT stance FROM claim_evidence WHERE claim_id=? AND evidence_id=?`, [claimId, evidenceId]
    )) as any[];
    if (!link.length) {
      const message = `link not found: claim ${claimId} ↔ evidence ${evidenceId} — run research claim show ${claimId} to see its linked evidence`;
      throw ormDialect(mgr) === "postgres" ? new PgWriteError(message) : new Error(message);
    }
    const stance = String(link[0]?.stance ?? "supports");
    await stateRows(mgr, `DELETE FROM claim_evidence WHERE claim_id=? AND evidence_id=?`, [claimId, evidenceId]);
    const r = await recomputeClaimStatus(mgr, claimId);
    await logEvent(
      mgr,
      "claim.unlink",
      "claim",
      claimId,
      `${stance} ${evidenceId}${r.recalculated ? ` (status → ${r.status})` : " (prediction: status kept)"}`
    );
    return { claim: claimId, evidence: evidenceId, stance, status: r.status, recalculated: r.recalculated };
  });
}

/** Batch-nine P2-1: delete an evidence row. `claim_evidence` has ON DELETE
 *  CASCADE, so a bare DELETE silently drops links and leaves claim statuses
 *  stale — this command refuses that by default (`linked to N claim(s)`) and,
 *  with `--force`, recomputes every affected claim inside the same transaction. */
export async function evidenceRemove(
  ds: DataSource,
  evidenceId: string,
  force = false
): Promise<{
  id: string;
  unlinked: string[];
  /** true iff the caller passed --force (input fact, not an outcome). */
  forced: boolean;
  /** how many links the cascade actually removed (0 with --force + no links). */
  cascaded: number;
  statuses: Record<string, string>;
}> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgDeletion(mgr, "evidence", evidenceId);
    const e = (await stateRows(mgr,`SELECT id, quote FROM evidence WHERE id=?`, [evidenceId])) as any[];
    if (!e.length) throw new PgWriteError(`evidence not found: ${evidenceId}`);
    const links = (await stateRows(mgr,
      `SELECT claim_id FROM claim_evidence WHERE evidence_id=? ORDER BY claim_id`, [evidenceId]
    )) as any[];
    const claims = links.map((l: any) => String(l.claim_id));
    if (claims.length && !force) {
      throw new PgWriteError(
        `evidence ${evidenceId} is linked to ${claims.length} claim(s): ${claims.join(" ")} — ` +
          `unlink first (research claim unlink <claim> ${evidenceId}) or pass --force to cascade`
      );
    }
    const statuses: Record<string, string> = {};
    for (const cid of claims) {
      await stateRows(mgr,`DELETE FROM claim_evidence WHERE claim_id=? AND evidence_id=?`, [cid, evidenceId]);
      const r = await recomputeClaimStatus(mgr, cid);
      statuses[cid] = r.status;
    }
    await stateRows(mgr,`DELETE FROM evidence WHERE id=?`, [evidenceId]);
    // Write-path rule 1: FTS shadow writes live in the same transaction as the
    // base row. A delete that skips the shadow leaves a searchable orphan whose
    // base row is gone (external review #6).
    await ftsShadow(mgr, `DELETE FROM evidence_fts WHERE id=?`, [evidenceId]);
    await logEvent(
      mgr,
      "evidence.rm",
      "evidence",
      evidenceId,
      `${String(e[0]?.quote ?? "").slice(0, 60)}${claims.length ? ` (cascaded: ${claims.length} link(s))` : ""}`
    );
    return { id: evidenceId, unlinked: claims, forced: force, cascaded: claims.length, statuses };
  });
}

/** Issue #7 (external review): `source rm` used to be a bare DELETE. Because
 *  `evidence.source_id` is ON DELETE CASCADE, removing a source silently
 *  deleted its evidence, dropped claim links and left claim statuses stale —
 *  and the FTS shadows of both tables behind. Now it refuses while evidence
 *  exists and, with `--force`, removes the whole cone in one transaction:
 *  links → recomputed claims → evidence shadows → evidence → source → shadow. */
export async function sourceRemove(
  ds: DataSource,
  sourceId: string,
  force = false
): Promise<{ id: string; evidence_removed: number; claims_recomputed: number; forced: boolean; cascaded: number }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgDeletion(mgr, "sources", sourceId);
    const s = (await stateRows(mgr,`SELECT id, title FROM sources WHERE id=?`, [sourceId])) as any[];
    if (!s.length) throw new PgWriteError(`source not found: ${sourceId}`);
    const evs = (await stateRows(mgr,`SELECT id FROM evidence WHERE source_id=? ORDER BY id`, [sourceId])) as any[];
    const evIds = evs.map((r: any) => String(r.id));
    if (evIds.length && !force) {
      const list = evIds.slice(0, 8).join(" ") + (evIds.length > 8 ? " …" : "");
      throw new PgWriteError(
        `source ${sourceId} still has ${evIds.length} evidence row(s): ${list} — ` +
          `removing it would silently delete them and strand their claim links ` +
          `(evidence.source_id cascades); remove them first (research evidence rm <id> [--force]) ` +
          `or pass --force to cascade`
      );
    }
    const claims = new Set<string>();
    for (const eid of evIds) {
      const links = (await stateRows(mgr,`SELECT claim_id FROM claim_evidence WHERE evidence_id=?`, [eid])) as any[];
      for (const l of links) claims.add(String(l.claim_id));
      await stateRows(mgr,`DELETE FROM claim_evidence WHERE evidence_id=?`, [eid]);
      await stateRows(mgr,`DELETE FROM evidence WHERE id=?`, [eid]);
      await ftsShadow(mgr, `DELETE FROM evidence_fts WHERE id=?`, [eid]);
    }
    for (const cid of [...claims].sort()) await recomputeClaimStatus(mgr, cid);
    await stateRows(mgr,`DELETE FROM sources WHERE id=?`, [sourceId]);
    await ftsShadow(mgr, `DELETE FROM sources_fts WHERE id=?`, [sourceId]);
    await logEvent(
      mgr,
      "source.rm",
      "source",
      sourceId,
      `${String(s[0]?.title ?? "").slice(0, 60)}${
        evIds.length ? ` (cascaded: ${evIds.length} evidence, ${claims.size} claim(s) recomputed)` : ""
      }`
    );
    return {
      id: sourceId,
      evidence_removed: evIds.length,
      claims_recomputed: claims.size,
      forced: force,
      // GitHub #9: `cascaded` is a COUNT on both removal faces
      // (evidence rm: links dropped; source rm: evidence rows dropped) — one
      // JSON field, one type. It used to be a boolean here and a number there.
      cascaded: evIds.length,
    };
  });
}

/** 0.82.1 (user report ③): reset an auto-promoted / wrongly arbitrated claim
 * back to unverified — the repair channel for link side effects on
 * predictions (and for any claim arbitrated too early). Idempotent: already
 * unverified → duplicate:true, no event spam. */
export async function claimUnresolve(ds: DataSource, claimId: string): Promise<{ status: string; duplicate: boolean }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgClaimMutation(mgr, claimId);
    const c = (await stateRows(mgr, `SELECT id, status FROM claims WHERE id=?`, [claimId])) as any[];
    if (!c.length) throw new Error(`claim not found: ${claimId}`);
    if (String(c[0]?.status) === "unverified") return { status: "unverified", duplicate: true };
    await mgr.update(Claim, { id: claimId }, { status: "unverified", updated: nowIso() } as any);
    await logEvent(mgr, "claim.unresolve", "claim", claimId, `${c[0]?.status} → unverified`);
    return { status: "unverified", duplicate: false };
  });
}

/**
 * #176 W1: persist one manual `claim evaluate` verdict as its `claim.eval` audit
 * row. The verdict itself is decided by the caller (ctx.ops.evalClaim); this only
 * records it, in the same transactional shape as the other claim mutations: on PG
 * the write target guard and the project lock apply, and nothing is written when the
 * claim is missing or lives in another project. Payload and actor match the SQLite
 * path so `claim calibration` reads both backends alike.
 */
export async function claimEvaluateLog(
  ds: DataSource,
  projectId: string,
  claimId: string,
  verdict: { modelConfidence: number | null; label: string; humanStatus: string; humanConfidence?: unknown; evidenceCount: number },
): Promise<void> {
  await runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgClaimMutation(mgr, claimId);
    const c = (await stateRows(mgr, `SELECT id FROM claims WHERE id=? AND project_id=?`, [claimId, projectId])) as any[];
    if (!c.length) throw ormDialect(mgr) === "postgres" ? new PgWriteError(`claim not found: ${claimId}`) : new Error(`claim not found: ${claimId}`);
    await logEvent(mgr, "claim.eval", "claim", claimId, {
      model_confidence: verdict.modelConfidence,
      label: verdict.label,
      mode: "manual",
      human_status: verdict.humanStatus,
      human_confidence: verdict.humanConfidence,
      evidence_count: verdict.evidenceCount,
    });
  });
}

/**
 * #176 W1: Persist a successful `research evidence assess` verdict onto the target
 * evidence row (`note`, preserving any prior human note and replacing any previous
 * `[assess:...]` tag) and record an `evidence.assess` event in the same transaction.
 * Offline/unavailable fallbacks (`quality_score === null`) never call this writer.
 */
export async function evidenceAssessRecord(
  ds: DataSource,
  projectId: string,
  evidenceId: string,
  verdict: { quality_score: number; reliability: string; reasoning: string },
): Promise<{ note: string }> {
  return runTx(ds, async (mgr) => {
    const isPg = ormDialect(mgr) === "postgres";
    if (isPg) {
      await requirePgColumns(mgr, {
        evidence: ["id", "project_id", "note"],
        projects: ["id", "status"],
        events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"],
      });
      await assertPgWriteTarget(mgr);
      await assertPgProjectWritable(mgr, projectId);
    }
    const rows = (await stateRows(
      mgr,
      isPg
        ? "SELECT id, note FROM evidence WHERE id=? AND project_id=? FOR UPDATE"
        : "SELECT id, note FROM evidence WHERE id=? AND project_id=?",
      [evidenceId, projectId],
    )) as Array<{ id: string; note?: string | null }>;
    if (!rows.length) {
      throw isPg ? new PgWriteError(`evidence not found: ${evidenceId}`) : new Error(`evidence not found: ${evidenceId}`);
    }
    const tag = `[assess:${verdict.quality_score}/5 ${verdict.reliability}]${verdict.reasoning ? ` ${verdict.reasoning}` : ""}`;
    const prior = String(rows[0].note || "").replace(/(?:^|\n)\[assess:[^\n]*$/m, "").trim();
    const nextNote = prior ? `${prior}\n${tag}` : tag;
    await stateRows(mgr, "UPDATE evidence SET note=? WHERE id=? AND project_id=?", [nextNote, evidenceId, projectId]);
    await logEvent(mgr, "evidence.assess", "evidence", evidenceId, {
      quality_score: verdict.quality_score,
      reliability: verdict.reliability,
      reasoning: verdict.reasoning,
    });
    return { note: nextNote };
  });
}

export async function claimResolve(ds: DataSource, claimId: string, status: string, note = ""): Promise<void> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") await preparePgClaimMutation(mgr, claimId);
    // v9: update the timestamp when the claim is resolved
    await mgr.update(Claim, { id: claimId }, { status, updated: nowIso() } as any);
    await logEvent(mgr, "claim.resolve", "claim", claimId, `${status}${note ? " | " + note : ""}`);
  });
}

// ================================================================ query ↔ source

export async function queryAttach(
  ds: DataSource,
  projectId: string,
  queryIdOrText: string,
  sourceId: string,
  note = ""
): Promise<{ dup: boolean; queryText: string; sourceTitle: string; sourceId: string }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") {
      await requirePgColumns(mgr, { queries: ["id", "project_id", "text"], sources: ["id", "project_id", "title"], query_sources: ["query_id", "source_id", "note", "created"], events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"] });
      await assertPgWriteTarget(mgr);
      await assertPgProjectWritable(mgr, projectId);
      const sources = await mgr.query("SELECT id,title FROM sources WHERE id=$1 AND project_id=$2 FOR SHARE", [sourceId, projectId]);
      const queries = await mgr.query("SELECT id,text FROM queries WHERE (id=$1 OR text=$1) AND project_id=$2 ORDER BY id LIMIT 1 FOR SHARE", [queryIdOrText, projectId]);
      if (!queries.length) throw new PgWriteError("query not found: " + queryIdOrText);
      if (!sources.length) throw new PgWriteError("source not found in this project: " + sourceId);
      const inserted = await mgr.query("INSERT INTO query_sources(query_id,source_id,note,created) VALUES($1,$2,$3,$4) ON CONFLICT(query_id,source_id) DO NOTHING RETURNING query_id", [queries[0].id, sourceId, note, nowIso()]);
      if (inserted.length) await logEvent(mgr, "query.attach", "query", queries[0].id, sourceId);
      return { dup: !inserted.length, queryText: queries[0].text, sourceTitle: sources[0].title, sourceId };
    }
    const q = await mgr.findOne(Query, { where: [{ id: queryIdOrText, projectId }, { text: queryIdOrText, projectId }] });
    if (!q) throw new Error(`query not found: ${queryIdOrText}`);
    const s = await mgr.findOne(Source, { where: { id: sourceId, projectId } });
    if (!s) throw new Error(`source not found in this project: ${sourceId}`);
    const ex = await mgr.findOne(QuerySource, { where: { queryId: q.id, sourceId: s.id } });
    if (!ex) {
      const qs = new QuerySource();
      qs.queryId = q.id;
      qs.sourceId = s.id;
      qs.note = note;
      qs.created = nowIso();
      await mgr.save(qs);
      await logEvent(mgr, "query.attach", "query", q.id, s.id);
    }
    return { dup: !!ex, queryText: q.text, sourceTitle: s.title, sourceId: s.id };
  });
}

/** #176 W1-R1: mark a project-scoped research query done inside a transaction on both SQLite and PG. */
export async function queryDone(
  ds: DataSource,
  projectId: string,
  queryId: string
): Promise<{ id: string; status: "done" }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") {
      await requirePgColumns(mgr, {
        queries: ["id", "project_id", "status"],
        projects: ["id", "name", "status"],
      });
      await assertPgWriteTarget(mgr);
      await assertPgProjectWritable(mgr, projectId);
      const rows = await mgr.query(
        "SELECT id,status FROM queries WHERE id=$1 AND project_id=$2 FOR UPDATE",
        [queryId, projectId]
      );
      if (!rows.length) {
        const owner = await mgr.query(
          "SELECT p.name FROM queries q JOIN projects p ON p.id=q.project_id WHERE q.id=$1 LIMIT 1",
          [queryId]
        );
        const hint = owner[0]?.name ? `  (it belongs to project '${owner[0].name}' — use -p ${owner[0].name})` : "";
        throw new PgWriteError(`query not found: ${queryId}${hint}`);
      }
      await mgr.query("UPDATE queries SET status='done' WHERE id=$1 AND project_id=$2", [queryId, projectId]);
      return { id: queryId, status: "done" as const };
    }
    const q = await mgr.findOne(Query, { where: { id: queryId } });
    if (!q || q.projectId !== projectId) {
      let hint = "";
      if (q && q.projectId !== projectId) {
        const owner = await mgr.query("SELECT name FROM projects WHERE id=? LIMIT 1", [q.projectId]);
        if (owner[0]?.name) hint = `  (it belongs to project '${owner[0].name}' — use -p ${owner[0].name})`;
      }
      throw new Error(`query not found: ${queryId}${hint}`);
    }
    await mgr.update(Query, { id: queryId, projectId }, { status: "done" });
    return { id: queryId, status: "done" as const };
  });
}

export class PgWriteError extends PgCapabilityError {}

async function assertPgSearch(mgr: EntityManager, table: "sources" | "evidence" | "skills" | "kb_notes"): Promise<void> {
  const rows = await mgr.query("SELECT is_generated FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND column_name='ngram_tsv'", [table]);
  if (rows[0]?.is_generated !== "ALWAYS") throw new PgWriteError("PG schema missing generated search column: " + table + ".ngram_tsv; explicit migration required (nothing written)");
}

async function assertPgProjectWritable(mgr: EntityManager, projectId: string): Promise<void> {
  const rows = await mgr.query("SELECT name,status FROM projects WHERE id=$1 FOR SHARE", [projectId]);
  if (!rows.length) throw new PgWriteError("project not found: " + projectId);
  if (rows[0].status === "archived") throw new PgWriteError("project " + rows[0].name + " is archived — restore it before writing");
}

async function assertPgWriteTarget(mgr: EntityManager): Promise<void> {
  if (!(process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "").trim()) throw new PgWriteError("PG writes require YGL_SESSION or DSH_SESSION_ID");
  const url = (mgr.connection.options as any).url as string;
  const rows = await mgr.query("SELECT value FROM meta WHERE key=$1 FOR SHARE", ["backend_binding"]);
  const binding = JSON.parse(rows[0]?.value || "null");
  if (binding?.mode !== "pg" || binding.url_hash !== pgTargetHash(url)) throw new Error("PG database backend binding mismatch");
}

// ================================================================ kb

async function kbAddPgCore(mgr: EntityManager, o: { title: string; body: string; tags?: string; source_url?: string; origin?: string; confidence?: string; scope?: string }, hash: string): Promise<WriteResult> {

  if (!(process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "").trim()) throw new Error("PG writes require YGL_SESSION or DSH_SESSION_ID");
  await assertPgWriteTarget(mgr);
  const id = shortId(["kb", o.title], 10);
  const now = nowIso();
  const r = await insertOrFetch({
    table: "kb_notes",
    cols: ["id", "title", "body", "source_url", "origin", "tags", "confidence", "reuse", "content_hash", "scope", "created", "updated", "ngram"],
    values: [id, o.title, o.body, o.source_url || "", o.origin || "", o.tags || "", o.confidence || "B", 0, hash, validateScope(o.scope), now, now, ngram(o.title + " " + (o.tags || "") + " " + o.body)],
    conflictCols: ["content_hash"],
  }, { dialect: "pg", all: (sql, params) => mgr.query(sql, params) });
  if (!r.row) throw new Error("kb upsert returned no row");
  if (!r.duplicate) await logEvent(mgr, "kb.add", "kb_note", r.row.id, o.title);
  const { ngram: _ngram, ngram_tsv: _tsv, ...row } = r.row;
  return { row, dup: r.duplicate };
}


/** #276: 改一条笔记的 grant scope（rescope）。校验同写入面；同步 FTS 不需要（scope 不入 fts）。 */
export function kbRescope(ds: DataSource, id: string, scope: unknown): Promise<WriteResult> { return rescope(ds, id, scope, "kb_notes"); }

async function kbAddSqliteCore(
  mgr: EntityManager,
  o: { title: string; body: string; tags?: string; source_url?: string; origin?: string; confidence?: string },
  hash: string,
  scope: string
): Promise<WriteResult> {
  const ex = (await mgr.query(`SELECT * FROM kb_notes WHERE content_hash=?`, [hash])) as any[];
  if (ex.length) return { row: ex[0], dup: true };
  const id = shortId(["kb", o.title], 10);
  const now = nowIso();
  await mgr.query(
    `INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated)
     VALUES(?,?,?,?,?,?,?,0,?,?,?,?)`,
    [id, o.title, o.body, o.source_url || "", o.origin || "", o.tags || "", o.confidence || "B", hash, scope, now, now]
  );
  await ftsShadow(mgr, `INSERT INTO kb_fts(id,title,tags,ngram) VALUES(?,?,?,?)`, [
    id, o.title, o.tags || "", ngram(`${o.title} ${o.tags || ""} ${o.body}`),
  ]);
  await logEvent(mgr, "kb.add", "kb_note", id, o.title);
  return {
    row: {
      id, title: o.title, body: o.body, source_url: o.source_url || "", origin: o.origin || "",
      tags: o.tags || "", confidence: o.confidence || "B", reuse: 0, content_hash: hash, scope, created: now, updated: now,
    },
    dup: false,
  };
}

export async function kbAdd(
  ds: DataSource,
  o: { title: string; body: string; tags?: string; source_url?: string; origin?: string; confidence?: string; force?: boolean; scope?: string }
): Promise<WriteResult> {
  const scope = validateScope(o.scope);
  const hash = contentHash(`${o.title}\n${o.body}`, !!o.force);
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") return kbAddPgCore(mgr, o, hash);
    return kbAddSqliteCore(mgr, o, hash, scope);
  });
}

/** kb rm: base row + FTS shadow + links + event in ONE transaction. The old
 *  command deleted kb_fts and kb_notes with two autocommit statements, so a
 *  crash/busy error between them left the shadow out of sync (doctor's
 *  fts/kb mismatch), which is what users hit under high-concurrency imports. */
export async function kbLinkPg(ds: DataSource, aRef: string, bRef: string, rel = "related"): Promise<{ a: { id: string; title: string }; b: { id: string; title: string }; rel: string }> {
  return runTx(ds, async (mgr) => {
    await requirePgColumns(mgr, { kb_notes: ["id", "title"], kb_links: ["from_id", "to_id", "rel"] });
    await assertPgWriteTarget(mgr);
    const a = (await mgr.query("SELECT id,title FROM kb_notes WHERE id=$1 OR title=$1 ORDER BY id LIMIT 1 FOR SHARE", [aRef]))[0];
    const b = (await mgr.query("SELECT id,title FROM kb_notes WHERE id=$1 OR title=$1 ORDER BY id LIMIT 1 FOR SHARE", [bRef]))[0];
    if (!a || !b) throw new PgWriteError("both notes must exist");
    const inserted = await mgr.query("INSERT INTO kb_links(from_id,to_id,rel) VALUES($1,$2,$3) ON CONFLICT(from_id,to_id,rel) DO NOTHING RETURNING from_id", [a.id, b.id, rel]);
    if (inserted.length) await logEvent(mgr, "kb.link", "kb_note", a.id, { to: b.id, rel });
    return { a, b, rel };
  });
}

const KB_RETIRE_PG_COLUMNS = {
  kb_notes: "id title scope origin".split(" "),
  artifacts: ["id", "project_id"],
  relations: "id src_type src_id dst_type dst_id rel weight created".split(" "),
  events: "id ts actor kind entity entity_id payload level seq".split(" "),
};

async function preparePgKbRetire(mgr: EntityManager): Promise<void> {
  if (ormDialect(mgr) !== "postgres") return;
  await requirePgColumns(mgr, KB_RETIRE_PG_COLUMNS);
  await assertPgWriteTarget(mgr);
  await mgr.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["ygl:kb-retire"]);
}

export async function kbRemove(ds: DataSource, ref: string): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    const isPg = ormDialect(mgr) === "postgres";
    if (isPg) {
      await requirePgColumns(mgr, { kb_notes: ["id", "title"], kb_links: ["from_id", "to_id", "rel"], events: KB_RETIRE_PG_COLUMNS.events });
      await assertPgWriteTarget(mgr);
    }
    const { id, title } = await kbNote(mgr, ref, isPg ? " FOR UPDATE" : "");
    await stateRows(mgr, `DELETE FROM kb_links WHERE from_id=? OR to_id=?`, [id, id]);
    await ftsShadow(mgr, `DELETE FROM kb_fts WHERE id=?`, [id]);
    await stateRows(mgr, `DELETE FROM kb_notes WHERE id=?`, [id]);
    await logEvent(mgr, "kb.rm", "kb_note", id, title);
    return { row: { id, title }, dup: false };
  });
}

/**
 * #321 item 2 — kb notes get the same `superseded-by` ordering claims have
 * (#241). Guards (all raise rc=2 and name both endpoints):
 *  1. a note cannot supersede itself;
 *  2. both notes live in one scope (a reader without the replacement's scope
 *     would otherwise lose the old note and gain nothing), and — when both
 *     projects are known from the artifact a note was ingested from — in one project;
 *  3. one replacement per note (swap: rel rm, then add);
 *  4. no cycle through the replacement chain (every successor is walked).
 * Shared by `kb supersede` and `rel add kb:<old> kb:<new> --rel superseded-by`.
 */
/** The project a note is known to belong to: via the artifact it was ingested from (`origin = artifact:<id>`); else unknown. */
async function kbNoteProject(mgr: EntityManager, noteId: string): Promise<string | undefined> {
  const n = (await stateRows(mgr, `SELECT origin FROM kb_notes WHERE id=?`, [noteId])) as Array<{ origin: string }>;
  const origin = String(n[0]?.origin ?? "");
  if (!origin.startsWith("artifact:")) return undefined;
  const a = (await stateRows(mgr, `SELECT project_id FROM artifacts WHERE id=?`, [origin.slice("artifact:".length)])) as Array<{ project_id: string }>;
  const p = a[0]?.project_id;
  return p === undefined || p === null || String(p) === "" ? undefined : String(p);
}

export async function kbSupersedeGuard(mgr: EntityManager, srcId: string, dstId: string): Promise<void> {
  const fail = (msg: string): never => { throw Object.assign(new PgWriteError(msg), { rc: 2 }); };
  if (srcId === dstId) fail(`kb note ${srcId} cannot supersede itself`);
  const rows = (await stateRows(mgr, `SELECT id, scope FROM kb_notes WHERE id IN (?, ?)`, [srcId, dstId])) as Array<{ id: string; scope: string }>;
  const scopeOf = new Map(rows.map((r) => [String(r.id), String(r.scope || "")]));
  const a = scopeOf.get(srcId), b = scopeOf.get(dstId);
  if (a !== undefined && b !== undefined && a !== b) {
    fail(`superseded-by crosses scopes: kb ${srcId} (scope ${a || "(unattributed)"}) → kb ${dstId} (scope ${b || "(unattributed)"}) — a replacement must stay inside one scope`);
  }
  // Scope is a grant key, not a project identity: two notes can share a scope and still come from different
  // projects. A note ingested from an artifact keeps `origin = artifact:<id>`, and that artifact has a project —
  // when both projects are known and differ, refuse. A note with no known project (hand-written, imported) is
  // not assumed to belong to any.
  const pa = await kbNoteProject(mgr, srcId), pb = await kbNoteProject(mgr, dstId);
  if (pa !== undefined && pb !== undefined && pa !== pb) {
    fail(`superseded-by crosses projects: kb ${srcId} (project ${pa}) → kb ${dstId} (project ${pb}) — a replacement must stay inside one project`);
  }
  const existing = (await stateRows(
    mgr,
    `SELECT dst_id FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND rel='superseded-by' AND dst_id<>?`,
    [srcId, dstId]
  )) as Array<{ dst_id: string }>;
  if (existing.length) {
    fail(`kb ${srcId} already has a superseded-by to ${existing[0].dst_id} — one replacement per note (rm it first with: ygl-trees kb unsupersede ${srcId})`);
  }
  const seen = new Set<string>();
  const queue: string[] = [dstId];
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur === srcId) fail(`superseded-by would close a cycle: kb ${srcId} → ${dstId} reaches ${srcId} through the replacement chain`);
    if (seen.has(cur)) continue;
    seen.add(cur);
    const next = (await stateRows(
      mgr,
      `SELECT dst_id FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND rel='superseded-by'`,
      [cur]
    )) as Array<{ dst_id: string }>;
    for (const n of next) queue.push(String(n.dst_id));
  }
}

async function kbRelInsert(mgr: EntityManager, srcId: string, dstId: string, rel: string): Promise<{ id: string; dup: boolean }> {
  const ex = (await stateRows(
    mgr,
    `SELECT id FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND dst_id=? AND rel=?`,
    [srcId, dstId, rel]
  )) as any[];
  if (ex.length) return { id: String(ex[0].id), dup: true };
  const id = shortId(["rel", srcId, dstId, rel], 10);
  if (ormDialect(mgr) === "postgres") {
    const ins = (await mgr.query(
      `INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES($1,'kb',$2,'kb',$3,$4,1,$5) ON CONFLICT(src_type,src_id,dst_type,dst_id,rel) DO NOTHING RETURNING id`,
      [id, srcId, dstId, rel, nowIso()]
    )) as any[];
    if (!ins.length) {
      const raced = (await stateRows(
        mgr,
        `SELECT id FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND dst_id=? AND rel=?`,
        [srcId, dstId, rel]
      )) as any[];
      return { id: String(raced[0]?.id || id), dup: true };
    }
    return { id: String(ins[0].id), dup: false };
  }
  await mgr.query(
    `INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES(?,'kb',?,'kb',?,?,1,?)`,
    [id, srcId, dstId, rel, nowIso()]
  );
  return { id, dup: false };
}

async function kbNote(mgr: EntityManager, ref: string, lockClause?: string): Promise<{ id: string; title: string }> {
  const lock = lockClause ?? (ormDialect(mgr) === "postgres" ? " FOR SHARE" : "");
  const r = (await stateRows(
    mgr,
    `SELECT id,title FROM kb_notes WHERE id=? OR title=? ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END, id LIMIT 1${lock}`,
    [ref, ref, ref]
  )) as any[];
  if (!r.length) throw Object.assign(new PgWriteError(`note not found: ${ref}`), { rc: 1 });
  return { id: String(r[0].id), title: String(r[0].title) };
}

/** kb supersede <old> <new> [--reason]: relation + kb.supersede event, one transaction. */
export async function kbSupersede(ds: DataSource, oldId: string, newId: string, reason = ""): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    await preparePgKbRetire(mgr);
    const o = await kbNote(mgr, oldId);
    const n = await kbNote(mgr, newId);
    const had = (await stateRows(
      mgr,
      `SELECT 1 AS x FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND dst_id=? AND rel='superseded-by'`, [o.id, n.id]
    )) as any[];
    if (!had.length) await kbSupersedeGuard(mgr, o.id, n.id);
    const r = await kbRelInsert(mgr, o.id, n.id, "superseded-by");
    if (!r.dup) await logEvent(mgr, "kb.supersede", "kb_note", o.id, { old: o.id, new: n.id, reason });
    return { row: { old: o.id, old_title: o.title, new: n.id, new_title: n.title, reason }, dup: r.dup };
  });
}

/** kb unsupersede <old>: drop old's superseded-by (the undo of kb supersede). */
export async function kbUnsupersede(ds: DataSource, oldId: string): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    await preparePgKbRetire(mgr);
    const o = await kbNote(mgr, oldId);
    const rows = (await stateRows(
      mgr,
      `SELECT dst_id FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND rel='superseded-by'`, [o.id]
    )) as Array<{ dst_id: string }>;
    if (!rows.length) throw Object.assign(new PgWriteError(`kb ${o.id} is not superseded`), { rc: 1 });
    await stateRows(mgr, `DELETE FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND rel='superseded-by'`, [o.id]);
    await logEvent(mgr, "kb.unsupersede", "kb_note", o.id, { old: o.id, was: rows.map((r) => String(r.dst_id)) });
    return { row: { id: o.id, title: o.title, was: rows.map((r) => String(r.dst_id)) }, dup: false };
  });
}

/**
 * kb deprecate <id> --reason: retire a note with no replacement. Stored as a
 * self-relation `kb:<id> --deprecated--> kb:<id>` so it needs no schema change
 * and `rel rm kb:<id> kb:<id> --rel deprecated` is an equivalent undo.
 */
export async function kbDeprecate(ds: DataSource, id: string, reason = ""): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    await preparePgKbRetire(mgr);
    const n = await kbNote(mgr, id);
    const r = await kbRelInsert(mgr, n.id, n.id, "deprecated");
    if (!r.dup) await logEvent(mgr, "kb.deprecate", "kb_note", n.id, { id: n.id, reason });
    return { row: { id: n.id, title: n.title, reason }, dup: r.dup };
  });
}

export async function kbUndeprecate(ds: DataSource, id: string): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    await preparePgKbRetire(mgr);
    const n = await kbNote(mgr, id);
    const del = (await stateRows(
      mgr,
      `SELECT id FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND dst_id=? AND rel='deprecated'`, [n.id, n.id]
    )) as any[];
    if (!del.length) throw Object.assign(new PgWriteError(`kb ${n.id} is not deprecated`), { rc: 1 });
    await stateRows(mgr, `DELETE FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND dst_id=? AND rel='deprecated'`, [n.id, n.id]);
    await logEvent(mgr, "kb.undeprecate", "kb_note", n.id, { id: n.id });
    return { row: { id: n.id, title: n.title }, dup: false };
  });
}

export async function kbIngestArtifact(ds: DataSource, artifactId: string, force = false, scopeRaw?: string): Promise<WriteResult> {
  const scope = validateScope(scopeRaw);
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") {
      await requirePgColumns(mgr, {
        artifacts: ["id", "title", "content", "kind"],
        kb_notes: ["id", "title", "body", "source_url", "origin", "tags", "confidence", "reuse", "content_hash", "scope", "created", "updated", "ngram", "ngram_tsv"],
        events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"],
      });
      await assertPgWriteTarget(mgr);
      await assertPgSearch(mgr, "kb_notes");
      const a = (await mgr.query("SELECT id,title,content,kind FROM artifacts WHERE id=$1", [artifactId])) as any[];
      if (!a.length) throw new PgWriteError(`artifact not found: ${artifactId}`);
      const o = { title: a[0].title, body: a[0].content, tags: a[0].kind, origin: `artifact:${a[0].id}`, confidence: "B", scope };
      return kbAddPgCore(mgr, o, contentHash(`${o.title}\n${o.body}`, !!force));
    }
    const a = (await mgr.query(`SELECT id,title,content,kind FROM artifacts WHERE id=?`, [artifactId])) as any[];
    if (!a.length) throw new Error(`artifact not found: ${artifactId}`);
    const o = { title: a[0].title, body: a[0].content, tags: a[0].kind, origin: `artifact:${a[0].id}`, confidence: "B" };
    return kbAddSqliteCore(mgr, o, contentHash(`${o.title}\n${o.body}`, !!force), scope);
  });
}

/**
 * Bulk kb import — ONE transaction for the whole batch. Per-note commits
 * (WAL fsync each) measured ~20ms/note on the real-data trial (2189 notes
 * = 44s); in-transaction row work is memory-bound until the single COMMIT.
 */
export interface KbImportItem {
  title: string;
  body: string;
  tags?: string;
  source_url?: string;
  origin?: string;
  confidence?: string;
  scope?: string; // #276
}

export async function kbImportBulk(ds: DataSource, items: KbImportItem[]): Promise<{ added: number; dups: number }> {
  items = items.map(o => ({ ...o, scope: validateScope(o.scope) }));
  return runTx(ds, async (mgr) => {
    let added = 0;
    let dups = 0;
    if (ormDialect(mgr) === "postgres") {
      await requirePgColumns(mgr, { kb_notes: ["id", "title", "body", "source_url", "origin", "tags", "confidence", "reuse", "content_hash", "scope", "created", "updated", "ngram", "ngram_tsv"] });
      for (const o of items) { const result = await kbAddPgCore(mgr, o, contentHash(`${o.title}\n${o.body}`, false)); result.dup ? dups++ : added++; }
      return { added, dups };
    }
    for (const o of items) {
      const hash = contentHash(`${o.title}\n${o.body}`, false);
      const ex = (await mgr.query(`SELECT id FROM kb_notes WHERE content_hash=?`, [hash])) as any[];
      if (ex.length) {
        dups++;
        continue;
      }
      const id = shortId(["kb", o.title], 10);
      const now = nowIso();
      await mgr.query(
        `INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated)
         VALUES(?,?,?,?,?,?,?,0,?,?,?,?)`,
        [id, o.title, o.body, o.source_url || "", o.origin || "", o.tags || "", o.confidence || "B", hash, validateScope(o.scope), now, now]
      );
      await ftsShadow(mgr, `INSERT INTO kb_fts(id,title,tags,ngram) VALUES(?,?,?,?)`, [
        id, o.title, o.tags || "", ngram(`${o.title} ${o.tags || ""} ${o.body}`),
      ]);
      await logEvent(mgr, "kb.add", "kb_note", id, o.title);
      added++;
    }
    return { added, dups };
  });
}

// ================================================================ jobs

export async function jobAdd(
  ds: DataSource,
  o: { title: string; command: string; every?: number; at?: string; force?: boolean; replaces?: string; projectId?: string; owner?: string }
): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    const ex = (await mgr.query(`SELECT * FROM jobs WHERE title=?`, [o.title])) as any[];
    // #220 item 11: `--replaces` retires the old version in the same transaction as the new registration — also when
    // the new title already exists (a rerun of the same add), so the replacement is never left half done.
    if (o.replaces) {
      const old = ((await mgr.query(`SELECT * FROM jobs WHERE id=? OR title=? ORDER BY created LIMIT 1`, [o.replaces, o.replaces])) as any[])[0];
      if (!old) throw new Error(`job not found: ${o.replaces}`);
      if (ex.length && old.id === ex[0].id) throw new Error(`--replaces names the job being added (${o.title})`);
      if (old.status !== "retired") {
        await mgr.query(`UPDATE jobs SET enabled=0, status='retired' WHERE id=?`, [old.id]);
        await logEvent(mgr, "job.retire", "job", old.id, `${old.title}: replaced by ${o.title}`);
      }
    }
    if (ex.length && !o.force) return { row: ex[0], dup: true };
    let title = o.title;
    if (o.force) {
      let i = 2;
      // eslint-disable-next-line no-constant-condition
      while ((((await mgr.query(`SELECT 1 AS hit FROM jobs WHERE title=?`, [title])) as any[]).length)) title = `${o.title}-${i++}`;
    }
    const id = shortId(["job", title], 10);
    const created = nowIso();
    // #258: attribution rides the insert — the selected project (or the explicit
    // --project), and --owner / the session actor. Empty string = legacy-style unattributed.
    await mgr.query(
      `INSERT INTO jobs(id,title,command,every_minutes,at,enabled,runs,last_run,status,created,project_id,owner)
       VALUES(?,?,?,?,?,1,0,'','pending',?,?,?)`,
      [id, title, o.command, o.every ?? 0, o.at || "", created, o.projectId || "", o.owner || ""]
    );
    await logEvent(mgr, "job.add", "job", id, title);
    return {
      row: {
        id, title, command: o.command, every_minutes: o.every ?? 0, at: o.at || "",
        enabled: 1, runs: 0, last_run: "", status: "pending", created,
        project_id: o.projectId || "", owner: o.owner || "", // #258: attribution rides the receipt too
      },
      dup: false,
    };
  });
}

/**
 * 按 title 就地改写作业命令/周期（`verify graduate --schedule --db …` 的重定向用）。
 *
 * `jobAdd` 按 title 幂等，命中时原样返回旧行——若命令变了却静默 no-op，输出会展示新
 * 命令而 `jobs` 表仍是旧路径（r27 P2-1 实测：`--db` 重定向后作业每分钟照旧跑旧库）。
 * 这里把「存在则改、不存在返回 null」独立出来，由调用方决定新建与否。
 */
export async function jobRetarget(
  ds: DataSource,
  o: { title: string; command: string; every?: number }
): Promise<{ row: Record<string, any>; changed: boolean } | null> {
  return runTx(ds, async (mgr) => {
    const rows = (await mgr.query(`SELECT * FROM jobs WHERE title=?`, [o.title])) as any[];
    const ex = rows[0];
    if (!ex) return null;
    const every = Number(o.every ?? ex.every_minutes ?? 0);
    if (ex.command === o.command && Number(ex.every_minutes ?? 0) === every) {
      return { row: ex, changed: false };
    }
    await mgr.query(`UPDATE jobs SET command=?, every_minutes=? WHERE id=?`, [o.command, every, ex.id]);
    await logEvent(mgr, "job.retarget", "job", ex.id, o.title);
    return { row: { ...ex, command: o.command, every_minutes: every }, changed: true };
  });
}

// ---------------------------------------------------------------- job lifecycle (#220)

/** Find a job by id or title inside a transaction; throws when missing. */
async function jobRow(mgr: any, ref: string): Promise<any> {
  const rows = (await mgr.query(`SELECT * FROM jobs WHERE id=? OR title=? ORDER BY created LIMIT 1`, [ref, ref])) as any[];
  if (!rows.length) throw new Error(`job not found: ${ref}`);
  return rows[0];
}

/** Retire a job: disable it and mark it retired, with the reason in the event log. Rows and run history stay
 *  (nothing is deleted). Already retired → dup. */
export async function jobRetire(ds: DataSource, ref: string, reason: string): Promise<WriteResult> {
  if (!reason.trim()) throw new Error("job retire needs --reason");
  return runTx(ds, async (mgr) => {
    const j = await jobRow(mgr, ref);
    if (j.status === "retired") return { row: j, dup: true };
    await mgr.query(`UPDATE jobs SET enabled=0, status='retired' WHERE id=?`, [j.id]);
    await logEvent(mgr, "job.retire", "job", j.id, `${j.title}: ${reason.trim()}`);
    return { row: { ...j, enabled: 0, status: "retired" }, dup: false };
  });
}

/**
 * Old run rows beyond the newest `keep` per job (#220). Never selects a run in the job's newest failing streak, so
 * the evidence for a current failure always survives. With `apply` false this only lists; with `apply` true it
 * deletes exactly the listed rows in one transaction and logs `job.prune-runs`.
 */
export async function jobPruneRuns(ds: DataSource, keep: number, apply: boolean): Promise<{ jobs: Array<{ id: string; title: string; total: number; prune: number }>; deleted: number }> {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep must be a whole number ≥ 1");
  return runTx(ds, async (mgr) => {
    const jobs = (await mgr.query(`SELECT id, title FROM jobs ORDER BY created`)) as any[];
    const out: Array<{ id: string; title: string; total: number; prune: number }> = [];
    const doomed: string[] = [];
    for (const j of jobs) {
      const runs = (await mgr.query(`SELECT id, rc, finished FROM runs WHERE job_id=? ORDER BY started DESC, id DESC`, [j.id])) as any[];
      let streak = 0;
      for (const r of runs) { if (r.finished && r.rc === 0) break; streak++; }
      const protect = Math.max(keep, streak);
      const prune = runs.slice(protect).map((r) => r.id);
      if (prune.length) { out.push({ id: j.id, title: j.title, total: runs.length, prune: prune.length }); doomed.push(...prune); }
    }
    if (apply && doomed.length) {
      for (let i = 0; i < doomed.length; i += 500) {
        const chunk = doomed.slice(i, i + 500);
        await mgr.query(`DELETE FROM runs WHERE id IN (${chunk.map(() => "?").join(",")})`, chunk);
      }
      await logEvent(mgr, "job.prune-runs", "job", "*", `deleted ${doomed.length} run(s) beyond the newest ${keep} per job`);
    }
    return { jobs: out, deleted: apply ? doomed.length : 0 };
  });
}

// ================================================================ artifacts (versioned appends, batch 2)

const PG_TASK_COLS = {
  artifacts: ["id", "project_id", "kind", "title", "format", "content", "version", "created", "updated", "meta"],
  projects: ["id", "name", "status"],
  events: ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"],
};

function pgQ(mgr: EntityManager, sql: string, params: unknown[] = []): Promise<any> {
  if (ormDialect(mgr) !== "postgres") return mgr.query(sql, params as any[]);
  let i = 0;
  return mgr.query(sql.replace(/\?/g, () => "$" + ++i), params as any[]);
}

function pgDomainErr(mgr: EntityManager, msg: string): Error {
  return ormDialect(mgr) === "postgres" ? new PgWriteError(msg) : new Error(msg);
}

export async function artifactAdd(
  ds: DataSource,
  projectId: string,
  kind: string,
  title: string,
  content: string,
  format = "markdown",
  meta = ""
): Promise<{ row: Record<string, any>; version: number }> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") {
      await requirePgColumns(mgr, PG_TASK_COLS);
      await assertPgWriteTarget(mgr);
      await assertPgProjectWritable(mgr, projectId);
      // Serialize concurrent version numbering for the same (project, kind, title) on PG.
      await mgr.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`ygl:artifact:${projectId}:${kind}:${title}`]);
    }
    // version numbering inside the transaction — no duplicate versions under concurrency
    const max = (await pgQ(
      mgr,
      `SELECT COALESCE(MAX(version),0) AS m FROM artifacts WHERE project_id=? AND kind=? AND title=?`,
      [projectId, kind, title]
    )) as any[];
    const ver = Number(max?.[0]?.m ?? 0) + 1;
    const id = shortId(["art", projectId, kind, title, String(ver)], 10);
    const created = nowIso();
    await pgQ(
      mgr,
      `INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,meta) VALUES(?,?,?,?,?,?,?,?,?)`,
      [id, projectId, kind, title, format, content, ver, created, meta]
    );
    await logEvent(mgr, "artifact.add", "artifact", id, `${kind}:${title} v${ver}`);
    return {
      row: { id, project_id: projectId, kind, title, format, content, version: ver, created, meta },
      version: ver,
    };
  });
}

// ================================================================ engineering artifacts (spec R12, 0.32)

export { TASK_STATUSES } from "./lifecycle";
/** States `task todo|doing|done` (and the WebUI step / MCP advance) may set directly. */
const TASK_STEPS = ["todo", "doing", "done"];

/** Create a task artifact (kind=task). The meta envelope carries status, status_at and an optional owner (#220). */
export async function taskAdd(ds: DataSource, projectId: string, title: string, note = "", owner = ""): Promise<Record<string, any>> {
  const meta = { status: "todo", status_at: nowIso(), ...(owner ? { owner } : {}) };
  const r = await artifactAdd(ds, projectId, "task", title, note, "markdown", JSON.stringify(meta));
  return r.row;
}

/** Read a task row and its meta envelope inside a transaction; throws when missing or owned by another project. */
async function taskRow(mgr: EntityManager, taskId: string, projectId?: string): Promise<{ row: any; meta: any }> {
  const isPg = ormDialect(mgr) === "postgres";
  if (isPg) {
    await requirePgColumns(mgr, PG_TASK_COLS);
    await assertPgWriteTarget(mgr);
    if (projectId) await assertPgProjectWritable(mgr, projectId);
  }
  const rows = (await pgQ(
    mgr,
    `SELECT * FROM artifacts WHERE id=? AND kind='task'${isPg ? " FOR UPDATE" : ""}`,
    [taskId]
  )) as any[];
  if (!rows.length) throw pgDomainErr(mgr, `task not found: ${taskId}`);
  if (projectId && rows[0].project_id !== projectId) {
    const owner = (await pgQ(mgr, "SELECT name FROM projects WHERE id=? LIMIT 1", [rows[0].project_id])) as any[];
    const hint = owner[0]?.name ? `  (it belongs to project '${owner[0].name}' — use -p ${owner[0].name})` : "";
    throw pgDomainErr(mgr, `task not found: ${taskId}${hint}`);
  }
  if (isPg && !projectId && rows[0].project_id) await assertPgProjectWritable(mgr, rows[0].project_id);
  let meta: any = {};
  try { meta = rows[0].meta ? JSON.parse(rows[0].meta) : {}; } catch { /* malformed → reset */ }
  return { row: rows[0], meta };
}

/** Move a task along its state machine (todo|doing|done); logs task.status. Every change stamps status_at; done
 *  stamps done_at; leaving done/cancelled (a reopen) clears done_at and cancel_reason, which describe that state. */
export async function taskSetStatus(ds: DataSource, taskId: string, status: string, projectId?: string): Promise<Record<string, any>> {
  if (status === "cancelled") throw new PgWriteError("cancelling needs a reason: task cancel <id> --reason \"<why>\"");
  if (!TASK_STEPS.includes(status)) throw new PgWriteError(`status must be one of ${TASK_STEPS.join("|")}`);
  return runTx(ds, async (mgr) => {
    const { row, meta } = await taskRow(mgr, taskId, projectId);
    const from = meta.status || "todo";
    // A cancelled task is closed: it comes back only through an explicit reopen (→ todo), never straight to work.
    if (from === "cancelled" && status !== "todo") throw pgDomainErr(mgr, `task ${taskId} is cancelled — reopen it first: task reopen ${taskId}`);
    // Same status again is a no-op (review of f509022): re-stamping status_at would hide a stale task from task stale.
    if (from === status) return { id: taskId, title: row.title, from, to: status, status_at: meta.status_at || "", duplicate: true };
    const now = nowIso();
    const { done_at: _d, cancel_reason: _c, ...rest } = meta;
    const next = { ...rest, status, status_at: now, ...(status === "done" ? { done_at: now } : {}) };
    await pgQ(mgr, `UPDATE artifacts SET meta=?, updated=? WHERE id=?`, [JSON.stringify(next), now, taskId]);
    await logEvent(mgr, "task.status", "task", taskId, `${from} → ${status}`, "info");
    return { id: taskId, title: row.title, from, to: status, status_at: now };
  });
}

/** Close a task without doing it (#220): status cancelled with a required reason, instead of a fake done or an
 *  open todo nobody will touch. Already cancelled → dup (reason unchanged). */
export async function taskCancel(ds: DataSource, taskId: string, reason: string, projectId?: string): Promise<Record<string, any>> {
  if (!reason.trim()) throw new PgWriteError("task cancel needs --reason");
  return runTx(ds, async (mgr) => {
    const { row, meta } = await taskRow(mgr, taskId, projectId);
    const from = meta.status || "todo";
    if (from === "cancelled") return { id: taskId, title: row.title, from, to: "cancelled", cancel_reason: meta.cancel_reason, duplicate: true };
    const now = nowIso();
    const { done_at: _d, ...rest } = meta;
    await pgQ(mgr, `UPDATE artifacts SET meta=?, updated=? WHERE id=?`,
      [JSON.stringify({ ...rest, status: "cancelled", status_at: now, cancel_reason: reason.trim() }), now, taskId]);
    await logEvent(mgr, "task.status", "task", taskId, `${from} → cancelled: ${reason.trim()}`, "info");
    return { id: taskId, title: row.title, from, to: "cancelled", cancel_reason: reason.trim(), status_at: now };
  });
}

/** Set (or change) a task's owner (#220 T5). Same owner again → dup. */
export async function taskAssign(ds: DataSource, taskId: string, owner: string, projectId?: string): Promise<Record<string, any>> {
  if (!owner.trim()) throw new PgWriteError("task assign needs an owner");
  return runTx(ds, async (mgr) => {
    const { row, meta } = await taskRow(mgr, taskId, projectId);
    if (meta.owner === owner.trim()) return { id: taskId, title: row.title, owner: meta.owner, duplicate: true };
    await pgQ(mgr, `UPDATE artifacts SET meta=?, updated=? WHERE id=?`, [JSON.stringify({ ...meta, owner: owner.trim() }), nowIso(), taskId]);
    await logEvent(mgr, "task.assign", "task", taskId, `${meta.owner || "—"} → ${owner.trim()}`, "info");
    return { id: taskId, title: row.title, from: meta.owner || "", owner: owner.trim() };
  });
}

// ================================================================ skills (batch 2)

const PG_EVENT_COLS = ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"];
const PG_SKILL_UPSERT_COLS = {
  skills: ["id", "name", "version", "description", "body", "tags", "origin", "enabled", "hits", "scope", "created", "updated", "ngram", "ngram_tsv"],
  events: PG_EVENT_COLS,
};
const PG_SKILL_DEL_COLS = {
  skills: ["id", "name"],
  relations: ["src_type", "src_id", "rel"],
};
const PG_SKILL_ENABLE_COLS = {
  skills: ["id", "name", "enabled", "updated"],
};
const PG_KB_PROMOTE_COLS = {
  kb_notes: ["id", "title", "body", "tags", "scope"],
  relations: ["id", "src_type", "src_id", "dst_type", "dst_id", "rel", "weight", "created"],
  evidence: ["id"],
  claims: ["id"],
  ...PG_SKILL_UPSERT_COLS,
};

/** Skill upsert inside an EXISTING transaction/EntityManager. Batch importers
 *  (db init cold-start) use this to keep one transaction + savepoints; `emit`
 *  lets them aggregate one summary event instead of N per-skill events. */
export async function skillUpsertIn(
  mgr: EntityManager,
  o: { name: string; description?: string; body?: string; tags?: string; version?: string; origin?: string; scope?: string },
  opts: { emit?: boolean } = {},
): Promise<Record<string, any>> {
  const now = nowIso();
  const ver = o.version || "0.1.0";
  const desc = o.description || "";
  const body = o.body || "";
  const tags = o.tags || "";
  const origin = o.origin || "";
  const scopeVal = validateScope(o.scope);
  const hasScope = o.scope !== undefined ? 1 : 0;
  if (ormDialect(mgr) === "postgres") {
    await requirePgColumns(mgr, PG_SKILL_UPSERT_COLS);
    await assertPgWriteTarget(mgr);
    await assertPgSearch(mgr, "skills");
    const ng = ngram(`${o.name} ${desc} ${tags} ${body}`);
    const rows = (await mgr.query(
      `INSERT INTO skills(id,name,version,description,body,tags,origin,scope,created,updated,ngram)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT(name) DO UPDATE SET
         version=excluded.version, description=excluded.description, body=excluded.body,
         tags=excluded.tags, origin=excluded.origin, scope=CASE WHEN $12 = 1 THEN excluded.scope ELSE skills.scope END,
         updated=excluded.updated, ngram=excluded.ngram
       RETURNING *`,
      [shortId(["skill", o.name], 10), o.name, ver, desc, body, tags, origin, scopeVal, now, now, ng, hasScope]
    )) as any[];
    if (!rows.length) throw new PgWriteError("skill upsert returned no row");
    const { ngram: _n, ngram_tsv: _t, ...s } = rows[0];
    if (opts.emit !== false) await logEvent(mgr, "skill.upsert", "skill", s.id, s.name);
    return s;
  }
  await mgr.query(
    // #276: scope 随 promote/rescope 更新（空串显式传入即清空）
    `INSERT INTO skills(id,name,version,description,body,tags,origin,scope,created,updated)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(name) DO UPDATE SET
       version=excluded.version, description=excluded.description, body=excluded.body,
       tags=excluded.tags, origin=excluded.origin, scope=CASE WHEN ? = 1 THEN excluded.scope ELSE skills.scope END, updated=excluded.updated`,
    [shortId(["skill", o.name], 10), o.name, ver, desc, body, tags, origin, scopeVal, now, now, hasScope]
  );
  const rows = (await mgr.query(`SELECT * FROM skills WHERE name=?`, [o.name])) as any[];
  const s = rows[0];
  // FTS shadow refresh in the SAME transaction (delete+reinsert, Store-era discipline)
  await ftsShadow(mgr, `DELETE FROM skills_fts WHERE id=?`, [s.id]);
  await ftsShadow(mgr, `INSERT INTO skills_fts(id,name,description,tags,ngram) VALUES(?,?,?,?,?)`, [
    s.id, s.name, s.description, s.tags, ngram(`${s.name} ${s.description} ${s.tags} ${s.body}`),
  ]);
  if (opts.emit !== false) await logEvent(mgr, "skill.upsert", "skill", s.id, s.name);
  return s;
}

export async function skillUpsert(
  ds: DataSource,
  o: { name: string; description?: string; body?: string; tags?: string; version?: string; origin?: string; scope?: string }
): Promise<Record<string, any>> {
  return runTx(ds, (mgr) => skillUpsertIn(mgr, o));
}

/** Admit a note and snapshot its real support links with the skill in one transaction. */
export async function kbPromote(ds: DataSource, ref: string, options: { name?: string; force?: boolean } = {}): Promise<Record<string, any>> {
  return runTx(ds, async mgr => {
    const pg = ormDialect(mgr) === "postgres";
    if (pg) {
      await requirePgColumns(mgr, PG_KB_PROMOTE_COLS);
      await assertPgWriteTarget(mgr);
      await assertPgSearch(mgr, "skills");
    }
    const note = (await pgQ(mgr, pg ? "SELECT * FROM kb_notes WHERE id=? FOR SHARE" : "SELECT * FROM kb_notes WHERE id=?", [ref]))[0];
    if (!note) throw pgDomainErr(mgr, "kb note not found: " + ref);
    // #321: a retired note must not become a skill — point at the live one.
    const retiredRel = (await pgQ(
      mgr,
      `SELECT dst_id, rel FROM relations WHERE src_type='kb' AND src_id=? AND dst_type='kb' AND (rel='superseded-by' OR (rel='deprecated' AND dst_id=src_id)) ORDER BY CASE WHEN rel='superseded-by' THEN 1 ELSE 0 END DESC LIMIT 1`,
      [note.id]
    )) as Array<{ dst_id: string; rel: string }>;
    if (retiredRel.length) {
      throw pgDomainErr(mgr, retiredRel[0].rel === "superseded-by"
        ? `kb promote refused: note ${note.id} is superseded by ${retiredRel[0].dst_id} — promote the replacement instead (undo with: ygl-trees kb unsupersede ${note.id})`
        : `kb promote refused: note ${note.id} is deprecated (undo with: ygl-trees kb undeprecate ${note.id})`);
    }
    const { meta, body } = parseFrontmatter(note.body || "");
    const missing = ["cue", "lesson", "evidence"].filter(key => !String(meta[key] || "").trim());
    const refs = (await pgQ(
      mgr,
      `SELECT DISTINCT r.type, r.id FROM (
         SELECT dst_type AS type,dst_id AS id FROM relations WHERE src_type='kb' AND src_id=?
         UNION SELECT src_type AS type,src_id AS id FROM relations WHERE dst_type='kb' AND dst_id=?
       ) r WHERE (r.type='evidence' AND EXISTS(SELECT 1 FROM evidence e WHERE e.id=r.id))
          OR (r.type='claim' AND EXISTS(SELECT 1 FROM claims c WHERE c.id=r.id))
       ORDER BY r.type,r.id`,
      [note.id, note.id]
    ) as { type: string; id: string }[]).sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const forced = options.force === true;
    if (missing.length && !refs.length && !forced) {
      throw pgDomainErr(mgr, "kb promote refused; missing: " + missing.join(", ") + "; no rel to real evidence/claim. Add nonempty cue/lesson/evidence frontmatter or link real evidence with rel. Do not fill fields with placeholder text just to pass this gate.");
    }
    const name = options.name || note.title;
    // #276: 技能继承笔记的 scope；rescope 后 re-promote 经 skillUpsertIn 的 ON CONFLICT 覆盖更新
    const skill = await skillUpsertIn(mgr, { name, description: deriveL1(body, note.title), body: note.body, tags: note.tags, origin: "kb:" + note.id, scope: note.scope });
    await pgQ(mgr, "DELETE FROM relations WHERE src_type='skill' AND src_id=? AND rel='promoted-with'", [name]);
    for (const support of refs) {
      await pgQ(
        mgr,
        `INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created)
         VALUES(?,'skill',?,?,?,'promoted-with',1,?)
         ON CONFLICT(id) DO NOTHING`,
        [shortId(["promotion", name, support.type, support.id], 10), name, support.type, support.id, nowIso()]
      );
    }
    await logEvent(mgr, "kb.promote", "kb_note", note.id, { name, forced, support_refs: refs });
    return { ...skill, support_refs: refs };
  });
}

export async function skillDel(ds: DataSource, name: string): Promise<void> {
  return runTx(ds, async (mgr) => {
    const pg = ormDialect(mgr) === "postgres";
    if (pg) {
      await requirePgColumns(mgr, PG_SKILL_DEL_COLS);
      await assertPgWriteTarget(mgr);
    }
    const rows = (await pgQ(mgr, pg ? `SELECT id FROM skills WHERE name=? FOR UPDATE` : `SELECT id FROM skills WHERE name=?`, [name])) as any[];
    if (!rows.length) throw pgDomainErr(mgr, `skill not found: ${name}`);
    await ftsShadow(mgr, `DELETE FROM skills_fts WHERE id=?`, [rows[0].id]);
    await pgQ(mgr, "DELETE FROM relations WHERE src_type='skill' AND src_id=? AND rel='promoted-with'", [name]);
    await pgQ(mgr, `DELETE FROM skills WHERE id=?`, [rows[0].id]);
  });
}

export async function skillEnabled(ds: DataSource, name: string, on: boolean): Promise<boolean> {
  return runTx(ds, async (mgr) => {
    const pg = ormDialect(mgr) === "postgres";
    if (pg) {
      await requirePgColumns(mgr, PG_SKILL_ENABLE_COLS);
      await assertPgWriteTarget(mgr);
    }
    const rows = (await pgQ(mgr, pg ? `SELECT id FROM skills WHERE name=? FOR UPDATE` : `SELECT id FROM skills WHERE name=?`, [name])) as any[];
    if (!rows.length) return false;
    await pgQ(mgr, `UPDATE skills SET enabled=?, updated=? WHERE id=?`, [on ? 1 : 0, nowIso(), rows[0].id]);
    return true;
  });
}

export async function skillRefAdd(
  ds: DataSource,
  skillName: string,
  refPath: string,
  content: string
): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    const s = (await mgr.query(`SELECT id FROM skills WHERE name=?`, [skillName])) as any[];
    if (!s.length) throw new Error(`skill not found: ${skillName}`);
    const id = shortId(["ref", s[0].id, refPath], 10);
    await mgr.query(
      `INSERT INTO skill_refs(id,skill_id,path,content) VALUES(?,?,?,?)
       ON CONFLICT(skill_id,path) DO UPDATE SET content=excluded.content`,
      [id, s[0].id, refPath, content]
    );
    const rows = (await mgr.query(`SELECT * FROM skill_refs WHERE skill_id=? AND path=?`, [s[0].id, refPath])) as any[];
    return rows[0];
  });
}


/** #82（总工裁 direct-a7b1e30a / 复核 direct-9ea58cd0 B）：软删默认——status='archived'，
 *  **不动任何资产**（证据链不可逆，级联删除在 agent 批量脚本下是灾难放大器）。 */
export async function projectArchive(ds: DataSource, name: string): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    const rows = (await mgr.query(`SELECT * FROM projects WHERE name=?`, [name])) as any[];
    if (!rows.length) return { not_found: true };
    await mgr.query(`UPDATE projects SET status='archived', updated=? WHERE id=?`, [nowIso(), rows[0].id]);
    await logEvent(mgr, "project.archive", "project", rows[0].id, name);
    return { ...rows[0], status: "archived", archived: true };
  });
}

/** #82：restore——归档的反向（status 回 active）。资产一直在，无需搬运。 */
export async function projectRestore(ds: DataSource, name: string): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    const rows = (await mgr.query(`SELECT * FROM projects WHERE name=?`, [name])) as any[];
    if (!rows.length) return { not_found: true };
    await mgr.query(`UPDATE projects SET status='active', updated=? WHERE id=?`, [nowIso(), rows[0].id]);
    await logEvent(mgr, "project.restore", "project", rows[0].id, name);
    return { ...rows[0], status: "active", restored: true };
  });
}

/** #176 W1: archive / restore on PG, with the same row, audit event and selection effect as SQLite.
 *  The project row is taken FOR UPDATE: writers hold it FOR SHARE (assertPgProjectWritable), so an archive waits
 *  for writes already in flight and later ones see `archived`. Unlike the SQLite path, the selection pointers
 *  are cleared in the same transaction. Hard delete is not offered here. */
export async function projectStatusPg(ds: DataSource, name: string, to: "archived" | "active"): Promise<{ row: Record<string, any>; counts: Record<string, number> }> {
  return runTx(ds, async (mgr) => {
    await assertPgWriteTarget(mgr);
    const rows = await mgr.query("SELECT * FROM projects WHERE name=$1 FOR UPDATE", [name]);
    if (!rows.length) throw new PgWriteError("project not found: " + name);
    const id = rows[0].id;
    const counts: Record<string, number> = {};
    if (to === "archived") {
      for (const t of ["queries", "sources", "evidence", "claims", "artifacts", "trees"]) {
        counts[t] = Number((await mgr.query(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id=$1`, [id]))[0]?.n ?? 0);
      }
    }
    await mgr.query("UPDATE projects SET status=$2, updated=$3 WHERE id=$1", [id, to, nowIso()]);
    if (to === "archived") {
      const sid = process.env.YGL_SESSION || process.env.DSH_SESSION_ID!;
      await mgr.query("UPDATE meta SET value='' WHERE key IN ($1,'current_project') AND value=$2", ["current_project@" + sid, name]);
    }
    await logEvent(mgr, to === "archived" ? "project.archive" : "project.restore", "project", id, name);
    return { row: { ...rows[0], status: to, ...(to === "archived" ? { archived: true } : { restored: true }) }, counts };
  });
}

/** #82：硬删只对**空项目**开放（无级联）——调用方先按类型点名计数并拒绝非空；
 *  这里再断言一次（同事务内），防止并发或调用方漏检。 */
export async function projectDeleteEmpty(ds: DataSource, name: string): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    const rows = (await mgr.query(`SELECT * FROM projects WHERE name=?`, [name])) as any[];
    if (!rows.length) return { not_found: true };
    const pid = rows[0].id;
    const counts: Record<string, number> = {};
    for (const t of ["queries", "sources", "evidence", "claims", "artifacts", "trees"]) {
      const r = (await mgr.query(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id=?`, [pid])) as any[];
      counts[t] = Number(r[0]?.n ?? 0);
    }
    const nonEmpty = Object.entries(counts).filter(([, n]) => n > 0);
    if (nonEmpty.length) return { refused: true, counts };
    await mgr.query(`DELETE FROM projects WHERE id=?`, [pid]);
    await logEvent(mgr, "project.delete", "project", pid, name);
    return { ...rows[0], deleted: true, counts };
  });
}

/** PG selection is a configuration write, scoped to the calling session and audited atomically. */
export async function projectUsePg(ds: DataSource, name: string): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    await assertPgWriteTarget(mgr);
    const rows = await mgr.query("SELECT * FROM projects WHERE name=$1 FOR SHARE", [name]);
    if (!rows.length) throw new PgWriteError("project not found: " + name);
    await assertPgProjectWritable(mgr, rows[0].id);
    const sid = process.env.YGL_SESSION || process.env.DSH_SESSION_ID!;
    const key = "current_project@" + sid;
    // Seed then lock this session's key, not every business operation globally.
    await mgr.query("INSERT INTO meta(key,value) VALUES($1,'') ON CONFLICT(key) DO NOTHING", [key]);
    const prior = (await mgr.query("SELECT value FROM meta WHERE key=$1 FOR UPDATE", [key]))[0].value;
    await mgr.query("UPDATE meta SET value=$2 WHERE key=$1", [key, name]);
    await logEvent(mgr, "project.use", "project", name, { name, session: sid });
    return { project: name, scope: "session", session: sid, selected: name, prior: prior || null };
  });
}

// ================================================================ projects (batch 2)

/** R16.2: `project new` selects via the SESSION key only — the global
 *  pointer is demoted to migration fallback and must not be re-pointed
 *  implicitly (parallel sessions used to steal each other's selection). */
export async function projectCreate(ds: DataSource, name: string, question = ""): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) === "postgres") {
      const sid = process.env.YGL_SESSION || process.env.DSH_SESSION_ID;
      if (!sid?.trim()) throw new Error("PG writes require YGL_SESSION or DSH_SESSION_ID");
      await assertPgWriteTarget(mgr);
      const now = nowIso();
      const r = await insertOrFetch({
        table: "projects", cols: ["id", "name", "question", "status", "created", "updated"],
        values: [shortId(["proj", name], 10), name, question, "active", now, now], conflictCols: ["name"],
      }, { dialect: "pg", all: (sql, params) => mgr.query(sql, params) });
      if (!r.row) throw new Error("project upsert returned no row");
      if (r.row.status === "archived") throw new Error("project is archived; restore it before selecting it");
      await mgr.query("INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", ["current_project@" + sid, name]);
      if (!r.duplicate) await logEvent(mgr, "project.create", "project", r.row.id, name);
      await logEvent(mgr, "project.use", "project", name, { name, session: sid });
      return r.duplicate ? { ...r.row, duplicate: true } : r.row;
    }
    // Idempotency (frozen contract): re-creating a project selects it instead
    // of failing on the UNIQUE name — "new" is also the switch verb.
    const sessionKey = `current_project@${process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "default"}`;
    const existing = (await mgr.query(`SELECT * FROM projects WHERE name=?`, [name])) as any[];
    if (existing.length) {
      await mgr.query(
        `INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        [sessionKey, name]
      );
      return { ...existing[0], duplicate: true };
    }
    const now = nowIso();
    const id = shortId(["proj", name], 10);
    await mgr.query(
      `INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,'active',?,?)`,
      [id, name, question, now, now]
    );
    // selecting the new project is part of the create — same transaction
    await mgr.query(
      `INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [sessionKey, name]
    );
    await logEvent(mgr, "project.create", "project", id, name);
    const rows = (await mgr.query(`SELECT * FROM projects WHERE id=?`, [id])) as any[];
    return rows[0];
  });
}


export interface ProjectSyncStep {
  kind: "project" | "source" | "evidence" | "claim" | "link" | "supersession" | "resolution";
  table: "projects" | "sources" | "evidence" | "claims" | "claim_evidence" | "relations";
  row: Record<string, any>;
  key: string[];
  event?: {
    kind: string;
    payload: string;
  };
}

/** Each replay step commits its row, search shadow and audit together; the caller reports only committed steps. */
export async function projectSyncStep(ds: DataSource, step: ProjectSyncStep, guard?: (mgr: EntityManager) => Promise<void>): Promise<void> {
  return runTx(ds, async (mgr) => {
    if (ormDialect(mgr) !== "sqlite")
      throw new Error("project sync writes require SQLite");
    await guard?.(mgr);
    const { row, kind } = step;
    if (kind === "resolution") {
      await mgr.query("UPDATE claims SET status=?,updated=? WHERE id=?", [row.status, row.updated, row.id]);
      await logEvent(mgr, step.event?.kind ?? "claim.sync-state", "claim", row.id, step.event?.payload ?? row.status);
      return;
    }
    const columns = Object.keys(row);
    await mgr.query("INSERT INTO " + step.table + " (" + columns.map(k => '"' + k + '"').join(",") + ") VALUES(" + columns.map(() => "?").join(",") + ")", columns.map(k => row[k]));
    if (kind === "source")
      await ftsShadow(mgr, "INSERT INTO sources_fts(id,title,abstract,content,ngram) VALUES(?,?,?,?,?)", [row.id, row.title, row.abstract, row.content, ngram(row.title + " " + row.abstract + " " + row.content + " " + row.tags)]);
    if (kind === "evidence")
      await ftsShadow(mgr, "INSERT INTO evidence_fts(id,quote,ngram) VALUES(?,?,?)", [row.id, row.quote, ngram(row.quote)]);
    const event = ({ project: "project.create", source: "source.add", evidence: "evidence.add", claim: "claim.add", link: "claim.link", supersession: "rel.add" } as const)[kind];
    await logEvent(mgr, event, kind === "link" ? "claim" : kind === "supersession" ? "relation" : kind, row.id ?? row.claim_id, { sync: true });
  });
}

// ================================================================ verifier registry (v13, #206)

/** A verifier instance row as the command layer computed it: identity fields are content-addressed
 *  (the caller derives id + identity_sha256 from pack@version + binding); owner/schedule are mutable. */
export interface VerifierInstanceInput {
  id: string;
  identity_sha256: string;
  kind: string;
  pack: string;
  pack_version: string;
  binding: string;
  owner: string;
  schedule: string;
  state: string;
}

async function revokeVerifierLeasePg(mgr: EntityManager, instanceId: string, reason: string): Promise<void> {
  const cur = (await mgr.query(`SELECT generation::text AS generation,holder FROM verifier_leases WHERE instance_id=$1 FOR UPDATE`, [instanceId])) as Array<{ generation: string; holder: string | null }>;
  if (!cur.length) return;
  if (BigInt(cur[0].generation) >= 9223372036854775807n) throw new Error("lease generation reached PG bigint upper bound; refusing wraparound");
  const raw = await mgr.query(
    `WITH d AS MATERIALIZED (SELECT clock_timestamp() t) UPDATE verifier_leases SET generation=generation+1,holder=NULL,attempt_id=NULL,expires_at=NULL,claimed_at=NULL,claim_op_id=NULL,updated=to_char((SELECT t FROM d) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') WHERE instance_id=$1 RETURNING generation::text AS generation`,
    [instanceId]
  );
  const rows = (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0]) && typeof raw[1] === "number" ? raw[0] : Array.isArray(raw) ? raw : []) as Array<{ generation: string }>;
  if (cur[0].holder !== null && rows.length) {
    await logEvent(mgr, "verifier.lease.revoke", "verifier_instance", instanceId, { reason, previous_holder: cur[0].holder, next_generation: rows[0].generation });
  }
}

export async function verifierInstanceCreate(ds: DataSource, o: VerifierInstanceInput): Promise<WriteResult & { updated: string[] }> {
  return runTx(ds, async (mgr) => {
    const isPg = ormDialect(mgr) === "postgres";
    const q = (sql: string, p: any[]) => mgr.query(isPg ? sql.replace(/\?/g, (() => { let i = 0; return () => `$${++i}`; })()) : sql, p) as Promise<any[]>;
    const incarnation = `inc_${randomBytes(12).toString("hex")}`;
    const selSql = `SELECT * FROM verifier_instances WHERE identity_sha256=?${isPg ? " FOR UPDATE" : ""}`;
    let ex = await q(selSql, [o.identity_sha256]);
    if (!ex.length) {
      const now = nowIso();
      const params = [o.id, o.identity_sha256, o.kind, o.pack, o.pack_version, o.binding, o.owner, o.schedule || "manual", o.state, now, now, incarnation];
      const ins = await q(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev) VALUES(?,?,?,?,?,?,?,?,?,'',?,?,?,1)${isPg ? " ON CONFLICT (identity_sha256) DO NOTHING RETURNING *" : ""}`,
        params
      );
      if (!isPg || ins.length) {
        await logEvent(mgr, "verifier.instance.create", "verifier_instance", o.id, { pack: `${o.pack}@${o.pack_version}`, owner: o.owner, state: o.state });
        return { row: isPg ? ins[0] : (await q(`SELECT * FROM verifier_instances WHERE id=?`, [o.id]))[0], dup: false, updated: [] };
      }
      ex = await q(selSql, [o.identity_sha256]);
    }
    const row = ex[0];
    const updated: string[] = [];
    if (o.owner && o.owner !== row.owner) updated.push("owner");
    if (o.schedule && o.schedule !== row.schedule) updated.push("schedule");
    if (updated.length) {
      const ownerChanged = updated.includes("owner");
      await q(`UPDATE verifier_instances SET owner=?,schedule=?,updated=?,binding_rev=binding_rev+? WHERE id=?`, [
        ownerChanged ? o.owner : row.owner, updated.includes("schedule") ? o.schedule : row.schedule, nowIso(), ownerChanged ? 1 : 0, row.id,
      ]);
      if (isPg && ownerChanged) await revokeVerifierLeasePg(mgr, row.id, "owner_change");
      await logEvent(mgr, "verifier.instance.update", "verifier_instance", row.id, { fields: updated });
    }
    return { row: (await q(`SELECT * FROM verifier_instances WHERE id=?`, [row.id]))[0], dup: true, updated };
  });
}

/** One evidence row for an instance (run ids are the engine report's run_id). */
export interface VerifierRunInput {
  id: string;
  verdict: string;
  judged_at: string;
  target_sha: string;
  payload_sha256: string;
  archive_sha256: string;
  executor: string;
  engine_version: string;
}

/** #207 (S1 bridge): register-or-reuse the instance and append one run, in one transaction.
 *  Same run id on the same instance → `run_dup: true`, nothing written; the same run id already
 *  recorded under another instance is refused (a run is evidence for exactly one binding). */
export async function verifierRunRecord(
  ds: DataSource,
  instance: VerifierInstanceInput,
  run: VerifierRunInput
): Promise<{ instance: Record<string, any>; instance_created: boolean; run: Record<string, any>; run_dup: boolean }> {
  return runTx(ds, async (mgr) => {
    let inst = ((await mgr.query(`SELECT * FROM verifier_instances WHERE identity_sha256=?`, [instance.identity_sha256])) as any[])[0];
    let created = false;
    const now = nowIso();
    if (!inst) {
      const incarnation = `inc_${randomBytes(12).toString("hex")}`;
      await mgr.query(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES(?,?,?,?,?,?,?,?,?,'',?,?,?,1)`,
        [instance.id, instance.identity_sha256, instance.kind, instance.pack, instance.pack_version, instance.binding, instance.owner, instance.schedule || "manual", instance.state, now, now, incarnation]
      );
      await logEvent(mgr, "verifier.instance.create", "verifier_instance", instance.id, { pack: `${instance.pack}@${instance.pack_version}`, owner: instance.owner, kind: instance.kind });
      inst = ((await mgr.query(`SELECT * FROM verifier_instances WHERE id=?`, [instance.id])) as any[])[0];
      created = true;
    }
    const prior = ((await mgr.query(`SELECT * FROM verifier_runs WHERE id=?`, [run.id])) as any[])[0];
    if (prior) {
      if (prior.instance_id !== inst.id) throw new Error(`run ${run.id} is already recorded for verifier instance ${prior.instance_id}`);
      return { instance: inst, instance_created: created, run: prior, run_dup: true };
    }
    await mgr.query(
      `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [run.id, inst.id, run.verdict, run.judged_at, run.target_sha, run.payload_sha256, run.archive_sha256, run.executor, run.engine_version, now]
    );
    await logEvent(mgr, "verifier.run.record", "verifier_run", run.id, { instance: inst.id, verdict: run.verdict });
    const rows = (await mgr.query(`SELECT * FROM verifier_runs WHERE id=?`, [run.id])) as any[];
    return { instance: inst, instance_created: created, run: rows[0], run_dup: false };
  });
}

export async function verifierInstanceRetire(ds: DataSource, id: string, reason: string): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    const isPg = ormDialect(mgr) === "postgres";
    const q = (sql: string, p: any[]) => mgr.query(isPg ? sql.replace(/\?/g, (() => { let i = 0; return () => `$${++i}`; })()) : sql, p) as Promise<any[]>;
    const rows = await q(`SELECT * FROM verifier_instances WHERE id=?${isPg ? " FOR UPDATE" : ""}`, [id]);
    if (!rows.length) throw new Error(`verifier instance not found: ${id}`);
    if (rows[0].state === "retired") return { row: rows[0], dup: true };
    await q(`UPDATE verifier_instances SET state='retired',note=?,updated=? WHERE id=?`, [reason, nowIso(), id]);
    if (isPg) await revokeVerifierLeasePg(mgr, id, "instance_retire");
    await logEvent(mgr, "verifier.instance.retire", "verifier_instance", id, { reason });
    return { row: (await q(`SELECT * FROM verifier_instances WHERE id=?`, [id]))[0], dup: false };
  });
}

// ================================================================ patrol (v12, 0.93-T2)

async function lockPatrolPg(mgr: EntityManager): Promise<void> {
  if (ormDialect(mgr) === "postgres") await mgr.query("SELECT pg_advisory_xact_lock(176, 1)");
}

/** Register a boundary assertion. `sql` must be a SELECT that returns
 *  VIOLATING rows (empty = pass) — the command layer enforces the shape,
 *  this layer trusts it (writes.ts is the write surface, not validation). */
export async function patrolAdd(
  ds: DataSource,
  o: { name: string; sql: string; severity?: string; description?: string }
): Promise<WriteResult> {
  return runTx(ds, async (mgr) => {
    await lockPatrolPg(mgr);
    const ex = (await stateRows(mgr, `SELECT * FROM patrol_checks WHERE name=?`, [o.name])) as any[];
    if (ex.length) return { row: ex[0], dup: true };
    const id = shortId(["patrol", o.name], 10);
    const now = nowIso();
    const sev = o.severity || "S2";
    await stateRows(mgr,
      `INSERT INTO patrol_checks(id,name,description,sql,severity,enabled,created,updated)
       VALUES(?,?,?,?,?,1,?,?)`,
      [id, o.name, o.description || "", o.sql, sev, now, now]
    );
    await logEvent(mgr, "patrol.add", "patrol", id, `${o.name} [${sev}]`);
    return {
      row: { id, name: o.name, description: o.description || "", sql: o.sql, severity: sev, enabled: 1, created: now, updated: now },
      dup: false,
    };
  });
}

/** Remove a check (CASCADE clears its findings). */
export async function patrolRm(ds: DataSource, nameOrId: string): Promise<{ name: string; findings: number }> {
  return runTx(ds, async (mgr) => {
    await lockPatrolPg(mgr);
    const rows = (await stateRows(mgr, `SELECT * FROM patrol_checks WHERE id=? OR name=?`, [nameOrId, nameOrId])) as any[];
    if (!rows.length) throw new Error(`patrol check not found: ${nameOrId}`);
    const c = rows[0];
    const n = (await stateRows(mgr, `SELECT count(*) AS n FROM patrol_findings WHERE check_id=?`, [c.id])) as any[];
    await stateRows(mgr, `DELETE FROM patrol_findings WHERE check_id=?`, [c.id]);
    await stateRows(mgr, `DELETE FROM patrol_checks WHERE id=?`, [c.id]);
    await logEvent(mgr, "patrol.rm", "patrol", c.id, c.name);
    return { name: c.name, findings: Number(n?.[0]?.n ?? 0) };
  });
}

/** Upsert one patrol run's findings (called per check by the command layer
 *  with the violating rows it just read). Semantics:
 *    still-violating  → last_seen bump; reopen (status open, resolved=NULL,
 *                       first_seen reset) when it had regressed to a
 *                       resolved state — a returning violation is NEW work.
 *    gone + open|ack  → auto-`fixed` (the assertion passes now; the queue
 *                       must not carry stale rows) — resolved=now.
 *    gone + fixed|fp  → untouched (terminal dispositions).
 *  Returns per-check counters for the receipt. */
export async function patrolRecord(
  ds: DataSource,
  checkId: string,
  severity: string,
  violating: Array<Record<string, any>>
): Promise<{ violations: number; fresh: number; reopened: number; auto_fixed: number }> {
  const now = nowIso();
  return runTx(ds, async (mgr) => {
    await lockPatrolPg(mgr);
    const prior = (await stateRows(mgr, `SELECT * FROM patrol_findings WHERE check_id=?`, [checkId])) as any[];
    const byKey = new Map(prior.map((f: any) => [String(f.row_key), f]));
    const seen = new Set<string>();
    let fresh = 0, reopened = 0;
    for (const row of violating.slice(0, 500)) {
      const rowKey = String(row[Object.keys(row)[0]] ?? "");
      if (!rowKey || seen.has(rowKey)) continue;
      seen.add(rowKey);
      const detail = JSON.stringify(row).slice(0, 2000);
      const ex = byKey.get(rowKey);
      if (!ex) {
        const id = shortId(["pf", checkId, rowKey], 10);
        await stateRows(mgr,
          `INSERT INTO patrol_findings(id,check_id,row_key,detail,severity,status,first_seen,last_seen,resolved,note)
           VALUES(?,?,?,?,?,'open',?,?,NULL,'')`,
          [id, checkId, rowKey, detail, severity, now, now]
        );
        fresh++;
      } else {
        // Recurrence rule (0.93 P1, direct-6ca52c84): a finding that was
        // resolved (fixed|fp) and violates again REOPENS — status back to
        // open, first_seen reset, resolved cleared. Anything else (open, ack)
        // keeps its lane: ack means "seen, being worked" and survives reruns
        // while the violation persists.
        const wasResolved = ex.status === "fixed" || ex.status === "fp";
        await stateRows(mgr,
          `UPDATE patrol_findings SET last_seen=?, detail=?,
           status=CASE WHEN ? THEN 'open' ELSE status END,
           first_seen=CASE WHEN ? THEN ? ELSE first_seen END,
           resolved=CASE WHEN ? THEN NULL ELSE resolved END
           WHERE id=?`,
          [now, detail, wasResolved, wasResolved, now, wasResolved, ex.id]
        );
        if (wasResolved) reopened++;
      }
    }
    let autoFixed = 0;
    for (const f of prior) {
      if (seen.has(String(f.row_key))) continue;
      if (f.status === "open" || f.status === "ack") {
        await stateRows(mgr, `UPDATE patrol_findings SET status='fixed', resolved=? WHERE id=?`, [now, f.id]);
        autoFixed++;
      }
    }
    await logEvent(mgr, "patrol.run", "patrol", checkId, `violations=${violating.length} fresh=${fresh} reopened=${reopened} auto_fixed=${autoFixed}`);
    return { violations: seen.size, fresh, reopened, auto_fixed: autoFixed };
  });
}

/** Human disposition: ack (seen, being worked) | fp (false positive — the
 *  production allowlist lane) | fix (manual close without waiting for a rerun). */
export async function patrolDisposition(
  ds: DataSource,
  findingId: string,
  status: "ack" | "fp" | "fix",
  note: string
): Promise<Record<string, any>> {
  return runTx(ds, async (mgr) => {
    const rows = (await stateRows(mgr, `SELECT * FROM patrol_findings WHERE id=?`, [findingId])) as any[];
    if (!rows.length) throw new Error(`patrol finding not found: ${findingId}`);
    const f = rows[0];
    const now = nowIso();
    await stateRows(mgr,
      `UPDATE patrol_findings SET status=?, note=?, resolved=CASE WHEN ?='ack' THEN NULL ELSE ? END WHERE id=?`,
      [status === "fix" ? "fixed" : status, note || f.note, status, now, findingId]
    );
    await logEvent(mgr, "patrol.disposition", "patrol", f.check_id, `${findingId} → ${status}${note ? ` · ${note}` : ""}`);
    return { ...f, status: status === "fix" ? "fixed" : status, note: note || f.note };
  });
}
