import { randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { artifactStateToken, canonicalIntent, intentDigest, parseAppendDerivedRequest, parseReceiptLookupRequest, IntentError, type AppendDerivedRequest, type ReceiptKeyTuple } from "./canonical-intent";
import { logEvent, runTx } from "./writes";
import { readParentState, readOutputState } from "./artifact-state";

export const RECEIPT_TABLE = "command_receipts";
const KEY_COLUMNS = ["workspace_id","database_incarnation","backend","project_id","namespace","operation","request_key"] as const;
const RESULT_KEYS = ["receipt_id","intent_sha256","artifact","relation"] as const;

export interface ReceiptArtifact { id: string; project_id: string; kind: string; title: string; version: number; content_sha256: string }
export interface ReceiptRelation { src_type: string; src_id: string; dst_type: string; dst_id: string; rel: "derived-from" }
export interface AppendDerivedResult {
  receipt_id: string; intent_sha256: string; artifact: ReceiptArtifact; relation: ReceiptRelation;
}
export interface AppendDerivedSuccess extends AppendDerivedResult { replayed: boolean; current_preconditions: "not_evaluated"; txn_attempts: number; callback_invocations: number }
export type ReceiptLookup =
  | { mode: "match"; status: "matched"; intent_match: "matched"; result: AppendDerivedResult; current_preconditions: "not_evaluated" }
  | { mode: "match"; status: "conflict" | "not_found"; intent_match: "conflict" | "not_found" }
  | { mode: "key_only"; status: "found" | "not_found"; intent_match: "not_checked"; receipt_id?: string; intent_schema_id?: string };

export interface Target { workspace_id: string; database_incarnation: string }
export type AuthorityDecision = { readonly ok: true } | { readonly ok: false; readonly reason: string };
/** C3/C4 protected authority seam: bound to the real owner, connection, workspace_identity and epoch. */
export interface TransactionAuthority {
  /** Re-verified inside the SQLite writer reservation transaction before any lookup or write. */
  verifyWriteAccess(mgr: EntityManager, request: AppendDerivedRequest): Promise<AuthorityDecision>;
  /** Independent read authority for receipt lookup; checked before touching command_receipts to avoid existence leakage. */
  verifyReceiptReadAccess(ds: DataSource, key: ReceiptKeyTuple): Promise<AuthorityDecision>;
}
interface ReceiptRow {
  receipt_id: string; intent_schema_id: string; intent_sha256: string; canonical_intent: string; result_json: string; committed_at: string;
}
const sameText = (left: string, right: string): boolean => left.length === right.length && Buffer.from(left).equals(Buffer.from(right));
const keyOf = (request: Pick<AppendDerivedRequest, "workspace_id" | "database_incarnation" | "backend" | "project_id" | "namespace" | "operation" | "request_key">) =>
  [request.workspace_id,request.database_incarnation,request.backend,request.project_id,request.namespace,request.operation,request.request_key];
const where = (table: string) => KEY_COLUMNS.map(key => table + "." + key + "=?").join(" AND ");

async function requireActiveProject(mgr: EntityManager, projectId: string): Promise<void> {
  const projects = await mgr.query("SELECT id,status FROM projects WHERE id=?", [projectId]) as Array<{ id: string; status: string }>;
  if (!projects.length || projects[0].status !== "active") throw new IntentError("conflict", "project is missing or not active", "version_conflict", "unknown");
}

async function requireTarget(mgr: EntityManager, request: AppendDerivedRequest, target: Target): Promise<void> {
  if (request.backend !== "sqlite" || ormDialect(mgr) !== "sqlite") throw new IntentError("unsupported", "append-derived writes are SQLite-only; no fallback", "unsupported", "unknown");
  if (request.workspace_id !== target.workspace_id || request.database_incarnation !== target.database_incarnation) {
    throw new IntentError("unsupported", "workspace identity or history continuity is not writable; use an authorized fork, never rewrite the old target", "unsupported", "unknown");
  }
  await requireActiveProject(mgr, request.project_id);
}

async function receipt(mgr: EntityManager, request: AppendDerivedRequest): Promise<ReceiptRow | undefined> {
  const rows = await mgr.query("SELECT * FROM " + RECEIPT_TABLE + " WHERE " + where(RECEIPT_TABLE), keyOf(request)) as ReceiptRow[];
  if (!rows.length) return undefined;
  if (rows.length !== 1) throw new IntentError("conflict", "request key is not unique", "intent_conflict", "unknown");
  return rows[0];
}

function verifiedResult(row: ReceiptRow, canonical: string, digest: string): AppendDerivedResult {
  if (!sameText(row.canonical_intent, canonical) || !sameText(row.intent_sha256, digest) || row.intent_schema_id !== "artifact.append-derived.intent") {
    throw new IntentError("conflict", "request key already belongs to a different intent", "intent_conflict", "not_committed");
  }
  let result: AppendDerivedResult;
  try {
    result = JSON.parse(row.result_json) as AppendDerivedResult;
  } catch {
    throw new IntentError("conflict", "stored receipt result is inconsistent", "protocol_invalid", "unknown");
  }
  if (!result || RESULT_KEYS.some(key => !(key in result)) || result.receipt_id !== row.receipt_id || !sameText(result.intent_sha256, digest)) {
    throw new IntentError("conflict", "stored receipt result is inconsistent", "protocol_invalid", "unknown");
  }
  return result;
}

async function assertPreconditions(mgr: EntityManager, request: AppendDerivedRequest): Promise<void> {
  const parent = await readParentState(mgr, request.project_id, request.parent.id);
  if (!parent || request.parent.project_id !== request.project_id
    || parent.artifact_kind !== request.parent_expected.artifact_kind || parent.version !== request.parent_expected.version
    || !sameText(parent.content_sha256, request.parent_expected.content_sha256)) {
    throw new IntentError("conflict", "parent identity, version or state token does not match", "version_conflict", "not_committed");
  }
  let head;
  try {
    head = await readOutputState(mgr, request.project_id, request.output.kind, request.output.title);
  } catch (error) {
    if (error instanceof IntentError && error.code === "conflict") {
      throw new IntentError("conflict", error.message, "version_conflict", "not_committed");
    }
    throw error;
  }
  if (request.output_expected.state === "absent") {
    if (head.state !== "absent") throw new IntentError("conflict", "output series is no longer absent", "version_conflict", "not_committed");
  } else if (head.state !== "present" || head.head_id !== request.output_expected.head_id
    || head.version !== request.output_expected.version
    || !sameText(head.content_sha256, request.output_expected.content_sha256)) {
    throw new IntentError("conflict", "output head changed; the request was not committed", "version_conflict", "not_committed");
  }
}

async function insertReceipt(mgr: EntityManager, request: AppendDerivedRequest, canonical: string, digest: string, result: AppendDerivedResult): Promise<void> {
  await mgr.query(
    "INSERT INTO " + RECEIPT_TABLE + "(workspace_id,database_incarnation,backend,project_id,namespace,operation,request_key,intent_schema_id,intent_sha256,canonical_intent,result_json,committed_at,contract_id,receipt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [...keyOf(request), request.intent_schema_id, digest, canonical, JSON.stringify(result), new Date().toISOString(), request.contract_id, result.receipt_id],
  );
}

async function appendDerivedCore(
  ds: DataSource,
  input: unknown,
  authorize: (mgr: EntityManager, request: AppendDerivedRequest) => Promise<void>,
): Promise<AppendDerivedSuccess> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived writes are SQLite-only; no fallback", "unsupported");
  const request = parseAppendDerivedRequest(input);
  const canonical = canonicalIntent(request), digest = intentDigest(canonical);
  const diagnostics = { txnAttempts: 0 };
  let callbackInvocations = 0;
  const result = await runTx(ds, async (mgr) => {
    callbackInvocations++;
    await authorize(mgr, request);
    const existing = await receipt(mgr, request);
    if (existing) return { result: verifiedResult(existing, canonical, digest), replayed: true };
    await assertPreconditions(mgr, request);
    const max = await mgr.query("SELECT COALESCE(MAX(version),0) AS m FROM artifacts WHERE project_id=? AND kind=? AND title=?", [request.project_id, request.output.kind, request.output.title]) as Array<{ m: number }>;
    const version = Number(max[0]?.m ?? 0) + 1;
    if (request.output_expected.state === "present" && String(version - 1) !== request.output_expected.version) throw new IntentError("conflict", "output head version changed", "version_conflict", "not_committed");
    const id = "art_" + randomUUID(), created = new Date().toISOString();
    await mgr.query("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,meta) VALUES(?,?,?,?,?,?,?,?,?)", [id,request.project_id,request.output.kind,request.output.title,request.output.format,request.output.content,version,created,""]);
    const relation = { src_type: "artifact", src_id: id, dst_type: "artifact", dst_id: request.parent.id, rel: "derived-from" as const };
    const relationId = "rel_" + randomUUID();
    await mgr.query("INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES(?,?,?,?,?,?,1,?)", [relationId,relation.src_type,relation.src_id,relation.dst_type,relation.dst_id,relation.rel,created]);
    const rows = await mgr.query("SELECT * FROM artifacts WHERE id=?", [id]) as Array<Record<string, unknown>>;
    const artifact = { id, project_id: request.project_id, kind: request.output.kind, title: request.output.title, version, content_sha256: artifactStateToken(rows[0]) };
    const committed: AppendDerivedResult = { receipt_id: "rcp_" + randomUUID(), intent_sha256: digest, artifact, relation };
    await logEvent(mgr, "artifact.add", "artifact", id, request.output.kind + ":" + request.output.title + " v" + version);
    await logEvent(mgr, "rel.add", "relation", relationId, { src: "artifact:" + relation.src_id, dst: "artifact:" + relation.dst_id, rel: relation.rel });
    await logEvent(mgr, "command.receipt", "receipt", committed.receipt_id, request.operation);
    await insertReceipt(mgr, request, canonical, digest, committed);
    return { result: committed, replayed: false };
  }, diagnostics);
  // runTx returns only after commit; its SQLite retry budget is reused without any external callback side effect.
  return { ...result.result, replayed: result.replayed, current_preconditions: "not_evaluated", txn_attempts: diagnostics.txnAttempts, callback_invocations: callbackInvocations };
}

/** Internal service only. target must come from native authorized recovery metadata; caller never supplies it. */
export async function appendDerived(ds: DataSource, input: unknown, target: Target): Promise<AppendDerivedSuccess> {
  return appendDerivedCore(ds, input, (mgr, request) => requireTarget(mgr, request, target));
}

/** D2 authority-bound write entry: re-verifies C3/C4 write authority inside the SQLite writer reservation transaction. */
export async function appendDerivedWithAuthority(ds: DataSource, input: unknown, authority: TransactionAuthority): Promise<AppendDerivedSuccess> {
  return appendDerivedCore(ds, input, async (mgr, request) => {
    if (request.backend !== "sqlite" || ormDialect(mgr) !== "sqlite") throw new IntentError("unsupported", "append-derived writes are SQLite-only; no fallback", "unsupported");
    const decision = await authority.verifyWriteAccess(mgr, request);
    if (!decision.ok) throw new IntentError("unsupported", decision.reason, "unsupported");
    await requireActiveProject(mgr, request.project_id);
  });
}

/** Read-only lookup; match independently canonicalizes the complete expected request (including 1 MiB size check) before touching command_receipts. */
export async function lookupReceipt(ds: DataSource, input:
  | { mode: "match"; expected_request: unknown }
  | { mode: "key_only"; request: Pick<AppendDerivedRequest, "workspace_id" | "database_incarnation" | "backend" | "project_id" | "namespace" | "operation" | "request_key"> },
  target: Target, readProject: (projectId: string) => Promise<boolean>): Promise<ReceiptLookup> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived receipt lookup is unavailable on this backend; no fallback", "unsupported", "unknown");
  const request = input.mode === "match" ? parseAppendDerivedRequest(input.expected_request) : input.request;
  const canonical = input.mode === "match" ? canonicalIntent(request as AppendDerivedRequest) : undefined;
  const digest = canonical !== undefined ? intentDigest(canonical) : undefined;
  if (request.backend !== "sqlite" || request.workspace_id !== target.workspace_id || request.database_incarnation !== target.database_incarnation
    || !await readProject(request.project_id)) throw new IntentError("unsupported", "receipt lookup target or project read is not authorized", "unsupported", "unknown");
  const rows = await ds.query("SELECT * FROM " + RECEIPT_TABLE + " WHERE " + where(RECEIPT_TABLE), keyOf(request)) as ReceiptRow[];
  if (!rows.length) return input.mode === "match" ? { mode: "match", status: "not_found", intent_match: "not_found" } : { mode: "key_only", status: "not_found", intent_match: "not_checked" };
  if (rows.length !== 1) throw new IntentError("conflict", "request key is not unique", "intent_conflict", "unknown");
  if (input.mode === "key_only") return { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: rows[0].receipt_id, intent_schema_id: rows[0].intent_schema_id };
  try { return { mode: "match", status: "matched", intent_match: "matched", result: verifiedResult(rows[0], canonical!, digest!), current_preconditions: "not_evaluated" }; }
  catch (error) { if (error instanceof IntentError && error.category === "intent_conflict") return { mode: "match", status: "conflict", intent_match: "conflict" }; throw error; }
}

/** D2 authority-bound receipt lookup: validates closed match/key_only union and canonical intent size before touching command_receipts. */
export async function lookupReceiptWithAuthority(ds: DataSource, input: unknown, authority: TransactionAuthority): Promise<ReceiptLookup> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived receipt lookup is unavailable on this backend; no fallback", "unsupported", "unknown");
  const parsed = parseReceiptLookupRequest(input);
  const canonical = parsed.mode === "match" ? canonicalIntent(parsed.expected_request) : undefined;
  const digest = canonical !== undefined ? intentDigest(canonical) : undefined;
  const key: ReceiptKeyTuple = parsed.mode === "match"
    ? {
        workspace_id: parsed.expected_request.workspace_id,
        database_incarnation: parsed.expected_request.database_incarnation,
        backend: "sqlite",
        project_id: parsed.expected_request.project_id,
        namespace: parsed.expected_request.namespace,
        operation: parsed.expected_request.operation,
        request_key: parsed.expected_request.request_key,
      }
    : parsed.request;
  const decision = await authority.verifyReceiptReadAccess(ds, key);
  if (!decision.ok) throw new IntentError("unsupported", decision.reason, "unsupported", "unknown");
  const rows = await ds.query("SELECT * FROM " + RECEIPT_TABLE + " WHERE " + where(RECEIPT_TABLE), keyOf(key)) as ReceiptRow[];
  if (!rows.length) return parsed.mode === "match" ? { mode: "match", status: "not_found", intent_match: "not_found" } : { mode: "key_only", status: "not_found", intent_match: "not_checked" };
  if (rows.length !== 1) throw new IntentError("conflict", "request key is not unique", "intent_conflict", "unknown");
  if (parsed.mode === "key_only") return { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: rows[0].receipt_id, intent_schema_id: rows[0].intent_schema_id };
  try { return { mode: "match", status: "matched", intent_match: "matched", result: verifiedResult(rows[0], canonical!, digest!), current_preconditions: "not_evaluated" }; }
  catch (error) { if (error instanceof IntentError && error.category === "intent_conflict") return { mode: "match", status: "conflict", intent_match: "conflict" }; throw error; }
}
