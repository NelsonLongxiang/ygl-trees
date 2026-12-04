import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DataSource, getMetadataArgsStorage } from "typeorm";
import { createEntitySelection, sealEntityCatalog } from "../../../core/database/src/entity-catalog";
import { DB } from "../../../core/database/src/db";
import { CORE_ENTITIES } from "../../../core/database/src/entities";
import { CommandReceipt, RESEARCH_ENTITIES, RESEARCH_ENTITY_REGISTRATIONS } from "../src/entities";
import { RESEARCH_ENTITY_MANIFEST } from "../src/entity-manifest";
import { artifactAdd } from "../src/writes";
import { appendDerived, lookupReceipt } from "../src/transaction-receipt";
import { artifactStateToken, canonicalIntent, IntentError, intentDigest, parseAppendDerivedRequest, type AppendDerivedRequest } from "../src/canonical-intent";

const ROOT = resolve(__dirname, "../../../..");
const TARGET = { workspace_id: "11111111-1111-4111-8111-111111111111", database_incarnation: "22222222-2222-4222-8222-222222222222" };
const baseRequest = (): AppendDerivedRequest => ({
  contract_id: "artifact.append-derived/v1", operation: "artifact.append-derived/v1",
  workspace_id: TARGET.workspace_id, database_incarnation: TARGET.database_incarnation, backend: "sqlite",
  project_id: "p1", namespace: "review", request_key: "request-1",
  intent_schema_id: "artifact.append-derived.intent", intent_schema_version: "1",
  canonicalization_id: "intent-json", canonicalization_version: "1",
  parent: { ref_type: "artifact", id: "parent-task", project_id: "p1" },
  parent_expected: { artifact_kind: "task", version: "1", content_sha256: "0".repeat(64) },
  output: { kind: "note", format: "markdown", title: "review note", content: "first\nreview" },
  output_expected: { state: "absent" },
});

async function fixture(probe: (ds: DataSource, other: DB, request: AppendDerivedRequest) => Promise<void>) {
  const parent = join(ROOT, "tmp/receipt-297"); mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, "run-")), file = join(home, "workspace.sqlite");
  let ds: DataSource | undefined, other: DB | undefined;
  try {
    const seed = new DB(file, { lock: false });
    try {
      seed.run("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p1','receipts','','','','active','2026-01-01','2026-01-01')");
      seed.run("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p2','archived','','','','archived','2026-01-01','2026-01-01')");
    } finally { seed.close(); }
    ds = new DataSource({ type: "better-sqlite3", database: file, synchronize: false, entities: [...RESEARCH_ENTITIES, ...CORE_ENTITIES] });
    await ds.initialize(); await ds.query("PRAGMA busy_timeout=10000");
    await artifactAdd(ds, "p1", "task", "parent title", "parent body", "markdown", '{"status":"todo"}');
    const parentRows = await ds.query("SELECT * FROM artifacts WHERE kind='task'") as Array<Record<string, unknown> & { id: string }>;
    other = new DB(file, { lock: false });
    const request = baseRequest(); request.parent.id = parentRows[0].id; request.parent_expected.content_sha256 = artifactStateToken(parentRows[0]);
    await probe(ds, other, request);
  } finally {
    try { if (ds?.isInitialized) await ds.destroy(); }
    finally { try { other?.close(); } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } }
  }
}
const count = (db: DB, table: string) => Number(db.get("SELECT COUNT(*) AS n FROM " + table)?.n);
const receiptCount = (ds: DataSource) => ds.query("SELECT COUNT(*) AS n FROM command_receipts");

describe("#297 internal append-derived receipt service", () => {
  afterEach(() => vi.useRealTimers());

  it("registers the full receipt table under the research owner without business cascade relations", () => {
    const catalog = sealEntityCatalog(createEntitySelection([RESEARCH_ENTITY_MANIFEST]), RESEARCH_ENTITY_REGISTRATIONS);
    expect(catalog.entities).toContain(CommandReceipt);
    expect(RESEARCH_ENTITY_MANIFEST.entities).toContainEqual({ key: "CommandReceipt", table: "command_receipts" });
    const metadata = getMetadataArgsStorage();
    const columns = metadata.columns.filter(column => column.target === CommandReceipt);
    expect(columns.map(column => column.options.name).sort()).toEqual([
      "backend", "canonical_intent", "committed_at", "contract_id", "database_incarnation",
      "intent_schema_id", "intent_sha256", "namespace", "operation", "project_id", "receipt_id",
      "request_key", "result_json", "workspace_id",
    ]);
    expect(columns.filter(column => column.options.primary).map(column => column.options.name)).toEqual([
      "workspace_id", "database_incarnation", "backend", "project_id", "namespace", "operation", "request_key",
    ]);
    expect(columns.find(column => column.options.name === "receipt_id")?.options.unique).toBe(true);
    expect(metadata.relations.filter(relation => relation.target === CommandReceipt)).toEqual([]);
  });

  it("materializes one artifact/relation/receipt atomically and replays without new audit", () => fixture(async (ds, other, request) => {
    const eventsBefore = count(other, "events");
    expect(ds.hasMetadata(CommandReceipt)).toBe(true);
    const first = await appendDerived(ds, request, TARGET);
    const nativeReceipt = await ds.getRepository(CommandReceipt).findOneByOrFail({ receiptId: first.receipt_id });
    expect(nativeReceipt).toMatchObject({ workspaceId: TARGET.workspace_id, databaseIncarnation: TARGET.database_incarnation, projectId: "p1", requestKey: request.request_key });
    expect(nativeReceipt.resultJson).toBe(JSON.stringify({ receipt_id: first.receipt_id, intent_sha256: first.intent_sha256, artifact: first.artifact, relation: first.relation }));
    expect(first).toMatchObject({ replayed: false, current_preconditions: "not_evaluated", txn_attempts: 1, callback_invocations: 1,
      artifact: { project_id: "p1", kind: "note", title: "review note", version: 1 }, relation: { src_type: "artifact", dst_type: "artifact", dst_id: request.parent.id, rel: "derived-from" } });
    expect(count(other, "artifacts")).toBe(2); expect(count(other, "relations")).toBe(1); expect(count(other, "command_receipts")).toBe(1); expect(count(other, "events")).toBe(eventsBefore + 3);
    const storedRelation = other.get("SELECT id FROM relations WHERE src_id=? AND dst_id=?", [first.artifact.id, request.parent.id]);
    const relationAudit = other.get("SELECT kind,entity_id FROM events WHERE entity='relation'");
    expect(relationAudit).toMatchObject({ kind: "rel.add", entity_id: storedRelation.id });
    expect(relationAudit.entity_id).not.toBe(first.artifact.id);
    const token = first.artifact.content_sha256;
    expect(first.artifact.content_sha256).toBe(artifactStateToken((await ds.query("SELECT * FROM artifacts WHERE id=?", [first.artifact.id]) as Array<Record<string, unknown>>)[0]));
    // Mutate only current DB state; the original request intent (including expected) stays byte-identical.
    await ds.query("UPDATE artifacts SET content=? WHERE id=?", ["parent changed after commit", request.parent.id]);
    await expect(appendDerived(ds, { ...request, parent_expected: { ...request.parent_expected, content_sha256: "0".repeat(64) } }, TARGET)).rejects.toMatchObject({ code: "conflict" });
    const replay = await appendDerived(ds, request, TARGET);
    expect(replay).toMatchObject({ replayed: true, receipt_id: first.receipt_id, intent_sha256: first.intent_sha256, artifact: first.artifact, relation: first.relation, txn_attempts: 1, callback_invocations: 1 });
    expect(token).not.toBe("0".repeat(64)); expect(count(other, "artifacts")).toBe(2); expect(count(other, "relations")).toBe(1); expect(count(other, "events")).toBe(eventsBefore + 3);
  }));

  it("counts a retry before writer reservation without counting a business callback", () => fixture(async (ds, other, request) => {
    const tx = vi.spyOn(ds, "transaction").mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    try {
      const result = await appendDerived(ds, request, TARGET);
      expect(tx).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ txn_attempts: 2, callback_invocations: 1, replayed: false });
      expect(count(other, "command_receipts")).toBe(1);
    } finally { tx.mockRestore(); }
  }));

  it("same key and different canonical intent conflicts even under a forced equal digest", () => fixture(async (ds, other, request) => {
    const eventsBefore = count(other, "events");
    const first = await appendDerived(ds, request, TARGET);
    const changed = { ...request, output: { ...request.output, content: "different\nintent" } };
    await expect(appendDerived(ds, changed, TARGET)).rejects.toMatchObject({ name: "IntentError", code: "conflict" });
    await ds.query("UPDATE command_receipts SET intent_sha256=? WHERE receipt_id=?", [intentDigest(canonicalIntent(changed)), first.receipt_id]);
    await expect(appendDerived(ds, changed, TARGET)).rejects.toMatchObject({ name: "IntentError", code: "conflict" });
    expect(count(other, "artifacts")).toBe(2); expect(count(other, "command_receipts")).toBe(1); expect(count(other, "events")).toBe(eventsBefore + 3);
  }));

  it("rejects stale parent/output tokens without business receipt or relation writes", () => fixture(async (ds, other, request) => {
    const eventsBefore = count(other, "events");
    await expect(appendDerived(ds, { ...request, parent_expected: { ...request.parent_expected, content_sha256: "0".repeat(64) } }, TARGET)).rejects.toMatchObject({ code: "conflict" });
    expect(count(other, "artifacts")).toBe(1); expect(count(other, "relations")).toBe(0); expect(count(other, "command_receipts")).toBe(0); expect(count(other, "events")).toBe(eventsBefore);
    const first = await appendDerived(ds, request, TARGET);
    await expect(appendDerived(ds, { ...request, request_key: "request-2" }, TARGET)).rejects.toMatchObject({ code: "conflict" });
    expect(count(other, "artifacts")).toBe(2); expect(count(other, "relations")).toBe(1); expect(count(other, "command_receipts")).toBe(1);
    const present = { ...request, request_key: "request-2", output_expected: { state: "present" as const, head_id: first.artifact.id, version: "1", content_sha256: first.artifact.content_sha256 } };
    const second = await appendDerived(ds, present, TARGET);
    expect(second.artifact.version).toBe(2);
    expect(count(other, "artifacts")).toBe(3); expect(count(other, "relations")).toBe(2); expect(count(other, "command_receipts")).toBe(2);
  }));

  it("receipt lookup independently matches, conflicts and refuses key-only as current-intent proof", () => fixture(async (ds, _other, request) => {
    const first = await appendDerived(ds, request, TARGET);
    const matched = await lookupReceipt(ds, { mode: "match", expected_request: request }, TARGET, async () => true);
    expect(matched).toEqual({ mode: "match", status: "matched", intent_match: "matched", result: { receipt_id: first.receipt_id, intent_sha256: first.intent_sha256, artifact: first.artifact, relation: first.relation }, current_preconditions: "not_evaluated" });
    expect(await lookupReceipt(ds, { mode: "match", expected_request: { ...request, output: { ...request.output, content: "other" } } }, TARGET, async () => true))
      .toEqual({ mode: "match", status: "conflict", intent_match: "conflict" });
    expect(await lookupReceipt(ds, { mode: "key_only", request }, TARGET, async () => true))
      .toEqual({ mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: first.receipt_id, intent_schema_id: "artifact.append-derived.intent" });
    expect(await lookupReceipt(ds, { mode: "key_only", request: { ...request, request_key: "missing" } }, TARGET, async () => true))
      .toEqual({ mode: "key_only", status: "not_found", intent_match: "not_checked" });
    await expect(lookupReceipt(ds, { mode: "match", expected_request: request }, TARGET, async () => false)).rejects.toMatchObject({ code: "unsupported" });
    expect(Number((await receiptCount(ds) as Array<{ n: number }>)[0].n)).toBe(1);
  }));

  it("rolls back all business rows when receipt insertion fails and never emits ghost success", () => fixture(async (ds, other, request) => {
    const eventsBefore = count(other, "events");
    other.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END");
    await expect(appendDerived(ds, request, TARGET)).rejects.toThrow("fixture receipt failure");
    expect(count(other, "artifacts")).toBe(1); expect(count(other, "relations")).toBe(0); expect(count(other, "command_receipts")).toBe(0); expect(count(other, "events")).toBe(eventsBefore);
  }));

  it("rejects PG before opening a transaction or querying either backend", async () => {
    const query = vi.fn(), transaction = vi.fn();
    const pg = { options: { type: "postgres" }, transaction, query } as unknown as DataSource;
    await expect(appendDerived(pg, baseRequest(), TARGET)).rejects.toMatchObject({ code: "unsupported" });
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("identity mismatch and archived project reject before business writes", () => fixture(async (ds, other, request) => {
    await expect(appendDerived(ds, request, { ...TARGET, database_incarnation: "33333333-3333-4333-8333-333333333333" })).rejects.toMatchObject({ code: "unsupported" });
    expect(count(other, "artifacts")).toBe(1); expect(count(other, "command_receipts")).toBe(0);
    await expect(appendDerived(ds, { ...request, project_id: "p2", parent: { ...request.parent, project_id: "p2" } }, TARGET)).rejects.toMatchObject({ code: "conflict" });
    expect(count(other, "command_receipts")).toBe(0);
  }));
});

describe("#297 canonical intent vectors", () => {
  it("changes every semantic component, preserves key-order independence and rejects non-data", () => {
    const request = baseRequest(), canonical = canonicalIntent(request), digest = intentDigest(canonical);
    expect(canonical).not.toContain("request-1"); expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalIntent(parseAppendDerivedRequest(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(request).reverse())))))).toBe(canonical);
    const reordered = { ...request, workspace_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    expect(canonicalIntent(reordered)).not.toBe(canonical);
    expect(() => parseAppendDerivedRequest({ ...request, extra: true })).toThrow(IntentError);
    expect(() => parseAppendDerivedRequest({ ...request, request_key: undefined })).toThrow(IntentError);
    expect(() => parseAppendDerivedRequest({ ...request, output: { ...request.output, content: 1 } })).toThrow(IntentError);
    expect(() => parseAppendDerivedRequest({ ...request, output_expected: { state: "absent", version: "1" } })).toThrow(IntentError);
    const accessor = { ...request }; Object.defineProperty(accessor, "request_key", { get: () => "hidden", enumerable: true });
    expect(() => parseAppendDerivedRequest(accessor)).toThrow("data property");
    const nestedGetter = vi.fn(() => { throw new Error("nested getter must never execute"); });
    const nested = {}; Object.defineProperty(nested, "state", { get: nestedGetter, enumerable: true });
    expect(() => parseAppendDerivedRequest({ ...request, output_expected: nested })).toThrow("data properties");
    expect(nestedGetter).not.toHaveBeenCalled();
  });
});
