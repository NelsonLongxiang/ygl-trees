/**
 * One-way full mirror of the SQLite library into PostgreSQL — L1 of
 * docs/pg-compat.md. SQLite stays the single source of truth; the mirror
 * exists so SQL tools / teams can query the data with PG.
 *
 * Design points:
 *  - mirror DDL is derived from PRAGMA table_info at runtime, so schema
 *    evolution on the SQLite side flows through automatically (PK only —
 *    FK/UNIQUE constraints live in the source of truth, the mirror is
 *    analytics-oriented)
 *  - the 5 searchable base tables get their ngram column recomputed with
 *    the SAME tokenizer as the FTS5 writes, plus a tsvector generated
 *    column + GIN index (PG >= 12) — CJK recall works with the 'simple'
 *    dictionary, no zhparser needed
 *  - full refresh: DELETE child-first, INSERT parent-first, both in FK
 *    declaration order derived from the source schema
 */
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { type DB, SCHEMA_VERSION, SQLITE_ARCHIVE_KEY, SQLITE_ARCHIVE_MESSAGE } from "../../../core/database/src/db";
import { checkPgWorkspace, currentPgSchema, pgTargetHash, PgCapabilityError, publishPgBinding, requirePgSchemaBinding, requirePgSchemaVersion, verifyPgBinding } from "../../../core/database/src/pg-workspace";
import { ngram } from "../../../core/text/src/text";
import { exportableRows } from "./config";

/** Mirror targets, FK-dependency-safe order. Excludes central-PG-authoritative lease/receipt tables. */
export const MIRROR_TABLES = [
  "command_receipts", // #297: historical success receipts only; no PG write capability is enabled.
  "meta", "config", "skills", "skill_refs", "projects", "queries", "sources", "query_sources", "evidence",
  "claims", "claim_evidence", "artifacts", "kb_notes", "kb_links",
  "trees", "nodes", "node_edges", "node_closure", "node_conditions", "node_state", "node_index",
  "relations", "jobs", "runs", "events", "schema_migrations", "patrol_checks", "patrol_findings",
  "verifier_packs", "verifier_instances", "verifier_runs",
];

/** Central-PG-authoritative tables migrated once via `db migrate pg`, never wiped by `db sync pg`. */
const MIGRATE_TABLES = [...MIRROR_TABLES, "verifier_leases", "verifier_op_receipts"];

/** Schema lifecycle includes the identity table, whose rows are never transferred (#289 C1). */
const MIGRATE_SCHEMA_TABLES = [...MIGRATE_TABLES, "workspace_identity"];

const V17_INST_ALTER = `ALTER TABLE verifier_instances ADD COLUMN IF NOT EXISTS incarnation text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS binding_rev integer NOT NULL DEFAULT 1`;
const V17_RUN_ALTER = "ALTER TABLE verifier_runs " + [
  "mode text NOT NULL DEFAULT 'historical'", "lease_generation bigint NOT NULL DEFAULT 0",
  ..."attempt_id op_id spec_id spec_sha256 evidence_ref tuple_sha256".split(" ").map((c) => `${c} text NOT NULL DEFAULT ''`),
  "spec_version integer NOT NULL DEFAULT 0", "publish_state text NOT NULL DEFAULT 'ready'",
].map((c) => `ADD COLUMN IF NOT EXISTS ${c}`).join(",");

/** Refuse `db sync pg` against a central PG workspace (bound or holding verifier registry identity). */
export async function assertSyncTargetIsMirror(client: PgQuery): Promise<void> {
  const hasMeta = await client.query(`SELECT 1 AS hit FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='meta'`);
  if (!hasMeta.rows.length) return;
  const rows = (await client.query(`SELECT key,value FROM meta WHERE key IN ('backend_binding','verifier.registry_id')`)).rows as Array<{ key: string; value: string }>;
  for (const r of rows) {
    if (r.key === "verifier.registry_id" && String(r.value || "").trim()) {
      throw new Error("refusing db sync pg: target PG is a central workspace (meta.verifier.registry_id is set)");
    }
    if (r.key === "backend_binding") {
      let mode: unknown;
      try { mode = JSON.parse(r.value)?.mode; } catch { mode = undefined; }
      if (mode === "pg") throw new Error("refusing db sync pg: target PG is a central workspace (meta.backend_binding.mode=pg)");
    }
  }
}

/** Base tables whose FTS ngram we recompute — input functions MUST mirror
 *  the FTS inserts in store.ts / tree.ts exactly, or recall diverges. */
const NGRAM_INPUT: Record<string, (r: any) => string> = {
  skills: (r) => `${r.name} ${r.description} ${r.tags} ${r.body}`,
  sources: (r) => `${r.title} ${r.abstract} ${r.content} ${r.tags || ""}`,
  evidence: (r) => String(r.quote),
  kb_notes: (r) => `${r.title} ${r.tags || ""} ${r.body}`,
  nodes: (r) => `${r.key} ${r.name} ${r.tags}`,
};

function pgType(sqliteType: string): string {
  const t = String(sqliteType || "").toUpperCase();
  if (t.includes("BIGINT")) return "bigint";
  if (t.includes("INT")) return "integer";
  if (t.includes("REAL") || t.includes("DOUB") || t.includes("FLOA")) return "double precision";
  return "text";
}

export interface SyncResult {
  tables: Array<{ table: string; rows: number }>;
  server_version: string;
  fulltext: "tsvector+GIN" | "ngram-only(pg<12)";
}

/** Copy one table (batched, 500/insert) into an open PG client. */
async function copyTable(client: any, db: DB, t: string, keepSecretConfig = false): Promise<number> {
  // Read SQLite integers as bigint before pg serializes each parameter to decimal text.
  const rows = exportableRows(db, t, keepSecretConfig, { safeIntegers: true });
  if (rows.length) {
    const baseCols = Object.keys(rows[0]);
    const cols = NGRAM_INPUT[t] ? [...baseCols, "ngram"] : baseCols;
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      const params: any[] = [];
      const tuples = part.map((r: any) => {
        const vals = baseCols.map((c) => {
          const v = r[c];
          return v === undefined ? null : v;
        });
        if (NGRAM_INPUT[t]) vals.push(ngram(NGRAM_INPUT[t](r)));
        params.push(...vals);
        return `(${vals.map((_, j) => `$${params.length - vals.length + j + 1}`).join(",")})`;
      });
      await client.query(
        `INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES ${tuples.join(",")}`,
        params
      );
    }
  }
  return rows.length;
}

export async function syncToPg(db: DB, url: string, only?: string[]): Promise<SyncResult> {
  let pg: any;
  try {
    pg = require("pg");
  } catch {
    throw new Error("pg driver not installed — run: pnpm add pg (optional dependency)");
  }
  for (const t of only || []) {
    if (!MIRROR_TABLES.includes(t)) throw new Error(`unknown table: ${t} (see db export table list)`);
  }
  const tables = only?.length ? MIRROR_TABLES.filter((t) => only.includes(t)) : MIRROR_TABLES;

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await assertSyncTargetIsMirror(client);
    const verNum = Number((await client.query("SHOW server_version_num")).rows[0].server_version_num);
    const ver = (await client.query("SELECT version()")).rows[0].version;
    const fulltext: SyncResult["fulltext"] = verNum >= 120000 ? "tsvector+GIN" : "ngram-only(pg<12)";

    // ---- ensure mirror schema (CREATE IF NOT EXISTS; follows source columns)
    for (const t of tables) {
      const cols = db.all(`PRAGMA table_info(${t})`) as any[];
      if (!cols.length) throw new Error(`source table missing: ${t}`);
      const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
      const defs = cols.map((c) => {
        const dflt = c.dflt_value === null || c.dflt_value === undefined ? "" : ` DEFAULT ${c.dflt_value}`;
        const nn = c.notnull || c.pk ? " NOT NULL" : "";
        return `"${c.name}" ${pgType(c.type)}${dflt}${nn}`;
      });
      if (NGRAM_INPUT[t]) defs.push(`"ngram" text NOT NULL DEFAULT ''`);
      const pk = pkCols.length ? `, PRIMARY KEY (${pkCols.map((c) => `"${c}"`).join(",")})` : "";
      await client.query(`CREATE TABLE IF NOT EXISTS "${t}" (${defs.join(", ")}${pk})`);
      if (t === "claims") await client.query("ALTER TABLE claims ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT ''");
      if (t === "verifier_instances") await client.query(V17_INST_ALTER);
      if (t === "verifier_runs") await client.query(V17_RUN_ALTER);
      if (NGRAM_INPUT[t] && verNum >= 120000) {
        // Punctuation normalization BEFORE tsvector: slash/dot/colon-joined
        // latin runs (docker/mongo, bin/bash, hosts) parse as compound
        // tokens (url/host) in PG and would NOT match their parts — SQLite
        // unicode61 splits on any non-alphanumeric. Normalize both sides
        // to space-separated parts (found via real-data trial: docker
        // token 27 vs 24 rows). DROP first so existing mirrors self-heal
        // (full refresh rewrites every row anyway).
        await client.query(`ALTER TABLE "${t}" DROP COLUMN IF EXISTS "ngram_tsv"`);
        await client.query(
          `ALTER TABLE "${t}" ADD COLUMN "ngram_tsv" tsvector
             GENERATED ALWAYS AS (to_tsvector('simple', regexp_replace(coalesce("ngram",''), '[/\\._:,&+()]+', ' ', 'g'))) STORED`
        );
        await client.query(`CREATE INDEX IF NOT EXISTS "${t}_tsv" ON "${t}" USING GIN ("ngram_tsv")`);
      }
    }

    // ---- full refresh: delete child-first, insert parent-first
    for (const t of [...tables].reverse()) await client.query(`DELETE FROM "${t}"`);
    const result: Array<{ table: string; rows: number }> = [];
    for (const t of tables) {
      result.push({ table: t, rows: await copyTable(client, db, t) });
    }
    // PG-A③: record the mirrored schema generation in the dual-end ledger
    const uv = (db.get("PRAGMA user_version") as { user_version?: number })?.user_version ?? 0;
    await client.query(
      `INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,$2,$3)
       ON CONFLICT (backend,version) DO UPDATE SET applied_at=excluded.applied_at, note=excluded.note`,
      [uv, new Date().toISOString(), `mirror sync of sqlite v${uv}`]
    );
    return { tables: result, server_version: ver, fulltext };
  } finally {
    await client.end();
  }
}

// ================================================================ migration (L1.5)
// One-time full-fidelity graduation: unlike sync (refreshable PK-only
// mirror), migrate creates the complete schema — FKs, UNIQUE constraints,
// plain indexes — so the target is a standalone, self-describing PG
// database other tools can own. ygl-trees itself NEVER writes to it again
// (no dual-backend writes by design; see docs/pg-compat.md).

const MIGRATE_DDL = `
CREATE TABLE command_receipts (
  workspace_id text NOT NULL, database_incarnation text NOT NULL, backend text NOT NULL,
  project_id text NOT NULL, namespace text NOT NULL, operation text NOT NULL, request_key text NOT NULL,
  intent_schema_id text NOT NULL, intent_sha256 text NOT NULL, canonical_intent text NOT NULL,
  result_json text NOT NULL, committed_at text NOT NULL, contract_id text NOT NULL, receipt_id text NOT NULL UNIQUE,
  PRIMARY KEY (workspace_id, database_incarnation, backend, project_id, namespace, operation, request_key));
CREATE SEQUENCE IF NOT EXISTS events_seq;
CREATE TABLE meta (key text PRIMARY KEY, value text NOT NULL);
CREATE TABLE config (key text PRIMARY KEY, value text NOT NULL DEFAULT '', note text DEFAULT '', updated text NOT NULL);
CREATE TABLE skills (id text PRIMARY KEY, name text NOT NULL UNIQUE, version text DEFAULT '0.1.0', description text NOT NULL DEFAULT '', body text NOT NULL DEFAULT '', tags text DEFAULT '', origin text DEFAULT '', enabled integer NOT NULL DEFAULT 1, hits integer NOT NULL DEFAULT 0, scope text NOT NULL DEFAULT '', created text NOT NULL, updated text NOT NULL);
CREATE TABLE skill_refs (id text PRIMARY KEY, skill_id text NOT NULL REFERENCES skills(id) ON DELETE CASCADE, path text NOT NULL, content text NOT NULL DEFAULT '', UNIQUE (skill_id, path));
CREATE TABLE projects (id text PRIMARY KEY, name text NOT NULL UNIQUE, question text NOT NULL DEFAULT '', inclusion text DEFAULT '', exclusion text DEFAULT '', status text NOT NULL DEFAULT 'active', created text NOT NULL, updated text NOT NULL);
CREATE TABLE queries (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, text text NOT NULL, engine text DEFAULT '', status text NOT NULL DEFAULT 'pending', note text DEFAULT '', content_hash text NOT NULL DEFAULT '', created text NOT NULL, UNIQUE (project_id, content_hash));
CREATE TABLE sources (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, url text DEFAULT '', title text NOT NULL DEFAULT '', url_hash text NOT NULL, content_hash text NOT NULL DEFAULT '', abstract text DEFAULT '', content text DEFAULT '', engine text DEFAULT '', relevance integer NOT NULL DEFAULT 0, confidence text NOT NULL DEFAULT 'B', tags text DEFAULT '', retrieved_at text NOT NULL, created text NOT NULL DEFAULT '', UNIQUE (project_id, url_hash));
CREATE TABLE query_sources (query_id text NOT NULL REFERENCES queries(id) ON DELETE CASCADE, source_id text NOT NULL REFERENCES sources(id) ON DELETE CASCADE, note text DEFAULT '', created text NOT NULL, PRIMARY KEY (query_id, source_id));
CREATE TABLE evidence (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, source_id text NOT NULL REFERENCES sources(id) ON DELETE CASCADE, quote text NOT NULL, note text DEFAULT '', locator text DEFAULT '', content_hash text NOT NULL DEFAULT '', created text NOT NULL, UNIQUE (source_id, content_hash));
CREATE TABLE claims (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, text text NOT NULL, status text NOT NULL DEFAULT 'unverified', confidence text NOT NULL DEFAULT 'B', content_hash text NOT NULL DEFAULT '', created text NOT NULL, updated text NOT NULL DEFAULT '', channel text NOT NULL DEFAULT '', scope text NOT NULL DEFAULT '', UNIQUE (project_id, content_hash));
CREATE TABLE claim_evidence (claim_id text NOT NULL REFERENCES claims(id) ON DELETE CASCADE, evidence_id text NOT NULL REFERENCES evidence(id) ON DELETE CASCADE, stance text NOT NULL DEFAULT 'supports', PRIMARY KEY (claim_id, evidence_id));
CREATE TABLE artifacts (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind text NOT NULL DEFAULT 'section', title text NOT NULL DEFAULT '', format text NOT NULL DEFAULT 'markdown', content text NOT NULL DEFAULT '', version integer NOT NULL DEFAULT 1, created text NOT NULL, updated text NOT NULL DEFAULT '', meta text NOT NULL DEFAULT '');
CREATE TABLE kb_notes (id text PRIMARY KEY, title text NOT NULL, body text NOT NULL DEFAULT '', source_url text DEFAULT '', origin text DEFAULT '', tags text DEFAULT '', confidence text NOT NULL DEFAULT 'B', reuse integer NOT NULL DEFAULT 0, content_hash text NOT NULL DEFAULT '', scope text NOT NULL DEFAULT '', created text NOT NULL, updated text NOT NULL, UNIQUE (content_hash));
CREATE TABLE kb_links (from_id text NOT NULL REFERENCES kb_notes(id) ON DELETE CASCADE, to_id text NOT NULL REFERENCES kb_notes(id) ON DELETE CASCADE, rel text NOT NULL DEFAULT 'related', PRIMARY KEY (from_id, to_id, rel));
CREATE TABLE trees (id text PRIMARY KEY, project_id text REFERENCES projects(id) ON DELETE CASCADE, name text NOT NULL UNIQUE, note text DEFAULT '', created text NOT NULL);
CREATE TABLE nodes (id text PRIMARY KEY, tree_id text NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  key text NOT NULL, name text NOT NULL, kind text NOT NULL DEFAULT 'tech', tier integer NOT NULL DEFAULT 0, cost double precision NOT NULL DEFAULT 0, cost_unit text DEFAULT '', payload text DEFAULT '', tags text DEFAULT '', created text NOT NULL, UNIQUE (tree_id, key));
CREATE TABLE node_edges (id text PRIMARY KEY, tree_id text NOT NULL REFERENCES trees(id) ON DELETE CASCADE, parent_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, child_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, rel text NOT NULL DEFAULT 'prereq', mode text NOT NULL DEFAULT 'AND', required integer NOT NULL DEFAULT 1, min_level integer NOT NULL DEFAULT 1, weight double precision NOT NULL DEFAULT 1, note text DEFAULT '', created text NOT NULL DEFAULT '', UNIQUE (parent_id, child_id, rel));
CREATE TABLE node_closure (tree_id text NOT NULL, ancestor text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, descendant text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, depth integer NOT NULL, PRIMARY KEY (ancestor, descendant));
CREATE TABLE node_conditions (id text PRIMARY KEY, node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, name text NOT NULL, kind text NOT NULL DEFAULT 'flag', expr text NOT NULL DEFAULT '', op text NOT NULL DEFAULT '>=', value text NOT NULL DEFAULT '', required integer NOT NULL DEFAULT 1, effect text NOT NULL DEFAULT 'gate', weight double precision NOT NULL DEFAULT 1, note text DEFAULT '', created text NOT NULL DEFAULT '');
CREATE TABLE node_state (tree_id text NOT NULL REFERENCES trees(id) ON DELETE CASCADE, context text NOT NULL DEFAULT 'default', node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, status text NOT NULL DEFAULT 'locked', level integer NOT NULL DEFAULT 0, progress double precision NOT NULL DEFAULT 0, updated text NOT NULL, PRIMARY KEY (tree_id, context, node_id));
CREATE TABLE node_index (tree_id text PRIMARY KEY REFERENCES trees(id) ON DELETE CASCADE, topo_order text NOT NULL DEFAULT '', tiers text NOT NULL DEFAULT '', in_degree text NOT NULL DEFAULT '', built_at text NOT NULL, dirty integer NOT NULL DEFAULT 1);
CREATE TABLE relations (id text PRIMARY KEY, src_type text NOT NULL, src_id text NOT NULL, dst_type text NOT NULL, dst_id text NOT NULL, rel text NOT NULL DEFAULT 'related', weight double precision NOT NULL DEFAULT 1, created text NOT NULL DEFAULT '', UNIQUE (src_type, src_id, dst_type, dst_id, rel));
CREATE TABLE jobs (id text PRIMARY KEY, title text NOT NULL, command text NOT NULL, every_minutes integer DEFAULT 0, at text DEFAULT '', enabled integer NOT NULL DEFAULT 1, runs integer NOT NULL DEFAULT 0, last_run text DEFAULT '', status text NOT NULL DEFAULT 'pending', created text NOT NULL, project_id text NOT NULL DEFAULT '', owner text NOT NULL DEFAULT '');
CREATE TABLE runs (id text PRIMARY KEY, job_id text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, started text NOT NULL, finished text DEFAULT '', rc integer, output text DEFAULT '');
CREATE TABLE events (id text PRIMARY KEY, ts text NOT NULL, actor text NOT NULL DEFAULT 'cli', kind text NOT NULL, entity text DEFAULT '', entity_id text DEFAULT '', payload text DEFAULT '', level text NOT NULL DEFAULT 'info', seq bigint DEFAULT nextval('events_seq'));
CREATE TABLE schema_migrations (backend text NOT NULL, version integer NOT NULL, applied_at text NOT NULL, note text NOT NULL DEFAULT '', PRIMARY KEY (backend, version));
CREATE TABLE patrol_checks (id text PRIMARY KEY, name text NOT NULL, description text NOT NULL DEFAULT '', sql text NOT NULL, severity text NOT NULL DEFAULT 'S2', enabled integer NOT NULL DEFAULT 1, created text NOT NULL, updated text NOT NULL, UNIQUE(name));
CREATE TABLE patrol_findings (id text PRIMARY KEY, check_id text NOT NULL REFERENCES patrol_checks(id) ON DELETE CASCADE, row_key text NOT NULL, detail text NOT NULL DEFAULT '', severity text NOT NULL DEFAULT 'S2', status text NOT NULL DEFAULT 'open', first_seen text NOT NULL, last_seen text NOT NULL, resolved text, note text NOT NULL DEFAULT '', UNIQUE(check_id, row_key));
CREATE TABLE verifier_packs (id text PRIMARY KEY, name text NOT NULL, version text NOT NULL, scope text NOT NULL, manifest_sha256 text NOT NULL, engine text NOT NULL, contract_version text NOT NULL, tags_json text NOT NULL DEFAULT '{}', specs_json text NOT NULL DEFAULT '[]', signing_key_id text NOT NULL DEFAULT '', signature text NOT NULL DEFAULT '', signature_status text NOT NULL DEFAULT 'unsigned', state text NOT NULL DEFAULT 'active', note text NOT NULL DEFAULT '', created text NOT NULL, updated text NOT NULL, UNIQUE(name, version));
CREATE TABLE verifier_instances (id text PRIMARY KEY, identity_sha256 text NOT NULL, kind text NOT NULL DEFAULT 'pack', pack text NOT NULL, pack_version text NOT NULL, binding text NOT NULL, owner text NOT NULL, schedule text NOT NULL DEFAULT '', state text NOT NULL DEFAULT 'active', note text NOT NULL DEFAULT '', created text NOT NULL, updated text NOT NULL, incarnation text NOT NULL DEFAULT '', binding_rev integer NOT NULL DEFAULT 1, UNIQUE(identity_sha256));
CREATE TABLE verifier_runs (id text PRIMARY KEY, instance_id text NOT NULL REFERENCES verifier_instances(id) ON DELETE CASCADE, verdict text NOT NULL, judged_at text NOT NULL, target_sha text NOT NULL DEFAULT '', payload_sha256 text NOT NULL DEFAULT '', archive_sha256 text NOT NULL DEFAULT '', executor text NOT NULL DEFAULT '', engine_version text NOT NULL DEFAULT '', created text NOT NULL, mode text NOT NULL DEFAULT 'historical', lease_generation bigint NOT NULL DEFAULT 0, attempt_id text NOT NULL DEFAULT '', op_id text NOT NULL DEFAULT '', spec_id text NOT NULL DEFAULT '', spec_version integer NOT NULL DEFAULT 0, spec_sha256 text NOT NULL DEFAULT '', evidence_ref text NOT NULL DEFAULT '', publish_state text NOT NULL DEFAULT 'ready', tuple_sha256 text NOT NULL DEFAULT '');
CREATE TABLE verifier_leases (instance_id text PRIMARY KEY REFERENCES verifier_instances(id) ON DELETE CASCADE, generation bigint NOT NULL DEFAULT 0, holder text, attempt_id text, expires_at text, claimed_at text, claim_op_id text, terminal_run_id text, updated text NOT NULL);
CREATE TABLE verifier_op_receipts (op_id text PRIMARY KEY, instance_id text NOT NULL REFERENCES verifier_instances(id) ON DELETE CASCADE, kind text NOT NULL, actor text NOT NULL, request_sha256 text NOT NULL, generation bigint NOT NULL DEFAULT 0, outcome text NOT NULL, result_json text NOT NULL, created text NOT NULL);
CREATE TABLE workspace_identity (id text PRIMARY KEY NOT NULL CHECK (id = 'default'), workspace_id text NOT NULL, database_incarnation text NOT NULL, backend text NOT NULL DEFAULT 'sqlite', write_capability text NOT NULL DEFAULT 'disabled', origin text NOT NULL DEFAULT '', registered_at text NOT NULL, updated_at text NOT NULL);
`;

const MIGRATE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_sources_project ON sources(project_id);
CREATE INDEX IF NOT EXISTS idx_evidence_project ON evidence(project_id);
CREATE INDEX IF NOT EXISTS idx_claims_project ON claims(project_id);
CREATE INDEX IF NOT EXISTS idx_claims_project_text ON claims(project_id, text);
CREATE INDEX IF NOT EXISTS idx_artifacts_proj ON artifacts(project_id);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_kind_entity ON events(kind, entity_id, ts);
CREATE INDEX IF NOT EXISTS idx_jobs_enabled ON jobs(enabled);
CREATE INDEX IF NOT EXISTS idx_patrol_status ON patrol_findings(status);
CREATE INDEX IF NOT EXISTS idx_nodes_tree ON nodes(tree_id);
CREATE INDEX IF NOT EXISTS idx_nodes_tier ON nodes(tree_id, tier);
CREATE INDEX IF NOT EXISTS idx_edge_child ON node_edges(child_id);
CREATE INDEX IF NOT EXISTS idx_edge_parent ON node_edges(parent_id);
CREATE INDEX IF NOT EXISTS idx_edge_req ON node_edges(child_id, required);
CREATE INDEX IF NOT EXISTS idx_closure_desc ON node_closure(descendant);
CREATE INDEX IF NOT EXISTS idx_closure_anc ON node_closure(ancestor);
CREATE INDEX IF NOT EXISTS idx_cond_node ON node_conditions(node_id);
CREATE INDEX IF NOT EXISTS idx_cond_req ON node_conditions(node_id, required);
CREATE INDEX IF NOT EXISTS idx_state_ctx ON node_state(tree_id, context);
CREATE INDEX IF NOT EXISTS idx_state_status ON node_state(tree_id, context, status);
CREATE INDEX IF NOT EXISTS idx_verifier_instances_owner ON verifier_instances(owner, state); -- v13
CREATE INDEX IF NOT EXISTS idx_verifier_runs_instance ON verifier_runs(instance_id, judged_at); -- v13
CREATE INDEX IF NOT EXISTS idx_verifier_op_receipts_instance ON verifier_op_receipts(instance_id, created); -- v17
CREATE INDEX IF NOT EXISTS idx_verifier_packs_scope ON verifier_packs(scope, state); -- v19
`;

export interface MigrateResult {
  tables: Array<{ table: string; rows: number }>;
  server_version: string;
  constraints: { fk: number; unique: number };
  fulltext: "tsvector+GIN" | "ngram-only(pg<12)";
}

/** #464 review 7585447496: stats are diagnostic-only. A post-commit stats
 *  failure degrades to this note on constraints.diag — the import already
 *  committed and the CLI must still report success. */
export interface MigrateDiag {
  error: string;
}

/** Post-commit catalog statistics for a finished migration. Computed in a
 *  follow-up query batch: a failure here cannot roll back the committed
 *  import, so callers report the error without claiming data loss (review
 *  7584641713). */
async function constraintCounts(client: PgQuery): Promise<{ fk: number; unique: number }> {
  const fk = (
    await client.query(
      `SELECT count(*)::int n FROM information_schema.table_constraints WHERE constraint_type='FOREIGN KEY'`
    )
  ).rows[0].n;
  const unique = (
    await client.query(
      `SELECT count(*)::int n FROM information_schema.table_constraints WHERE constraint_type='UNIQUE'`
    )
  ).rows[0].n;
  return { fk, unique };
}

async function createPgSchema(client: { query(sql: string): Promise<any> }, generated: boolean): Promise<void> {
  await client.query(MIGRATE_DDL);
  await client.query(MIGRATE_INDEXES);
  for (const t of Object.keys(NGRAM_INPUT)) {
    await client.query(`ALTER TABLE "${t}" ADD COLUMN IF NOT EXISTS ngram text NOT NULL DEFAULT ''`);
    if (generated) {
      await client.query(
        `ALTER TABLE "${t}" ADD COLUMN IF NOT EXISTS ngram_tsv tsvector
           GENERATED ALWAYS AS (to_tsvector('simple', regexp_replace(coalesce(ngram,''), '[/\\._:,&+()]+', ' ', 'g'))) STORED`
      );
      await client.query(`CREATE INDEX IF NOT EXISTS "${t}_tsv" ON "${t}" USING GIN (ngram_tsv)`);
    }
  }
}

const PG_INIT_NOTE = "initialized by ygl-trees db init";

/** Bootstrap an empty PG schema and persist its identity in the same transaction. */
export async function initializePgWorkspace(home: string, url: string, version: string, sqliteFile: string) {
  checkPgWorkspace(home, url, sqliteFile);
  const hash = pgTargetHash(url);
  const now = new Date().toISOString();
  const { Client } = require("pg");
  const client = new Client({ connectionString: url });
  let created = false;
  let localCreated: boolean;
  try {
    await client.connect();
    const verNum = Number((await client.query("SHOW server_version_num")).rows[0].server_version_num);
    if (verNum < 120000) throw new PgCapabilityError("PG db init requires PostgreSQL 12 or later");
    // Serialize initialization across schemas in this database until the local binding is published.
    // Closing the connection releases this session lock even after a transaction failure.
    await client.query("SELECT pg_catalog.pg_advisory_lock(1798101811, 0)");
    const local = checkPgWorkspace(home, url, sqliteFile);
    if (local && local.schema === undefined) {
      throw new PgCapabilityError("PG workspace binding has no schema identity. Use a separate YGL_HOME for db init.");
    }
    const rows = { query: async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows };
    const schema = await currentPgSchema(rows);
    requirePgSchemaBinding(local, schema);
    let binding = { mode: "pg" as const, url_hash: hash, bound_at: now, engine_version: version, schema };
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident($1), true)", [schema]);
      const relations = (await client.query(
        "SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema()",
      )).rows.map((r: { relname: string }) => r.relname);
      if (relations.length) {
        const refusal = new PgCapabilityError("PG db init requires an empty target schema or a workspace already created by db init");
        if (!relations.includes("meta") || !relations.includes("schema_migrations")) throw refusal;
        const previous = await client.query("SELECT 1 FROM schema_migrations WHERE backend='postgres' AND note=$1", [PG_INIT_NOTE]);
        if (!previous.rows.length) throw refusal;
        await requirePgSchemaVersion(rows, SCHEMA_VERSION);
        const existing = await verifyPgBinding(rows, url, true);
        if (existing.schema !== schema) throw new PgCapabilityError("PG database binding has no matching schema identity. No changes made.");
        binding = { ...existing, schema };
      } else {
        if (local) throw new PgCapabilityError("The PG schema in the workspace binding is empty. Restore the bound workspace before retrying.");
        await createPgSchema(client, true);
        await client.query(
          "INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,$2,$3)",
          [SCHEMA_VERSION, now, PG_INIT_NOTE],
        );
        await client.query(
          "INSERT INTO meta(key,value) VALUES('created',$1),('schema_version',$2),('backend_binding',$3),('verifier.registry_id',$4),('verifier.registry_incarnation',$5)",
          [now, String(SCHEMA_VERSION), JSON.stringify(binding), `reg_${randomBytes(12).toString("hex")}`, `rinc_${randomBytes(12).toString("hex")}`],
        );
        await client.query("INSERT INTO events(id,ts,kind,entity,payload) VALUES($1,$2,'db.init','db',$3)",
          [randomBytes(5).toString("hex"), now, JSON.stringify({ dialect: "pg", schema_version: SCHEMA_VERSION })]);
        created = true;
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
    try { localCreated = publishPgBinding(home, url, binding, sqliteFile); }
    catch { throw new PgCapabilityError("PG schema is committed, but the local workspace binding could not be published. Check YGL_HOME and retry db init."); }
  } finally {
    await client.end().catch(() => undefined);
  }
  return { dialect: "pg", created, local_created: localCreated, schema_version: SCHEMA_VERSION, url_hash: hash };
}

/** Freeze the source data during cutover and archive it only after PG commits. */
export async function migrateAndArchiveSqlite(db: DB, url: string, fresh: boolean) {
  const targetStatus = `PG target set, ${url.length} chars`;
  try {
    pgTargetHash(url);
  } catch {
    throw new PgCapabilityError(`Invalid migration target (${targetStatus}). Use YGL_PG_URL to select PostgreSQL.`);
  }
  db.exec("BEGIN IMMEDIATE");
  let pgCommitted = false;
  try {
    if (db.get("SELECT 1 FROM meta WHERE key=?", [SQLITE_ARCHIVE_KEY])) {
      throw new PgCapabilityError(SQLITE_ARCHIVE_MESSAGE);
    }
    // Lock-less clients may already hold a connection. Put the DML guard in
    // the file itself so they see it as soon as the archive commits.
    const quote = (identifier: string) => '"' + identifier.replaceAll('"', '""') + '"';
    const tables = db.all<{ name: string }>("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*'");
    for (const { name } of tables) {
      for (const op of ["INSERT", "UPDATE", "DELETE"]) {
        db.exec(`CREATE TRIGGER ${quote(`ygl_pg_archive_${op}_${name}`)} BEFORE ${op} ON ${quote(name)}
          WHEN EXISTS (SELECT 1 FROM meta WHERE key='${SQLITE_ARCHIVE_KEY}')
          BEGIN SELECT RAISE(ABORT, '${SQLITE_ARCHIVE_MESSAGE}'); END`);
      }
    }
    const result = await migrateToPg(db, url, fresh);
    pgCommitted = true;
    db.run("INSERT INTO meta (key,value) VALUES (?,?)", [SQLITE_ARCHIVE_KEY, new Date().toISOString()]);
    db.exec("COMMIT");
    return { ...result, source_archived: true as const };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* COMMIT may already have ended the transaction */ }
    if (pgCommitted) {
      throw new PgCapabilityError(`PostgreSQL committed (${targetStatus}), but the SQLite archive could not be confirmed. Stop source writes and check both databases before retrying.`);
    }
    if (error instanceof PgCapabilityError) throw error;
    throw new PgCapabilityError(`Migration did not confirm a PostgreSQL commit (${targetStatus}). The SQLite archive was not published. Check the target before retrying.`);
  }
}

/** Remove archive guards and the marker only on an explicitly reopened source. */
export function unarchiveSqlite(db: DB): { archive_removed: boolean } {
  let archiveRemoved = false;
  // The marker is written only after PG has committed; this operation never touches PG.
  db.exec("BEGIN IMMEDIATE");
  try {
    const present = db.get("SELECT 1 FROM meta WHERE key=?", [SQLITE_ARCHIVE_KEY]);
    if (!present) { db.exec("COMMIT"); return { archive_removed: false }; }
    {
      for (const trigger of db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'ygl_pg_archive_*'")) {
        db.exec('DROP TRIGGER IF EXISTS "' + trigger.name.replaceAll('"', '""') + '"');
      }
      db.run("DELETE FROM meta WHERE key=?", [SQLITE_ARCHIVE_KEY]);
      archiveRemoved = true;
    }
    db.exec("COMMIT");
    return { archive_removed: archiveRemoved };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the transaction may already have ended */ }
    throw error;
  }
}

/**
 * One-time migration of the whole library into a standalone PG database.
 * Atomic (single transaction: DDL + data + verification), refuses a non-
 * empty target unless `fresh` replaces the existing tables. CLI callers
 * archive the source separately. Replay/import callers keep using this copy primitive.
 */
export async function migrateToPg(db: DB, url: string, fresh = false): Promise<MigrateResult> {
  let pg: any;
  try {
    pg = require("pg");
  } catch {
    throw new Error("pg driver not installed — run: pnpm add pg (optional dependency)");
  }

  // ⑤ cold-user report: a REAL value in an INTEGER column passes SQLite's
  // weak typing but explodes in PG with no table/column/row context. Pre-flight
  // type check: scan INTEGER columns for non-integer values, name the offender.
  const typeErrors = preflightTypeCheck(db);
  if (typeErrors.length) {
    const lines = typeErrors.slice(0, 5).map((e) => `  ${e.table}.${e.column} rowid=${e.rowid}: value is not a valid INTEGER`);
    throw new PgCapabilityError(
      `pre-flight type check failed (${typeErrors.length} issue(s)) — fix these before migrating:\n${lines.join("\n")}${typeErrors.length > 5 ? `\n  ...and ${typeErrors.length - 5} more` : ""}\n  hint: ygl-trees db sql "UPDATE <table> SET <column>=<int> WHERE rowid=<rowid>"`
    );
  }

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const verNum = Number((await client.query("SHOW server_version_num")).rows[0].server_version_num);
    const ver = (await client.query("SELECT version()")).rows[0].version;
    const fulltext: MigrateResult["fulltext"] = verNum >= 120000 ? "tsvector+GIN" : "ngram-only(pg<12)";

    const rows = { query: async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows };
    const schema = await currentPgSchema(rows);
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident($1), true)", [schema]);
      // Ensure double precision readback has enough digits for an exact binary64 round trip.
      await client.query("SET LOCAL extra_float_digits = 3");
      if (fresh) {
        for (const table of [...MIGRATE_SCHEMA_TABLES].reverse()) {
          await client.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
        }
      } else {
        for (const table of MIGRATE_SCHEMA_TABLES) {
          const found = await client.query(
            `SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=$1`, [table],
          );
          if (!found.rowCount) continue;
          const n = (await client.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n;
          if (n > 0) {
            throw new PgCapabilityError(
              `target already contains data (table ${table}, ${n} rows) — migration is one-time. ` +
                `Use --fresh to replace the tables, or 'db sync pg' for a refreshable mirror.`,
            );
          }
        }
      }
      await createPgSchema(client, verNum >= 120000);
      // drift guard: hand-written DDL must match the live SQLite columns
      for (const t of MIGRATE_SCHEMA_TABLES) {
        const src = (db.all(`PRAGMA table_info(${t})`) as any[]).map((c) => c.name).sort();
        const dst = (
          await client.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1`, [t]
          )
        ).rows.map((r: any) => r.column_name);
        const want = new Set(src);
        if (Object.keys(NGRAM_INPUT).includes(t)) {
          want.add("ngram");
          if (verNum >= 120000) want.add("ngram_tsv");
        }
        const got = new Set(dst);
        const missing = [...want].filter((c) => !got.has(c));
        if (missing.length || got.size !== want.size)
          throw new Error(
            `schema drift on ${t}: migrate DDL out of date (want [${[...want]}]; got [${dst}]) — update MIGRATE_DDL`
          );
      }

      const result: Array<{ table: string; rows: number }> = [];
      for (const t of MIGRATE_TABLES) {
        const rows = await copyTable(client, db, t, true);
        await verifyCopiedRows(client, db, t, exactSourceRows(db, t));
        result.push({ table: t, rows });
      }
      // #205 S2 C9 migration boundary: SQLite history never carries live PG leases,
      // legacy instances get a stable non-empty incarnation, generation high-water marks
      // and op receipts are preserved, and registry authority identity is initialized once.
      await client.query(
        `UPDATE verifier_instances
         SET incarnation = 'inc_' || substr(md5(id || ':' || identity_sha256 || ':' || created), 1, 24)
         WHERE incarnation = ''`
      );
      await client.query(
        `UPDATE verifier_leases
         SET holder = NULL, attempt_id = NULL, expires_at = NULL, claimed_at = NULL, claim_op_id = NULL
         WHERE holder IS NOT NULL OR expires_at IS NOT NULL OR attempt_id IS NOT NULL`
      );
      await client.query(
        `INSERT INTO meta(key, value) VALUES('verifier.registry_id', $1) ON CONFLICT (key) DO NOTHING`,
        [`reg_${randomBytes(12).toString("hex")}`]
      );
      await client.query(
        `INSERT INTO meta(key, value) VALUES('verifier.registry_incarnation', $1) ON CONFLICT (key) DO NOTHING`,
        [`rinc_${randomBytes(12).toString("hex")}`]
      );
      // PG-A③: record the migrated schema generation (replaces the copied
      // 'sqlite' seed row set with the PG-side graduation record)
      const uvM = (db.get("PRAGMA user_version") as { user_version?: number })?.user_version ?? 0;
      await client.query(
        `INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,$2,$3)
         ON CONFLICT (backend,version) DO UPDATE SET applied_at=excluded.applied_at, note=excluded.note`,
        [uvM, new Date().toISOString(), `one-time full-fidelity graduation from sqlite v${uvM}`]
      );
      await client.query("COMMIT");
      // #464 review 7584641713: catalog statistics are diagnostic-only and run
      // AFTER the commit; #464 review 7585447496: a stats failure after COMMIT
      // must NOT turn a committed import into a reported failure — degrade to
      // a diagnostics note and keep the success receipt.
      let constraints: MigrateResult["constraints"];
      try {
        constraints = await constraintCounts(client);
      } catch (e: any) {
        constraints = { fk: -1, unique: -1, diag: "catalog stats unavailable after commit" } as any;
      }
      return { tables: result, server_version: ver, constraints, fulltext };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
  } finally {
    // Cleanup must not hide a committed migration or the primary refusal.
    await client.end().catch(() => undefined);
  }
}

/** SQLite INTEGER values above 2^53 keep their exact text only through CAST, not through a JS number. */
function exactSourceRows(db: DB, table: string): any[] {
  const columns = db.all(`PRAGMA table_info(${table})`) as any[];
  const select = columns.map((c) => /INT/i.test(c.type) ? `CAST("${c.name}" AS TEXT) AS "${c.name}"` : `"${c.name}"`).join(",");
  return db.all(`SELECT ${select} FROM "${table}"`);
}

/** Compare copied rows before publishing the archive. Integer and text columns retain exact
 * textual comparison. REAL columns compare round-tripped binary64 values with zero tolerance
 * (signed zeros are equivalent, as in SQL); different decimal/exponent spellings are equivalent. */
async function verifyCopiedRows(client: any, db: DB, table: string, expectedRows: any[]): Promise<void> {
  const columns = Object.keys(expectedRows[0] ?? {});
  const realColumns = new Set(db.all<{ name: string; type: string }>(`PRAGMA table_info(${table})`)
    .filter(c => pgType(c.type) === "double precision").map(c => c.name));
  const actual = (await client.query(`SELECT ${columns.map((c) => `CAST("${c}" AS TEXT) AS "${c}"`).join(",")} FROM "${table}"`)).rows;
  const normalize = (row: any, source: boolean) => JSON.stringify(columns.map(column => {
    const value = row[column];
    if (value === null || value === undefined) return null;
    if (realColumns.has(column)) {
      const number = Number(value);
      // The SQLite driver returns REAL as a number. Reject unexpected storage types rather
      // than treating malformed text, blanks or NaN as valid numbers.
      if ((source && typeof value !== "number") || Number.isNaN(number)) {
        throw new PgCapabilityError(`Migration row values differ from the SQLite source (table ${table}); PG transaction rolled back, SQLite archive not published`);
      }
      return String(number);
    }
    return Buffer.isBuffer(value) ? value.toString("hex") : String(value);
  }));
  const expected = expectedRows.map(row => normalize(row, true)).sort();
  const found = actual.map((row: any) => normalize(row, false)).sort();
  if (expected.length !== found.length || expected.some((row, index) => row !== found[index])) {
    throw new PgCapabilityError(`Migration row values differ from the SQLite source (table ${table}); PG transaction rolled back, SQLite archive not published`);
  }
}

/** Pre-flight: scan INTEGER columns for non-integer values (SQLite weak
 *  typing allows REAL into INTEGER; PG rejects at migration time with no
 *  context). Returns actionable errors with table.column+rowid. */
function preflightTypeCheck(db: DB): Array<{ table: string; column: string; rowid: number; value: string }> {
  const issues: Array<{ table: string; column: string; rowid: number; value: string }> = [];
  const tables = db.all(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%_fts%' AND name NOT LIKE '%_config%' AND name NOT LIKE '%_content%' AND name NOT LIKE '%_data%' AND name NOT LIKE '%_docsize%' AND name NOT LIKE '%_idx%' AND name != 'meta'"
  ) as any[];
  for (const t of tables) {
    const cols = db.all(`PRAGMA table_info(${t.name})`) as any[];
    for (const c of cols) {
      if (c.type !== "INTEGER" && c.type !== "BIGINT") continue;
      // SQLite typeof() returns 'integer', 'real', 'text', 'blob', 'null'
      const bad = db.all(
        `SELECT rowid, ${c.name} AS v FROM ${t.name} WHERE typeof(${c.name}) NOT IN ('integer','null') LIMIT 5`
      ) as any[];
      for (const row of bad) {
        issues.push({ table: t.name, column: c.name, rowid: row.rowid, value: String(row.v) });
      }
    }
  }
  return issues;
}

// ================================================================ upgrade track (#176 W5b)
// A migrated PG database stays the workspace's write backend, so it must follow schema changes.
// SQLite upgrades itself on open (PRAGMA user_version); PG gets an explicit `db upgrade`:
//  - version steps: one PG_UPGRADES entry per SCHEMA_VERSION above the baseline, applied in order;
//  - index convergence: MIGRATE_INDEXES is all CREATE INDEX IF NOT EXISTS, re-run every time, so an
//    index added to MIGRATE_INDEXES (W5a: idx_events_kind_entity) also reaches already-migrated targets.
// Everything runs in one transaction under an advisory lock and lands in schema_migrations.

/** PG business mode shipped at v12: every migrated PG database starts there. Older ones are re-migrated. */
export const PG_BASELINE_VERSION = 12;

export interface PgUpgradeStep { version: number; note: string; sql: string }

/** Ordered PG steps for SCHEMA_VERSION > PG_BASELINE_VERSION. A SCHEMA_VERSION bump must add its step here (pg-upgrade.spec enforces it). */
export const PG_UPGRADES: PgUpgradeStep[] = [
  // v13 (#206): verifier registry — additive tables; their indexes converge through MIGRATE_INDEXES.
  { version: 13, note: "v13: verifier_instances/verifier_runs (verifier registry, #206)", sql: migrateTableDdl(["verifier_instances", "verifier_runs"]) },
  // v14 (#258): jobs attribution — project_id/owner with the empty-string legacy default.
  { version: 14, note: "v14: jobs.project_id/owner (job attribution, #258)", sql: `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS project_id text NOT NULL DEFAULT ''; ALTER TABLE jobs ADD COLUMN IF NOT EXISTS owner text NOT NULL DEFAULT '';` },
  // v15 (#276): kb_notes/skills market grant scope — same empty-string legacy default.
  { version: 15, note: "v15: kb_notes/skills.scope (market grant scope, #276)", sql: `ALTER TABLE kb_notes ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT ''; ALTER TABLE skills ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT '';` },
  { version: 16, note: "v16: claims.scope (grant key)", sql: `ALTER TABLE claims ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT '';` },
  {
    version: 17,
    note: "v17: verifier_leases/verifier_op_receipts + S2 fencing columns (#205)",
    sql: [
      `${V17_INST_ALTER};`,
      `UPDATE verifier_instances SET incarnation = 'inc_' || substr(md5(id || ':' || identity_sha256 || ':' || created), 1, 24) WHERE incarnation = '';`,
      `${V17_RUN_ALTER};`,
      migrateTableDdl(["verifier_leases", "verifier_op_receipts"]),
    ].join("\n"),
  },
  { version: 18, note: "v18: command_receipts (#297 historical success receipts)", sql: migrateTableDdl(["command_receipts"]) },
  { version: 19, note: "v19: verifier_packs (#205 S4 verifier pack registry)", sql: migrateTableDdl(["verifier_packs"]) },
  // v20 (#289 C1): structure only. PG writes no identity row and enables no write capability.
  { version: 20, note: "v20: workspace_identity (#289 C1 native identity, structure only on PG)", sql: migrateTableDdl(["workspace_identity"]) },
];

/** CREATE TABLE IF NOT EXISTS statements for the named tables, taken from MIGRATE_DDL — the one PG DDL text, so an
 *  upgrade step can never drift from what a fresh migrate creates. Throws when a name is missing. */
export function migrateTableDdl(tables: string[]): string {
  const stmts = MIGRATE_DDL.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean);
  return tables.map((t) => {
    const hit = stmts.find((x) => new RegExp(`^CREATE TABLE ${t} \\(`).test(x));
    if (!hit) throw new Error(`migrateTableDdl: ${t} not found in MIGRATE_DDL`);
    return hit.replace(/^CREATE TABLE /, "CREATE TABLE IF NOT EXISTS ") + ";";
  }).join("\n");
}

/** Index statements & names declared in MIGRATE_INDEXES up through `target` schema version. */
function migrateIndexesForVersion(target?: number): { sql: string; names: string[] } {
  const lines = MIGRATE_INDEXES.split("\n").map((l) => l.trim()).filter(Boolean);
  const kept = target === undefined
    ? lines
    : lines.filter((l) => {
        const vm = /--\s*v(\d+)\b/.exec(l);
        return !vm || Number(vm[1]) <= target;
      });
  const sql = kept.join("\n");
  const names = [...sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/gi)].map((m) => m[1]);
  return { sql, names };
}

/** Index names declared in MIGRATE_INDEXES, in order. */
export function migrateIndexNames(): string[] {
  return migrateIndexesForVersion().names;
}

export interface PgQuery { query(sql: string, params?: any[]): Promise<{ rows: any[] }> }

/** Highest PG ledger version, or null when the target has no ygl-trees schema_migrations table. */
export async function pgSchemaVersion(client: PgQuery): Promise<number | null> {
  const t = await client.query("SELECT 1 AS hit FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='schema_migrations'");
  if (!t.rows.length) return null;
  const r = await client.query("SELECT MAX(version) AS version FROM schema_migrations WHERE backend IN ('pg','postgres')");
  const v = r.rows[0]?.version;
  return v === null || v === undefined ? null : Number(v);
}

export async function missingPgIndexes(client: PgQuery, names: string[] = migrateIndexNames()): Promise<string[]> {
  const r = await client.query("SELECT indexname FROM pg_indexes WHERE schemaname=current_schema()");
  const have = new Set(r.rows.map((x: any) => String(x.indexname)));
  return names.filter((n) => !have.has(n));
}

export class PgUpgradeError extends Error {}

export interface PgUpgradeResult { from: number; to: number; steps: number[]; indexes_created: string[]; duplicate: boolean }

/** Applies the upgrade track inside the caller's connection. Throws PgUpgradeError (identifier-only messages) on refusal. */
export async function upgradePgSchema(client: PgQuery, target: number, steps: PgUpgradeStep[] = PG_UPGRADES): Promise<PgUpgradeResult> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ygl-trees:pg-schema-upgrade'))");
    const from = await pgSchemaVersion(client);
    if (from === null) throw new PgUpgradeError("target has no ygl-trees schema_migrations ledger; create it with db migrate pg from a SQLite workspace");
    if (from > target) throw new PgUpgradeError(`PG schema v${from} is newer than this engine (v${target}); upgrade ygl-trees instead`);
    if (from < PG_BASELINE_VERSION) throw new PgUpgradeError(`PG schema v${from} predates the PG upgrade baseline v${PG_BASELINE_VERSION}; re-migrate into a new database with db migrate pg`);
    const pending = steps.filter((s) => s.version > from && s.version <= target).sort((a, b) => a.version - b.version);
    for (let v = from + 1; v <= target; v++) {
      if (!pending.some((s) => s.version === v)) throw new PgUpgradeError(`no PG upgrade step for v${v}; this engine cannot upgrade PG from v${from} to v${target}`);
    }
    const targetIndexes = migrateIndexesForVersion(target);
    const before = await missingPgIndexes(client, targetIndexes.names);
    for (const s of pending) {
      await client.query(s.sql);
      await client.query(
        `INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('postgres',$1,$2,$3)
         ON CONFLICT (backend,version) DO NOTHING`,
        [s.version, new Date().toISOString(), `pg upgrade: ${s.note}`]
      );
    }
    if (targetIndexes.sql) await client.query(targetIndexes.sql);
    const after = await missingPgIndexes(client, targetIndexes.names);
    if (after.length) throw new PgUpgradeError(`indexes still missing after upgrade: ${after.join(", ")}`);
    await client.query("COMMIT");
    const created = before.filter((n) => !after.includes(n));
    return { from, to: target, steps: pending.map((s) => s.version), indexes_created: created, duplicate: pending.length === 0 && created.length === 0 };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}
