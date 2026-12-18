import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DataSource, getMetadataArgsStorage } from "typeorm";
import { createEntitySelection, sealEntityCatalog } from "../../../core/database/src/entity-catalog";
import { DB } from "../../../core/database/src/db";
import { CORE_ENTITY_REGISTRATIONS } from "../../../core/database/src/entities";
import { CORE_ENTITY_MANIFEST } from "../../../core/database/src/entity-manifest";
import { createScopedOrm, type ScopedOrm, type ScopedSqliteConnection } from "../../../core/database/src/scoped-orm";
import { InvocationOwner } from "../../../core/database/src/invocation";
import { CommandReceipt, RESEARCH_ENTITY_REGISTRATIONS } from "../src/entities";
import { RESEARCH_ENTITY_MANIFEST } from "../src/entity-manifest";
import { artifactAdd } from "../src/writes";
import { onEvent, type YglEvent } from "../../../core/text/src/eventbus";
import { createHash } from "node:crypto";
import { createManagedReceiptService, type ReceiptLookupInput, type ReceiptRegistration } from "../src/transaction-receipt";
import { artifactStateToken, canonicalIntent, IntentError, intentDigest, parseAppendDerivedRequest, type AppendDerivedRequest } from "../src/canonical-intent";

const ROOT = resolve(__dirname, "../../../..");
const TARGET = { workspace_id: "11111111-1111-4111-8111-111111111111", database_incarnation: "22222222-2222-4222-8222-222222222222" };
const owners = new WeakMap<DataSource, { orm: ScopedOrm; invocation: InvocationOwner }>();
async function openFixture(file: string) {
  const orm = createScopedOrm({ target: { dialect: "sqlite", file }, selection: createEntitySelection([CORE_ENTITY_MANIFEST, RESEARCH_ENTITY_MANIFEST]),
    loadSelected: async () => [...CORE_ENTITY_REGISTRATIONS, ...RESEARCH_ENTITY_REGISTRATIONS] });
  const invocation = new InvocationOwner();
  invocation.own({ name: "orm", close: () => orm.close() });
  const ds = await orm.getOrm(file);
  owners.set(ds, { orm, invocation });
  return ds;
}
async function closeFixture(ds: DataSource) { await owners.get(ds)?.invocation.close(); }
function fixtureService(ds: DataSource, target = TARGET, projectId = "p1", read = true) {
  const owner = owners.get(ds);
  if (!owner) return createManagedReceiptService({} as ScopedOrm, new InvocationOwner());
  return createManagedReceiptService(owner.orm, owner.invocation, {
    current: async connection => ({ ...target, connectionEpoch: connection.epoch, principal: "fixture-principal", namespace: "review", projectId,
      maintenanceEpoch: "1", authorizationEpoch: "1", actions: read ? ["append_derived", "read_receipt"] : ["append_derived"] }),
  });
}
const appendDerived = (ds: DataSource, input: AppendDerivedRequest, target: typeof TARGET) => fixtureService(ds, target, input.project_id).appendDerived(input);
const keyOf = ({ workspace_id, database_incarnation, backend, project_id, namespace, operation, request_key }: AppendDerivedRequest) => ({ workspace_id, database_incarnation, backend, project_id, namespace, operation, request_key });
const lookupReceipt = async (ds: DataSource, input: ReceiptLookupInput, target: typeof TARGET, readProject: (id: string) => Promise<boolean>) => {
  const project = input.mode === "match" ? parseAppendDerivedRequest(input.expected_request).project_id : input.request.project_id;
  return fixtureService(ds, target, project, await readProject(project)).lookupReceipt(input);
};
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

async function fixture(probe: (ds: DataSource, other: DB, request: AppendDerivedRequest, file: string) => Promise<void>) {
  const parent = join(ROOT, "tmp/receipt-297"); mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, "run-")), file = join(home, "workspace.sqlite");
  let ds: DataSource | undefined, other: DB | undefined;
  try {
    const seed = new DB(file, { lock: false });
    try {
      seed.run("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p1','receipts','','','','active','2026-01-01','2026-01-01')");
      seed.run("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p2','archived','','','','archived','2026-01-01','2026-01-01')");
      // Synthetic maintenance registration, confined to this fixture. The ordinary application leaves writes disabled.
      seed.run("UPDATE workspace_identity SET workspace_id=?,database_incarnation=?,write_capability='enabled' WHERE id='default'", [TARGET.workspace_id,TARGET.database_incarnation]);
    } finally { seed.close(); }
    ds = await openFixture(file);
    // The repository DB class opens workspaces in WAL; match it so a second
    // connection can BEGIN while the first holds the writer reservation.
    expect(String((await ds.query("PRAGMA journal_mode=WAL"))[0].journal_mode).toLowerCase()).toBe("wal");
    await ds.query("PRAGMA busy_timeout=10000");
    await artifactAdd(ds, "p1", "task", "parent title", "parent body", "markdown", '{"status":"todo"}');
    const parentRows = await ds.query("SELECT * FROM artifacts WHERE kind='task'") as Array<Record<string, unknown> & { id: string }>;
    other = new DB(file, { lock: false });
    const request = baseRequest(); request.parent.id = parentRows[0].id; request.parent_expected.content_sha256 = artifactStateToken(parentRows[0]);
    await probe(ds, other, request, file);
  } finally {
    try { if (ds) await closeFixture(ds); }
    finally { try { other?.close(); } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } }
  }
}
const count = (db: DB, table: string) => Number(db.get("SELECT COUNT(*) AS n FROM " + table)?.n);
const receiptCount = (ds: DataSource) => ds.query("SELECT COUNT(*) AS n FROM command_receipts");

describe("#297 internal append-derived receipt service", () => {
  afterEach(() => vi.useRealTimers());

  async function secondConnection(file: string): Promise<DataSource> {
    const ds = await openFixture(file);
    await ds.query("PRAGMA busy_timeout=10000");
    expect(String((await ds.query("PRAGMA journal_mode"))[0].journal_mode).toLowerCase()).toBe("wal");
    return ds;
  }
  const businessCounts = (other: DB) => ({ artifacts: count(other, "artifacts"), relations: count(other, "relations"), events: count(other, "events"), receipts: count(other, "command_receipts") });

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
    const changedDigest = intentDigest(canonicalIntent(changed));
    // Force every digest the verifier checks to the changed intent's digest, so the
    // byte-for-byte canonical_intent comparison is the only remaining discriminator.
    const row = (await ds.query("SELECT result_json FROM command_receipts WHERE receipt_id=?", [first.receipt_id]) as Array<{ result_json: string }>);
    const forced = JSON.stringify({ ...JSON.parse(row[0].result_json), intent_sha256: changedDigest });
    await ds.query("UPDATE command_receipts SET intent_sha256=?, result_json=? WHERE receipt_id=?", [changedDigest, forced, first.receipt_id]);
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

  it("refuses a mismatched parent kind or version alone, even with the correct state token", () => fixture(async (ds, other, request) => {
    const before = businessCounts(other);
    await expect(appendDerived(ds, { ...request, parent_expected: { ...request.parent_expected, artifact_kind: "note" } }, TARGET)).rejects.toMatchObject({ code: "conflict" });
    await expect(appendDerived(ds, { ...request, parent_expected: { ...request.parent_expected, version: "2" } }, TARGET)).rejects.toMatchObject({ code: "conflict" });
    expect(businessCounts(other)).toEqual(before);
  }));

  it("present-head checks: stale head id, stale token and stale version each conflict with no write", () => fixture(async (ds, other, request) => {
    const first = await appendDerived(ds, request, TARGET);
    const onHead = (key: string, patch: Record<string, string>) => ({ ...request, request_key: key, output: { ...request.output, content: "next\n" + key },
      output_expected: { state: "present" as const, head_id: first.artifact.id, version: "1", content_sha256: first.artifact.content_sha256, ...patch } });
    const before = businessCounts(other);
    const stale = [
      onHead("stale-head", { head_id: "art_does-not-exist" }),
      onHead("stale-token", { content_sha256: "0".repeat(64) }),
      onHead("stale-version", { version: "2" }),
    ];
    for (const candidate of stale) await expect(appendDerived(ds, candidate, TARGET)).rejects.toMatchObject({ code: "conflict" });
    expect(businessCounts(other)).toEqual(before);
    // The exact head still appends the next version.
    const next = await appendDerived(ds, onHead("fresh", {}), TARGET);
    expect(next.artifact.version).toBe(2);
    expect(count(other, "command_receipts")).toBe(2);
  }));

  it("same key in flight on two SQLite connections commits exactly one result", () => fixture(async (ds, other, request, file) => {
    const before = businessCounts(other);
    const racing = await secondConnection(file);
    const seen: YglEvent[] = [];
    const unsubscribe = onEvent(event => seen.push(event));
    try {
      // The synchronous SQLite driver shares this worker's event loop. Let lock
      // contention return immediately so the real retry loop can yield to the winner.
      await ds.query("PRAGMA busy_timeout=0");
      await racing.query("PRAGMA busy_timeout=0");
      const results = await Promise.allSettled([appendDerived(ds, request, TARGET), appendDerived(racing, request, TARGET)]);
      const [left, right] = results;
      if (left.status !== "fulfilled" || right.status !== "fulfilled") throw new Error("expected two successful callers", { cause: results });
      expect(left.value.receipt_id).toBe(right.value.receipt_id);
      expect(left.value.artifact).toEqual(right.value.artifact);
      expect(left.value.relation).toEqual(right.value.relation);
      expect([left.value.replayed, right.value.replayed].sort()).toEqual([false, true]);
      expect(businessCounts(other)).toEqual({ artifacts: before.artifacts + 1, relations: before.relations + 1, events: before.events + 3, receipts: before.receipts + 1 });
      expect(seen.map(event => event.kind)).toEqual(["artifact.add", "rel.add", "command.receipt"]);
    } finally { unsubscribe(); await closeFixture(racing); }
  }));

  it("different keys in flight for the same output head let exactly one commit", () => fixture(async (ds, other, request, file) => {
    const first = await appendDerived(ds, request, TARGET);
    const before = businessCounts(other);
    const racing = await secondConnection(file);
    const expected = { state: "present" as const, head_id: first.artifact.id, version: "1", content_sha256: first.artifact.content_sha256 };
    const next = (key: string) => ({ ...request, request_key: key, output_expected: expected, output: { ...request.output, content: key } });
    try {
      await ds.query("PRAGMA busy_timeout=0");
      await racing.query("PRAGMA busy_timeout=0");
      const results = await Promise.allSettled([appendDerived(ds, next("next-left"), TARGET), appendDerived(racing, next("next-right"), TARGET)]);
      const committed = results.filter(result => result.status === "fulfilled");
      const rejected = results.filter(result => result.status === "rejected");
      expect(committed).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(committed[0].value.artifact.version).toBe(2);
      expect(rejected[0].reason).toMatchObject({ code: "conflict" });
      expect(businessCounts(other)).toEqual({ artifacts: before.artifacts + 1, relations: before.relations + 1, events: before.events + 3, receipts: before.receipts + 1 });
    } finally { await closeFixture(racing); }
  }));

  it("receipt lookup independently matches, conflicts and refuses key-only as current-intent proof", () => fixture(async (ds, _other, request) => {
    const first = await appendDerived(ds, request, TARGET);
    const matched = await lookupReceipt(ds, { mode: "match", expected_request: request }, TARGET, async () => true);
    expect(matched).toEqual({ mode: "match", status: "matched", intent_match: "matched", result: { receipt_id: first.receipt_id, intent_sha256: first.intent_sha256, artifact: first.artifact, relation: first.relation }, current_preconditions: "not_evaluated" });
    expect(await lookupReceipt(ds, { mode: "match", expected_request: { ...request, output: { ...request.output, content: "other" } } }, TARGET, async () => true))
      .toEqual({ mode: "match", status: "conflict", intent_match: "conflict" });
    expect(await lookupReceipt(ds, { mode: "key_only", request: keyOf(request) }, TARGET, async () => true))
      .toEqual({ mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: first.receipt_id, intent_schema_id: "artifact.append-derived.intent" });
    expect(await lookupReceipt(ds, { mode: "key_only", request: { ...keyOf(request), request_key: "missing" } }, TARGET, async () => true))
      .toEqual({ mode: "key_only", status: "not_found", intent_match: "not_checked" });
    await expect(lookupReceipt(ds, { mode: "match", expected_request: request }, TARGET, async () => false)).rejects.toMatchObject({ code: "unsupported" });
    expect(Number((await receiptCount(ds) as Array<{ n: number }>)[0].n)).toBe(1);
  }));

  it("recovers and replays the original receipt after closing every SQLite connection", () => fixture(async (ds, other, request, file) => {
    const first = await appendDerived(ds, request, TARGET);
    const committed = businessCounts(other);
    const result = {
      receipt_id: first.receipt_id,
      intent_sha256: first.intent_sha256,
      artifact: first.artifact,
      relation: first.relation,
    };
    await closeFixture(ds);
    other.closeStrict();

    const reopened = await secondConnection(file);
    try {
      const stored = await lookupReceipt(reopened, { mode: "match", expected_request: request }, TARGET, async () => true);
      expect(stored).toEqual({
        mode: "match", status: "matched", intent_match: "matched", result,
        current_preconditions: "not_evaluated",
      });
      expect(await appendDerived(reopened, request, TARGET)).toMatchObject({ ...result, replayed: true });

      const observer = new DB(file, { lock: false });
      try { expect(businessCounts(observer)).toEqual(committed); }
      finally { observer.closeStrict(); }
    } finally { await closeFixture(reopened); }
  }));

  it("rolls back all business rows when receipt insertion fails and never emits ghost success", () => fixture(async (ds, other, request) => {
    const eventsBefore = count(other, "events");
    const seen: YglEvent[] = []; const unsubscribe = onEvent(event => seen.push(event));
    other.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END");
    try {
      await expect(appendDerived(ds, request, TARGET)).rejects.toThrow("fixture receipt failure");
      expect(businessCounts(other)).toEqual({ artifacts: 1, relations: 0, events: eventsBefore, receipts: 0 });
      // Subscribers observe neither the rolled-back business writes nor the receipt.
      expect(seen.filter(event => ["artifact.add", "rel.add", "command.receipt"].includes(event.kind))).toEqual([]);
    } finally { unsubscribe(); }
  }));

  it("rejects PG before opening a transaction or querying either backend", async () => {
    const query = vi.fn(), transaction = vi.fn();
    const pg = { options: { type: "postgres" }, transaction, query } as unknown as DataSource;
    await expect(appendDerived(pg, baseRequest(), TARGET)).rejects.toMatchObject({ code: "unsupported" });
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    // Read-only lookup refuses the same backend before touching the database.
    await expect(lookupReceipt(pg, { mode: "match", expected_request: baseRequest() }, TARGET, async () => true)).rejects.toMatchObject({ code: "unsupported" });
    expect(query).not.toHaveBeenCalled();
  });

  it("a stored receipt whose result disagrees with its row is a conflict, not a replay", () => fixture(async (ds, other, request) => {
    const first = await appendDerived(ds, request, TARGET);
    // Keep canonical text and digests intact but point the result at another id.
    const row = await ds.query("SELECT result_json FROM command_receipts WHERE receipt_id=?", [first.receipt_id]) as Array<{ result_json: string }>;
    const tampered = JSON.stringify({ ...JSON.parse(row[0].result_json), receipt_id: "rcp_someone-else" });
    await ds.query("UPDATE command_receipts SET result_json=? WHERE receipt_id=?", [tampered, first.receipt_id]);
    await expect(appendDerived(ds, request, TARGET)).rejects.toMatchObject({ code: "conflict" });
    expect(count(other, "command_receipts")).toBe(1);
  }));

  it("rejects workspace and incarnation mismatches before any business write", () => fixture(async (ds, other, request) => {
    await expect(appendDerived(ds, request, { ...TARGET, database_incarnation: "33333333-3333-4333-8333-333333333333" })).rejects.toMatchObject({ code: "unsupported" });
    expect(count(other, "artifacts")).toBe(1); expect(count(other, "command_receipts")).toBe(0);
    await expect(appendDerived(ds, request, { ...TARGET, workspace_id: "44444444-4444-4444-8444-444444444444" })).rejects.toMatchObject({ code: "unsupported" });
    expect(count(other, "artifacts")).toBe(1); expect(count(other, "command_receipts")).toBe(0);
  }));

  it("refuses a real p1 parent token inside a p2 request (cross-project derivation)", () => fixture(async (ds, other, request) => {
    // The parent's token is genuine and matches the stored row; only the project
    // binding differs, so this isolates the cross-project check from the token check.
    await ds.query("UPDATE projects SET status='active' WHERE id='p2'");
    const before = businessCounts(other);
    const crossProject = { ...request, project_id: "p2", parent: { ...request.parent, project_id: "p2" } };
    await expect(appendDerived(ds, crossProject, TARGET)).rejects.toMatchObject({ name: "IntentError", code: "conflict" });
    expect(businessCounts(other)).toEqual(before);
  }));

  it("refuses an archived project even with a valid same-project parent and token", () => fixture(async (ds, other, request) => {
    // Seed a parent inside the archived project so the parent/token checks pass and
    // only the project-status check can reject.
    await artifactAdd(ds, "p2", "task", "archived parent", "archived body", "markdown", '{"status":"todo"}');
    const archivedParent = (await ds.query("SELECT * FROM artifacts WHERE project_id='p2' AND kind='task'") as Array<Record<string, unknown>>)[0];
    const inArchived = { ...request, project_id: "p2", parent: { ref_type: "artifact" as const, id: String(archivedParent.id), project_id: "p2" }, parent_expected: { artifact_kind: "task", version: "1", content_sha256: artifactStateToken(archivedParent) } };
    const eventsBefore = count(other, "events");
    await expect(appendDerived(ds, inArchived, TARGET)).rejects.toMatchObject({ name: "IntentError", code: "conflict" });
    expect(count(other, "command_receipts")).toBe(0);
    expect(count(other, "artifacts")).toBe(2); // the seeded parent only; nothing derived
    expect(count(other, "events")).toBe(eventsBefore);
  }));

  it("#289 C3: requires an actual owner, current native identity and explicit maintenance registration", () => fixture(async (ds, other, request) => {
    const { orm, invocation } = owners.get(ds)!;
    const before = businessCounts(other);
    const absent = createManagedReceiptService(orm, invocation);
    await expect(absent.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    const current = vi.fn(async (): Promise<ReceiptRegistration | undefined> => undefined);
    const impostor = createManagedReceiptService({ ...orm }, invocation, { current });
    await expect(impostor.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    expect(current).not.toHaveBeenCalled();
    await ds.query("UPDATE workspace_identity SET write_capability='disabled'");
    await expect(fixtureService(ds).appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    await ds.query("UPDATE workspace_identity SET write_capability='enabled',database_incarnation='other'");
    await expect(fixtureService(ds).appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    expect(businessCounts(other)).toEqual(before);
  }));

  it("#289 C3: checks namespace, project and action before reading the receipt key", () => fixture(async (ds, other, request) => {
    const service = fixtureService(ds);
    const committed = await service.appendDerived(request);
    const before = businessCounts(other);
    for (const changed of [{ ...request, namespace: "other" }, { ...request, project_id: "p2" }]) {
      await expect(service.appendDerived(changed)).rejects.toMatchObject({ code: "unsupported" });
      await expect(service.lookupReceipt({ mode: "key_only", request: keyOf(changed) })).rejects.toMatchObject({ code: "unsupported" });
    }
    await expect(service.lookupReceipt({ mode: "key_only", request: { ...keyOf(request), operation: "unrelated" } })).rejects.toMatchObject({ code: "invalid", category: "usage" });
    const writeOnly = fixtureService(ds, TARGET, "p1", false);
    await expect(writeOnly.lookupReceipt({ mode: "match", expected_request: request })).rejects.toMatchObject({ code: "unsupported" });
    await expect(service.lookupReceipt({ mode: "match", expected_request: request })).resolves.toMatchObject({ status: "matched", result: { receipt_id: committed.receipt_id } });
    expect(businessCounts(other)).toEqual(before);
  }));

  it("#289 C3: invalidates a borrowed authority after changed registration or owner close", () => fixture(async (ds, other, request, file) => {
    const { orm, invocation } = owners.get(ds)!;
    let epoch = "1";
    const service = createManagedReceiptService(orm, invocation, { current: async (connection, manager) => {
      expect(manager.queryRunner?.isTransactionActive).toBe(true);
      return { ...TARGET, connectionEpoch: connection.epoch, principal: "fixture", namespace: "review", projectId: "p1", maintenanceEpoch: "1", authorizationEpoch: epoch, actions: ["append_derived", "read_receipt"] };
    } });
    const first = await service.appendDerived(request);
    const before = businessCounts(other);
    epoch = "2";
    await expect(service.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    await expect(service.lookupReceipt({ mode: "match", expected_request: request })).rejects.toMatchObject({ code: "unsupported" });
    await closeFixture(ds);
    await expect(service.appendDerived(request)).rejects.toThrow();
    const reopened = await secondConnection(file);
    try {
      const receipt = await fixtureService(reopened).lookupReceipt({ mode: "match", expected_request: request });
      expect(receipt).toMatchObject({ status: "matched", result: { receipt_id: first.receipt_id } });
      expect(businessCounts(other)).toEqual(before);
    } finally { await closeFixture(reopened); }
  }));

  it("#289 C3: read-only authority can recover a committed receipt while writes are disabled", () => fixture(async (ds, other, request) => {
    const first = await fixtureService(ds).appendDerived(request);
    const before = businessCounts(other);
    await ds.query("UPDATE workspace_identity SET write_capability='disabled'");
    const { orm, invocation } = owners.get(ds)!;
    const reader = createManagedReceiptService(orm, invocation, { current: async connection => ({ ...TARGET, connectionEpoch: connection.epoch, principal: "fixture-reader", namespace: "review", projectId: "p1", maintenanceEpoch: "2", authorizationEpoch: "2", actions: ["read_receipt"] }) });
    await expect(reader.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    await expect(reader.lookupReceipt({ mode: "match", expected_request: request })).resolves.toMatchObject({ status: "matched", result: { receipt_id: first.receipt_id } });
    expect(businessCounts(other)).toEqual(before);
  }));

  it("#289 C3/N04: a deleted project refuses ordinary history reads and permits only an approved custodian", () => fixture(async (ds, other, request) => {
    const first = await fixtureService(ds).appendDerived(request);
    const stored = other.get("SELECT * FROM command_receipts WHERE receipt_id=?", [first.receipt_id]);
    // Simulate authorized maintenance deletion in this isolated fixture.
    await ds.query("DELETE FROM projects WHERE id='p1'");
    expect(Number((await ds.query("SELECT COUNT(*) AS n FROM projects WHERE id='p1'") as Array<{ n: number }>)[0].n)).toBe(0);
    expect(Number((await receiptCount(ds) as Array<{ n: number }>)[0].n)).toBe(1);
    const before = businessCounts(other);
    const { orm, invocation } = owners.get(ds)!;
    const registration = (connection: ScopedSqliteConnection, custodian?: boolean): ReceiptRegistration => ({
      ...TARGET, connectionEpoch: connection.epoch, principal: "fixture-custodian", namespace: "review", projectId: "p1",
      maintenanceEpoch: "2", authorizationEpoch: "2", actions: ["read_receipt"], ...(custodian === undefined ? {} : { custodian }),
    });
    const ordinary = createManagedReceiptService(orm, invocation, { current: async connection => registration(connection) });
    for (const lookup of [{ mode: "match" as const, expected_request: request }, { mode: "key_only" as const, request: keyOf(request) }]) {
      await expect(ordinary.lookupReceipt(lookup)).rejects.toMatchObject({ code: "unsupported" });
    }
    await expect(ordinary.lookupReceipt({ mode: "key_only", request: { ...keyOf(request), request_key: "unknown" } })).rejects.toMatchObject({ code: "unsupported" });
    await expect(fixtureService(ds).appendDerived(request)).rejects.toMatchObject({ code: "conflict" });
    expect(businessCounts(other)).toEqual(before);
    const custodian = createManagedReceiptService(orm, invocation, { current: async connection => registration(connection, true) });
    await expect(custodian.lookupReceipt({ mode: "match", expected_request: request })).resolves.toEqual({
      mode: "match", status: "matched", intent_match: "matched",
      result: { receipt_id: first.receipt_id, intent_sha256: first.intent_sha256, artifact: first.artifact, relation: first.relation },
      current_preconditions: "not_evaluated",
    });
    await expect(custodian.lookupReceipt({ mode: "key_only", request: keyOf(request) })).resolves.toEqual({
      mode: "key_only", status: "found", intent_match: "not_checked",
      receipt_id: first.receipt_id, intent_schema_id: "artifact.append-derived.intent",
    });
    await expect(custodian.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    expect(businessCounts(other)).toEqual(before);
    expect(other.get("SELECT * FROM command_receipts WHERE receipt_id=?", [first.receipt_id])).toEqual(stored);
  }));

  it("#289 C3: invocation close drains an accepted in-flight receipt transaction and then releases the owner", () => fixture(async (ds, other, request, file) => {
    const { orm, invocation } = owners.get(ds)!;
    let entered!: () => void, release!: () => void;
    const insideProvider = new Promise<void>(resolve => { entered = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const service = createManagedReceiptService(orm, invocation, { current: async connection => {
      entered();
      await proceed;
      return { ...TARGET, connectionEpoch: connection.epoch, principal: "fixture", namespace: "review", projectId: "p1", maintenanceEpoch: "1", authorizationEpoch: "1", actions: ["append_derived", "read_receipt"] };
    } });
    const before = businessCounts(other);
    const pending = service.appendDerived(request);
    await insideProvider;
    const queued = service.lookupReceipt({ mode: "match", expected_request: request });
    let closed = false;
    const closing = closeFixture(ds).then(() => { closed = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(ds.isInitialized).toBe(true);
      await expect(service.appendDerived(request)).rejects.toThrow(/not accepting/);
    } finally { release(); }
    const first = await pending;
    expect(first).toMatchObject({ replayed: false, receipt_id: expect.stringMatching(/^rcp_/), artifact: { version: 1 } });
    await expect(queued).resolves.toMatchObject({ status: "matched", result: { receipt_id: first.receipt_id } });
    await closing;
    expect(closed).toBe(true);
    expect(businessCounts(other)).toEqual({ artifacts: before.artifacts + 1, relations: before.relations + 1, events: before.events + 3, receipts: before.receipts + 1 });
    expect(ds.isInitialized).toBe(false);
    await expect(orm.getOrm(file)).rejects.toThrow(/closed/);
    await expect(service.appendDerived(request)).rejects.toThrow(/not accepting/);
  }));

  it("#289 C3: owner close during an in-flight receipt transaction rolls back cleanly and rejects later borrows", () => fixture(async (ds, other, request, file) => {
    const { orm, invocation } = owners.get(ds)!;
    let entered!: () => void, release!: () => void;
    const insideProvider = new Promise<void>(resolve => { entered = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const service = createManagedReceiptService(orm, invocation, { current: async connection => {
      entered();
      await proceed;
      return { ...TARGET, connectionEpoch: connection.epoch, principal: "fixture", namespace: "review", projectId: "p1", maintenanceEpoch: "1", authorizationEpoch: "1", actions: ["append_derived"] };
    } });
    const before = businessCounts(other);
    const pending = service.appendDerived(request);
    await insideProvider;
    let closed = false;
    const closing = orm.close().then(() => { closed = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(ds.isInitialized).toBe(true);
      await expect(orm.getOrm(file)).rejects.toThrow(/closed/);
    } finally { release(); }
    await expect(pending).rejects.toMatchObject({ code: "unsupported" });
    await closing;
    expect(closed).toBe(true);
    expect(businessCounts(other)).toEqual(before);
    expect(ds.isInitialized).toBe(false);
    await expect(orm.getOrm(file)).rejects.toThrow(/closed/);
    await expect(service.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    const reopened = await secondConnection(file);
    try {
      await expect(fixtureService(reopened).lookupReceipt({ mode: "match", expected_request: request })).resolves.toEqual({ mode: "match", status: "not_found", intent_match: "not_found" });
      expect(businessCounts(other)).toEqual(before);
    } finally { await closeFixture(reopened); }
  }));

  it("#289 C3: post-commit invocation cleanup failure preserves the confirmed durable receipt", () => fixture(async (ds, other, request, file) => {
    const { orm } = owners.get(ds)!;
    const invocation = new InvocationOwner();
    invocation.own({ name: "orm", close: () => orm.close() });
    const failure = new Error("fixture connection release failed");
    invocation.own({ name: "other-connection", close: () => { throw failure; } });
    const service = createManagedReceiptService(orm, invocation, { current: async connection => ({
      ...TARGET, connectionEpoch: connection.epoch, principal: "fixture", namespace: "review", projectId: "p1",
      maintenanceEpoch: "1", authorizationEpoch: "1", actions: ["append_derived"],
    }) });
    const first = await service.appendDerived(request);
    const committed = businessCounts(other);
    await expect(invocation.close()).rejects.toMatchObject({ name: "InvocationCleanupError", failures: [{ phase: "release", name: "other-connection", cause: failure }] });
    expect(ds.isInitialized).toBe(false);
    await expect(service.appendDerived(request)).rejects.toThrow(/not accepting/);
    const reopened = await secondConnection(file);
    try {
      await expect(fixtureService(reopened).lookupReceipt({ mode: "match", expected_request: request })).resolves.toEqual({
        mode: "match", status: "matched", intent_match: "matched",
        result: { receipt_id: first.receipt_id, intent_sha256: first.intent_sha256, artifact: first.artifact, relation: first.relation },
        current_preconditions: "not_evaluated",
      });
      expect(businessCounts(other)).toEqual(committed);
    } finally { await closeFixture(reopened); }
  }));

  it("#289 C3: writer reservation serializes maintenance disable against a successful commit", () => fixture(async (ds, other, request) => {
    const { orm, invocation } = owners.get(ds)!;
    let entered!: () => void;
    let release!: () => void;
    const insideLock = new Promise<void>(resolve => { entered = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const service = createManagedReceiptService(orm, invocation, { current: async connection => {
      entered();
      await proceed;
      return { ...TARGET, connectionEpoch: connection.epoch, principal: "fixture", namespace: "review", projectId: "p1", maintenanceEpoch: "1", authorizationEpoch: "1", actions: ["append_derived"] };
    } });
    const pending = service.appendDerived(request);
    await insideLock;
    try {
      other.exec("PRAGMA busy_timeout=0");
      expect(() => other.run("UPDATE workspace_identity SET write_capability='disabled'")).toThrow(/locked|SQLITE_BUSY/i);
    } finally { release(); }
    const first = await pending;
    const before = businessCounts(other);
    other.run("UPDATE workspace_identity SET write_capability='disabled'");
    await expect(service.appendDerived(request)).rejects.toMatchObject({ code: "unsupported" });
    expect(businessCounts(other)).toEqual(before);
    await expect(fixtureService(ds).lookupReceipt({ mode: "match", expected_request: request })).resolves.toMatchObject({ status: "matched", result: { receipt_id: first.receipt_id } });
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
    // Accessors and non-plain prototypes are rejected in every nested object, not just the root.
    const parentAccessor = { ...request.parent }; Object.defineProperty(parentAccessor, "id", { get: () => "hidden", enumerable: true });
    expect(() => parseAppendDerivedRequest({ ...request, parent: parentAccessor })).toThrow("data property");
    const classInstance = class Parent { constructor() { Object.assign(this, request.parent); } };
    expect(() => parseAppendDerivedRequest({ ...request, parent: new classInstance() })).toThrow("plain object");
    const nullProtoOutput = Object.assign(Object.create(null), request.output);
    expect(parseAppendDerivedRequest({ ...request, output: nullProtoOutput }).output).toEqual(request.output);
    const arrayOutput = Object.assign([], request.output);
    expect(() => parseAppendDerivedRequest({ ...request, output: arrayOutput })).toThrow("must be an object");
  });

  it("pins the wire format: canonical bytes, domain-separated digest and the full state token", () => {
    // Fixed input, fixed bytes: any silent drift in prefix, key order or token
    // fields fails here rather than in a consumer.
    const request = baseRequest();
    const canonical = canonicalIntent(request);
    expect(canonical).toBe(
      '{"backend":"sqlite","canonicalization_id":"intent-json","canonicalization_version":"1","contract_id":"artifact.append-derived/v1","database_incarnation":"22222222-2222-4222-8222-222222222222","intent_schema_id":"artifact.append-derived.intent","intent_schema_version":"1","namespace":"review","operation":"artifact.append-derived/v1","output":{"content":"first\\nreview","format":"markdown","kind":"note","title":"review note"},"output_expected":{"state":"absent"},"parent":{"id":"parent-task","project_id":"p1","ref_type":"artifact"},"parent_expected":{"artifact_kind":"task","content_sha256":"' + "0".repeat(64) + '","version":"1"},"project_id":"p1","workspace_id":"11111111-1111-4111-8111-111111111111"}',
    );
    // Domain separation is part of the digest: a different prefix must not collide.
    const withPrefix = createHash("sha256").update("ygl/intent-json/1\n" + canonical, "utf8").digest("hex");
    const withoutPrefix = createHash("sha256").update(canonical, "utf8").digest("hex");
    expect(intentDigest(canonical)).toBe(withPrefix);
    expect(intentDigest(canonical)).not.toBe(withoutPrefix);
    // Sorting is real: reversing input key order leaves the bytes unchanged.
    const reversed = Object.fromEntries(Object.entries(request).reverse());
    expect(canonicalIntent(parseAppendDerivedRequest(JSON.parse(JSON.stringify(reversed))))).toBe(canonical);
    // The state token covers every native field, including content and meta.
    const row = { id: "a1", project_id: "p1", kind: "note", title: "t", format: "markdown", content: "body", version: 1, created: "2026-01-01T00:00:00.000Z", meta: '{"k":"v"}' };
    const token = artifactStateToken(row);
    expect(token).toBe("01d5ae5d0d447d262bcb702466e3ff3215eb519c1648a887ecdda804c15c34c8");
    for (const field of ["content", "meta", "project_id", "version", "created", "id", "kind", "title", "format"]) {
      expect(artifactStateToken({ ...row, [field]: field === "version" ? 2 : row[field] + "x" }), field).not.toBe(token);
    }
  });

  it("validator boundaries: surrogates, version digits, sha case, request_key charset and the 1 MiB cap", () => {
    const request = baseRequest();
    const rejects = (patch: Record<string, unknown>, where: string) => {
      const candidate = { ...request, ...patch };
      expect(() => parseAppendDerivedRequest(candidate), where).toThrow(IntentError);
    };
    rejects({ workspace_id: "\ud800" }, "unpaired surrogate");
    rejects({ parent_expected: { ...request.parent_expected, version: "01" } }, "leading zero");
    rejects({ parent_expected: { ...request.parent_expected, version: "1.0" } }, "non-integer version");
    rejects({ parent_expected: { ...request.parent_expected, content_sha256: "A".repeat(64) } }, "uppercase sha");
    rejects({ parent_expected: { ...request.parent_expected, content_sha256: "0".repeat(63) } }, "short sha");
    rejects({ request_key: "has space" }, "request_key charset");
    rejects({ request_key: "a".repeat(129) }, "request_key length");
    rejects({ request_key: "" }, "empty request_key");
    // Exactly 128 is still valid.
    expect(parseAppendDerivedRequest({ ...request, request_key: "a".repeat(128) }).request_key).toHaveLength(128);
    // The 1 MiB cap is enforced on the canonical bytes in canonicalIntent, not by the parser.
    const oversized = parseAppendDerivedRequest({ ...request, output: { ...request.output, content: "x".repeat(1024 * 1024) } });
    expect(() => canonicalIntent(oversized)).toThrow(/1 MiB/);
    // Just under the cap still canonicalizes.
    const fits = parseAppendDerivedRequest({ ...request, output: { ...request.output, content: "x".repeat(1024 * 1024 - 1024) } });
    expect(() => canonicalIntent(fits)).not.toThrow();
  });
});
