/**
 * Public action contract `ygl-public/1.0` (#289 slice A, #296; ADR D1/D2/D4).
 *
 * One manifest is the source for the request/response JSON Schemas, the
 * `sdk describe` output and the package entry matrix. It is static data:
 * importing it opens no workspace and touches no database.
 *
 * The seven read actions document existing CLI commands. `cli` is the argv a
 * later typed client would spawn; the CLI output itself is unchanged and the
 * CLI never re-reads or validates against these schemas.
 *
 * Request objects are closed (additionalProperties: false). Response objects
 * allow extra members so a later compatible version may add optional fields
 * without breaking older consumers; required fields, types and enums stay.
 */
import { createHash } from "node:crypto";

export const CONTRACT_ID = "ygl-public/1.0";
export const CONTRACT_MAJOR = 1;
export const SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

export type Stability = "experimental" | "not_supported";
export type Entry = "cli" | "client" | "managed-plugin";
export type Backend = "sqlite" | "postgres";

const str = (extra: Record<string, unknown> = {}) => ({ type: "string", ...extra });
const nonEmpty = (extra: Record<string, unknown> = {}) => str({ minLength: 1, ...extra });
const integer = (extra: Record<string, unknown> = {}) => ({ type: "integer", ...extra });
const arr = (items: Record<string, unknown>) => ({ type: "array", items });
const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
const obj = (properties: Record<string, unknown>, required: string[], closed = false) => {
  const out: Record<string, unknown> = { type: "object", properties, required: [...required].sort() };
  if (closed) out.additionalProperties = false;
  return out;
};

const ID = nonEmpty();
const SCOPE_NAME = nonEmpty();
/** First-slice relation endpoints: precise native ids only, never a tree node or a project. */
const NATIVE_REF = str({ pattern: "^(source|evidence|claim|artifact):.+$" });
/**
 * An endpoint as the relation table stores it. The four first-slice types are
 * the only ones a REQUEST may name; a RELATION ROW may carry any type the
 * native writers record (task, node, kb, query, skill …), including skill
 * names containing spaces. The CLI joins stored fields with a colon; it
 * does not validate their spelling when listing relations. A
 * filter on one endpoint returns whatever the other endpoint is (review of
 * #535, blocking finding 2).
 */
const RELATION_ENDPOINT = str({ pattern: ":" });
const TASK_STATUS = { enum: ["todo", "doing", "done", "cancelled"] };

/** Row shapes, frozen from the CLI handlers at master a36a2d26 and their golden JSON. */
const DEFS = {
  Project: obj({
    id: ID, name: SCOPE_NAME, question: str(), inclusion: str(), exclusion: str(),
    status: str({ enum: ["active", "archived"] }), created: str(), updated: str(),
  }, ["id", "name", "question", "inclusion", "exclusion", "status", "created", "updated"]),
  ProjectQuery: obj({ id: ID, text: str(), engine: str(), status: str(), created: str(), sources: integer({ minimum: 0 }) },
    ["id", "text", "engine", "status", "created", "sources"]),
  ProjectClaim: obj({ id: ID, text: str(), status: str(), confidence: str(), sup: integer({ minimum: 0 }), ref: integer({ minimum: 0 }) },
    ["id", "text", "status", "confidence", "sup", "ref"]),
  Source: obj({
    id: ID, project_id: ID, url: str(), title: str(), url_hash: str(), content_hash: str(), abstract: str(), content: str(),
    engine: str(), relevance: integer(), confidence: str(), tags: str(), created: str(), retrieved_at: str(),
  }, ["id", "project_id", "url", "title", "url_hash", "content_hash", "abstract", "content", "engine", "relevance", "confidence", "tags", "created", "retrieved_at"]),
  EvidenceSource: obj({ id: ID, title: str(), url: str(), relevance: integer(), confidence: str() }, ["id", "title", "url", "relevance", "confidence"]),
  EvidenceClaim: obj({ claim_id: ID, stance: str(), status: str(), text: str() }, ["claim_id", "stance", "status", "text"]),
  ClaimEvidence: obj({
    evidence_id: ID, stance: str(), quote: str(), locator: str(), note: str(),
    source: obj({ id: str(), title: str(), url: str() }, ["id", "title", "url"]),
    created: str(),
  }, ["evidence_id", "stance", "quote", "locator", "note", "source", "created"]),
  Artifact: obj({
    id: ID, project_id: ID, kind: str(), title: str(), format: str(), content: str(),
    version: integer({ minimum: 1 }), created: str(), updated: str(), meta: str(),
  }, ["id", "project_id", "kind", "title", "format", "content", "version", "created", "updated", "meta"]),
  Task: obj({
    id: ID, title: str(), status: TASK_STATUS, owner: str(), status_at: str(),
    status_at_source: { enum: ["status_at", "created"] }, done_at: str(), cancel_reason: str(), created: str(),
  }, ["id", "title", "status", "owner", "status_at", "status_at_source", "done_at", "cancel_reason", "created"]),
  Relation: obj({
    src: RELATION_ENDPOINT, dst: RELATION_ENDPOINT, rel: str(), src_display: str(), dst_display: str(),
  }, ["src", "dst", "rel", "src_display", "dst_display"]),
};

export interface ReadAction {
  readonly id: string;
  readonly version: string;
  readonly summary: string;
  /** The CLI argv a client spawns, from the group on. */
  readonly cli: readonly string[];
  readonly request: Record<string, unknown>;
  readonly response: Record<string, unknown>;
  readonly scope: string;
  readonly backends: readonly Backend[];
  /** rc → meaning of the mapped CLI command. */
  readonly exitCodes: Record<string, string>;
  readonly notes: readonly string[];
}

const projectRequest = obj({ project: SCOPE_NAME }, ["project"], true);
const idRequest = (name: string) => obj({ project: SCOPE_NAME, [name]: ID }, ["project", name], true);

export const READ_ACTIONS: readonly ReadAction[] = [
  {
    id: "project.show", version: "1.0", summary: "One project with its queries and claim counts.",
    cli: ["project", "show"], request: projectRequest,
    response: obj({
      project: ref("Project"), queries: arr(ref("ProjectQuery")), claims: arr(ref("ProjectClaim")),
      selection_source: { enum: ["flag"] },
    }, ["project", "queries", "claims", "selection_source"]),
    scope: "The request always names the project, so the CLI receives an explicit flag and selection_source is always \"flag\"; the caller's session/global selection is neither read nor changed.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "found", "1": "project not found", "2": "usage error" },
    notes: ["queries[].sources counts query-source attachments; claims[].sup and claims[].ref count supporting and refuting evidence links."],
  },
  {
    id: "research.source.show", version: "1.0", summary: "One source row owned by the project.",
    cli: ["research", "source", "show"], request: idRequest("source_id"),
    response: ref("Source"),
    scope: "The source must belong to the requested project. A source owned by another project is reported as not found in this project (rc 1) and is never returned.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "found", "1": "source not found in this project", "2": "usage error" },
    notes: ["content holds fetched page text and is empty unless `research source fetch` stored it."],
  },
  {
    id: "research.evidence.show", version: "1.0", summary: "One evidence quote with its source summary and linked claims.",
    cli: ["research", "evidence", "show"], request: idRequest("evidence_id"),
    response: obj({
      id: ID, project: SCOPE_NAME, quote: str(), note: str(), locator: str(), created: str(),
      source: ref("EvidenceSource"), claims: arr(ref("EvidenceClaim")),
    }, ["id", "project", "quote", "note", "locator", "created", "source", "claims"]),
    scope: "The evidence must belong to the requested project; a cross-project id is an rc 1 not-found.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "found", "1": "evidence not found in this project", "2": "usage error" },
    notes: ["claims[] lists every claim linked to this evidence with its stance and status."],
  },
  {
    id: "research.claim.show", version: "1.0", summary: "One claim with its evidence links and optional successor.",
    cli: ["research", "claim", "show"], request: idRequest("claim_id"),
    response: obj({
      id: ID, project: SCOPE_NAME, text: str(), status: str(), confidence: str(), channel: str(), scope: str(),
      created: str(), updated: str(), superseded_by: ID, evidence: arr(ref("ClaimEvidence")),
    }, ["id", "project", "text", "status", "confidence", "channel", "scope", "created", "updated", "evidence"]),
    scope: "The claim must belong to the requested project; a cross-project id is an rc 1 not-found.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "found", "1": "claim not found in this project", "2": "usage error" },
    notes: ["superseded_by is present only when a same-project `superseded-by` relation points at another claim."],
  },
  {
    id: "produce.show", version: "1.0", summary: "One artifact with its native version and content.",
    cli: ["produce", "show"], request: idRequest("artifact_id"),
    response: ref("Artifact"),
    scope: "The artifact must belong to the requested project; a cross-project id is an rc 1 not-found.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "found", "1": "artifact not found in this project", "2": "usage error (missing artifact id)" },
    notes: ["meta is the stored JSON text, not a parsed object; updated is an empty string until the artifact gains a later version."],
  },
  {
    id: "task.list", version: "1.0", summary: "Task artifacts of one project as status projections.",
    cli: ["task", "list"],
    request: obj({ project: SCOPE_NAME, status: TASK_STATUS, owner: str() }, ["project"], true),
    response: arr(ref("Task")),
    scope: "Tasks are artifacts rows of kind task. owner and status are plain filters over the stored projection, not an authorization check.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "listed, possibly empty", "1": "project not found", "2": "usage error (unknown status)" },
    notes: ["status_at_source tells whether status_at came from the stored status stamp or fell back to created."],
  },
  {
    id: "rel.list", version: "1.0", summary: "Relations as typed native references, newest first.",
    cli: ["rel", "list"],
    request: {
      ...obj({ src: NATIVE_REF, dst: NATIVE_REF, rel: str() }, [], true),
      anyOf: [
        { required: ["src"] },
        { required: ["dst"] },
      ],
    },
    response: arr(ref("Relation")),
    scope: "At least one of src and dst must be present; rel alone is not a request. As a filter, src and dst accept only source, evidence, claim and artifact native references. Returned rows are existing relations, so their other endpoint may be of any type the workspace records (task, node, kb, query, skill …); the response does not narrow or rewrite them. The query covers the whole workspace relation table, not one project; this action has no project argument and grants none.",
    backends: ["sqlite", "postgres"],
    exitCodes: { "0": "listed, possibly empty", "1": "a referenced native object was not found", "2": "usage error (malformed or unsupported reference type)" },
    notes: [
      "At most the 200 newest relations are returned. An empty list never proves that no further matching relation exists.",
      "An empty object and a request carrying only rel are rejected by this contract (schema), while the bare CLI `rel list` without filters keeps listing the whole window.",
    ],
  },
];

/**
 * Entries a caller can reach in this package. `client` is the typed read
 * client of `ygl-trees/sdk` (slice B, ADR D3/D4); it exists only together with
 * its tests, and is never advertised ahead of them (review of #535).
 */
export const READ_ENTRIES: readonly Entry[] = ["cli", "client"];

/** Actions whose public slot is reserved but not wired in this release. */
export const RESERVED_ACTIONS: readonly { readonly id: string; readonly version: string; readonly summary: string; readonly stability: "not_supported"; readonly entries: readonly Entry[]; readonly backends: readonly Backend[]; readonly reason: string }[] = [
  { id: "request.receipt.show", version: "1.0", summary: "Look up a native request receipt (#297).", stability: "not_supported", entries: ["cli", "client", "managed-plugin"], backends: ["sqlite"], reason: "No public CLI, SDK or managed-plugin wiring exists yet (#289 slices C and D)." },
  { id: "artifact.publish", version: "1.0", summary: "Publish one structured artifact with its relation in one transaction (#297).", stability: "not_supported", entries: ["client", "managed-plugin"], backends: ["sqlite"], reason: "No public capability is wired yet (#289 slices C and D)." },
];

export type SchemaDocument = Record<string, unknown> & { $id: string; $schema: string };

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Inline the `$defs` a document references so every schema file stands alone. */
function selfContained(id: string, root: Record<string, unknown>): SchemaDocument {
  const used = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const rec = node as Record<string, unknown>;
    if (typeof rec.$ref === "string") used.add(rec.$ref.replace("#/$defs/", ""));
    Object.values(rec).forEach(visit);
  };
  visit(root);
  const document: Record<string, unknown> = { $schema: SCHEMA_DIALECT, $id: id, ...root };
  if (used.size) document.$defs = Object.fromEntries(Object.keys(DEFS).filter((k) => used.has(k)).map((k) => [k, clone(DEFS[k as keyof typeof DEFS])]));
  return document as SchemaDocument;
}

export interface ContractSchema { readonly action: string; readonly kind: "request" | "response"; readonly id: string; readonly document: SchemaDocument; readonly sha256: string }

export const SCHEMAS: readonly ContractSchema[] = READ_ACTIONS.flatMap((a) =>
  (["request", "response"] as const).map((kind) => {
    const id = `https://ygl.dev/schemas/ygl-public/1.0/${a.id}.${kind}.schema.json`;
    const document = selfContained(id, clone(kind === "request" ? a.request : a.response) as Record<string, unknown>);
    return { action: a.id, kind, id, document, sha256: createHash("sha256").update(JSON.stringify(document)).digest("hex") };
  })
);

export function schemaFor(action: string, kind: "request" | "response"): SchemaDocument {
  const hit = SCHEMAS.find((s) => s.action === action && s.kind === kind);
  if (!hit) throw new Error(`ygl-public/1.0 has no ${kind} schema for ${action}`);
  return clone(hit.document);
}

// Descriptors are shared with the client. Keep the command and schema data immutable.
function freezeData(value: unknown): void {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
}
for (const value of [READ_ACTIONS, SCHEMAS, READ_ENTRIES, RESERVED_ACTIONS]) freezeData(value);

/** Static capability description. It states what this package contains, not what any workspace allows. */
export function describeContract(packageVersion: string): Record<string, unknown> {
  const schemaId = (action: string, kind: "request" | "response") => SCHEMAS.find((s) => s.action === action && s.kind === kind)!.id;
  return {
    contract_id: CONTRACT_ID,
    contract_version: "1.0",
    package_version: packageVersion,
    schema_dialect: SCHEMA_DIALECT,
    schemas: SCHEMAS.map((s) => ({ id: s.id, action: s.action, kind: s.kind, sha256: s.sha256 })),
    actions: [
      ...READ_ACTIONS.map((a) => ({
        id: a.id, version: a.version, summary: a.summary, stability: "experimental",
        entries: READ_ENTRIES, backends: a.backends, cli: a.cli, exit_codes: a.exitCodes, scope: a.scope, notes: a.notes,
        schemas: { request: schemaId(a.id, "request"), response: schemaId(a.id, "response") },
      })),
      ...RESERVED_ACTIONS,
      { id: "sdk.describe", version: "1.0", summary: "This static contract description.", stability: "experimental", entries: READ_ENTRIES, backends: ["sqlite", "postgres"], cli: ["sdk", "describe"] },
    ],
    capability: "Static description of this package. It does not report workspace state, backend availability, schema migrations or authorization; the service checks those at call time.",
    error_categories: ["usage", "not_found", "unsupported", "version_conflict", "intent_conflict", "runtime_error", "protocol_invalid"],
  };
}

export const READ_ACTION_IDS: readonly string[] = READ_ACTIONS.map((a) => a.id);
