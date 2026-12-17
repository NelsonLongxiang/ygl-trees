/**
 * library: 面向市场的只读经验库出口（#275）。
 *
 * 四类材料（claim/note/skill/check）投影为统一行形，游标分页 + --since，
 * 契约版本 ygl-library/1。只读：不写 events、不 bump hits/reuse。
 * 唯一调用方 = 市场经验库页面（本机 CLI --json / 后续 MCP HTTP）。
 */
import type { Env } from "../../../core/database/src/types";
import { readListIndex, prepareListIndex } from "./verify-list-index";
import { strictIsoTimestamp, AsOfError } from "./as-of";
import { validateScope } from "../../../core/text/src/scope";
import { LibraryUsageError, validateLibraryProject } from "./library-usage";
import { withPgDashboardSnapshot } from "./webui-pg";
export { LibraryUsageError } from "./library-usage";

export const LIBRARY_CONTRACT = "ygl-library/1";

export type LibraryKind = "claim" | "note" | "skill" | "check";
export const LIBRARY_KINDS: LibraryKind[] = ["claim", "note", "skill", "check"];

export interface LibraryRow {
  kind: LibraryKind;
  id: string;
  title: string;
  summary: string;
  status: string;
  created: string;
  updated: string;
  project?: string;
  scope?: string;
  [key: string]: unknown; // kind-specific fields, absent when unknown — never ""
}

export interface LibraryPage { contract: string; items: LibraryRow[]; total: number; next_cursor: string | null }
export interface LibraryShow { contract: string; kind: LibraryKind; id: string; body?: string; [key: string]: unknown }

const jsonObj = (s: any) => { try { return JSON.parse(s || "{}"); } catch { return {}; } };
const checkSummary = (s: any) => `pass ${s?.pass ?? 0} · fail ${s?.fail ?? 0} · error ${s?.error ?? 0}`;
const idFirstOrder = (p = "") => ` ORDER BY CASE WHEN ${p}id=? THEN 0 ELSE 1 END, ${p}updated DESC, ${p}id DESC LIMIT 1`;
const fromNote = (origin: any) => { const m = /^kb:(.+)$/.exec(origin || ""); return m ? m[1] : null; };

/** Strict ISO, same acceptance as verify prepare --as-of (#171). */
export function parseSince(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return null;
  // #278 review③：verify prepare --as-of 同款严格 ISO（Date.parse 会吞 "Nov 13 2026" 等松散形）
  try { return strictIsoTimestamp(raw, "since"); }
  catch (e) { if (e instanceof AsOfError) throw new LibraryUsageError(e.message); throw e; }
}

function pagination(limitRaw: string | undefined, cursor: string | undefined, scopeKey: string) {
  const raw = limitRaw ?? "200";
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 500) throw new LibraryUsageError("limit must be an integer from 1 to 500");
  let after: [string, string] | undefined;
  if (cursor !== undefined) {
    let k: any;
    try { if (cursor.length <= 4096) k = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch {}
    if (!Array.isArray(k) || k.length !== 3 || k[0] !== scopeKey || typeof k[1] !== "string" || typeof k[2] !== "string")
      throw new LibraryUsageError("invalid cursor for this list");
    after = [k[1], k[2]];
  }
  return { limit: Number(raw), after };
}

function pageEnvelope(rows: LibraryRow[], total: number, limit: number, scopeKey: string): LibraryPage {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    contract: LIBRARY_CONTRACT,
    items,
    total,
    next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([scopeKey, last.updated, last.id])).toString("base64url") : null,
  };
}

/** First paragraph after an optional leading YAML frontmatter block, cut to 200 chars. */
export function firstParagraph(body: string, cut = 200): string {
  // review⑨ plain rule: a leading --- line stripped only when a closing --- line exists
  let text = body || "";
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[0].trim() === "---") {
    const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    if (close > 0) text = lines.slice(close + 1).join("\n");
  }
  const para = text.split(/\r?\n\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
  return para.length > cut ? para.slice(0, cut) : para;
}

function claimRows(db: any, since: string | null, projectFilter?: string, scope?: string): LibraryRow[] {
  const clauses: string[] = []; const params: string[] = [];
  if (since) { clauses.push("c.updated >= ?"); params.push(since); }
  if (projectFilter) { clauses.push("p.name = ?"); params.push(projectFilter); }
  if (scope !== undefined) { clauses.push("c.scope = ?"); params.push(scope); }
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  return (db.all(
    "SELECT c.id,c.text,c.status,c.confidence,c.channel,c.scope,c.created,c.updated,p.name AS project FROM claims c LEFT JOIN projects p ON p.id=c.project_id" + where + " ORDER BY c.updated DESC, c.id DESC",
    params) as any[]).map((r) => {
    const e0 = db.get("SELECT e.note FROM claim_evidence ce JOIN evidence e ON e.id=ce.evidence_id WHERE ce.claim_id=? ORDER BY e.created, e.id LIMIT 1", [r.id]) as any;
    return claimRow(r, (e0?.note && String(e0.note).trim()) || "");
  });
}

function claimRow(r: any, summary: string, evidence?: unknown[]): LibraryRow {
  const row: LibraryRow = {
    kind: "claim", id: r.id, title: r.text, summary,
    status: evidence === undefined && r.status === "unverified" ? "open" : r.status,
    created: r.created, updated: r.updated,
  };
  if (evidence !== undefined) row.evidence = evidence;
  else if (r.project) row.project = r.project;
  if (typeof r.confidence === "string" && r.confidence.trim()) row.confidence = r.confidence;
  if (evidence !== undefined && r.project) row.project = r.project;
  row.scope = r.scope;
  return row;
}

function noteRow(r: any, full = false): LibraryRow {
  const row: LibraryRow = {
    kind: "note", id: r.id, title: r.title, summary: firstParagraph(r.body),
    status: "open", created: r.created, updated: r.updated,
  };
  if (full) row.body = r.body;
  if (r.tags) row.tags = r.tags;
  if (typeof r.confidence === "string" && r.confidence.trim()) row.confidence = r.confidence;
  if (r.source_url) row.source_url = r.source_url;
  if (r.scope) row.scope = r.scope;
  return row;
}

function knowledgeRows(db: any, kind: "note" | "skill", since: string | null, scope?: string): LibraryRow[] {
  const note = kind === "note";
  const clauses: string[] = note ? [] : ["origin LIKE 'kb:%'"], params: string[] = [];
  if (since) { clauses.push("updated >= ?"); params.push(since); }
  if (scope !== undefined) { clauses.push("scope = ?"); params.push(scope); }
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const columns = note ? "id,title,body,tags,confidence,source_url,scope,created,updated FROM kb_notes" :
    "id,name,version,description,tags,origin,enabled,hits,scope,created,updated FROM skills";
  return (db.all("SELECT " + columns + where + " ORDER BY updated DESC, id DESC", params) as any[]).map(r => {
    if (note) return noteRow(r);
    const row: LibraryRow = {
      kind: "skill", id: r.id, title: r.name, summary: r.description || "",
      status: r.enabled ? "enabled" : "disabled", created: r.created, updated: r.updated,
      from_note: fromNote(r.origin),
    };
    if (r.scope) row.scope = r.scope;
    if (r.version) row.version = r.version;
    if (r.tags) row.tags = r.tags;
    return row;
  });
}

/** check 行 = verify run 行（一 run 一行；#278 review①）。句柄是 better-sqlite3：prepare().all(...)。
 *  reports(run_id,spec_id,finished,overall,row_json)；archived 计数来自 archives 表。 */
function checkRows(indexDb: any, since: string | null, specTitles: Record<string, string>): LibraryRow[] {
  const clauses: string[] = []; const params: string[] = [];
  if (since) { clauses.push("r.finished >= ?"); params.push(since); }
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const sql = "SELECT r.row_json,(SELECT COUNT(*) FROM archives a WHERE a.run_id=r.run_id) n_arch,(SELECT a2.row_json FROM archives a2 WHERE a2.run_id=r.run_id ORDER BY a2.created DESC LIMIT 1) latest_archive FROM reports r" + where + " ORDER BY r.finished DESC, r.run_id DESC";
  return (indexDb.prepare(sql).all(...params) as any[]).map((r: any) => {
    const j = jsonObj(r.row_json);
    const arc = r.latest_archive ? jsonObj(r.latest_archive) : null;
    // #278 review-B：binary_sha256 是 reportSummary 顶层字段；archive_sha256 属归档行；archived 布尔；signature 取报告 footer 身份
    const row: LibraryRow = {
      kind: "check", id: j.run_id || "",
      title: specTitles[j.spec_id] || j.spec_id || `run ${j.run_id || ""}`, // title = spec title
      summary: checkSummary(j.summary),
      status: j.overall || "?",
      created: j.started || "", updated: j.finished || "",
      spec_id: j.spec_id || "",
      finished: j.finished || "",
      archived: Number(r.n_arch || 0) > 0,
    };
    if (arc?.archive_sha256) row.archive_sha256 = arc.archive_sha256;
    // round3①：真实报告的 mode 在 verifier.mode（reportSummary 也只读它）；legacy＝sealed 且无 footer 签名
    row.signature = j.signature ? "signed" : (j.mode === "sealed" || j.verifier?.mode === "sealed" ? "legacy" : "none");
    return row;
  });
}

/** 从 $YGL_HOME/verify/<spec>/spec.json 建 spec_id→title 映射（#278 review-B：title=spec title）。 */
async function specTitleMap(home: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    // #278 round3①：spec 在 verify/specs/<spec_id>/spec.json（archive.ts/graduate.ts 同款路径）
    const specsRoot = join(home, "verify", "specs");
    try {
      for (const d of await readdir(specsRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        try {
          const j = JSON.parse(await readFile(join(specsRoot, d.name, "spec.json"), "utf8"));
          if (j?.spec_id && j?.title) out[String(j.spec_id)] = String(j.title);
        } catch { /* 无 spec.json 的目录跳过 */ }
      }
    } catch { /* specs 根不存在 */ }
  } catch { /* verify 根不存在 */ }
  return out;
}

/** CLI 面必须自备索引（review①）：未备则先调和再读。 */
async function ensureIndex(env: Env): Promise<void> {
  try { readListIndex(env.home, () => undefined); }
  catch {
    await prepareListIndex(env.home);
    readListIndex(env.home, () => undefined);
  }
}

export async function libraryList(env: Env, o: {
  kind: LibraryKind; limit?: string; cursor?: string; since?: string; scope?: string; project?: string;
}): Promise<LibraryPage> {
  validateLibraryProject(o.project);
  if (o.project !== undefined && o.kind !== "claim") throw new LibraryUsageError(`project filter is unavailable for ${o.kind}: this kind has no project ownership`);
  if (o.scope !== undefined && o.kind === "check") throw new LibraryUsageError("scope filter applies only to claim, note and skill");
  const scope = o.scope === undefined ? undefined : validateScope(o.scope);
  const since = parseSince(o.since);
  const scopeKey = JSON.stringify([o.kind, o.since ?? null, scope ?? null, o.project ?? null]);
  const { limit, after } = pagination(o.limit, o.cursor, scopeKey);
  let all: LibraryRow[];
  if (o.kind === "check") {
    // Read the verifier's existing summary index; prepare it only on this CLI face.
    await ensureIndex(env);
    const specTitles = await specTitleMap(env.home);
    all = readListIndex(env.home, db => checkRows(db, since, specTitles));
  } else {
    const kind = o.kind;
    const read = (db: any) => kind === "claim" ? claimRows(db, since, o.project, scope) : knowledgeRows(db, kind, since, scope);
    all = env.pgUrl ? await withPgDashboardSnapshot(env, async db => read(db)) : read(env.db);
  }
  const filtered = after ? all.filter(r => r.updated < after[0] || (r.updated === after[0] && r.id < after[1])) : all;
  return pageEnvelope(filtered, all.length, limit, scopeKey);
}

function libraryShowFromDb(db: any, kind: "claim" | "note" | "skill", id: string): LibraryShow {
  const fail = (msg: string): never => { throw Object.assign(new Error(msg), { rc: 1 }); };
  if (kind === "claim") {
    const r = db.get("SELECT c.*,p.name AS project FROM claims c LEFT JOIN projects p ON p.id=c.project_id WHERE c.id=? OR c.text=?" + idFirstOrder("c."), [id, id, id]) as any;
    if (!r) fail(`claim not found: ${id}`);
    const evidence = (db.all("SELECT e.quote,e.note,ce.stance,e.created,e.source_id FROM claim_evidence ce JOIN evidence e ON e.id=ce.evidence_id WHERE ce.claim_id=? ORDER BY e.created, e.id", [r.id]) as any[]).map((e) => {
      const s = db.get("SELECT title,url FROM sources WHERE id=?", [e.source_id]) as any;
      return { quote: e.quote, note: e.note, stance: e.stance, created: e.created, source: s ? { title: s.title, url: s.url } : undefined };
    });
    return { contract: LIBRARY_CONTRACT, ...claimRow(r, (evidence[0]?.note || "").trim(), evidence), body: r.text };
  }
  if (kind === "note") {
    const r = db.get("SELECT * FROM kb_notes WHERE id=? OR title=?" + idFirstOrder(), [id, id, id]) as any;
    if (!r) fail(`note not found: ${id}`);
    return { contract: LIBRARY_CONTRACT, ...noteRow(r, true) };
  }
  const r = db.get("SELECT * FROM skills WHERE (id=? OR name=?) AND origin LIKE 'kb:%'" + idFirstOrder(), [id, id, id]) as any;
  if (!r) fail(`skill not found: ${id}`);
  const out: LibraryShow = { contract: LIBRARY_CONTRACT, kind, id: r.id, title: r.name, status: r.enabled ? "enabled" : "disabled", created: r.created, updated: r.updated, body: r.body, from_note: fromNote(r.origin) };
  if (r.tags) out.tags = r.tags;
  if (r.scope) out.scope = r.scope;
  return out;
}

export async function libraryShow(env: Env, kind: LibraryKind, id: string): Promise<LibraryShow> {
  if (kind !== "check") {
    return env.pgUrl ? withPgDashboardSnapshot(env, async db => libraryShowFromDb(db, kind, id)) : libraryShowFromDb(env.db, kind, id);
  }
  await ensureIndex(env);
  return readListIndex(env.home, (db) => {
    const rep = db.prepare("SELECT row_json FROM reports WHERE run_id=?").get(id) as any;
    if (!rep) throw Object.assign(new Error(`check not found: ${id}`), { rc: 1 });
    const j = jsonObj(rep.row_json);
    if (j?.data_source && typeof j.data_source === "object") delete j.data_source.source;
    return {
      contract: LIBRARY_CONTRACT, kind, id,
      title: j.spec_id ? `verify ${j.spec_id}` : `run ${id}`,
      summary: checkSummary(j.summary),
      status: j.overall ?? "?", created: j.started ?? "", updated: j.finished ?? "",
      spec_id: j.spec_id || "", finished: j.finished || "",
      body: JSON.stringify(j),
    } as LibraryShow;
  });
}