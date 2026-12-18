---
description: "Research pipeline: query/source/evidence/claim entities, reads (Store), transactional writes, and Cordis ResearchService"
kind: "package-reference"
---

# @ygl/research-pipeline

Research pipeline: query/source/evidence/claim entities, reads (Store), transactional writes, and Cordis ResearchService

## Use this package

Import from `@ygl/research-pipeline` when you need research pipeline: query/source/evidence/claim entities, reads (store), transactional writes, and cordis researchservice.

## Entity composition

`entity-manifest.ts` declares the research entity keys and tables without loading TypeORM. `entities.ts` binds every declared key to its constructor and exports the registrations for application composition. Core owns only its cross-cutting entities; it never imports this package to discover research metadata. Disabling a research command plugin does not silently shrink the workspace ORM catalog. Direct library consumers explicitly assemble and close their own ORM instance; command handlers borrow `env.orm`.

## SQLite writer reservation

The write-only `runTx` boundary reserves SQLite’s single writer before invoking its callback or performing dedupe reads. A zero-row `UPDATE meta SET value=value WHERE 0` obtains the lock without changing data or emitting an event. Contention is therefore handled before the callback creates a WAL read snapshot. Base rows, FTS shadows and audit rows still commit or roll back together; bus events remain post-commit only. Existing lock waiting and the five-attempt budget are unchanged. This is not a read-path helper; nested callers still share the outer transaction’s commit and lock lifetime. PostgreSQL retains its existing transaction path and receives no SQLite reservation statement.

## PG transactional writes (B8 batch 1)

`kbAdd` and `projectCreate` use the same `runTx` boundary on PG. `INSERT ... ON CONFLICT ... RETURNING` arbitrates concurrent duplicates; any lookup uses the transaction manager, not another client. Knowledge search input (`ngram`), the generated `ngram_tsv`, base rows and audit events commit or roll back together. Project selection uses only `current_project@<session>` (never the global pointer). Ordinary duplicates keep rc0; forced knowledge copies reuse contentHash(..., true) salts (the migrated PG column is NOT NULL). SQLite SQL and receipt shapes are retained.

## Scope keys

Schema v15 adds empty-default `scope` to notes and skills in SQLite and the explicit PG upgrade track. Add/import/ingest validate an exact market key; duplicates never change it. `kbRescope` selects by id and updates the grant plus an old/new event transactionally. Scope filters are applied before FTS ranking or list ordering; empty selects only unattributed rows, while omitted filters retain the prior list shape. Promotion copies scope, but ordinary skill upserts that omit it retain the existing grant.

Schema v16 adds `claims.scope` with the same empty default and exact validation. `claimAdd` and batch input preserve scope; repeated project/text with the same grant is a duplicate, while a different grant returns a named rc1 error directing the caller to `claimRescope`. Force permits explicit copies only within the same grant. Rescope changes scope/updated and `claim.rescope {old_scope,new_scope}` atomically; repeating the same grant writes nothing. PG serializes same-text adds and rescope with a transaction advisory lock, taking batch keys in sorted order. Claim list/show and library rows carry even empty scope; library filtering precedes totals/paging. No grant is inferred from project selection.

Ordinary claim duplicates use the unique content-hash lookup, with an indexed project/text fallback for forced-first rows. A separate project/text scope-conflict check runs before returning duplicates or allowing force. SQLite opens add the nonunique project/text lookup index for existing v16 files without a schema bump; PG migration/explicit upgrade install the matching index.

## Internal append-derived transaction and request receipts (#297)

`appendDerived` is an internal SQLite-only service, not a CLI/MCP/stable SDK contract. It accepts the complete closed request from `docs/reviews/archive-sdk/sdk-transaction-receipt-adr.md` (D2/D3), validates every field and independently canonicalizes the intent before any write. In the existing `runTx` transaction it rechecks project/target, looks up the request tuple, verifies the exact parent and output-head state tokens, appends a note artifact and one exact-ID `derived-from` relation, then writes success audit and a success-only `command_receipts` row. Existing `artifactAdd`/`relAdd` are not nested. A same-key/different-canonical-intent request is a conflict even when a test forces equal digests; a same-intent replay returns the immutable result without rechecking current preconditions or repeating business audit. PG writes are rejected before business SQL and never fall back to SQLite.

`lookupReceipt` is read-only. `match` independently canonicalizes a complete expected request and compares schema/version and canonical text with the stored receipt; only this mode can return the historical result. `key_only` returns existence and schema identity only with `intent_match:"not_checked"`; it cannot prove that the caller’s current intent committed. `not_found` never proves that an in-flight process cannot commit later, and no lookup grants current write or execution authority.

Schema v18 adds `command_receipts` with a permanent unique request tuple and no foreign keys to business objects, so deleting an artifact does not erase a successful receipt. The ORM catalog, export, stats and PostgreSQL historical mirror/migration DDL include its 14 columns. This does not enable receipt execution or lookup on PostgreSQL. The helpers are internal and are not re-exported by the package entry point. The current `Target` and `readProject` parameters are fixture/internal inputs, not authority: they do not bind a DataSource to a native owner, establish history continuity, or prove current namespace admission. No CLI, MCP or SDK caller is wired. Before wiring or releasing the feature, review the receipt-retention schema, coordinate the final migration order with #205 S2, and integrate the protected identity and authorization provider specified by the ADR.

## Append-derived expected state (#289 D1)

The internal `readParentState(manager, projectId, artifactId)` returns the exact native kind, decimal version and full-row state token for an artifact in the supplied project, or undefined if absent. `readOutputState(manager, projectId, "note", title)` returns absent or the highest-version native head and token in that project. An ambiguous highest version is a conflict. Both helpers read SQLite only and share the token algorithm and row selection with the writer precondition check. Observations do not reserve a head. The caller must establish project access before invoking the helpers. Public reads need the C protected authorization boundary and D integration.

### Public wiring readiness facade (#289 D2)

`src/transaction-service.ts` prepares the shared service and entry seams for #289 Slice D without enabling public writes before A (#535) and C3/C4 land:

- **Strict request parsing & structured errors** (`src/canonical-intent.ts`): `parseStrictJsonObject` rejects duplicate object keys and excessive nesting depth (`>64`); `parseReceiptLookupRequest` enforces the closed `match` / `key_only` union; `IntentError.category` aligns with D1/A's 7-value `PublicErrorCategory` (`usage`, `not_found`, `unsupported`, `version_conflict`, `intent_conflict`, `runtime_error`, `protocol_invalid`), and `IntentError.commitKnowledge` distinguishes proven non-commits from calls whose refusal (such as authority revocation or inactive project precheck) cannot disprove an earlier commit.
- **C3/C4 authority seam** (`createManagedReceiptService`): D2 entry adapters accept the genuine owner-bound service supplied by trusted composition. Write authorization is re-checked inside the SQLite writer reservation transaction (`runTx`); receipt read authorization is checked independently with the lookup's own manager, after full `match` canonicalization and 1 MiB size validation. Absent or forged services fail closed (`unsupported`, rc1, `commit_knowledge: "unknown"`); reading C1/C2 `workspace_identity` (`write_capability='disabled'`) alone never grants write access.
- **Unified state reads & shared entry envelopes** (`executePublishEntry`, `executeReceiptShowEntry`, `toActionResponsePayload`, `readArtifactStateProjection`, `readOutputSeriesHead`): `readOutputSeriesHead` and writer preconditions both delegate to D1's `readOutputState` / `readParentState` (rejecting ambiguous highest versions with `version_conflict`), and real facade outputs plus error responses converge on D1's single `APPEND_DERIVED_ACTIONS` contract in `@ygl/ops-tools`.

## Project replay transactions

`projectSyncStep` is the SQLite-only transaction boundary for a prevalidated project-copy step. Source/evidence FTS and replay audit commit with the base row; claim rows start unverified, links and replacement chains precede the final status/resolve-or-unresolve event. It does not invoke eval or recompute away the supplied ruling. The caller owns locking, conflict/schema checks, progress receipts and final whole-project count/hash verification.

## PG research writes (B8 batch 2)

`sourceAdd`, `evidenceAdd`, `claimAdd` and their batch variants share the existing transaction service and input validation. A batch is one transaction: bad input is rejected before business writes; runtime failure rolls back the entire batch. Source/evidence `ngram` and generated `ngram_tsv` commit with base rows and events. Claims has no fulltext surface in either backend; no extra search columns or migration are introduced. `source add --query` validates and attaches in the same PG transaction; query add/attach/list/done are available on PG; scoped list/show remain read-only.

## PG research loop (B8 batch 3)

Query upserts/attachments, claim mutations and protected removals use the same transaction manager as binding checks and events. Claim recomputation is shared: prediction preservation, arbitration lock, updated/recalculated and the duplicate-unresolve edge retain SQLite behavior. PG native event ties use monotonic seq; ambiguous historical NULL seq refuses and rolls back. Evidence fences precede claim row locks; removal locks affected claim ids in sorted order and removes only its exact reference cone. No eval call or automatic live arbitration is added. Command-required missing columns receive safe identifier-only diagnostics, never automatic schema changes.

Query attach uses one JSON receipt in both backends: `{query, source}`, with `duplicate: true` on repetition and rc0. Human success/duplicate lines remain unchanged without --json. The golden regression explicitly records the two repaired SQLite outputs against the legacy bytes; other output bytes remain compared except the explicitly asserted empty scope fields on knowledge/claim receipts and the additive evidence verification receipt described below.

## Stored quote verification

New evidence quotes are checked against stored nonempty source content with whitespace collapse/trim and exact, case-sensitive substring matching; no NFKC, fuzzy matching or fetch. Mismatch returns a source-named rc1 error and the transaction writes nothing. Successful matching receipts add `quote_verified:true`; empty original content is allowed but false. Explicit `--unverified` permits deliberate paraphrase/translation, returns false and records the bypass in the new `evidence.add` payload. `--force` never bypasses checking. SQLite and PG share this rule, including whole-batch rollback with physical JSONL line numbers.

Existing evidence is not retroactively checked: duplicate receipts preserve prior creation-event verification when known (legacy unknown=false), and do not rewrite evidence or append a second creation event. Quote verification is an add receipt, not a newly persisted column. New creation-event TEXT payloads contain versioned JSON objects (payload_version:1, evidence_id, source_id, quote excerpt, quote_verified, unverified); legacy plain quote strings remain untouched and are unknown=false. Generic event feeds and SQL export pass the text through; consumers must discriminate a JSON object from legacy strings before inspecting fields. The mismatch error is QuoteMismatchError in both backends, not PgCapabilityError. The SQLite golden fixture uses actual literal quote content and permits the additive `quote_verified` field and explicitly asserted empty scope fields; the remaining output bytes stay compared to the pinned baseline.

## Prediction audit metrics

- `predict list`／`audit` 的 JSON 面（含空数组）都经 `emitJson(env.ctx, …)` 发布；受管 invocation 内结果等待清理确认，不直接 `console.log`。

`measureCriterion` measures complete `key≥N` clauses, where `N` is a nonnegative safe integer. The reserved keys `树` and `kb` count all workspace trees and knowledge notes; other explicit keys bind to `--state` by exact key, then shallowest suffix. Whitespace around `≥` is optional. Multiple clauses may use whitespace-delimited ` 或 ` (any) or ` 且 ` (all), but not both operators in one criterion. Every clause must be recognized and measurable.

Subject-qualified prose such as `adoption 树 ≥4/6 叶节点解锁`, fractions, decimal thresholds, extra requirements or unknown clauses return `null` and project as `manual`; no workspace count is substituted for their intended subject. The registry probe likewise requires the complete `npm 再发≥N个版本` criterion. Audit leaves stored claim text/status/updated unchanged and never arbitrates or unlocks. Existing resolved predictions remain resolved in the projection.

## Prediction scores

`research predict list` adds `p`, `brier_calc` and `brier_mismatch`; the existing `brier` remains note-derived. Numeric confidence follows the existing decimal/percentage convention, while evidence grades A/B/C have no probability. Binary outcomes use `(p - outcome)^2`; ND/open rows never receive a computed score. A note/calculation discrepancy strictly greater than 0.005 is marked `≠` in the human list.

`research predict score [--all] [--channel <c>] --json` returns channel rows with `settled`, `nd`, `open`, `no_p`, `hit_rate`, and `brier_mean`. Default scope is the selected project; `--all` spans the workspace as list already does. `settled` counts every 1/0 outcome, but means use only the subset with numeric P. `no_p` counts missing probability regardless of status and can overlap ND/open/settled counts. Both means are null for an empty eligible subset. Computed scores, not handwritten notes, feed aggregates; claim/evidence records are never rewritten. Prediction commands preserve audit matching and claim calibration; the scoring projection is read-only.

## Further Exploration

- [docs/plan.md](../../../docs/plan.md) — architecture decisions and version history
- [docs/conventions.md](../../../docs/conventions.md) — data model conventions
