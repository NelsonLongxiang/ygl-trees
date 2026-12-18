/**
 * #289 D1/D2 contract convergence regression (V01):
 * Validates EVERY real `executePublishEntry` and `executeReceiptShowEntry` output
 * (fresh commit, replay, all 5 receipt lookup outcomes, and structured error refusals)
 * directly against D1's single authoritative `APPEND_DERIVED_ACTIONS` JSON Schemas.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DataSource } from "typeorm";
import { DB } from "../../../core/database/src/db";
import { artifactAdd } from "../../../research/pipeline/src/writes";
import {
  APPEND_DERIVED_CONTRACT,
  CANONICALIZATION_ID,
  INTENT_SCHEMA_ID,
  type AppendDerivedRequest,
  type ReceiptKeyTuple,
} from "../../../research/pipeline/src/canonical-intent";
import { openReceiptFixture, closeReceiptFixture, fixtureReceiptService } from "../../../research/pipeline/tests/managed-receipt-fixture";
import {
  executePublishEntry,
  executeReceiptShowEntry,
  readNativeWorkspaceIdentity,
  readOutputState,
  readParentState,
  toActionResponsePayload,
} from "../../../research/pipeline/src/transaction-service";
import { APPEND_DERIVED_ACTIONS, actionErrorCategories } from "../src/sdk/append-derived-contract";

const [publishAction, receiptAction] = APPEND_DERIVED_ACTIONS;

// Exact Draft 2020-12 subset evaluator matching D1's schema keywords; fails closed on unknown keywords.
function accepts(schema: unknown, value: unknown): boolean {
  if (typeof schema === "boolean") return schema;
  if (!schema || typeof schema !== "object") throw new Error("invalid schema");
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
  if (s.type === "string") return typeof value === "string"
    && (s.minLength === undefined || [...value].length >= s.minLength)
    && (s.pattern === undefined || new RegExp(s.pattern, "u").test(value));
  if (s.type === "integer") return typeof value === "number" && Number.isInteger(value) && value >= s.minimum;
  if (s.type && s.type !== "boolean") throw new Error("unknown schema type: " + s.type);
  return s.type !== "boolean" || typeof value === "boolean";
}

describe("#289 D1/D2 single-contract convergence", () => {
  it("keeps D1 APPEND_DERIVED_ACTIONS as the single schema source (not_supported, sqlite-only) and validates every real D2 facade success and refusal output", async () => {
    expect(APPEND_DERIVED_ACTIONS.map(a => [a.id, a.stability, a.backends])).toEqual([
      ["artifact.publish", "not_supported", ["sqlite"]],
      ["request.receipt.show", "not_supported", ["sqlite"]],
    ]);

    const parentDir = resolve(__dirname, "../../../../tmp/d2-contract-conv");
    mkdirSync(parentDir, { recursive: true });
    const home = mkdtempSync(join(parentDir, "run-"));
    const file = join(home, "workspace.sqlite");
    let ds: DataSource | undefined;
    try {
      const seed = new DB(file, { lock: false });
      try {
        seed.run("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p1','alpha','','','','active','2026-01-01','2026-01-01')");
      } finally {
        seed.closeStrict();
      }
      ds = await openReceiptFixture(file);
      const identity = await readNativeWorkspaceIdentity(ds);
      expect(identity).not.toBeNull();
      await artifactAdd(ds, "p1", "task", "parent", "body", "markdown", '{"status":"todo"}');
      const [parentRow] = await ds.query("SELECT id FROM artifacts WHERE project_id='p1' AND kind='task'") as Array<{ id: string }>;
      const parentExpected = await readParentState(ds.manager, "p1", parentRow.id);
      const outputExpected = await readOutputState(ds.manager, "p1", "note", "converged note");
      expect(parentExpected).toBeDefined();

      const req: AppendDerivedRequest = {
        contract_id: APPEND_DERIVED_CONTRACT,
        operation: APPEND_DERIVED_CONTRACT,
        workspace_id: identity!.workspace_id,
        database_incarnation: identity!.database_incarnation,
        backend: "sqlite",
        project_id: "p1",
        namespace: "ns",
        request_key: "conv-1",
        intent_schema_id: INTENT_SCHEMA_ID,
        intent_schema_version: "1",
        canonicalization_id: CANONICALIZATION_ID,
        canonicalization_version: "1",
        parent: { ref_type: "artifact", id: parentRow.id, project_id: "p1" },
        parent_expected: parentExpected!,
        output: { kind: "note", format: "markdown", title: "converged note", content: "hello" },
        output_expected: outputExpected,
      };
      const key: ReceiptKeyTuple = {
        workspace_id: req.workspace_id,
        database_incarnation: req.database_incarnation,
        backend: "sqlite",
        project_id: req.project_id,
        namespace: req.namespace,
        operation: req.operation,
        request_key: req.request_key,
      };
      expect(identity!.write_capability).toBe("disabled");
      await ds.query("UPDATE workspace_identity SET write_capability='enabled' WHERE id='default'");
      const service = fixtureReceiptService(ds, { current: async connection => ({
        workspace_id: req.workspace_id, database_incarnation: req.database_incarnation,
        connectionEpoch: connection.epoch, principal: "convergence-fixture", namespace: req.namespace, projectId: req.project_id,
        maintenanceEpoch: "1", authorizationEpoch: "1", actions: ["append_derived", "read_receipt"],
      }) })!;

      expect(accepts(publishAction.request, req)).toBe(true);
      expect(accepts(receiptAction.request, { mode: "match", expected_request: req })).toBe(true);
      expect(accepts(receiptAction.request, { mode: "key_only", request: key })).toBe(true);

      // 1. Real D2 publish refusal corpus (unsupported, usage, version_conflict, intent_conflict) -> all pass D1 publish.response!
      const pubUnwired = await executePublishEntry(undefined, { entry: "cli", request: req });
      expect(pubUnwired.ok).toBe(false);
      expect(accepts(publishAction.response, toActionResponsePayload(pubUnwired))).toBe(true);

      const pubUsage = await executePublishEntry(service, { entry: "cli", rawJson: '{"a":1,"a":2}' });
      expect(pubUsage.exit_code).toBe(2);
      expect(accepts(publishAction.response, toActionResponsePayload(pubUsage))).toBe(true);

      // 2. Real D2 fresh commit + idempotent replay -> both pass D1 publish.response!
      const committed = await executePublishEntry(service, { entry: "cli", request: req });
      expect(committed.ok).toBe(true);
      expect(accepts(publishAction.response, toActionResponsePayload(committed))).toBe(true);

      const replayed = await executePublishEntry(service, { entry: "managed-plugin", request: req });
      expect(replayed.ok).toBe(true);
      expect(replayed.payload!.replayed).toBe(true);
      expect(accepts(publishAction.response, toActionResponsePayload(replayed))).toBe(true);

      // 3. Real D2 intent_conflict & version_conflict refusals -> pass D1 publish.response!
      const intentConflict = await executePublishEntry(service, {
        entry: "cli",
        request: { ...req, output: { ...req.output, content: "different" } },
      });
      expect(intentConflict.error?.category).toBe("intent_conflict");
      expect(accepts(publishAction.response, toActionResponsePayload(intentConflict))).toBe(true);

      const versionConflict = await executePublishEntry(service, {
        entry: "cli",
        request: { ...req, request_key: "conv-2" },
      });
      expect(versionConflict.error?.category).toBe("version_conflict");
      expect(accepts(publishAction.response, toActionResponsePayload(versionConflict))).toBe(true);

      // 4. All 5 real D2 receipt lookup outcomes + error refusals -> all pass D1 receipt.response!
      const receiptOutputs = [
        await executeReceiptShowEntry(service, { entry: "cli", request: { mode: "match", expected_request: req } }),
        await executeReceiptShowEntry(service, { entry: "cli", request: { mode: "match", expected_request: { ...req, output: { ...req.output, content: "different" } } } }),
        await executeReceiptShowEntry(service, { entry: "cli", request: { mode: "match", expected_request: { ...req, request_key: "missing" } } }),
        await executeReceiptShowEntry(service, { entry: "cli", request: { mode: "key_only", request: key } }),
        await executeReceiptShowEntry(service, { entry: "cli", request: { mode: "key_only", request: { ...key, request_key: "missing" } } }),
        await executeReceiptShowEntry(undefined, { entry: "cli", request: { mode: "key_only", request: key } }),
        await executeReceiptShowEntry(service, { entry: "cli", request: { mode: "match", expected_request: { ...req, output: { ...req.output, content: "x".repeat(1024 * 1024) } } } }),
      ];
      for (const env of receiptOutputs) {
        expect(accepts(receiptAction.response, toActionResponsePayload(env))).toBe(true);
      }

      // 5. All 7 actionErrorCategories are accepted as structured error responses on both actions, while leaking/mismatched shapes are rejected.
      for (const category of actionErrorCategories) {
        expect(accepts(publishAction.response, { error: "refused", category })).toBe(true);
        expect(accepts(receiptAction.response, { error: "refused", category })).toBe(true);
      }
      expect(accepts(receiptAction.response, { mode: "match", status: "conflict", intent_match: "not_found" })).toBe(false);
      expect(accepts(receiptAction.response, { ...toActionResponsePayload(receiptOutputs[0]), replayed: true })).toBe(false);
    } finally {
      try { if (ds) await closeReceiptFixture(ds); }
      finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    }
  });
});
