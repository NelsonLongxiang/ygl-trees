/**
 * #289 Slice D2 — Pipeline transaction service facade, C3/C4 authority seam,
 * read-only state projections (reusing D1 `readParentState`/`readOutputState`),
 * and shared multi-entry execution envelopes (`cli` / `client` / `managed-plugin`).
 *
 * The authoritative A-contract action/schema manifest lives solely in D1
 * (`packages/ops/tools/src/sdk/append-derived-contract.ts` `APPEND_DERIVED_ACTIONS`);
 * this module never duplicates JSON Schema definitions and stays fail-closed
 * (`not_supported` via `UNWIRED_TRANSACTION_AUTHORITY`) until C3/C4 + A wire-up lands.
 */
import type { DataSource } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import {
  IntentError,
  artifactStateToken,
  parseStrictJsonObject,
  type CommitKnowledge,
  type OutputExpected,
  type PublicErrorCategory,
} from "./canonical-intent";
import { readOutputState, readParentState } from "./artifact-state";
import {
  appendDerivedWithAuthority,
  lookupReceiptWithAuthority,
  type AppendDerivedSuccess,
  type ReceiptLookup,
  type TransactionAuthority,
} from "./transaction-receipt";

export { readOutputState, readParentState };
export type { CommitKnowledge };
export type ServiceEntry = "cli" | "client" | "managed-plugin";
export type PublicActionStability = "experimental" | "not_supported";

export interface ActionErrorResponse {
  readonly error: string;
  readonly category: PublicErrorCategory;
}

export interface ClassifiedTransactionError {
  readonly category: PublicErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly exit_code: 1 | 2;
  readonly commit_knowledge: CommitKnowledge;
}

export interface EntryCleanupStatus {
  readonly status: "ok" | "failed";
  readonly error?: string;
}

export interface PublishEntryEnvelope {
  readonly ok: boolean;
  readonly action: "artifact.publish";
  readonly entry: ServiceEntry;
  readonly exit_code: 0 | 1 | 2;
  readonly commit_knowledge: CommitKnowledge;
  readonly payload?: AppendDerivedSuccess;
  readonly error?: { readonly category: PublicErrorCategory; readonly code: string; readonly message: string };
  readonly cleanup: EntryCleanupStatus;
}

export interface ReceiptShowEntryEnvelope {
  readonly ok: boolean;
  readonly action: "request.receipt.show";
  readonly entry: ServiceEntry;
  readonly exit_code: 0 | 1 | 2;
  readonly commit_knowledge: CommitKnowledge;
  readonly payload?: ReceiptLookup;
  readonly error?: { readonly category: PublicErrorCategory; readonly code: string; readonly message: string };
  readonly cleanup: EntryCleanupStatus;
}

export interface ArtifactStateProjection {
  readonly id: string;
  readonly project_id: string;
  readonly kind: string;
  readonly title: string;
  readonly format: string;
  readonly version: string;
  readonly content_sha256: string;
}

export interface NativeWorkspaceIdentityRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly database_incarnation: string;
  readonly backend: string;
  readonly write_capability: string;
  readonly origin: string;
  readonly registered_at: string;
  readonly updated_at: string;
}

/** Fail-closed default authority until C3/C4 delivers protected native capability binding. */
export const UNWIRED_TRANSACTION_AUTHORITY: TransactionAuthority = {
  async verifyWriteAccess() {
    return { ok: false, reason: "native C3/C4 transaction authority is not wired; artifact.publish remains not_supported" };
  },
  async verifyReceiptReadAccess() {
    return { ok: false, reason: "native C3/C4 receipt read authority is not wired; request.receipt.show remains not_supported" };
  },
};

/**
 * Structured error classifier aligned with D1/A `actionErrorCategories` and D rc rules.
 * Distinguishes current-call refusal facts from original-intent commit knowledge:
 * only rejections proven not to have committed (usage validation, post-receipt-miss
 * preconditions, or permanent different-intent key occupation) report `not_committed`;
 * authority denials, inactive-project prechecks, backend refusals, and corrupted receipts
 * stay `unknown` because refusing the current call cannot disprove an earlier commit.
 */
export function classifyTransactionError(
  error: unknown,
  fallbackCommitKnowledge: CommitKnowledge = "unknown",
): ClassifiedTransactionError {
  if (error instanceof IntentError) {
    const exit_code: 1 | 2 = error.category === "usage" ? 2 : 1;
    return {
      category: error.category,
      code: error.code,
      message: error.message,
      exit_code,
      commit_knowledge: error.commitKnowledge,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    category: "runtime_error",
    code: "runtime_error",
    message,
    exit_code: 1,
    commit_knowledge: fallbackCommitKnowledge,
  };
}

/** Read-only projection of one artifact row + its exact native full-row state token (D1/A produce.show seam). */
export async function readArtifactStateProjection(
  ds: DataSource,
  projectId: string,
  artifactId: string,
): Promise<ArtifactStateProjection | null> {
  const parentState = await readParentState(ds.manager, projectId, artifactId);
  if (!parentState) return null;
  const rows = await ds.query(
    "SELECT id,project_id,kind,title,format,content,version,created,meta FROM artifacts WHERE id=? AND project_id=?",
    [artifactId, projectId],
  ) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    kind: parentState.artifact_kind,
    title: String(row.title),
    format: String(row.format),
    version: parentState.version,
    content_sha256: artifactStateToken(row),
  };
}

/**
 * Read-only projection of an output series head (`absent` or `present` with head_id/version/content_sha256).
 * Delegates directly to D1 `readOutputState` so multiple rows tied at the highest version fail closed with conflict.
 */
export async function readOutputSeriesHead(
  ds: DataSource,
  projectId: string,
  kind: "note",
  title: string,
): Promise<OutputExpected> {
  return readOutputState(ds.manager, projectId, kind, title);
}

/** Read-only reader for C1/C2 `workspace_identity` (`id='default'`). Never treats `disabled` as writable. */
export async function readNativeWorkspaceIdentity(ds: DataSource): Promise<NativeWorkspaceIdentityRow | null> {
  if (ormDialect(ds) !== "sqlite") throw new IntentError("unsupported", "native workspace identity is SQLite-only; no fallback", "unsupported");
  const rows = await ds.query(
    "SELECT id,workspace_id,database_incarnation,backend,write_capability,origin,registered_at,updated_at FROM workspace_identity WHERE id='default'",
  ) as NativeWorkspaceIdentityRow[];
  return rows[0] ?? null;
}

export interface PublishEntryOptions {
  readonly entry: ServiceEntry;
  readonly authority?: TransactionAuthority;
  /** Raw JSON string (strictly rejects duplicate keys) — mutually exclusive with `request`. */
  readonly rawJson?: string;
  /** Structured request object — mutually exclusive with `rawJson`. */
  readonly request?: unknown;
  /** Optional post-commit cleanup hook (e.g. closing owner/connection); failure preserves confirmed commit evidence. */
  readonly onPostCommitCleanup?: () => Promise<void>;
}

/** Shared execution envelope for `artifact.publish` across CLI, SDK client, and managed-plugin capabilities. */
export async function executePublishEntry(ds: DataSource, opts: PublishEntryOptions): Promise<PublishEntryEnvelope> {
  const authority = opts.authority ?? UNWIRED_TRANSACTION_AUTHORITY;
  let committedPayload: AppendDerivedSuccess | undefined;
  try {
    const input = opts.rawJson !== undefined ? parseStrictJsonObject(opts.rawJson) : opts.request;
    committedPayload = await appendDerivedWithAuthority(ds, input, authority);
  } catch (err) {
    const classified = classifyTransactionError(err, "unknown");
    let cleanup: EntryCleanupStatus = { status: "ok" };
    if (opts.onPostCommitCleanup) {
      try { await opts.onPostCommitCleanup(); }
      catch (cleanupErr) { cleanup = { status: "failed", error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) }; }
    }
    return {
      ok: false,
      action: "artifact.publish",
      entry: opts.entry,
      exit_code: classified.exit_code,
      commit_knowledge: classified.commit_knowledge,
      error: { category: classified.category, code: classified.code, message: classified.message },
      cleanup,
    };
  }
  if (opts.onPostCommitCleanup) {
    try {
      await opts.onPostCommitCleanup();
    } catch (cleanupErr) {
      const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      // Commit already succeeded: report rc1 + cleanup failure while retaining confirmed commit evidence and payload.
      return {
        ok: false,
        action: "artifact.publish",
        entry: opts.entry,
        exit_code: 1,
        commit_knowledge: "committed",
        payload: committedPayload,
        error: { category: "runtime_error", code: "post_commit_cleanup_failed", message: msg },
        cleanup: { status: "failed", error: msg },
      };
    }
  }
  return {
    ok: true,
    action: "artifact.publish",
    entry: opts.entry,
    exit_code: 0,
    commit_knowledge: "committed",
    payload: committedPayload,
    cleanup: { status: "ok" },
  };
}

export interface ReceiptShowEntryOptions {
  readonly entry: ServiceEntry;
  readonly authority?: TransactionAuthority;
  readonly rawJson?: string;
  readonly request?: unknown;
  readonly onPostReadCleanup?: () => Promise<void>;
}

/** Shared execution envelope for `request.receipt.show` across CLI, SDK client, and managed-plugin capabilities. */
export async function executeReceiptShowEntry(ds: DataSource, opts: ReceiptShowEntryOptions): Promise<ReceiptShowEntryEnvelope> {
  const authority = opts.authority ?? UNWIRED_TRANSACTION_AUTHORITY;
  let lookup: ReceiptLookup | undefined;
  try {
    const input = opts.rawJson !== undefined ? parseStrictJsonObject(opts.rawJson) : opts.request;
    lookup = await lookupReceiptWithAuthority(ds, input, authority);
  } catch (err) {
    const classified = classifyTransactionError(err, "unknown");
    let cleanup: EntryCleanupStatus = { status: "ok" };
    if (opts.onPostReadCleanup) {
      try { await opts.onPostReadCleanup(); }
      catch (cleanupErr) { cleanup = { status: "failed", error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) }; }
    }
    return {
      ok: false,
      action: "request.receipt.show",
      entry: opts.entry,
      exit_code: classified.exit_code,
      commit_knowledge: "unknown",
      error: { category: classified.category, code: classified.code, message: classified.message },
      cleanup,
    };
  }
  const commitKnowledge: CommitKnowledge =
    lookup.mode === "match" && lookup.status === "matched"
      ? "committed"
      : lookup.mode === "match" && lookup.status === "conflict"
        ? "not_committed"
        : "unknown";
  if (opts.onPostReadCleanup) {
    try {
      await opts.onPostReadCleanup();
    } catch (cleanupErr) {
      const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      return {
        ok: false,
        action: "request.receipt.show",
        entry: opts.entry,
        exit_code: 1,
        commit_knowledge: commitKnowledge,
        payload: lookup,
        error: { category: "runtime_error", code: "post_read_cleanup_failed", message: msg },
        cleanup: { status: "failed", error: msg },
      };
    }
  }
  return {
    ok: true,
    action: "request.receipt.show",
    entry: opts.entry,
    exit_code: 0,
    commit_knowledge: commitKnowledge,
    payload: lookup,
    cleanup: { status: "ok" },
  };
}

/**
 * Project a service entry envelope onto the single D1/A action response contract
 * (`APPEND_DERIVED_ACTIONS[i].response`): either the action's success/query payload
 * or the structured `{ error, category }` refusal object (never mixing both).
 */
export function toActionResponsePayload(
  envelope: PublishEntryEnvelope,
): AppendDerivedSuccess | ActionErrorResponse;
export function toActionResponsePayload(
  envelope: ReceiptShowEntryEnvelope,
): ReceiptLookup | ActionErrorResponse;
export function toActionResponsePayload(
  envelope: PublishEntryEnvelope | ReceiptShowEntryEnvelope,
): AppendDerivedSuccess | ReceiptLookup | ActionErrorResponse {
  if (envelope.ok && envelope.payload !== undefined) return envelope.payload;
  return {
    error: envelope.error?.message ?? "transaction entry failed",
    category: envelope.error?.category ?? "runtime_error",
  };
}
