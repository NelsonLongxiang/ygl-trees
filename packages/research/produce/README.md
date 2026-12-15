---
description: "Report production: outline, sections, report assembly, and project management CLI handlers"
kind: "package-reference"
---

# @ygl/research-produce

Report production: outline, sections, report assembly, and project management CLI handlers

## Use this package

Import from `@ygl/research-produce` when you need report production: outline, sections, report assembly, and project management cli handlers.

## PG CLI boundary (B8 batch 1)

`project new` writes the project and session selection transactionally to PG. `project list` and `project show` read from PG; no synchronous SQLite store is touched in that branch. `project use` writes only the calling session selection and its event in one transaction, returning `prior`. It rejects `--global` and archived projects, including `--archived`. Archive/restore/delete stay refused at boot. `YGL_PROJECT` and explicit project flags override only the caller's session selection for reads.

`produce outline` reads claims and evidence from the selected project and writes a versioned Markdown artifact on SQLite or PostgreSQL. `produce report` uses a shared report projection and renderer on both databases. See the [compatibility guide](../../../docs/pg-compat.md).

## Further Exploration

- [docs/plan.md](../../../docs/plan.md) — architecture decisions and version history
- [docs/conventions.md](../../../docs/conventions.md) — data model conventions
