# ygl-public/1.0 golden responses

Real `--json` output of the seven first-slice read commands, captured from the
shipped bundle built at master `a36a2d26573cff659749446ef36e46b98cb970d3`
(package 0.132.0), on Linux / Node 24.24.0, against an isolated throwaway
workspace. The two `rel.list.mixed*` files were recaptured for the #535 review
using the revised slice A bundle (same package version), Windows / Node 24.12.0,
with a separate throwaway SQLite workspace. Nothing here is hand-written:
each file is what the CLI printed.

`../sdk-public-contract.spec.ts` validates every file against the response
schema of its action. Add a variant when a shape is not yet covered (a new
optional member, a different default); never edit a file to make a schema pass.

| file | shape it pins |
|---|---|
| `project.show.json` | project + one query with `sources` + three claim rows |
| `research.source.show.json` | full source row with tags and abstract |
| `research.source.show.orphan.json` | source with empty defaults and no `tags` |
| `research.evidence.show.json` | evidence with source summary and one linked claim |
| `research.claim.show.json` | claim with channel/scope and one evidence link; no `superseded_by` |
| `research.claim.show.superseded.json` | claim carrying the optional `superseded_by` |
| `produce.show.json` | task artifact: `meta` as JSON text, `updated` empty |
| `task.list.json` | one task with owner and `status_at_source: status_at` |
| `task.list.empty.json` | `[]` for a status with no rows |
| `task.list.owner-empty.json` | `[]` for an owner with no rows |
| `rel.list.json` | two relations from one `claim:` source, newest first |
| `rel.list.empty.json` | `[]` when the source has no relation |
| `rel.list.all.json` | unfiltered workspace scope |
| `rel.list.mixed.json` | a `claim:` filter whose rows carry `task:` and `node:` endpoints (the other endpoint is not narrowed) |
| `rel.list.mixed-dst.json` | a `--dst claim:…` filter returning a `skill:my skill` source, including the space in the name |

Id values are stable per capture; schemas do not constrain them beyond
non-empty strings.
