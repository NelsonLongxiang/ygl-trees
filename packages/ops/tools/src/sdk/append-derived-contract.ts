/** #289 D1. Static fragments for A's single action/schema manifest.
 * A's generator supplies $id, $schema, digest and package/type exports.
 * A currently reserves both IDs. D2 must retain not_supported until C's
 * protected authority and the public adapters are implemented and checked.
 */
import type { AppendDerivedRequest, OutputExpected, ParentExpected } from "../../../../research/pipeline/src/canonical-intent";
import type { AppendDerivedResult, AppendDerivedSuccess } from "../../../../research/pipeline/src/transaction-receipt";

export type { AppendDerivedRequest, AppendDerivedResult, AppendDerivedSuccess, OutputExpected, ParentExpected };
export type ReceiptKey = Pick<AppendDerivedRequest,
  "workspace_id" | "database_incarnation" | "backend" | "project_id" | "namespace" | "operation" | "request_key">;
export type ReceiptShowRequest =
  | { mode: "match"; expected_request: AppendDerivedRequest }
  | { mode: "key_only"; request: ReceiptKey };
export type ReceiptShowResponse =
  | { mode: "match"; status: "matched"; intent_match: "matched"; result: AppendDerivedResult; current_preconditions: "not_evaluated" }
  | { mode: "match"; status: "conflict"; intent_match: "conflict" }
  | { mode: "match"; status: "not_found"; intent_match: "not_found" }
  | { mode: "key_only"; status: "found"; intent_match: "not_checked"; receipt_id: string; intent_schema_id: string }
  | { mode: "key_only"; status: "not_found"; intent_match: "not_checked" };

const text = { type: "string" };
const nonEmpty = { type: "string", minLength: 1 };
const literal = (value: string) => ({ const: value });
const decimal = { type: "string", pattern: "^(?:0|[1-9][0-9]*)$" };
const sha256 = { type: "string", pattern: "^[0-9a-f]{64}$" };
const count = { type: "integer", minimum: 0 };
const union = (...branches: Record<string, unknown>[]) => ({ oneOf: branches });
function object(properties: Record<string, unknown>, closed = true, forbidden: string[] = []) {
  return {
    type: "object", properties: { ...properties, ...Object.fromEntries(forbidden.map(key => [key, false])) },
    required: Object.keys(properties).sort(), ...(closed ? { additionalProperties: false } : {}),
  };
}

const actionIdentity = literal("artifact.append-derived/v1");
const keyProperties = {
  workspace_id: nonEmpty, database_incarnation: nonEmpty, backend: literal("sqlite"),
  project_id: nonEmpty, namespace: nonEmpty, operation: actionIdentity,
  request_key: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" },
};
export const parentExpectedSchema = object({ artifact_kind: nonEmpty, version: decimal, content_sha256: sha256 });
export const outputExpectedSchema = union(
  object({ state: literal("absent") }),
  object({ state: literal("present"), head_id: nonEmpty, version: decimal, content_sha256: sha256 }),
);
export const outputStateRequestSchema = object({ project_id: nonEmpty, kind: literal("note"), title: nonEmpty });

const publishRequest = object({
  ...keyProperties, contract_id: actionIdentity,
  intent_schema_id: literal("artifact.append-derived.intent"), intent_schema_version: literal("1"),
  canonicalization_id: literal("intent-json"), canonicalization_version: literal("1"),
  parent: object({ ref_type: literal("artifact"), id: nonEmpty, project_id: nonEmpty }),
  parent_expected: parentExpectedSchema,
  output: object({ kind: literal("note"), format: literal("markdown"), title: nonEmpty, content: text }),
  output_expected: outputExpectedSchema,
});
const immutableProperties = {
  receipt_id: nonEmpty, intent_sha256: sha256,
  artifact: object({ id: nonEmpty, project_id: nonEmpty, kind: literal("note"), title: nonEmpty,
    version: { type: "integer", minimum: 1 }, content_sha256: sha256 }, false),
  relation: object({ src_type: literal("artifact"), src_id: nonEmpty, dst_type: literal("artifact"),
    dst_id: nonEmpty, rel: literal("derived-from") }, false),
};
// Each response shape is an open object (additive members stay allowed) that
// explicitly forbids the members of every other shape, so one payload can never
// carry two actions' or two observations' semantics at once (#539 review).
const invocationKeys = ["replayed", "current_preconditions", "txn_attempts", "callback_invocations"];
// Query discriminators belong to request.receipt.show only.
const queryKeys = ["mode", "status", "intent_match"];
// Identifiers that only the key_only/found observation carries. receipt_id is
// also a result member, so it is forbidden per branch, never as a group.
const keyFoundOnly = ["intent_schema_id"];
const resultKeys = ["intent_sha256", "artifact", "relation"];
const errorKeys = ["error", "category"];
// Native command_receipts columns that never belong in a public payload.
const storedKeys = ["canonical_intent", "result_json", "committed_at", "contract_id"];
const immutableResult = object(immutableProperties, false,
  [...invocationKeys, ...queryKeys, ...keyFoundOnly, ...errorKeys, ...storedKeys]);
const publishSuccess = object({ ...immutableProperties, replayed: { type: "boolean" },
  current_preconditions: literal("not_evaluated"), txn_attempts: count, callback_invocations: count }, false,
  [...queryKeys, ...keyFoundOnly, "result", ...errorKeys, ...storedKeys]);
// Structured classification is the A/D2 seam. Cleanup/transport observations
// remain outside this action payload. An error category never proves rollback.
export const actionErrorCategories = ["usage", "not_found", "unsupported", "version_conflict", "intent_conflict", "runtime_error", "protocol_invalid"] as const;
const actionError = object({ error: nonEmpty, category: { enum: actionErrorCategories } }, false,
  ["result", "receipt_id", ...invocationKeys, ...queryKeys, ...keyFoundOnly, ...resultKeys, ...storedKeys]);
const receiptRequest = union(
  object({ mode: literal("match"), expected_request: publishRequest }),
  object({ mode: literal("key_only"), request: object(keyProperties) }),
);
// No query observation reports invocation facts (no `replayed` on queries).
const queryForbidden = ["replayed", "txn_attempts", "callback_invocations", "error", "category", ...resultKeys, ...storedKeys];
const noResult = ["result", "current_preconditions", "receipt_id", "intent_schema_id", ...queryForbidden];
const receiptResponse = union(
  object({ mode: literal("match"), status: literal("matched"), intent_match: literal("matched"),
    result: immutableResult, current_preconditions: literal("not_evaluated") }, false, ["receipt_id", "intent_schema_id", ...queryForbidden]),
  object({ mode: literal("match"), status: literal("conflict"), intent_match: literal("conflict") }, false, noResult),
  object({ mode: literal("match"), status: literal("not_found"), intent_match: literal("not_found") }, false, noResult),
  object({ mode: literal("key_only"), status: literal("found"), intent_match: literal("not_checked"),
    receipt_id: nonEmpty, intent_schema_id: literal("artifact.append-derived.intent") }, false, ["result", "current_preconditions", ...queryForbidden]),
  object({ mode: literal("key_only"), status: literal("not_found"), intent_match: literal("not_checked") }, false, noResult),
  actionError,
);

const future = {
  version: "1.0", stability: "not_supported", entries: ["cli", "client", "managed-plugin"], backends: ["sqlite"],
  reason: "Pending A manifest integration and C protected authority / D2 adapters.",
  exitCodes: { "0": "success or completed query", "1": "runtime rejection or unsupported", "2": "invalid request" },
} as const;
/** Feed these two rows into the A action manifest's reserved entries and schema
 * generation. Keep the existing seven read rows and their fixtures intact. */
export const APPEND_DERIVED_ACTIONS = [
  { ...future, id: "artifact.publish", summary: "Append one note and derived-from edge in one native transaction.",
    cli: ["artifact", "publish"], request: publishRequest, response: union(publishSuccess, actionError),
    scope: "Exact project and workspace identity with a protected append_derived borrow. Request namespace is checked against authority.",
    notes: ["Replayed results are historical. The service validates canonical intent and current authority."] },
  { ...future, id: "request.receipt.show", summary: "Look up the original successful native result.",
    cli: ["sdk", "receipt", "show"], request: receiptRequest, response: receiptResponse,
    scope: "Exact seven-field key with a separately authorized read_receipt borrow.",
    notes: ["Only match/matched proves this exact intent committed. No replayed member on queries."] },
] as const;
