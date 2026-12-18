import { randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { realpathSync } from "node:fs";
import { SCHEMA_VERSION } from "../../../core/database/src/db";
import { borrowScopedSqlite, type ScopedOrm, type ScopedSqliteConnection } from "../../../core/database/src/scoped-orm";
import type { InvocationOwner } from "../../../core/database/src/invocation";
import { ormDialect } from "../../../core/database/src/orm";
import { APPEND_DERIVED_CONTRACT, artifactStateToken, canonicalIntent, intentDigest, parseAppendDerivedRequest, IntentError, type AppendDerivedRequest } from "./canonical-intent";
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
type ReceiptAction = "append_derived" | "read_receipt";
type ReceiptScope = Pick<AppendDerivedRequest, "workspace_id" | "database_incarnation" | "backend" | "project_id" | "namespace" | "operation" | "request_key">;

/** Internal maintenance contract. The application composition supplies this provider.
 * Its registration is protected outside ordinary business writes and exports.
 * Changes to the registration must serialize with the SQLite writer reservation.
 * No production provider is installed by default. */
export interface ReceiptRegistration extends Target {
  readonly connectionEpoch: symbol;
  readonly principal: string;
  readonly namespace: string;
  readonly projectId: string;
  readonly maintenanceEpoch: string;
  readonly authorizationEpoch: string;
  readonly actions: readonly ReceiptAction[];
  readonly custodian?: boolean;
}
export interface ReceiptMaintenanceProvider {
  current(connection: ScopedSqliteConnection, manager: EntityManager): Promise<ReceiptRegistration | undefined>;
}
type Authorize = (manager: EntityManager, request: ReceiptScope, action: ReceiptAction) => Promise<void>;

function unsupported(): IntentError {
  return new IntentError("unsupported", "managed receipt authority is unavailable for this target and scope");
}

function sameRegistration(a: ReceiptRegistration, b: ReceiptRegistration): boolean {
  return a.connectionEpoch === b.connectionEpoch && a.principal === b.principal && a.namespace === b.namespace
    && a.projectId === b.projectId && a.workspace_id === b.workspace_id && a.database_incarnation === b.database_incarnation
    && a.maintenanceEpoch === b.maintenanceEpoch && a.authorizationEpoch === b.authorizationEpoch
    && a.custodian === b.custodian && a.actions.length === b.actions.length && a.actions.every(action => b.actions.includes(action));
}

/** Verify the actual connection and native identity, under the same manager used by the operation. */
async function localIdentity(connection: ScopedSqliteConnection, mgr: EntityManager): Promise<Target & { write_capability: string }> {
  connection.assertCurrent();
  if (mgr.dataSource !== connection.dataSource || ormDialect(mgr) !== "sqlite") throw unsupported();
  const databases = await mgr.query("PRAGMA database_list") as Array<{ name: string; file: string }>;
  const main = databases.find(row => row.name === "main");
  if (databases.length !== 1 || !main?.file || realpathSync(main.file) !== realpathSync(connection.file)) throw unsupported();
  const versions = await mgr.query("PRAGMA main.user_version") as Array<{ user_version: number }>;
  if (versions[0]?.user_version !== SCHEMA_VERSION) throw unsupported();
  const rows = await mgr.query("SELECT workspace_id,database_incarnation,backend,write_capability FROM main.workspace_identity WHERE id='default'") as Array<Target & { backend: string; write_capability: string }>;
  if (rows.length !== 1 || rows[0].backend !== "sqlite") throw unsupported();
  return rows[0];
}

/** Internal owner-bound service. Consumers receive the methods, never the provider or DataSource. */
export function createManagedReceiptService(owner: ScopedOrm, invocation: InvocationOwner, provider?: ReceiptMaintenanceProvider) {
  let bound: ReceiptRegistration | undefined;
  // TypeORM's SQLite DataSource shares one native connection. Serialize this service's transactions.
  let pending: Promise<unknown> = Promise.resolve();
  const withAuthority = <T>(work: (ds: DataSource, authorize: Authorize) => Promise<T>): Promise<T> => {
    if (!provider) return Promise.reject(unsupported());
    return invocation.run(async () => {
      const operation = pending.then(async () => {
        let entered = false;
        try {
          return await borrowScopedSqlite(owner, async connection => {
            entered = true;
            const authorize: Authorize = async (manager, request, action) => {
              let identity: Awaited<ReturnType<typeof localIdentity>>;
              let current: ReceiptRegistration | undefined;
              try {
                identity = await localIdentity(connection, manager);
                current = await provider.current(connection, manager);
                connection.assertCurrent();
              } catch { throw unsupported(); }
              if (!current || current.connectionEpoch !== connection.epoch || !current.principal || !current.maintenanceEpoch || !current.authorizationEpoch
                || current.workspace_id !== identity.workspace_id || current.database_incarnation !== identity.database_incarnation
                || request.workspace_id !== identity.workspace_id || request.database_incarnation !== identity.database_incarnation
                || request.backend !== "sqlite" || request.operation !== APPEND_DERIVED_CONTRACT || request.namespace !== current.namespace || request.project_id !== current.projectId
                || !Array.isArray(current.actions) || !current.actions.includes(action) || (action === "append_derived" && identity.write_capability !== "enabled")) throw unsupported();
              if (bound && !sameRegistration(bound, current)) throw unsupported();
              bound ??= Object.freeze({ ...current, actions: Object.freeze([...current.actions]) });
              const projects = await manager.query("SELECT status FROM main.projects WHERE id=?", [request.project_id]) as Array<{ status: string }>;
              if (action === "append_derived" && projects[0]?.status !== "active") throw new IntentError("conflict", "project is missing or not active");
              if (action === "read_receipt" && projects.length === 0 && current.custodian !== true) throw unsupported();
              connection.assertCurrent();
            };
            return work(connection.dataSource, authorize);
          });
        } catch (error) {
          if (!entered) throw unsupported();
          throw error;
        }
      });
      pending = operation.catch(() => {});
      return operation;
    });
  };
  return Object.freeze({
    appendDerived: (input: unknown) => withAuthority((ds, authorize) => appendDerived(ds, input, authorize)),
    lookupReceipt: (input: ReceiptLookupInput) => withAuthority((ds, authorize) => lookupReceipt(ds, input, authorize)),
  });
}
interface ReceiptRow {
  receipt_id: string; intent_schema_id: string; intent_sha256: string; canonical_intent: string; result_json: string; committed_at: string;
}
const sameText = (left: string, right: string): boolean => left.length === right.length && Buffer.from(left).equals(Buffer.from(right));
const keyOf = (request: AppendDerivedRequest) => [request.workspace_id,request.database_incarnation,request.backend,request.project_id,request.namespace,request.operation,request.request_key];
const where = (table: string) => KEY_COLUMNS.map(key => table + "." + key + "=?").join(" AND ");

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

async function appendDerived(ds: DataSource, input: unknown, authorize: Authorize): Promise<AppendDerivedSuccess> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived writes are SQLite-only; no fallback");
  const request = parseAppendDerivedRequest(input);
  const canonical = canonicalIntent(request), digest = intentDigest(canonical);
  const diagnostics = { txnAttempts: 0 };
  let callbackInvocations = 0;
  const result = await runTx(ds, async (mgr) => {
    callbackInvocations++;
    await authorize(mgr, request, "append_derived");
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
export type ReceiptLookupInput =
  | { mode: "match"; expected_request: unknown }
  | { mode: "key_only"; request: ReceiptScope };
async function lookupReceipt(ds: DataSource, input: ReceiptLookupInput, authorize: Authorize): Promise<ReceiptLookup> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "append-derived receipt lookup is unavailable on this backend; no fallback");
  const request = input.mode === "match" ? parseAppendDerivedRequest(input.expected_request) : input.request;
  return ds.transaction(async manager => {
  await authorize(manager, request, "read_receipt");
  const rows = await manager.query("SELECT * FROM " + RECEIPT_TABLE + " WHERE " + where(RECEIPT_TABLE), keyOf(request as AppendDerivedRequest)) as ReceiptRow[];
  if (!rows.length) return input.mode === "match" ? { mode: "match", status: "not_found", intent_match: "not_found" } : { mode: "key_only", status: "not_found", intent_match: "not_checked" };
  if (rows.length !== 1) throw new IntentError("conflict", "request key is not unique");
  if (input.mode === "key_only") return { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: rows[0].receipt_id, intent_schema_id: rows[0].intent_schema_id };
  const canonical = canonicalIntent(request as AppendDerivedRequest), digest = intentDigest(canonical);
  try { return { mode: "match", status: "matched", intent_match: "matched", result: verifiedResult(rows[0], canonical, digest), current_preconditions: "not_evaluated" }; }
  catch (error) { if (error instanceof IntentError && error.code === "conflict") return { mode: "match", status: "conflict", intent_match: "conflict" }; throw error; }
  });
}
