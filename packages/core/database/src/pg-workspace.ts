/** PG workspace identity. Credentials never enter binding records or diagnostics. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DataSource } from "typeorm";

export function pgTargetHash(raw: string): string {
  const u = new URL(raw);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("invalid PostgreSQL URL");
  // libpq query parameters can override the authority's actual destination.
  for (const k of u.searchParams.keys()) {
    if (/^(host|hostaddr|port|dbname|database|service|servicefile|options)$/i.test(k)) {
      throw new Error("PG target overrides in URL query parameters are not supported; use the URL authority");
    }
  }
  const identity = [u.hostname.toLowerCase(), u.port || "5432", decodeURIComponent(u.pathname.slice(1))];
  if (!identity[2]) throw new Error("PG URL must name a database");
  return "sha256:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

type PgBinding = { mode: "pg"; url_hash: string; bound_at: string; engine_version: string; schema?: string };
type PgRows = { query(sql: string, params?: any[]): Promise<any[]> };

export async function currentPgSchema(db: PgRows): Promise<string> {
  const [row] = await db.query("SELECT pg_catalog.current_schema() AS schema");
  if (typeof row?.schema !== "string" || !row.schema) throw new PgCapabilityError("PG connection has no current schema");
  return row.schema;
}

export function requirePgSchemaBinding(binding: PgBinding | undefined, schema: string): void {
  if (binding?.schema !== undefined && binding.schema !== schema) {
    throw new PgCapabilityError("PG schema conflicts with workspace binding. Restore the original search_path. No changes made.");
  }
}

export async function checkBoundPgSchema(db: PgRows, home: string, url: string): Promise<void> {
  const binding = checkPgWorkspace(home, url);
  if (binding?.schema !== undefined) requirePgSchemaBinding(binding, await currentPgSchema(db));
}

export function checkPgWorkspace(home: string, url: string, sqliteFile?: string): PgBinding | undefined {
  const path = join(home, "pg-binding.json");
  if (url) pgTargetHash(url); // Reject destination overrides before any connection or binding write.
  let binding: PgBinding | undefined;
  if (existsSync(path)) {
    const b = JSON.parse(readFileSync(path, "utf8"));
    if (!url || b.mode !== "pg" || b.url_hash !== pgTargetHash(url)) {
      throw new Error("workspace PG binding conflicts with YGL_DB_URL; select the bound PG target (no SQLite fallback)");
    }
    binding = b;
  }
  if (url && sqliteFile && existsSync(sqliteFile)) {
    throw new Error("conflicting targets: YGL_DB_URL (PG) vs existing SQLite workspace; use a separate YGL_HOME");
  }
  return binding;
}

/** Explicitly attach to an already migrated PG schema; never synchronize/auto-create tables. */
export async function bindPgWorkspace(ds: DataSource, home: string, url: string, version: string): Promise<void> {
  const hash = pgTargetHash(url);
  let binding: PgBinding = { mode: "pg", url_hash: hash, bound_at: new Date().toISOString(), engine_version: version };
  await ds.transaction(async (mgr) => {
    await checkBoundPgSchema(mgr, home, url);
    const columns = await mgr.query("SELECT is_generated FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='kb_notes' AND column_name='ngram_tsv'");
    if (columns[0]?.is_generated !== "ALWAYS") throw new Error("PG business schema requires generated kb_notes.ngram_tsv (run the explicit migration)");
    await mgr.query("INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING", ["backend_binding", JSON.stringify(binding)]);
    const existing = await verifyPgBinding(mgr, url);
    if (existing.schema !== undefined) binding = existing;
  });
  publishPgBinding(home, url, binding);
}

export async function verifyPgBinding(db: PgRows, url: string, lock = false): Promise<PgBinding> {
  const rows = await db.query(`SELECT value FROM meta WHERE key=$1${lock ? " FOR SHARE" : ""}`, ["backend_binding"]);
  const b = JSON.parse(rows[0]?.value || "null");
  if (b?.mode !== "pg" || b.url_hash !== pgTargetHash(url)) throw new Error("PG binding mismatch");
  if (b.schema !== undefined) requirePgSchemaBinding(b, await currentPgSchema(db));
  return b;
}

/** Only identifier metadata may enter this error; driver SQL and values stay masked. */
export class PgCapabilityError extends Error {}

export async function requirePgColumns(db: { query(sql: string, params?: any[]): Promise<any> }, requirements: Record<string, string[]>): Promise<void> {
  const rows = await db.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=ANY($1)", [Object.keys(requirements)]);
  const found = new Set(rows.map((r: any) => r.table_name + "." + r.column_name));
  const missing = Object.entries(requirements).flatMap(([table, cols]) => cols.filter(c => !found.has(table + "." + c)).map(c => table + "." + c));
  if (missing.length) throw new PgCapabilityError("PG schema missing required columns: " + missing.join(", ") + "; no changes made. Use a compatible explicitly migrated target; do not overwrite an existing database with --fresh.");
}

/**
 * #176 W5b: a PG business command runs only against a PG schema at exactly this engine's SCHEMA_VERSION.
 * Older → the operator runs `db upgrade`; newer → this engine is too old. Never auto-upgrade on a business command.
 */
export async function requirePgSchemaVersion(db: { query(sql: string, params?: any[]): Promise<any> }, expected: number): Promise<void> {
  const ledger = await db.query("SELECT 1 AS hit FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='schema_migrations'");
  if (!ledger.length) throw new PgCapabilityError("PG target has no ygl-trees schema_migrations ledger; no changes made. Create it with db migrate pg from a SQLite workspace.");
  const rows = await db.query("SELECT MAX(version) AS version FROM schema_migrations WHERE backend IN ('pg','postgres')");
  const raw = rows[0]?.version;
  const v = raw === null || raw === undefined ? null : Number(raw);
  if (v === expected) return;
  if (v !== null && v > expected) throw new PgCapabilityError(`PG schema is v${v}, newer than this engine (v${expected}); no changes made. Upgrade ygl-trees.`);
  throw new PgCapabilityError(`PG schema is v${v ?? "unknown"}, this engine expects v${expected}; no changes made. Run: ygl-trees db upgrade (with the same YGL_DB_URL).`);
}

export interface PgBindResult {
  mode: "pg";
  url_hash: string;
  created: boolean;
  local_created: boolean;
  read_only: boolean;
  binding_file: string;
  schema_version: number;
  engine_version: string;
}

/**
 * #176: Explicitly establish or verify PG `meta.backend_binding` (and local `pg-binding.json`)
 * without executing any business table writes. Refuses unmigrated or schema-version-mismatched
 * databases and conflicting target bindings fail-closed, with zero credentials in records or errors.
 */
export async function ensurePgBinding(
  client: { query(sql: string, params?: any[]): Promise<any> },
  home: string,
  url: string,
  version: string,
  expectedSchemaVersion: number,
  opts?: { sqliteFile?: string; readOnly?: boolean },
): Promise<PgBindResult> {
  const hash = pgTargetHash(url);
  checkPgWorkspace(home, url, opts?.sqliteFile);
  const path = join(home, "pg-binding.json");
  let binding: PgBinding = { mode: "pg", url_hash: hash, bound_at: new Date().toISOString(), engine_version: version };
  const rowsOf = async (sql: string, params?: any[]): Promise<any[]> => {
    const r = await client.query(sql, params);
    return Array.isArray(r) ? r : (r?.rows ?? []);
  };
  const db = { query: rowsOf };

  let dbCreated = false;
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    await checkBoundPgSchema(db, home, url);
    await requirePgSchemaVersion(db, expectedSchemaVersion);
    const columns = await rowsOf(
      "SELECT is_generated FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='kb_notes' AND column_name='ngram_tsv'",
    );
    if (columns[0]?.is_generated !== "ALWAYS") {
      throw new PgCapabilityError("PG business schema requires generated kb_notes.ngram_tsv (run the explicit migration); no changes made");
    }
    const metaTbl = await rowsOf(
      "SELECT 1 AS hit FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='meta'",
    );
    if (!metaTbl.length) {
      throw new PgCapabilityError("PG target missing meta table; no changes made. Run db migrate pg from a SQLite workspace.");
    }
    const inserted = await rowsOf(
      "INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING RETURNING key",
      ["backend_binding", JSON.stringify(binding)],
    );
    dbCreated = inserted.length > 0;
    try {
      const existing = await verifyPgBinding(db, url, true);
      if (existing.schema !== undefined) binding = existing;
    } catch {
      throw new PgCapabilityError("PG database backend_binding belongs to a different target; no changes made");
    }
    await client.query("COMMIT");
    inTx = false;
  } catch (e) {
    if (inTx) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    throw e;
  }

  const localCreated = publishPgBinding(home, url, binding, opts?.sqliteFile);
  return {
    mode: "pg",
    url_hash: hash,
    created: dbCreated,
    local_created: localCreated,
    read_only: opts?.readOnly !== false,
    binding_file: path,
    schema_version: expectedSchemaVersion,
    engine_version: version,
  };
}

/** Publish a committed binding atomically. Existing bindings are verified and never overwritten. */
export function publishPgBinding(home: string, url: string, binding: PgBinding, sqliteFile?: string): boolean {
  const path = join(home, "pg-binding.json");
  mkdirSync(home, { recursive: true });
  const temp = path + "." + process.pid + "." + Math.random().toString(36).slice(2);
  writeFileSync(temp, JSON.stringify(binding, null, 2) + String.fromCharCode(10), { flag: "wx" });
  let localCreated = false;
  try {
    linkSync(temp, path);
    localCreated = true;
  } catch (e: any) {
    if (e.code !== "EEXIST") throw e;
  } finally {
    try { unlinkSync(temp); } catch {}
  }
  const local = checkPgWorkspace(home, url, sqliteFile);
  if (local?.schema !== binding.schema) throw new PgCapabilityError("PG schema conflicts with local binding");
  return localCreated;
}

export function pgFailure(): string {
  // Driver messages/SQL/parameters may contain raw URLs or credentials: do not echo them.
  return "PG operation failed (connection/schema/transaction); check the configured target and migrated schema; no SQLite fallback";
}
