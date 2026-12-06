---
description: "DB connection, schema, migration, ORM, entities, types, container, and Cordis DatabaseService"
kind: "package-reference"
---

# @ygl/core-database

DB connection, schema, migration, ORM, entities, types, container, and Cordis DatabaseService

## Use this package

Import from `@ygl/core-database` when you need db connection, schema, migration, orm, entities, types, container, and cordis databaseservice.

## Explicit ORM ownership

Applications choose lightweight entity manifests and supply literal lazy constructor loaders to `createScopedOrm`. `createEntitySelection` copies declarations; `sealEntityCatalog` requires every selected member, rejects conflicts and verifies selected table/relationship metadata before connecting. It never discovers entities from files or unrelated global decorators. SQLite and PG receive the same explicitly chosen catalog; `synchronize` remains false.

`ScopedOrm.getOrm(file)` / `getPgOrm(url)` single-flight assembly and initialization for one immutable target. Each owner has its own connection and terminal awaitable `close()`, including close-during-assembly and failed-initialization cleanup. Reopening uses a new owner. The named adapters `getOrm(file, owner)`, `getPgOrm(url, owner)` and `closeOrm(owner)` require an explicit instance; calls without it fail before a database opens. Domain handlers receive borrowed `env.orm`, not application close authority.

`InvocationOwner` stops admission, settles accepted work and closes consumers before connections and native DB resources. `DB.closeStrict()` confirms handle release before releasing only its instance-owned lock; failed or unknown cleanup retains failure and does not permit dependent release. `DatabaseService.stop()` returns the owning invocation close promise and must be awaited.

### Direct consumer teardown boundary

A `ScopedOrm` owns connection creation and release; it does not track arbitrary queries or transactions started through a returned `DataSource`. Direct consumers must stop intake and await their accepted work before awaiting `owner.close()`. When they use `InvocationOwner`, register the ORM as a `connection` resource and the native DB as a `database` resource, and run accepted operations through the invocation. Domain handlers borrow `env.orm`; they must not destroy the borrowed DataSource or close the application owner. Do not call an invocation’s terminal close from inside an operation that it is still tracking: the outer owner must initiate shutdown after that operation settles.

`close()` is terminal and single-flight even while native release is pending: repeated calls join the same promise, and a new matching get is refused rather than reopening. A new owner is required after confirmed closure; unknown cleanup poisons the old owner and must not be treated as permission to retry a possibly committed write.

PR #293 merged this composition/lifecycle implementation for #285; it deliberately did not close #285. Source tests and catalog declarations are not a release re-check. Closure still requires the issue’s exact-head independent acceptance, published-package/development-entry checks, and real isolated PG B8/G7 evidence with no conditional skips. #297’s separate append-derived/receipt candidate is not part of this lifecycle API or a substitute for these results.

## Configuration readers

`config.ts` owns the single `CONFIG_REGISTRY`, `ConfigSpec`, `specOf`, `isSecretKey` and `configGet/configGetNumber/configGetBool` exports. Readers accept the DB type without a runtime DB import, resolve overrides against the registry defaults and perform no writes. Mutation, audit events, secret display and export filtering stay in ops/tools. Domain packages import these readers directly from this lower layer.

## PG business workspaces (B8 batch 1)

`pg-workspace.ts` validates a credential-free target hash, checks `meta.backend_binding`, and atomically publishes the local `pg-binding.json` pointer after connecting to an explicitly migrated schema. PG business commands require `YGL_SESSION` or `DSH_SESSION_ID`; a bound home without its PG target refuses SQLite fallback. The explicitly composed PG ORM stays `synchronize: false`. `requirePgColumns` checks identifier metadata required by the actual command, emits safe table.column diagnostics and never changes the schema. No ticker locking or exactly-once external effects are claimed.

## Knowledge grant schema

Schema v15 stores `scope TEXT NOT NULL DEFAULT ''` on `kb_notes` and `skills`. SQLite v14 and version-zero dump replays upgrade in place without inferring grants. PG uses the v15 `PG_UPGRADES` step; export/mirror paths retain the added column and no ORM synchronization is enabled.

Schema v16 extends the same grant contract to `claims`. SQLite v15 and version-zero replays retain existing rows and audit history with `scope = ''`. The v16 PG step is explicit and idempotent; no business command auto-upgrades PG. The shared additive-column helper preserves ordered legacy version gates and defaults; `SCHEMA_VERSION` remains the engine and doctor source of truth.

Schema v17 (#205 S2 first slice) adds durable per-instance fencing leases (`verifier_leases`), operation receipts (`verifier_op_receipts`), `verifier_instances.{incarnation, binding_rev}`, and additive S2 acceptance metadata on `verifier_runs` (existing S0/S1 rows retain `mode = 'historical'`). SQLite keeps structural/backup parity and refuses S2 lease grants fail-closed (D1); central PG holds lease write authority and runs explicit v17 upgrade steps via `db upgrade`.

Schema v18 (#297 internal SQLite slice) adds `command_receipts` (composite request-key primary key + unique `receipt_id`, deliberately without business foreign keys) for success-only canonical-intent receipts; SQLite upgrades in place from v17, and PG gains the explicit v18 `PG_UPGRADES` step without enabling PG receipt writes.

Schema v19 (#205 S4 second slice) adds `verifier_packs` (unique `(name, version)` + `idx_verifier_packs_scope(scope, state)`) for immutable verifier pack registration, signature status, pinned specs, and tags across SQLite and PostgreSQL (`MIRROR_TABLES`, `MIGRATE_DDL`, `PG_UPGRADES`, `db export`, and `db stats`).

## Further Exploration

- [docs/plan.md](../../../docs/plan.md) — architecture decisions and version history
- [docs/conventions.md](../../../docs/conventions.md) — data model conventions

## Lock admission

Ordinary `DB(...,{lock:true})` acquisition and explicit project-copy recovery share an exclusive `.ygllock.recovery` admission directory. It serializes stale-owner inspection through new-owner publication, not the lifetime of ordinary DB use. Recovery keeps the gate through stale-lock rename and checkpoint. It records pid/task/owner. Only a confirmed-dead owner is atomically renamed to a retained, token-addressed nonempty tombstone; that destination fences late reclaimers so they cannot rename a newer gate. Successful release requires the same owner token. Live/unknown owners remain refused; ordinary open, db unlock and doctor --fix can recover a confirmed-dead gate. Doctor is lock-free so it can report unknown/live/dead gates without taking admission itself. Live-holder waiting keeps the existing `YGL_LOCK_RETRY_MS` budget; no business table, transaction retry or backend binding is changed.
