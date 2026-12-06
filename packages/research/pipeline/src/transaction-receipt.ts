import { randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { artifactStateToken, canonicalIntent, intentDigest, parseAppendDerivedRequest, IntentError, type AppendDerivedRequest } from "./canonical-intent";
import { logEvent, runTx } from "./writes";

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

interface Target { workspace_id: string; database_incarnation: string }
interface ReceiptRow {
  receipt_id: string; intent_schema_id: string; intent_sha256: string; canonical_intent: string; result_json: string; committed_at: string;
}
const sameText = (left: string, right: string): boolean => left.length === right.length && Buffer.from(left).equals(Buffer.from(right));
const keyOf = (request: AppendDerivedRequest) => [request.workspace_id,request.database_incarnation,request.backend,request.project_id,request.namespace,request.operation,request.request_key];
const where = (table: string) => KEY_COLUMNS.map(key => table + "." + key + "=?").join(" AND ");

async function requireTarget(mgr: EntityManager, request: AppendDerivedRequest, target: Target): Promise<void> {
  if (request.backend !== "sqlite" || ormDialect(mgr) !== "sqlite") throw new IntentError("unsupported", "append-derived writes are SQLite-only; no fallback");
  if (request.workspace_id !== target.workspace_id || request.database_incarnation !== target.database_incarnation) {
    throw new IntentError("unsupported", "workspace identity or history continuity is not writable; use an authorized fork, never rewrite the old target");
  }
  const projects = await mgr.query("SELECT id,status FROM projects WHERE id=?", [request.project_id]) as Array<{ id: string; status: string }>;
  if (!projects.length || projects[0].status !== "active") throw new IntentError("conflict", "project is missing or not active");
}

async function receipt(mgr: EntityManager, request: AppendDerivedRequest): Promise<ReceiptRow | undefined> {
  const rows = await mgr.query("SELECT * FROM " + RECEIPT_TABLE + " WHERE " + where(RECEIPT_TABLE), keyOf(request)) as ReceiptRow[];
  if (!rows.length) return undefined;
  if (rows.length !== 1) throw new IntentError("conflict", "request key is not unique");
  return rows[0];
}

function verifiedResult(row: ReceiptRow, canonical: string, digest: string): AppendDerivedResult {
  if (!sameText(row.canonical_intent, canonical) || !sameText(row.intent_sha256, digest) || row.intent_schema_id !== "artifact.append-derived.intent") {
    throw new IntentError("conflict", "request key already belongs to a different intent");
  }
  const result = JSON.parse(row.result_json) as AppendDerivedResult;
  if (!result || RESULT_KEYS.some(key => !(key in result)) || result.receipt_id !== row.receipt_id || !sameText(result.intent_sha256, digest)) {
    throw new IntentError("conflict", "stored receipt result is inconsistent");
  }
  return result;
}

async function assertPreconditions(mgr: EntityManager, request: AppendDerivedRequest): Promise<void> {
  const parents = await mgr.query(
    "SELECT id,project_id,kind,title,format,content,version,created,meta FROM artifacts WHERE id=?",
    [request.parent.id],
  ) as Array<Record<string, unknown>>;
  const parent = parents[0];
  if (!parent || parent.project_id !== request.project_id || request.parent.project_id !== request.project_id
    || parent.kind !== request.parent_expected.artifact_kind || String(parent.version) !== request.parent_expected.version
    || !sameText(artifactStateToken(parent), request.parent_expected.content_sha256)) {
    throw new IntentError("conflict", "parent identity, version or state token does not match");
  }
  const heads = await mgr.query(
    "SELECT id,version,created,meta FROM artifacts WHERE project_id=? AND kind=? AND title=? ORDER BY version DESC LIMIT 1",
    [request.project_id, request.output.kind, request.output.title],
  ) as Array<Record<string, unknown>>;
  const head = heads[0];
  if (request.output_expected.state === "absent") {
    if (head) throw new IntentError("conflict", "output series is no longer absent");
  } else {
    const complete = head ? await mgr.query("SELECT id,project_id,kind,title,format,content,version,created,meta FROM artifacts WHERE id=?", [head.id]) as Array<Record<string, unknown>> : [];
    if (!head || !complete[0] || head.id !== request.output_expected.head_id || String(head.version) !== request.output_expected.version
      || !sameText(artifactStateToken(complete[0]), request.output_expected.content_sha256)) {
      throw new IntentError("conflict", "output head changed; the request was not committed");
    }
  }
}

async function insertReceipt(mgr: EntityManager, request: AppendDerivedRequest, canonical: string, digest: string, result: AppendDerivedResult): Promise<void> {
  await mgr.query(
    "INSERT INTO " + RECEIPT_TABLE + "(workspace_id,database_incarnation,backend,project_id,namespace,operation,request_key,intent_schema_id,intent_sha256,canonical_intent,result_json,committed_at,contract_id,receipt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [...keyOf(request), request.intent_schema_id, digest, canonical, JSON.stringify(result), new Date().toISOString(), request.contract_id, result.receipt_id],
  );
}

/** Internal service only. target must come from native authorized recovery metadata; caller never supplies it. */
export async function appendDerived(ds: DataSource, input: unknown, target: Target): Promise<AppendDerivedSuccess> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived writes are SQLite-only; no fallback");
  const request = parseAppendDerivedRequest(input);
  const canonical = canonicalIntent(request), digest = intentDigest(canonical);
  const diagnostics = { txnAttempts: 0 };
  let callbackInvocations = 0;
  const result = await runTx(ds, async (mgr) => {
    callbackInvocations++;
    await requireTarget(mgr, request, target);
    const existing = await receipt(mgr, request);
    if (existing) return { result: verifiedResult(existing, canonical, digest), replayed: true };
    await assertPreconditions(mgr, request);
    const max = await mgr.query("SELECT COALESCE(MAX(version),0) AS m FROM artifacts WHERE project_id=? AND kind=? AND title=?", [request.project_id, request.output.kind, request.output.title]) as Array<{ m: number }>;
    const version = Number(max[0]?.m ?? 0) + 1;
    if (request.output_expected.state === "present" && String(version - 1) !== request.output_expected.version) throw new IntentError("conflict", "output head version changed");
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

/** Read-only lookup; match independently canonicalizes the complete expected request and never trusts a supplied digest. */
export async function lookupReceipt(ds: DataSource, input:
  | { mode: "match"; expected_request: unknown }
  | { mode: "key_only"; request: Pick<AppendDerivedRequest, "workspace_id" | "database_incarnation" | "backend" | "project_id" | "namespace" | "operation" | "request_key"> },
  target: Target, readProject: (projectId: string) => Promise<boolean>): Promise<ReceiptLookup> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived receipt lookup is unavailable on this backend; no fallback");
  const request = input.mode === "match" ? parseAppendDerivedRequest(input.expected_request) : input.request;
  if (request.backend !== "sqlite" || request.workspace_id !== target.workspace_id || request.database_incarnation !== target.database_incarnation
    || !await readProject(request.project_id)) throw new IntentError("unsupported", "receipt lookup target or project read is not authorized");
  const rows = await ds.query("SELECT * FROM " + RECEIPT_TABLE + " WHERE " + where(RECEIPT_TABLE), keyOf(request as AppendDerivedRequest)) as ReceiptRow[];
  if (!rows.length) return input.mode === "match" ? { mode: "match", status: "not_found", intent_match: "not_found" } : { mode: "key_only", status: "not_found", intent_match: "not_checked" };
  if (rows.length !== 1) throw new IntentError("conflict", "request key is not unique");
  if (input.mode === "key_only") return { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: rows[0].receipt_id, intent_schema_id: rows[0].intent_schema_id };
  const canonical = canonicalIntent(request as AppendDerivedRequest), digest = intentDigest(canonical);
  try { return { mode: "match", status: "matched", intent_match: "matched", result: verifiedResult(rows[0], canonical, digest), current_preconditions: "not_evaluated" }; }
  catch (error) { if (error instanceof IntentError && error.code === "conflict") return { mode: "match", status: "conflict", intent_match: "conflict" }; throw error; }
}
