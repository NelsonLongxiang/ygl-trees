---
description: "Public action contract ygl-public/1.0: versioned JSON Schemas, the seven read actions and the static sdk describe entry"
kind: package-reference
---

# SDK public contract (`ygl-trees/sdk`)

Part of `@ygl/ops-tools`; published through the `ygl-trees` package subpath.

Public action contract `ygl-public/1.0` (#289 slice A, #296). It gives a
consumer one versioned description of what the package can do: the read
actions, their request and response JSON Schemas, and the entry/backend
matrix. The static contract can be imported without opening a workspace.

## What it is for

The CLI already prints JSON per command. Without a contract, each consumer
re-derives the output shape by reading the CLI, keeps its own copy of the
types, and learns about a change only when parsing breaks. This module makes
the shape a published artifact: a consumer can check a schema digest before
relying on a field, and a maintainer cannot change a field without changing a
recorded digest.

## Entry points

| face | how to reach it |
|---|---|
| package subpath | `require("ygl-trees/sdk")` |
| schema files | `ygl-trees/sdk/schemas/<action>.<kind>.schema.json` |
| CLI | `ygl-trees sdk describe --json` |

All three are produced from one manifest
(`packages/ops/tools/src/sdk/contract.ts`). The CLI mapping of each action
documents what a later typed client would spawn; it does not change the CLI,
and the CLI does not validate its own output against these schemas.
Slice B adds `createReadClient` for the seven read actions. The child CLI
must advertise the requested action and compatible request/response digests.
The seven reads and `sdk.describe` advertise `entries: ["cli", "client"]`.
Reserved actions carry `not_supported` status.

## TypeScript consumers

The subpath is resolved through the package `exports` map, so the consumer's
`moduleResolution` must be `node16`, `nodenext` or `bundler`. Under the older
`node10` setting TypeScript reports `Cannot find module 'ygl-trees/sdk'` even
though the declarations are installed — the same holds for the existing
`ygl-trees/dsh-context` subpath. A type-only import (`import type { … }`)
compiles without loading the module at runtime.

## Actions in this release

| action | CLI mapping | request | response |
|---|---|---|---|
| `project.show` | `project show` | `project` | `{project, queries, claims, selection_source}` |
| `research.source.show` | `research source show` | `project`, `source_id` | source row |
| `research.evidence.show` | `research evidence show` | `project`, `evidence_id` | evidence + source summary + `claims[]` |
| `research.claim.show` | `research claim show` | `project`, `claim_id` | claim + `evidence[]`, optional `superseded_by` |
| `produce.show` | `produce show` | `project`, `artifact_id` | artifact with native version and content |
| `task.list` | `task list` | `project`, optional `status`, `owner` | `TaskView[]` |
| `rel.list` | `rel list` | `src` or `dst` (at least one), optional `rel` | `RelationView[]` |

For `rel.list` the request and the response are narrowed differently, on
purpose. A filter (`src`, `dst`) accepts only the four precise references
`source`, `evidence`, `claim` and `artifact`. A returned row is an existing
relation, so its other endpoint can be of any type the workspace records
(`task`, `node`, `kb`, `query`, `skill`, …). The response preserves the CLI's
colon-separated strings, including names with spaces.

`request.receipt.show` and `artifact.publish` are listed with
`stability: "not_supported"`. Their slots are reserved; nothing is wired, and
this package must not be read as offering them (slices C and D of #289).

## Guarantees

- **Static.** Importing the module or running `sdk describe` opens no
  workspace, reads no configuration and writes nothing, including no startup
  event. It works on an empty home.
- **Closed requests, open responses.** A request rejects unknown members. A
  response allows additional members, so a compatible release may add
  optional fields; the required set, field types and enums do not loosen.
- **One source.** `node scripts/sdk-schemas.mjs --check` fails if a schema
  file on disk differs from the manifest, so a hand edit cannot ship.
- **Frozen from real output.** Every schema is validated against JSON the CLI
  actually printed (`tests/fixtures/sdk-public`), including empty lists and
  absent optional members.

## Typed reads (slice B)

Construct `createReadClient({ installation, provider, cwd, workspace, backend,
session_id })` with an absolute workspace and working directory. The
installation manifest comes from the caller's approved installation authority.
`provider.acquire` must hold a trusted, continuous reservation over the actual
Node executable, CLI entry, bundle chunks, schemas, runtime dependencies and
loader configuration through process completion and lease release. Ordinary
filesystem permissions and matching hashes alone cannot establish continuity.

This package supplies the provider interface and identity checks. A deployment
must supply a host implementation that can enforce that reservation. A missing
provider, lost lease, unverifiable installation, or incompatible descriptor
causes refusal. The test provider exercises client behavior with real CLI reads
and synthetic lease observations. Deployment-level immutable-installation
validation is still outstanding.

Call `client.read("project.show", { project: "alpha" })`; the generated
`ReadRequests` and `ReadResponses` map action names to their types. Every call
validates the request, negotiates within the held lease, and returns the
original schema-validated payload if available. `negotiation` and `process`
record exit code, signal, timeout, cancellation and stream completeness.
`outcome` reports the action result and `cleanup` reports lease release.
`returned` describes a valid read payload. Interruptions and truncation retain
their process observations. Call `close()` to drain admitted calls and stop
new calls. A lost binding requires explicit construction under a new approved
binding.

Defaults are 30 seconds and 64 MiB per stream per subprocess. The caller may
provide tighter limits and an AbortSignal. PostgreSQL requires an explicitly
provided `postgres.connectionUrl` from the authorized host, with inherited
backend configuration discarded. The read client does not manage installation
or database initialization. The CLI itself can still write startup audit and
lock records during a read.

## Scope limits

- `project` names a scope. It is not an authorization check.
- `rel.list` queries the whole workspace relation table, not one project, and
  returns at most the 200 newest rows. An empty result does not prove that no
  further match exists. The contract rejects a request with neither `src` nor
  `dst`; the bare CLI `rel list` without filters still lists the whole window.
- `sdk.describe` states what the package contains. It says nothing about a
  workspace's state, backend availability, migrations or permissions.
- These are `experimental`. The write/receipt actions and
  the managed-plugin capability are later slices.

## Changing the contract

Changing a published field's type, removing a field or tightening an input is
a breaking change and needs a new contract major version. Adding an optional
response field or an independent action is compatible. Either way: edit the
manifest, rebuild, add the golden JSON that proves the new shape, and run the
full test chain.
