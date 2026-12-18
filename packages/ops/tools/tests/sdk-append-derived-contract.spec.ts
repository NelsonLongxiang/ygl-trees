import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DataSource } from "typeorm";
import { DB } from "../../../core/database/src/db";
import { artifactAdd } from "../../../research/pipeline/src/writes";
import { artifactStateToken, canonicalIntent, intentDigest, parseAppendDerivedRequest } from "../../../research/pipeline/src/canonical-intent";
import { readOutputState, readParentState } from "../../../research/pipeline/src/artifact-state";
import { openReceiptFixture, closeReceiptFixture, fixtureReceiptService } from "../../../research/pipeline/tests/managed-receipt-fixture";
import { APPEND_DERIVED_ACTIONS, outputExpectedSchema, parentExpectedSchema, type AppendDerivedRequest, type ReceiptShowRequest } from "../src/sdk/append-derived-contract";

const [publish, receipt] = APPEND_DERIVED_ACTIONS;
const TARGET = { workspace_id: "11111111-1111-4111-8111-111111111111", database_incarnation: "22222222-2222-4222-8222-222222222222" };
const request: AppendDerivedRequest = {
  ...TARGET, contract_id: "artifact.append-derived/v1", operation: "artifact.append-derived/v1", backend: "sqlite",
  project_id: "p1", namespace: "fixture", request_key: "fixture:1",
  intent_schema_id: "artifact.append-derived.intent", intent_schema_version: "1",
  canonicalization_id: "intent-json", canonicalization_version: "1",
  parent: { ref_type: "artifact", id: "task-1", project_id: "p1" },
  parent_expected: { artifact_kind: "task", version: "1", content_sha256: "0".repeat(64) },
  output: { kind: "note", format: "markdown", title: "evidence", content: "原生说明\nfixture" },
  output_expected: { state: "absent" },
};
const key = Object.fromEntries(["workspace_id", "database_incarnation", "backend", "project_id", "namespace", "operation", "request_key"].map(k => [k, request[k as keyof AppendDerivedRequest]]));
const result = {
  receipt_id: "rcp_fixture", intent_sha256: "1".repeat(64),
  artifact: { id: "art_fixture", project_id: "p1", kind: "note", title: "evidence", version: 1, content_sha256: "2".repeat(64) },
  relation: { src_type: "artifact", src_id: "art_fixture", dst_type: "artifact", dst_id: "task-1", rel: "derived-from" },
};
const success = { ...result, replayed: false, current_preconditions: "not_evaluated", txn_attempts: 1, callback_invocations: 1 };
const matched = { mode: "match", status: "matched", intent_match: "matched", result, current_preconditions: "not_evaluated" };


// Test-only evaluator for the exact JSON Schema keywords used by D1. Refuse
// an unknown keyword so a changed schema cannot silently bypass this check.
function accepts(schema: unknown, value: unknown): boolean {
  if (typeof schema === "boolean") return schema;
  if (!schema || typeof schema !== "object") throw new Error("invalid fixture schema");
  const s = schema as Record<string, any>;
  const supported = ["type", "properties", "required", "additionalProperties", "const", "enum", "oneOf", "pattern", "minLength", "minimum"];
  for (const k of Object.keys(s)) if (!supported.includes(k)) throw new Error("unknown schema keyword: " + k);
  if (s.oneOf && s.oneOf.filter((branch: unknown) => accepts(branch, value)).length !== 1) return false;
  if (Object.hasOwn(s, "const") && s.const !== value) return false;
  if (s.enum && !s.enum.includes(value)) return false;
  if (s.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const row = value as Record<string, unknown>;
    if (!s.required.every((k: string) => Object.hasOwn(row, k))) return false;
    return Object.entries(row).every(([k, v]) => Object.hasOwn(s.properties, k)
      ? accepts(s.properties[k], v) : s.additionalProperties !== false);
  }
  if (s.type === "string") return typeof value === "string" &&
    (s.minLength === undefined || [...value].length >= s.minLength) &&
    (s.pattern === undefined || new RegExp(s.pattern, "u").test(value));
  if (s.type === "integer") return typeof value === "number" && Number.isInteger(value) && value >= s.minimum;
  if (s.type && s.type !== "boolean") throw new Error("unknown schema type: " + s.type);
  return s.type !== "boolean" || typeof value === "boolean";
}

// Fixtures intentionally use stable invented IDs. The live test below
// separately checks the real internal service's response against the schemas.
describe("#289 D1 static A manifest fragments", () => {
  it("reserves two actions with the A shape and deterministic schema documents", () => {
    expect(APPEND_DERIVED_ACTIONS.map(a => [a.id, a.stability, a.backends])).toEqual([
      ["artifact.publish", "not_supported", ["sqlite"]], ["request.receipt.show", "not_supported", ["sqlite"]],
    ]);
    const docs = APPEND_DERIVED_ACTIONS.flatMap(a => (["request", "response"] as const).map(kind => ({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: `https://ygl.dev/schemas/ygl-public/1.0/${a.id}.${kind}.schema.json`,
      ...a[kind],
    })));
    expect(new Set(docs.map(d => d.$id)).size).toBe(4);
    expect(docs.map(d => createHash("sha256").update(JSON.stringify(d)).digest("hex"))).toMatchSnapshot();
  });

  it("accepts both native output states and rejects mixed, missing and wrong-version requests", () => {
    expect(accepts(publish.request, request)).toBe(true);
    const present = { ...request, output_expected: { state: "present", head_id: "head", version: "1", content_sha256: "a".repeat(64) } };
    expect(accepts(publish.request, present)).toBe(true);
    for (const input of [
      { ...request, extra: true }, { ...request, backend: "postgres" }, { ...request, namespace: "" },
      { ...request, request_key: "bad key" }, { ...request, parent: { ...request.parent, project_id: undefined } },
      { ...request, parent_expected: { ...request.parent_expected, version: 1 } },
      { ...request, parent_expected: { ...request.parent_expected, version: "01" } },
      { ...request, output: { ...request.output, content: null } }, { ...request, output: { ...request.output, kind: "task" } },
      { ...request, output_expected: { state: "absent", head_id: "head" } },
      { ...request, output_expected: { state: "present", head_id: "head", version: "1" } },
    ]) {
      expect(accepts(publish.request, input)).toBe(false);
      expect(() => parseAppendDerivedRequest(input)).toThrow();
    }
    expect(() => parseAppendDerivedRequest({ ...request, output: { ...request.output, content: "\ud800" } })).toThrow();
    expect(() => canonicalIntent(parseAppendDerivedRequest({ ...request, output: { ...request.output, content: "x".repeat(1024 * 1024) } }))).toThrow();
    expect(intentDigest(canonicalIntent(parseAppendDerivedRequest(request)))).toMatchSnapshot();
  });

  it("accepts the five receipt observations and rejects incompatible or leaking branches", () => {
    expect(accepts(receipt.request, { mode: "match", expected_request: request })).toBe(true);
    expect(accepts(receipt.request, { mode: "key_only", request: key })).toBe(true);
    expect(accepts(receipt.request, { mode: "key_only", request: key, expected_request: request })).toBe(false);
    expect(accepts(receipt.request, { mode: "key_only", request: { ...key, namespace: null } })).toBe(false);
    expect(accepts(publish.response, success)).toBe(true);
    expect(accepts(publish.response, { ...success, replayed: true, future_optional: 1 })).toBe(true);
    expect(accepts(publish.response, { ...success, artifact: { ...result.artifact, version: "1" } })).toBe(false);
    expect(accepts(publish.response, { ...success, error: "unexpected", category: "runtime_error" })).toBe(false);
    const conflict = { mode: "match", status: "conflict", intent_match: "conflict" };
    const notFound = { mode: "match", status: "not_found", intent_match: "not_found" };
    const keyFound = { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: result.receipt_id, intent_schema_id: "artifact.append-derived.intent" };
    const keyMiss = { mode: "key_only", status: "not_found", intent_match: "not_checked" };
    for (const x of [matched, conflict, notFound, keyFound, keyMiss]) expect(accepts(receipt.response, x)).toBe(true);
    expect(accepts(receipt.response, { ...matched, replayed: true })).toBe(false);
    expect(accepts(receipt.response, { ...matched, result: success })).toBe(false);
    expect(accepts(receipt.response, { ...conflict, result })).toBe(false);
    expect(accepts(receipt.response, { ...conflict, intent_sha256: result.intent_sha256 })).toBe(false);
    expect(accepts(receipt.response, { ...keyFound, artifact: result.artifact })).toBe(false);
    expect(accepts(receipt.response, { ...notFound, intent_match: "conflict" })).toBe(false);
    expect(accepts(receipt.response, { ...keyFound, result })).toBe(false);
    expect(accepts(receipt.response, { ...keyMiss, receipt_id: result.receipt_id })).toBe(false);
    for (const action of [publish, receipt]) {
      expect(accepts(action.response, { error: "not available", category: "unsupported" })).toBe(true);
      expect(accepts(action.response, { error: "not available" })).toBe(false);
    }
  });

  // #539 review: an open response object must still refuse the members that
  // belong to another shape, and never disclose native receipt storage.
  it("keeps publish success free of query discriminators, at top level and inside result", () => {
    for (const extra of [
      { mode: "match" }, { status: "conflict" }, { intent_match: "conflict" },
      { mode: "match", status: "conflict", intent_match: "conflict" },
    ]) {
      expect(accepts(publish.response, { ...success, ...extra })).toBe(false);
    }
    const queryDiscriminators = { mode: "match", status: "conflict", intent_match: "conflict" };
    expect(accepts(receipt.response, { ...matched, result: { ...result, ...queryDiscriminators } })).toBe(false);
    expect(accepts(receipt.response, { ...matched, result: { ...result, mode: "key_only" } })).toBe(false);
    expect(accepts(receipt.response, { ...matched, result: { ...result, replayed: true } })).toBe(false);
    // Additive members stay allowed on success, on replay and inside result.
    expect(accepts(publish.response, { ...success, replayed: true, future_optional: 1 })).toBe(true);
    expect(accepts(receipt.response, { ...matched, result: { ...result, future_optional: 1 } })).toBe(true);
  });

  it("refuses native receipt storage and incompatible members on every query and error shape", () => {
    const conflict = { mode: "match", status: "conflict", intent_match: "conflict" };
    const notFound = { mode: "match", status: "not_found", intent_match: "not_found" };
    const keyFound = { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: result.receipt_id, intent_schema_id: "artifact.append-derived.intent" };
    const keyMiss = { mode: "key_only", status: "not_found", intent_match: "not_checked" };
    const stored = ["canonical_intent", "result_json", "committed_at", "contract_id"];
    for (const base of [matched, conflict, notFound, keyFound, keyMiss]) {
      for (const key of stored) {
        expect(accepts(receipt.response, { ...base, [key]: '{"leak":true}' })).toBe(false);
      }
      expect(accepts(receipt.response, base)).toBe(true);
      // A future optional member is still additive, not a leak.
      expect(accepts(receipt.response, { ...base, future_optional: 1 })).toBe(true);
    }
    // Matched carries its result only through `result`, never flattened.
    for (const key of ["receipt_id", "intent_schema_id", "canonical_intent", "result_json"]) {
      expect(accepts(receipt.response, { ...matched, [key]: matched.result[key as keyof typeof result] ?? "x" })).toBe(false);
    }
    // An error names a category only: no result, receipt, query or stored member.
    for (const action of [publish, receipt]) {
      for (const extra of [
        { intent_schema_id: "artifact.append-derived.intent" }, { receipt_id: result.receipt_id },
        { intent_sha256: result.intent_sha256 }, { artifact: result.artifact }, { relation: result.relation },
        { mode: "match" }, { status: "matched" }, { intent_match: "matched" }, { replayed: true },
        { txn_attempts: 1 }, { callback_invocations: 1 }, { current_preconditions: "not_evaluated" },
        { result }, ...stored.map(key => ({ [key]: '{"leak":true}' })),
      ]) {
        expect(accepts(action.response, { error: "refused", category: "unsupported", ...extra })).toBe(false);
      }
      expect(accepts(action.response, { error: "refused", category: "unsupported", future_optional: 1 })).toBe(true);
    }
  });
});

describe("#289 D1 native read projections and live schema fixtures", () => {
  it("reads exact parent and head tokens and validates actual commit, replay and receipt shapes", async () => {
    const parent = resolve(__dirname, "../../../../tmp/d1-state"); mkdirSync(parent, { recursive: true });
    const home = mkdtempSync(join(parent, "run-")), file = join(home, "fixture.sqlite");
    let ds: DataSource | undefined;
    try {
      const db = new DB(file, { lock: false });
      try {
        for (const id of ["p1", "p2"]) db.run("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES(?,?, '', '', '', 'active','2026-01-01','2026-01-01')", [id, id]);
        db.run("UPDATE workspace_identity SET workspace_id=?,database_incarnation=?,write_capability='enabled' WHERE id='default'", [TARGET.workspace_id, TARGET.database_incarnation]);
      } finally { db.close(); }
      ds = await openReceiptFixture(file);
      const service = fixtureReceiptService(ds, { current: async connection => ({ ...TARGET, connectionEpoch: connection.epoch, principal: "fixture", namespace: "fixture", projectId: "p1", maintenanceEpoch: "1", authorizationEpoch: "1", actions: ["append_derived", "read_receipt"] }) })!;
      await artifactAdd(ds, "p1", "task", "parent title", "parent body", "markdown", '{"status":"todo"}');
      await artifactAdd(ds, "p2", "note", request.output.title, "other project");
      const [row] = await ds.query("SELECT * FROM artifacts WHERE project_id='p1' AND kind='task'");
      const counts = async () => Promise.all(["artifacts", "relations", "command_receipts", "events"].map(async t => (await ds!.query("SELECT count(*) AS n FROM " + t))[0].n));
      const before = await counts();
      const token = await readParentState(ds.manager, "p1", row.id);
      expect(token).toEqual({ artifact_kind: "task", version: "1", content_sha256: artifactStateToken(row) });
      expect(accepts(parentExpectedSchema, token)).toBe(true);
      expect(await readParentState(ds.manager, "p2", row.id)).toBeUndefined();
      expect(await readParentState(ds.manager, "p1", "missing")).toBeUndefined();
      const absent = await readOutputState(ds.manager, "p1", "note", request.output.title);
      expect(absent).toEqual({ state: "absent" }); expect(accepts(outputExpectedSchema, absent)).toBe(true);
      expect(await counts()).toEqual(before);
      const req = { ...request, parent: { ...request.parent, id: row.id }, parent_expected: token!, output_expected: absent };
      const first = await service.appendDerived(req);
      expect(accepts(publish.response, first)).toBe(true);
      const head = await readOutputState(ds.manager, "p1", "note", request.output.title);
      expect(head).toEqual({ state: "present", head_id: first.artifact.id, version: "1", content_sha256: first.artifact.content_sha256 });
      expect(accepts(outputExpectedSchema, head)).toBe(true);
      const committed = await counts(); expect(committed).toEqual(before.map((n, i) => n + [1, 1, 1, 3][i]));
      const replay = await service.appendDerived(req);
      expect(accepts(publish.response, replay)).toBe(true); expect(replay.replayed).toBe(true);
      const match: ReceiptShowRequest = { mode: "match", expected_request: req };
      const read = async (input: ReceiptShowRequest) => service.lookupReceipt(input);
      const historical = await read(match);
      expect(accepts(receipt.response, historical)).toBe(true);
      expect(historical).toMatchObject({ status: "matched", result: { receipt_id: first.receipt_id, artifact: first.artifact, relation: first.relation } });
      for (const q of [
        { ...match, expected_request: { ...req, request_key: "missing" } },
        { ...match, expected_request: { ...req, output: { ...req.output, content: "changed" } } },
        { mode: "key_only", request: key }, { mode: "key_only", request: { ...key, request_key: "missing" } },
      ] as ReceiptShowRequest[]) expect(accepts(receipt.response, await read(q))).toBe(true);
      expect(await counts()).toEqual(committed);
      // A metadata-only edit changes the full-row token while the text stays fixed.
      await ds.query("UPDATE artifacts SET meta=? WHERE id=?", ['{"status":"doing"}', row.id]);
      const changed = await readParentState(ds.manager, "p1", row.id);
      expect(changed?.content_sha256).not.toBe(token?.content_sha256);
      await expect(service.appendDerived({ ...req, request_key: "fixture:stale", output_expected: head })).rejects.toMatchObject({ code: "conflict" });
      const second = await service.appendDerived({ ...req, request_key: "fixture:2", parent_expected: changed, output_expected: head });
      expect(second.artifact.version).toBe(2);
      expect(await readOutputState(ds.manager, "p1", "note", request.output.title)).toMatchObject({ head_id: second.artifact.id, version: "2", content_sha256: second.artifact.content_sha256 });
      await ds.query("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,meta) VALUES(?,?,?,?,?,?,?,?,?)", ["duplicate-head", "p1", "note", request.output.title, "markdown", "other", 2, row.created, ""]);
      await expect(readOutputState(ds.manager, "p1", "note", request.output.title)).rejects.toMatchObject({ code: "conflict" });
    } finally {
      try { if (ds) await closeReceiptFixture(ds); }
      finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    }
  });
});
