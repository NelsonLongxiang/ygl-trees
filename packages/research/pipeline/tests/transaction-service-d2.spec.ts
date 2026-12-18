/**
 * #289 Slice D2 — Pipeline transaction service, C3/C4 authority seam, A-contract seam,
 * and entry regression suite (V09 / V10 / V07 / V11 / C-seam / A-seam).
 */
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DataSource } from "typeorm";
import { DB } from "../../../core/database/src/db";
import { onEvent, type YglEvent } from "../../../core/text/src/eventbus";
import { artifactAdd } from "../src/writes";
import {
  APPEND_DERIVED_CONTRACT,
  CANONICALIZATION_ID,
  INTENT_SCHEMA_ID,
  IntentError,
  canonicalIntent,
  intentDigest,
  parseReceiptLookupRequest,
  parseStrictJsonObject,
  type AppendDerivedRequest,
  type ReceiptKeyTuple,
} from "../src/canonical-intent";
import type { ReceiptMaintenanceProvider, ReceiptRegistration, ManagedReceiptService } from "../src/transaction-receipt";
import { openReceiptFixture as openDs, closeReceiptFixture, fixtureReceiptService } from "./managed-receipt-fixture";
import {
  classifyTransactionError,
  executePublishEntry as publishManaged,
  executeReceiptShowEntry as showManaged,
  type PublishEntryOptions,
  type ReceiptShowEntryOptions,
  readArtifactStateProjection,
  readNativeWorkspaceIdentity,
  readOutputSeriesHead,
  toActionResponsePayload,
} from "../src/transaction-service";

const ROOT = resolve(__dirname, "../../../..");
// A fixture's trusted maintenance registration is bound by the actual C3 owner.
function executePublishEntry(ds: DataSource, { authority, ...opts }: PublishEntryOptions & { authority?: ReceiptMaintenanceProvider }) {
  return publishManaged(fixtureReceiptService(ds, authority), opts);
}
function executeReceiptShowEntry(ds: DataSource, { authority, ...opts }: ReceiptShowEntryOptions & { authority?: ReceiptMaintenanceProvider }) {
  return showManaged(fixtureReceiptService(ds, authority), opts);
}

interface FixtureCtx {
  ds: DataSource;
  other: DB;
  file: string;
  workspaceId: string;
  incarnation: string;
  parentId: string;
  makeRequest: (patch?: Partial<AppendDerivedRequest>) => Promise<AppendDerivedRequest>;
  makeAuthority: (opts?: {
    allowWrite?: boolean;
    allowRead?: boolean;
    allowedNamespace?: string;
    projectId?: string;
    expectedEpoch?: number;
    currentEpoch?: () => number;
    onWriteCheck?: () => void;
    custodian?: boolean;
  }) => ReceiptMaintenanceProvider;
}

async function fixture(probe: (ctx: FixtureCtx) => Promise<void>): Promise<void> {
  const parent = join(ROOT, "tmp/d2-289");
  mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, "run-"));
  const file = join(home, "workspace.sqlite");
  let ds: DataSource | undefined;
  let other: DB | undefined;
  try {
    const seed = new DB(file, { lock: false });
    try {
      seed.run(
        "INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p1','alpha','','','','active','2026-01-01','2026-01-01')",
      );
      seed.run(
        "INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p2','beta','','','','active','2026-01-01','2026-01-01')",
      );
      seed.run(
        "INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p3','archived','','','','archived','2026-01-01','2026-01-01')",
      );
    } finally {
      seed.closeStrict();
    }
    ds = await openDs(file);
    const identity = await readNativeWorkspaceIdentity(ds);
    if (!identity) throw new Error("expected C1/C2 v20 workspace_identity row");
    expect(identity.write_capability).toBe("disabled");
    // Authorized synthetic maintenance setup. Ordinary workspaces stay disabled.
    await ds.query("UPDATE workspace_identity SET write_capability='enabled' WHERE id='default'");
    await artifactAdd(ds, "p1", "task", "parent task", "task body", "markdown", '{"status":"todo"}');
    const parentRows = await ds.query("SELECT id FROM artifacts WHERE project_id='p1' AND kind='task'") as Array<{ id: string }>;
    const parentId = parentRows[0].id;
    other = new DB(file, { lock: false });

    const makeRequest = async (patch: Partial<AppendDerivedRequest> = {}): Promise<AppendDerivedRequest> => {
      const parentProj = await readArtifactStateProjection(ds!, "p1", parentId);
      if (!parentProj) throw new Error("parent missing");
      const title = patch.output?.title ?? "review summary";
      const head = patch.output_expected ?? await readOutputSeriesHead(ds!, "p1", "note", title);
      return {
        contract_id: APPEND_DERIVED_CONTRACT,
        operation: APPEND_DERIVED_CONTRACT,
        workspace_id: identity.workspace_id,
        database_incarnation: identity.database_incarnation,
        backend: "sqlite",
        project_id: "p1",
        namespace: "research-task",
        request_key: "d2.req-1",
        intent_schema_id: INTENT_SCHEMA_ID,
        intent_schema_version: "1",
        canonicalization_id: CANONICALIZATION_ID,
        canonicalization_version: "1",
        parent: { ref_type: "artifact", id: parentId, project_id: "p1" },
        parent_expected: {
          artifact_kind: parentProj.kind,
          version: parentProj.version,
          content_sha256: parentProj.content_sha256,
        },
        output: { kind: "note", format: "markdown", title, content: "derived findings\nline 2" },
        output_expected: head,
        ...patch,
      };
    };

    const makeAuthority: FixtureCtx["makeAuthority"] = (opts = {}) => {
      const allowWrite = opts.allowWrite ?? true;
      const allowRead = opts.allowRead ?? true;
      const allowedNamespace = opts.allowedNamespace ?? "research-task";
      const projectId = opts.projectId ?? "p1";
      const expectedEpoch = opts.expectedEpoch ?? 1;
      const currentEpoch = opts.currentEpoch ?? (() => 1);
      return { async current(connection, manager): Promise<ReceiptRegistration | undefined> {
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        opts.onWriteCheck?.();
        if (currentEpoch() !== expectedEpoch) return undefined;
        return {
          workspace_id: identity.workspace_id, database_incarnation: identity.database_incarnation,
          connectionEpoch: connection.epoch, principal: "d2-fixture", namespace: allowedNamespace, projectId,
          maintenanceEpoch: "1", authorizationEpoch: String(expectedEpoch),
          actions: [...(allowWrite ? ["append_derived" as const] : []), ...(allowRead ? ["read_receipt" as const] : [])],
          custodian: opts.custodian,
        };
      } };
    };

    await probe({
      ds,
      other,
      file,
      workspaceId: identity.workspace_id,
      incarnation: identity.database_incarnation,
      parentId,
      makeRequest,
      makeAuthority,
    });
  } finally {
    try { if (ds) await closeReceiptFixture(ds); }
    finally {
      try { other?.close(); }
      finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    }
  }
}

const tableCount = (db: DB, table: string): number => Number(db.get("SELECT COUNT(*) AS n FROM " + table)?.n ?? 0);
const countsOf = (db: DB) => ({
  artifacts: tableCount(db, "artifacts"),
  relations: tableCount(db, "relations"),
  events: tableCount(db, "events"),
  receipts: tableCount(db, "command_receipts"),
});

const keyTupleOf = (req: AppendDerivedRequest): ReceiptKeyTuple => ({
  workspace_id: req.workspace_id,
  database_incarnation: req.database_incarnation,
  backend: "sqlite",
  project_id: req.project_id,
  namespace: req.namespace,
  operation: req.operation,
  request_key: req.request_key,
});

describe("#289 D2: strict JSON parsing & closed receipt lookup parsing", () => {
  it("parseStrictJsonObject rejects duplicate keys, deep nesting (>64), trailing tokens, and bad Unicode with usage / not_committed", () => {
    expect(() => parseStrictJsonObject('{"a":"1","a":"2"}')).toThrow(/duplicate JSON object key: a/);
    expect(() => parseStrictJsonObject('{"outer":{"k":"1","k":"2"}}')).toThrow(/duplicate JSON object key: k/);
    expect(() => parseStrictJsonObject('{"a":1} trailing')).toThrow(/trailing/);
    expect(() => parseStrictJsonObject("[]")).toThrow(/must be an object/);
    expect(() => parseStrictJsonObject('{"a":"\\ud800"}')).toThrow(/unpaired surrogate/);
    const deep = '{"a":'.repeat(100_000) + "1" + "}".repeat(100_000);
    let deepErr: unknown;
    try { parseStrictJsonObject(deep); } catch (e) { deepErr = e; }
    expect(deepErr).toBeInstanceOf(IntentError);
    expect(classifyTransactionError(deepErr)).toMatchObject({ category: "usage", exit_code: 2, commit_knowledge: "not_committed" });
    expect(parseStrictJsonObject('{"a":"ok","b":{"c":true,"d":[1,null]}}')).toEqual({ a: "ok", b: { c: true, d: [1, null] } });
  });

  it("parseReceiptLookupRequest enforces the closed match and key_only union", () => {
    const validKey: ReceiptKeyTuple = {
      workspace_id: "11111111-1111-4111-8111-111111111111",
      database_incarnation: "22222222-2222-4222-8222-222222222222",
      backend: "sqlite",
      project_id: "p1",
      namespace: "ns",
      operation: APPEND_DERIVED_CONTRACT,
      request_key: "k1",
    };
    expect(parseReceiptLookupRequest({ mode: "key_only", request: validKey })).toEqual({ mode: "key_only", request: validKey });
    expect(() => parseReceiptLookupRequest({ mode: "key_only", request: { ...validKey, extra: "nope" } })).toThrow(IntentError);
    expect(() => parseReceiptLookupRequest({ mode: "key_only", request: { ...validKey, backend: "postgres" } })).toThrow(IntentError);
    expect(() => parseReceiptLookupRequest({ mode: "unknown" })).toThrow(IntentError);
    const getterHost = { mode: "key_only", request: validKey };
    Object.defineProperty(getterHost, "extra", { get: () => "x", enumerable: true });
    expect(() => parseReceiptLookupRequest(getterHost)).toThrow(/data property/);
  });
});

describe("#289 D2: V09 idempotency, strict parsing, intent conflict & non-dedup content", () => {
  it("rejects duplicate JSON keys and unknown fields with rc2 / usage / not_committed before DB writes", () =>
    fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
      const before = countsOf(other);
      const req = await makeRequest();
      const dupRaw = JSON.stringify(req).replace('"request_key":"d2.req-1"', '"request_key":"d2.req-1","request_key":"d2.req-2"');
      const rDup = await executePublishEntry(ds, { entry: "cli", authority: makeAuthority(), rawJson: dupRaw });
      expect(rDup).toMatchObject({
        ok: false,
        exit_code: 2,
        commit_knowledge: "not_committed",
        error: { category: "usage", code: "invalid" },
      });

      const rExtra = await executePublishEntry(ds, {
        entry: "managed-plugin",
        authority: makeAuthority(),
        request: { ...req, unknown_field: true },
      });
      expect(rExtra).toMatchObject({
        ok: false,
        exit_code: 2,
        commit_knowledge: "not_committed",
        error: { category: "usage", code: "invalid" },
      });
      expect(countsOf(other)).toEqual(before);
    }));

  it("shares identical service semantics across cli and managed-plugin entries, replays idempotently, and separates intent_conflict vs version_conflict", () =>
    fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const before = countsOf(other);
      const req1 = await makeRequest({ request_key: "d2.shared-1" });

      // First commit via CLI entry (raw JSON).
      const first = await executePublishEntry(ds, { entry: "cli", authority: auth, rawJson: JSON.stringify(req1) });
      expect(first).toMatchObject({
        ok: true,
        entry: "cli",
        exit_code: 0,
        commit_knowledge: "committed",
        cleanup: { status: "ok" },
        payload: { replayed: false, current_preconditions: "not_evaluated", txn_attempts: 1, callback_invocations: 1 },
      });
      expect(countsOf(other)).toEqual({
        artifacts: before.artifacts + 1,
        relations: before.relations + 1,
        events: before.events + 3,
        receipts: before.receipts + 1,
      });

      // Replay exact same request via managed-plugin entry: identical immutable fields, replayed=true, +0 business rows.
      const replay = await executePublishEntry(ds, { entry: "managed-plugin", authority: auth, request: req1 });
      expect(replay).toMatchObject({
        ok: true,
        entry: "managed-plugin",
        exit_code: 0,
        commit_knowledge: "committed",
        payload: {
          receipt_id: first.payload!.receipt_id,
          intent_sha256: first.payload!.intent_sha256,
          artifact: first.payload!.artifact,
          relation: first.payload!.relation,
          replayed: true,
          current_preconditions: "not_evaluated",
        },
      });
      expect(countsOf(other)).toEqual({
        artifacts: before.artifacts + 1,
        relations: before.relations + 1,
        events: before.events + 3,
        receipts: before.receipts + 1,
      });

      // Same key + different intent -> intent_conflict (rc1, not_committed), even under forced equal digest.
      const diffIntent = { ...req1, output: { ...req1.output, content: "changed content" } };
      const conflict1 = await executePublishEntry(ds, { entry: "cli", authority: auth, request: diffIntent });
      expect(conflict1).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "not_committed",
        error: { category: "intent_conflict", code: "conflict" },
      });
      expect(JSON.stringify(conflict1)).not.toContain(first.payload!.receipt_id);

      const forcedDigest = intentDigest(canonicalIntent(diffIntent));
      const stored = (await ds.query("SELECT result_json FROM command_receipts WHERE receipt_id=?", [first.payload!.receipt_id]) as Array<{ result_json: string }>)[0];
      const patchedResult = JSON.stringify({ ...JSON.parse(stored.result_json), intent_sha256: forcedDigest });
      await ds.query("UPDATE command_receipts SET intent_sha256=?, result_json=? WHERE receipt_id=?", [forcedDigest, patchedResult, first.payload!.receipt_id]);
      const conflict2 = await executePublishEntry(ds, { entry: "cli", authority: auth, request: diffIntent });
      expect(conflict2).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "not_committed",
        error: { category: "intent_conflict", code: "conflict" },
      });

      // Different key + identical output content: NOT content-deduplicated; absent conflicts (version_conflict), present head appends v2!
      const absentAgain = await executePublishEntry(ds, {
        entry: "cli",
        authority: auth,
        request: { ...req1, request_key: "d2.shared-2" },
      });
      expect(absentAgain).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "not_committed",
        error: { category: "version_conflict", code: "conflict" },
      });

      const head = await readOutputSeriesHead(ds, "p1", "note", req1.output.title);
      expect(head).toEqual({
        state: "present",
        head_id: first.payload!.artifact.id,
        version: "1",
        content_sha256: first.payload!.artifact.content_sha256,
      });
      const v2 = await executePublishEntry(ds, {
        entry: "managed-plugin",
        authority: auth,
        request: { ...req1, request_key: "d2.shared-2", output_expected: head },
      });
      expect(v2).toMatchObject({
        ok: true,
        exit_code: 0,
        commit_knowledge: "committed",
        payload: { replayed: false, artifact: { version: 2, title: req1.output.title } },
      });
    }));
});

describe("#289 D2: V10 fault injection at every transaction write point & reopen recovery", () => {
  it.each(["artifacts", "relations", "events", "command_receipts"] as const)(
    "rolls back completely with zero partial rows or bus events when INSERT into %s fails",
    (table) =>
      fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
        const before = countsOf(other);
        const busEvents: YglEvent[] = [];
        const off = onEvent((ev) => busEvents.push(ev));
        other.exec(`CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected ${table} failure'); END`);
        try {
          const req = await makeRequest({ request_key: `d2.fault-${table}` });
          const res = await executePublishEntry(ds, { entry: "cli", authority: makeAuthority(), request: req });
          expect(res).toMatchObject({
            ok: false,
            exit_code: 1,
            commit_knowledge: "unknown",
            error: { category: "runtime_error", code: "runtime_error" },
          });
          expect(countsOf(other)).toEqual(before);
          expect(busEvents.filter((e) => ["artifact.add", "rel.add", "command.receipt"].includes(e.kind))).toEqual([]);
        } finally {
          off();
        }
      }),
  );

  it("recovers committed immutable result after simulated lost response and full connection reopen", () =>
    fixture(async ({ ds, other, file, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const req = await makeRequest({ request_key: "d2.lost-response" });
      // Commit succeeds, then caller loses response (simulated by discarding the envelope and closing all handles).
      const committed = await executePublishEntry(ds, { entry: "cli", authority: auth, request: req });
      expect(committed.ok).toBe(true);
      const immutable = {
        receipt_id: committed.payload!.receipt_id,
        intent_sha256: committed.payload!.intent_sha256,
        artifact: committed.payload!.artifact,
        relation: committed.payload!.relation,
      };
      const committedCounts = countsOf(other);
      await closeReceiptFixture(ds);
      other.closeStrict();

      const reopened = await openDs(file);
      try {
        const identity = await readNativeWorkspaceIdentity(reopened);
        expect(identity?.workspace_id).toBe(req.workspace_id);
        expect(identity?.database_incarnation).toBe(req.database_incarnation);
        const match = await executeReceiptShowEntry(reopened, {
          entry: "cli",
          authority: auth,
          rawJson: JSON.stringify({ mode: "match", expected_request: req }),
        });
        expect(match).toMatchObject({
          ok: true,
          exit_code: 0,
          commit_knowledge: "committed",
          payload: { mode: "match", status: "matched", intent_match: "matched", result: immutable, current_preconditions: "not_evaluated" },
        });
        expect("replayed" in (match.payload as unknown as Record<string, unknown>)).toBe(false);

        const replay = await executePublishEntry(reopened, { entry: "cli", authority: auth, request: req });
        expect(replay).toMatchObject({
          ok: true,
          exit_code: 0,
          commit_knowledge: "committed",
          payload: { ...immutable, replayed: true },
        });

        const checkDb = new DB(file, { lock: false });
        try { expect(countsOf(checkDb)).toEqual(committedCounts); }
        finally { checkDb.closeStrict(); }
      } finally {
        await closeReceiptFixture(reopened);
      }
    }));
});

describe("#289 D2: V07 receipt lookup modes, cleanup failure & no auto-retry", () => {
  it("distinguishes match/key_only/conflict/not_found commit_knowledge and preserves commit evidence on post-commit cleanup failure", () =>
    fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const req = await makeRequest({ request_key: "d2.v07-1" });

      // Before commit: both match and key_only return not_found with commit_knowledge='unknown'.
      const preMatch = await executeReceiptShowEntry(ds, { entry: "cli", authority: auth, request: { mode: "match", expected_request: req } });
      expect(preMatch).toMatchObject({ ok: true, exit_code: 0, commit_knowledge: "unknown", payload: { mode: "match", status: "not_found", intent_match: "not_found" } });
      const preKey = await executeReceiptShowEntry(ds, { entry: "cli", authority: auth, request: { mode: "key_only", request: keyTupleOf(req) } });
      expect(preKey).toMatchObject({ ok: true, exit_code: 0, commit_knowledge: "unknown", payload: { mode: "key_only", status: "not_found", intent_match: "not_checked" } });

      // Post-commit cleanup failure: returns rc1 + cleanup.failed while retaining commit_knowledge='committed' & payload; no auto-retry!
      let writeChecks = 0;
      const countedAuth = makeAuthority({ onWriteCheck: () => { writeChecks++; } });
      const afterCleanupFail = await executePublishEntry(ds, {
        entry: "cli",
        authority: countedAuth,
        request: req,
        onPostCommitCleanup: async () => { throw new Error("owner handle close failed"); },
      });
      expect(writeChecks).toBe(1);
      expect(afterCleanupFail).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "committed",
        cleanup: { status: "failed", error: "owner handle close failed" },
        error: { category: "runtime_error", code: "post_commit_cleanup_failed" },
        payload: { replayed: false, artifact: { title: req.output.title, version: 1 } },
      });
      expect(countsOf(other).receipts).toBe(1);

      // key_only found MUST keep commit_knowledge='unknown' and intent_match='not_checked'.
      const keyFound = await executeReceiptShowEntry(ds, {
        entry: "managed-plugin",
        authority: auth,
        request: { mode: "key_only", request: keyTupleOf(req) },
      });
      expect(keyFound).toMatchObject({
        ok: true,
        exit_code: 0,
        commit_knowledge: "unknown",
        payload: { mode: "key_only", status: "found", intent_match: "not_checked", receipt_id: afterCleanupFail.payload!.receipt_id, intent_schema_id: INTENT_SCHEMA_ID },
      });

      // match with different intent returns conflict, commit_knowledge='not_committed', and leaks NO stored receipt/result.
      const mismatch = await executeReceiptShowEntry(ds, {
        entry: "cli",
        authority: auth,
        request: { mode: "match", expected_request: { ...req, output: { ...req.output, content: "different" } } },
      });
      expect(mismatch).toMatchObject({
        ok: true,
        exit_code: 0,
        commit_knowledge: "not_committed",
        payload: { mode: "match", status: "conflict", intent_match: "conflict" },
      });
      expect(JSON.stringify(mismatch)).not.toContain(afterCleanupFail.payload!.receipt_id);
      expect(JSON.stringify(mismatch)).not.toContain("derived findings");
    }));

  it("keeps commit_knowledge=unknown while an original request is in-flight, then resolves matched after commit", () =>
    fixture(async ({ ds, file, makeRequest, makeAuthority }) => {
      const req = await makeRequest({ request_key: "d2.v07-inflight" });
      const baseAuth = makeAuthority();
      let releaseWrite!: () => void;
      const inFlightGate = new Promise<void>((r) => { releaseWrite = r; });
      let entered!: () => void;
      const enteredP = new Promise<void>((r) => { entered = r; });
      const gatedAuth: ReceiptMaintenanceProvider = {
        async current(connection, manager) {
          entered();
          await inFlightGate;
          return baseAuth.current(connection, manager);
        },
      };

      const reader = await openDs(file);
      try {
        const publishPromise = executePublishEntry(ds, { entry: "cli", authority: gatedAuth, request: req });
        await enteredP;
        const whileInFlight = await executeReceiptShowEntry(reader, {
          entry: "managed-plugin",
          authority: baseAuth,
          request: { mode: "match", expected_request: req },
        });
        expect(whileInFlight).toMatchObject({
          ok: true,
          exit_code: 0,
          commit_knowledge: "unknown",
          payload: { mode: "match", status: "not_found", intent_match: "not_found" },
        });
        releaseWrite();
        const committed = await publishPromise;
        expect(committed).toMatchObject({ ok: true, exit_code: 0, commit_knowledge: "committed" });
        const afterCommit = await executeReceiptShowEntry(reader, {
          entry: "managed-plugin",
          authority: baseAuth,
          request: { mode: "match", expected_request: req },
        });
        expect(afterCommit).toMatchObject({
          ok: true,
          exit_code: 0,
          commit_knowledge: "committed",
          payload: { mode: "match", status: "matched", result: { receipt_id: committed.payload!.receipt_id } },
        });
      } finally {
        releaseWrite();
        await closeReceiptFixture(reader);
      }
    }));

  it("concurrent entry calls: same key yields one commit + one replay; competing keys against same head yield at most one winner", () =>
    fixture(async ({ ds, other, file, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const second = await openDs(file, 0);
      try {
        await ds.query("PRAGMA busy_timeout=0");
        const before = countsOf(other);
        const sameReq = await makeRequest({ request_key: "d2.race-same" });
        const [a, b] = await Promise.all([
          executePublishEntry(ds, { entry: "cli", authority: auth, rawJson: JSON.stringify(sameReq) }),
          executePublishEntry(second, { entry: "managed-plugin", authority: auth, request: sameReq }),
        ]);
        expect(a.ok && b.ok).toBe(true);
        expect(a.payload!.receipt_id).toBe(b.payload!.receipt_id);
        expect([a.payload!.replayed, b.payload!.replayed].sort()).toEqual([false, true]);
        expect(countsOf(other)).toEqual({
          artifacts: before.artifacts + 1,
          relations: before.relations + 1,
          events: before.events + 3,
          receipts: before.receipts + 1,
        });

        const head = await readOutputSeriesHead(ds, "p1", "note", sameReq.output.title);
        const [left, right] = await Promise.all([
          executePublishEntry(ds, {
            entry: "cli",
            authority: auth,
            request: { ...sameReq, request_key: "d2.race-left", output: { ...sameReq.output, content: "left" }, output_expected: head },
          }),
          executePublishEntry(second, {
            entry: "managed-plugin",
            authority: auth,
            request: { ...sameReq, request_key: "d2.race-right", output: { ...sameReq.output, content: "right" }, output_expected: head },
          }),
        ]);
        const winners = [left, right].filter((r) => r.ok);
        const losers = [left, right].filter((r) => !r.ok);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(winners[0].payload!.artifact.version).toBe(2);
        expect(losers[0]).toMatchObject({ exit_code: 1, commit_knowledge: "not_committed", error: { category: "version_conflict" } });
      } finally {
        await closeReceiptFixture(second);
      }
    }));
});

describe("#289 D2: V11 real SQLite busy-lock retry & PG unsupported", () => {
  it("retries real SQLite writer-lock contention with single callback commit and zero external side effects", () =>
    fixture(async ({ ds, other, file, makeRequest, makeAuthority }) => {
      const before = countsOf(other);
      const req = await makeRequest({ request_key: "d2.busy-lock" });
      await ds.query("PRAGMA busy_timeout=0");
      const locker = new DB(file, { lock: false });
      try {
        // Hold a real SQLite write reservation on a separate connection so attempt 1 hits genuine SQLITE_BUSY.
        locker.exec("BEGIN IMMEDIATE");
        const release = setTimeout(() => { locker.exec("ROLLBACK"); }, 50);
        try {
          const res = await executePublishEntry(ds, { entry: "cli", authority: makeAuthority(), request: req });
          expect(res).toMatchObject({
            ok: true,
            exit_code: 0,
            commit_knowledge: "committed",
            payload: { replayed: false, callback_invocations: 1 },
          });
          expect(res.payload!.txn_attempts).toBeGreaterThanOrEqual(2);
          expect(countsOf(other)).toEqual({
            artifacts: before.artifacts + 1,
            relations: before.relations + 1,
            events: before.events + 3,
            receipts: before.receipts + 1,
          });
        } finally {
          clearTimeout(release);
        }
      } finally {
        try { locker.exec("ROLLBACK"); } catch { /* already rolled back */ }
        locker.closeStrict();
      }
    }));

  it("rejects ambiguous highest output versions with conflict on both readOutputSeriesHead and executePublishEntry", () =>
    fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const first = await executePublishEntry(ds, { entry: "cli", authority: auth, request: await makeRequest({ request_key: "d2.ambig-1" }) });
      expect(first.ok).toBe(true);
      const head = await readOutputSeriesHead(ds, "p1", "note", first.payload!.artifact.title);
      expect(head.state).toBe("present");
      // Inject a second row tied at the same highest version (v1) to trigger ambiguity conflict.
      await ds.query(
        "INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,meta) VALUES(?,?,?,?,?,?,?,?,?)",
        ["art_ambig_dup", "p1", "note", first.payload!.artifact.title, "markdown", "tied head", 1, "2026-01-01", ""],
      );
      await expect(readOutputSeriesHead(ds, "p1", "note", first.payload!.artifact.title)).rejects.toMatchObject({
        code: "conflict",
        category: "version_conflict",
      });
      const before = countsOf(other);
      const res = await executePublishEntry(ds, {
        entry: "cli",
        authority: auth,
        request: await makeRequest({ request_key: "d2.ambig-2", output_expected: head }),
      });
      expect(res).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "not_committed",
        error: { category: "version_conflict", code: "conflict" },
      });
      expect(countsOf(other)).toEqual(before);
    }));

  it("enforces match canonical-intent 1 MiB limit with rc2/usage BEFORE checking receipt existence (V07/D3)", () =>
    fixture(async ({ ds, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const baseReq = await makeRequest({ request_key: "d2.oversize-match" });
      const oversizedReq: AppendDerivedRequest = {
        ...baseReq,
        output: { ...baseReq.output, content: "x".repeat(1024 * 1024) },
      };
      // Case 1: no receipt registered yet for this key -> MUST still be rc2/usage (never rc0/not_found).
      const beforeReg = await executeReceiptShowEntry(ds, {
        entry: "cli",
        authority: auth,
        request: { mode: "match", expected_request: oversizedReq },
      });
      expect(beforeReg).toMatchObject({
        ok: false,
        exit_code: 2,
        commit_knowledge: "unknown",
        error: { category: "usage", code: "invalid" },
      });

      // Case 2: register a valid receipt under the exact same key -> oversized match STILL returns identical rc2/usage.
      const committed = await executePublishEntry(ds, { entry: "cli", authority: auth, request: baseReq });
      expect(committed.ok).toBe(true);
      const afterReg = await executeReceiptShowEntry(ds, {
        entry: "cli",
        authority: auth,
        request: { mode: "match", expected_request: oversizedReq },
      });
      expect(afterReg).toMatchObject({
        ok: false,
        exit_code: 2,
        commit_knowledge: "unknown",
        error: { category: "usage", code: "invalid" },
      });
      expect(toActionResponsePayload(beforeReg)).toEqual(toActionResponsePayload(afterReg));
    }));

  it("never claims not_committed when a previously committed request is later refused by missing/revoked authority, inactive project, or corrupted receipt", () =>
    fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
      const auth = makeAuthority();
      const req = await makeRequest({ request_key: "d2.v07-post-refusal" });
      const first = await executePublishEntry(ds, { entry: "cli", authority: auth, request: req });
      expect(first).toMatchObject({ ok: true, exit_code: 0, commit_knowledge: "committed" });
      expect(countsOf(other).receipts).toBe(1);

      // 1. Unwired authority refusal on the already-committed request -> commit_knowledge MUST be unknown (receipt count stays 1).
      const unwiredRetry = await executePublishEntry(ds, { entry: "cli", request: req });
      expect(unwiredRetry).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "unknown",
        error: { category: "unsupported", code: "unsupported" },
      });
      expect(countsOf(other).receipts).toBe(1);

      // 2. Revoked authority refusal on the already-committed request -> commit_knowledge MUST be unknown.
      const revokedRetry = await executePublishEntry(ds, {
        entry: "managed-plugin",
        authority: makeAuthority({ allowWrite: false }),
        request: req,
      });
      expect(revokedRetry).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "unknown",
        error: { category: "unsupported", code: "unsupported" },
      });

      // 3. Project archived after commit -> precheck rejects before receipt lookup, so commit_knowledge MUST be unknown.
      await ds.query("UPDATE projects SET status='archived' WHERE id='p1'");
      const archivedRetry = await executePublishEntry(ds, { entry: "cli", authority: auth, request: req });
      expect(archivedRetry).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "unknown",
        error: { category: "version_conflict", code: "conflict" },
      });
      await ds.query("UPDATE projects SET status='active' WHERE id='p1'");

      // 4. Corrupted stored result_json on matching intent -> protocol_invalid + unknown (never misleading not_committed).
      await ds.query("UPDATE command_receipts SET result_json=? WHERE receipt_id=?", ['{"receipt_id":"wrong"}', first.payload!.receipt_id]);
      const corruptReplay = await executePublishEntry(ds, { entry: "cli", authority: auth, request: req });
      expect(corruptReplay).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "unknown",
        error: { category: "protocol_invalid" },
      });
      const corruptLookup = await executeReceiptShowEntry(ds, {
        entry: "cli",
        authority: auth,
        request: { mode: "match", expected_request: req },
      });
      expect(corruptLookup).toMatchObject({
        ok: false,
        exit_code: 1,
        commit_knowledge: "unknown",
        error: { category: "protocol_invalid" },
      });
    }));

  it("refuses PG before any transaction or query on publish, receiptShow, and projections with zero SQLite fallback", async () => {
    const query = vi.fn();
    const transaction = vi.fn();
    const pg = { options: { type: "postgres" }, query, transaction, manager: { connection: { options: { type: "postgres" } }, query } } as unknown as DataSource;
    const req: AppendDerivedRequest = {
      contract_id: APPEND_DERIVED_CONTRACT,
      operation: APPEND_DERIVED_CONTRACT,
      workspace_id: "11111111-1111-4111-8111-111111111111",
      database_incarnation: "22222222-2222-4222-8222-222222222222",
      backend: "sqlite",
      project_id: "p1",
      namespace: "ns",
      request_key: "pg-1",
      intent_schema_id: INTENT_SCHEMA_ID,
      intent_schema_version: "1",
      canonicalization_id: CANONICALIZATION_ID,
      canonicalization_version: "1",
      parent: { ref_type: "artifact", id: "a1", project_id: "p1" },
      parent_expected: { artifact_kind: "task", version: "1", content_sha256: "0".repeat(64) },
      output: { kind: "note", format: "markdown", title: "t", content: "c" },
      output_expected: { state: "absent" },
    };
    const pub = await executePublishEntry(pg, { entry: "cli", request: req });
    expect(pub).toMatchObject({ ok: false, exit_code: 1, commit_knowledge: "unknown", error: { category: "unsupported" } });
    const show = await executeReceiptShowEntry(pg, { entry: "cli", request: { mode: "key_only", request: keyTupleOf(req) } });
    expect(show).toMatchObject({ ok: false, exit_code: 1, commit_knowledge: "unknown", error: { category: "unsupported" } });
    await expect(readArtifactStateProjection(pg, "p1", "a1")).rejects.toMatchObject({ category: "unsupported" });
    await expect(readOutputSeriesHead(pg, "p1", "note", "t")).rejects.toMatchObject({ category: "unsupported" });
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});

describe("#289 D2: C3/C4 authority seam (fail-closed default, epoch/revocation/scope, historical read)", () => {
  it("rejects a structural service lookalike before invoking either method", async () => {
    const appendDerived = vi.fn(), lookupReceipt = vi.fn();
    const forged = { appendDerived, lookupReceipt } as unknown as ManagedReceiptService;
    expect(await publishManaged(forged, { entry: "cli", request: {} })).toMatchObject({ ok: false, exit_code: 1, commit_knowledge: "unknown", error: { category: "unsupported" } });
    expect(await showManaged(forged, { entry: "managed-plugin", request: {} })).toMatchObject({ ok: false, exit_code: 1, commit_knowledge: "unknown", error: { category: "unsupported" } });
    expect(appendDerived).not.toHaveBeenCalled();
    expect(lookupReceipt).not.toHaveBeenCalled();
  });

  it("fails closed when authority is unwired, and enforces epoch, namespace, project, and historical custodian read independently", () =>
    fixture(async ({ ds, other, makeRequest, makeAuthority }) => {
      const before = countsOf(other);
      const req = await makeRequest({ request_key: "d2.c-seam-1" });

      // Default unwired authority refuses both publish and receiptShow even though C1/C2 workspace_identity exists.
      const unwiredPub = await executePublishEntry(ds, { entry: "cli", request: req });
      expect(unwiredPub).toMatchObject({ ok: false, exit_code: 1, commit_knowledge: "unknown", error: { category: "unsupported" } });
      const unwiredRead = await executeReceiptShowEntry(ds, {
        entry: "cli",
        request: { mode: "key_only", request: keyTupleOf(req) },
      });
      expect(unwiredRead).toMatchObject({ ok: false, exit_code: 1, commit_knowledge: "unknown", error: { category: "unsupported" } });
      expect(countsOf(other)).toEqual(before);

      // Wrong namespace / stale owner epoch / wrong incarnation all fail inside writer reservation with 0 writes.
      let epoch = 1;
      const epochAuth = makeAuthority({ expectedEpoch: 1, currentEpoch: () => epoch });
      const wrongNs = await executePublishEntry(ds, { entry: "cli", authority: epochAuth, request: { ...req, namespace: "other-ns" } });
      expect(wrongNs).toMatchObject({ ok: false, exit_code: 1, error: { category: "unsupported" } });
      const wrongInc = await executePublishEntry(ds, { entry: "cli", authority: epochAuth, request: { ...req, database_incarnation: "99999999-9999-4999-8999-999999999999" } });
      expect(wrongInc).toMatchObject({ ok: false, exit_code: 1, error: { category: "unsupported" } });

      // Commit under valid epoch 1.
      const ok = await executePublishEntry(ds, { entry: "cli", authority: epochAuth, request: req });
      expect(ok.ok).toBe(true);

      // Advance epoch -> old capability rejected for both write and read without leaking existence.
      epoch = 2;
      const staleWrite = await executePublishEntry(ds, { entry: "cli", authority: epochAuth, request: { ...req, request_key: "d2.c-seam-2" } });
      expect(staleWrite).toMatchObject({ ok: false, exit_code: 1, error: { category: "unsupported" } });
      const querySpy = vi.spyOn(ds, "query");
      try {
        const staleRead = await executeReceiptShowEntry(ds, { entry: "cli", authority: epochAuth, request: { mode: "key_only", request: keyTupleOf(req) } });
        expect(staleRead).toMatchObject({ ok: false, exit_code: 1, error: { category: "unsupported" } });
        // C3 verifies native connection identity before granting access to the receipt table.
        expect(querySpy.mock.calls.every(([sql]) => !/command_receipts/i.test(String(sql)))).toBe(true);
      } finally {
        querySpy.mockRestore();
      }

      // Delete project p1: write is refused, while authorized custodian read authority still recovers historical receipt!
      await ds.query("DELETE FROM projects WHERE id='p1'");
      const custodianAuth = makeAuthority({ allowWrite: true, allowRead: true, custodian: true, expectedEpoch: 2, currentEpoch: () => 2 });
      const writeAfterDelete = await executePublishEntry(ds, {
        entry: "cli",
        authority: custodianAuth,
        request: { ...req, request_key: "d2.c-seam-after-delete" },
      });
      expect(writeAfterDelete).toMatchObject({ ok: false, exit_code: 1, error: { category: "version_conflict" } });

      const historicalRead = await executeReceiptShowEntry(ds, {
        entry: "cli",
        authority: custodianAuth,
        request: { mode: "match", expected_request: req },
      });
      expect(historicalRead).toMatchObject({
        ok: true,
        exit_code: 0,
        commit_knowledge: "committed",
        payload: {
          mode: "match",
          status: "matched",
          intent_match: "matched",
          result: { receipt_id: ok.payload!.receipt_id, intent_sha256: ok.payload!.intent_sha256 },
        },
      });
    }));

  it("classifyTransactionError maps every error class structurally without parsing English text", () => {
    expect(classifyTransactionError(new IntentError("invalid", "bad", "usage"))).toMatchObject({ category: "usage", exit_code: 2, commit_knowledge: "not_committed" });
    expect(classifyTransactionError(new IntentError("conflict", "x", "intent_conflict", "not_committed"))).toMatchObject({ category: "intent_conflict", exit_code: 1, commit_knowledge: "not_committed" });
    expect(classifyTransactionError(new IntentError("conflict", "y", "version_conflict", "not_committed"))).toMatchObject({ category: "version_conflict", exit_code: 1, commit_knowledge: "not_committed" });
    expect(classifyTransactionError(new IntentError("unsupported", "z", "unsupported"))).toMatchObject({ category: "unsupported", exit_code: 1, commit_knowledge: "unknown" });
    expect(classifyTransactionError(new IntentError("conflict", "corrupt", "protocol_invalid", "unknown"))).toMatchObject({ category: "protocol_invalid", exit_code: 1, commit_knowledge: "unknown" });
    expect(classifyTransactionError(new Error("boom"), "unknown")).toMatchObject({ category: "runtime_error", exit_code: 1, commit_knowledge: "unknown" });
  });
});
