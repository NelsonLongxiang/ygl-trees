import { PgAsyncDb, type SnapshotQueries } from "../../../core/database/src/asyncdb";
import { DB, SCHEMA_VERSION } from "../../../core/database/src/db";
import type { Env } from "../../../core/database/src/types";
import { checkPgWorkspace, currentPgSchema, PgCapabilityError, requirePgColumns, requirePgSchemaBinding, requirePgSchemaVersion, verifyPgBinding } from "../../../core/database/src/pg-workspace";
import { isSecretKey, redactSecretEvents } from "./config";
import { materializePgMirror } from "./db-cmds";

/** #176 W2-S6: PG is the source. The temporary SQLite projection exists only for the synchronous dashboard readers. */
async function readPg<T>(env: Env, read: (q: SnapshotQueries) => Promise<T>): Promise<T> {
  const url = env.pgUrl!;
  const local = checkPgWorkspace(env.home, url, env.dbFile);
  const pg = new PgAsyncDb(url);
  try {
    return await pg.readSnapshot(async q => {
      const db = { query: q.all };
      const schema = await currentPgSchema(db);
      requirePgSchemaBinding(local, schema);
      await q.get("SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(?) || ', pg_temp', true)", [schema]);
      await q.get("SELECT pg_catalog.set_config('statement_timeout', '10s', true)");
      await requirePgSchemaVersion(db, SCHEMA_VERSION);
      const bound = await verifyPgBinding(db, url);
      if (local?.schema !== undefined && bound.schema !== schema) {
        throw new PgCapabilityError("PG database binding has no matching schema identity. No changes made.");
      }
      return read(q);
    });
  } finally {
    await pg.closeStrict();
  }
}

export async function withPgDashboardSnapshot<T>(env: Env, read: (db: DB) => Promise<T>): Promise<T> {
  const mem = new DB(":memory:", { managed: true });
  try {
    await readPg(env, async q => {
      const tables = mem.all("PRAGMA table_list")
        .filter(r => r.schema === "main" && r.type === "table" && !r.name.startsWith("sqlite_"))
        .map(r => String(r.name)).sort();
      const columns = Object.fromEntries(tables.map(t => [t, mem.all(`PRAGMA table_info(${t})`).map(c => String(c.name))]));
      await requirePgColumns({ query: q.all }, columns);
      mem.exec("PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM schema_migrations");
      await materializePgMirror(q, mem, tables, new Set(), true);
      for (const { key } of mem.all("SELECT key FROM config")) {
        if (isSecretKey(key)) mem.run("DELETE FROM config WHERE key=?", [key]);
      }
      redactSecretEvents(mem);
      mem.exec("COMMIT");
    });
    return await read(mem);
  } finally {
    mem.closeStrict();
  }
}

/** The event tail catches ordinary in-place edits. Counts also cover inserts and deletes without an event. */
export function pgDashboardFingerprint(env: Env, tables: readonly string[]): Promise<string> {
  return readPg(env, async q => {
    const counts = tables.map(t => `(SELECT COUNT(*) FROM ${t}) AS ${t}`);
    return JSON.stringify(await q.get("SELECT " + counts.join(", ") +
      ", (SELECT id FROM events ORDER BY ts DESC, id DESC LIMIT 1) AS event_tail"));
  });
}
