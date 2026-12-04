import { createHash } from "node:crypto";

export const APPEND_DERIVED_CONTRACT = "artifact.append-derived/v1";
export const INTENT_SCHEMA_ID = "artifact.append-derived.intent";
export const CANONICALIZATION_ID = "intent-json";
export const ARTIFACT_STATE_PREFIX = "ygl/artifact-state/1\n";
const INTENT_PREFIX = "ygl/intent-json/1\n";
const MAX_INTENT_BYTES = 1024 * 1024;

export class IntentError extends Error {
  constructor(public readonly code: "invalid" | "conflict" | "unsupported", message: string) {
    super(message);
    this.name = "IntentError";
  }
}

export interface ArtifactRef { ref_type: "artifact"; id: string; project_id: string }
export interface ParentExpected { artifact_kind: string; version: string; content_sha256: string }
export interface Output { kind: "note"; format: "markdown"; title: string; content: string }
export type OutputExpected = { state: "absent" } | { state: "present"; head_id: string; version: string; content_sha256: string };
export interface AppendDerivedRequest {
  contract_id: string; operation: string; workspace_id: string; database_incarnation: string; backend: string;
  project_id: string; namespace: string; request_key: string; intent_schema_id: string; intent_schema_version: string;
  canonicalization_id: string; canonicalization_version: string;
  parent: ArtifactRef; parent_expected: ParentExpected; output: Output; output_expected: OutputExpected;
}

const REQUEST_KEYS = ["contract_id","operation","workspace_id","database_incarnation","backend","project_id","namespace","request_key","intent_schema_id","intent_schema_version","canonicalization_id","canonicalization_version","parent","parent_expected","output","output_expected"] as const;
const OBJECT_RULES: Record<string, readonly string[]> = {
  root: REQUEST_KEYS,
  parent: ["ref_type","id","project_id"],
  parent_expected: ["artifact_kind","version","content_sha256"],
  output: ["kind","format","title","content"],
  output_expected: ["state"],
  output_expected_present: ["state","head_id","version","content_sha256"],
};

function fail(message: string): never { throw new IntentError("invalid", message); }
function object(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(where + " must be an object");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return fail(where + " must be a plain object");
  const row = value as Record<string, unknown>, descriptors = Object.getOwnPropertyDescriptors(row);
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key];
    if (!keys.includes(key)) return fail(where + " has unknown field " + key);
    if (!descriptor || !("value" in descriptor)) return fail(where + "." + key + " must be a data property");
  }
  for (const key of keys) if (!Object.hasOwn(row, key)) return fail(where + " is missing " + key);
  return row;
}
function text(value: unknown, where: string, allowEmpty = true): string {
  if (typeof value !== "string") return fail(where + " must be a string");
  if (!allowEmpty && value.length === 0) return fail(where + " must not be empty");
  for (const char of value) {
    const point = char.codePointAt(0)!;
    if (point >= 0xd800 && point <= 0xdfff) return fail(where + " contains an unpaired surrogate");
  }
  return value;
}
function literal(value: unknown, expected: string, where: string): string {
  if (value !== expected) return fail(where + " must equal " + expected);
  return expected;
}
function version(value: unknown, where: string): string {
  const result = text(value, where);
  if (!/^(?:0|[1-9][0-9]*)$/.test(result)) return fail(where + " must be a canonical decimal version");
  return result;
}
function sha256(value: unknown, where: string): string {
  const result = text(value, where);
  if (!/^[0-9a-f]{64}$/.test(result)) return fail(where + " must be lowercase SHA-256");
  return result;
}

/** JSON.stringify is safe only after this closed plain-data validator: no accessors, bigint, cycles or sparse arrays exist. */
function json(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(json).join(",") + "]";
  const row = value as Record<string, unknown>;
  return "{" + Object.keys(row).sort().map(key => JSON.stringify(key) + ":" + json(row[key])).join(",") + "}";
}

/** Rejects unknown/duplicate-shaped DTO fields, non-scalars, accessors and prototype pollution before any digest is computed. */
export function parseAppendDerivedRequest(input: unknown): AppendDerivedRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("request must be an object");
  const descriptors = Object.getOwnPropertyDescriptors(input);
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor)) return fail("request field " + key + " must be a data property");
  }
  const root = object(input, REQUEST_KEYS, "request");
  literal(root.contract_id, APPEND_DERIVED_CONTRACT, "contract_id");
  literal(root.operation, APPEND_DERIVED_CONTRACT, "operation");
  literal(root.backend, "sqlite", "backend");
  literal(root.intent_schema_id, INTENT_SCHEMA_ID, "intent_schema_id");
  literal(root.intent_schema_version, "1", "intent_schema_version");
  literal(root.canonicalization_id, CANONICALIZATION_ID, "canonicalization_id");
  literal(root.canonicalization_version, "1", "canonicalization_version");
  for (const key of ["workspace_id","database_incarnation","project_id","namespace"] as const) text(root[key], key, false);
  const requestKey = text(root.request_key, "request_key", false);
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(requestKey)) return fail("request_key has invalid characters or length");
  const parentRow = object(root.parent, OBJECT_RULES.parent, "parent");
  literal(parentRow.ref_type, "artifact", "parent.ref_type");
  text(parentRow.id, "parent.id", false); text(parentRow.project_id, "parent.project_id", false);
  const expectedRow = object(root.parent_expected, OBJECT_RULES.parent_expected, "parent_expected");
  text(expectedRow.artifact_kind, "parent_expected.artifact_kind", false);
  version(expectedRow.version, "parent_expected.version"); sha256(expectedRow.content_sha256, "parent_expected.content_sha256");
  const outputRow = object(root.output, OBJECT_RULES.output, "output");
  literal(outputRow.kind, "note", "output.kind"); literal(outputRow.format, "markdown", "output.format");
  text(outputRow.title, "output.title", false); text(outputRow.content, "output.content");
  // Validate own data descriptors before reading the discriminant; a getter must never be invoked.
  const expectedValue = root.output_expected;
  if (!expectedValue || typeof expectedValue !== "object" || Array.isArray(expectedValue)) return fail("output_expected must be an object");
  const expectedProto = Object.getPrototypeOf(expectedValue);
  if (expectedProto !== Object.prototype && expectedProto !== null) return fail("output_expected must be a plain object");
  const expectedDescriptors = Object.getOwnPropertyDescriptors(expectedValue);
  for (const descriptor of Object.values(expectedDescriptors)) if (!("value" in descriptor)) return fail("output_expected fields must be data properties");
  const state = expectedDescriptors.state?.value;
  const expected = object(expectedValue, state === "present" ? OBJECT_RULES.output_expected_present : OBJECT_RULES.output_expected, "output_expected");
  if (expected.state !== "absent" && expected.state !== "present") return fail("output_expected.state is invalid");
  if (expected.state === "present") {
    text(expected.head_id, "output_expected.head_id", false);
    version(expected.version, "output_expected.version"); sha256(expected.content_sha256, "output_expected.content_sha256");
  }
  return {
    contract_id: APPEND_DERIVED_CONTRACT, operation: APPEND_DERIVED_CONTRACT, workspace_id: root.workspace_id as string,
    database_incarnation: root.database_incarnation as string, backend: "sqlite", project_id: root.project_id as string,
    namespace: root.namespace as string, request_key: requestKey, intent_schema_id: INTENT_SCHEMA_ID, intent_schema_version: "1",
    canonicalization_id: CANONICALIZATION_ID, canonicalization_version: "1",
    parent: { ref_type: "artifact", id: parentRow.id as string, project_id: parentRow.project_id as string },
    parent_expected: { artifact_kind: expectedRow.artifact_kind as string, version: expectedRow.version as string, content_sha256: expectedRow.content_sha256 as string },
    output: { kind: "note", format: "markdown", title: outputRow.title as string, content: outputRow.content as string },
    output_expected: expected.state === "absent" ? { state: "absent" } : { state: "present", head_id: expected.head_id as string, version: expected.version as string, content_sha256: expected.content_sha256 as string },
  };
}

/** The complete request minus request_key: ASCII field names sorted bytewise (intent-json/1 step 2), nested objects likewise. */
export function canonicalIntent(request: AppendDerivedRequest): string {
  const { request_key: _key, ...intent } = request;
  void _key;
  const bytes = Buffer.from(json(intent), "utf8");
  if (bytes.length > MAX_INTENT_BYTES) throw new IntentError("invalid", "canonical intent exceeds 1 MiB");
  return bytes.toString("utf8");
}
export function intentDigest(canonical: string): string {
  return createHash("sha256").update(INTENT_PREFIX + canonical, "utf8").digest("hex");
}

/** Token of the complete native artifact row, not merely its text. */
export function artifactStateToken(row: Record<string, unknown>): string {
  const state = {
    id: row.id, project_id: row.project_id, kind: row.kind, title: row.title, format: row.format,
    content: row.content, version: String(row.version), created: row.created, meta: row.meta,
  };
  for (const value of Object.values(state)) if (typeof value !== "string") throw new IntentError("invalid", "artifact state contains non-string native values");
  return createHash("sha256").update(ARTIFACT_STATE_PREFIX + json(state), "utf8").digest("hex");
}
