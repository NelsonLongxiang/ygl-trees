/**
 * AsyncDB — the async data-access layer for B1 read-path migration (PG plan).
 *
 * B1 goal: every read path works against an async interface so PG can slot in
 * later without touching call sites again. The SQLite implementation wraps
 * the existing sync `DB` in zero-cost `Promise.resolve()` — no behavioral
 * change, byte-identical output (golden reconciliation).
 *
 * The PG implementation (B2/B3) will implement the same interface with the
 * `pg` client. Write paths stay on the transactional services (conventions §五)
 * and are NOT converted here.
 *
 * @module @ygl/core/database/asyncdb
 */
import type { DB } from "./db";

export interface AsyncDb {
  /** #77③: dialect marker — sync delegation is only valid on "sqlite". */
  readonly dialect: "sqlite" | "pg";
  /** Single-row read; null when no match (same contract as DB.get). */
  get(sql: string, params?: unknown[]): Promise<Record<string, any> | null>;
  /** Multi-row read; empty array when no match (same contract as DB.all). */
  all(sql: string, params?: unknown[]): Promise<Record<string, any>[]>;
}

/** Statements that run inside one PgAsyncDb.readSnapshot transaction (`?` placeholders as elsewhere). */
export interface SnapshotQueries {
  get(sql: string, params?: unknown[]): Promise<Record<string, any> | null>;
  all(sql: string, params?: unknown[]): Promise<Record<string, any>[]>;
}

/** SQLite adapter: wraps the sync DB in Promises (zero overhead — the
 *  underlying call is still synchronous, microtask hop only). */
export class SqliteAsyncDb implements AsyncDb {
  readonly dialect = "sqlite" as const;
  constructor(private readonly db: DB) {}

  async get(sql: string, params: unknown[] = []): Promise<Record<string, any> | null> {
    return this.db.get(sql, params);
  }

  async all(sql: string, params: unknown[] = []): Promise<Record<string, any>[]> {
    return this.db.all(sql, params);
  }
}

/** PG 实现（B6）：`pg` 客户端直连；`?` 占位符在发送前转 `$n`（facade 层统一用 ?）。 */
export class PgAsyncDb implements AsyncDb {
  readonly dialect = "pg" as const;
  private client: any = null;
  private connecting: Promise<void> | null = null;
  private closing = false;
  private closePromise?: Promise<void>;
  private readonly active = new Set<Promise<unknown>>();
  private snapshot: Promise<void> | null = null;

  /** clientFactory 可注入（测试）；默认 require("pg")。 */
  constructor(private readonly url: string, private readonly clientFactory?: (url: string) => any) {}

  private async ready(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      if (this.clientFactory) {
        this.client = this.clientFactory(this.url);
      } else {
        const pgMod = require("pg") as any;
        this.client = new pgMod.Client({ connectionString: this.url });
      }
      await this.client.connect();
    })();
    return this.connecting;
  }

  /** `?` → `$1..$n`（facade 查询不含字符串字面量里的 ?）。 */
  private pgSql(sql: string): string {
    let i = 0;
    return sql.replace(/\?/g, () => "$" + ++i);
  }

  private query(sql: string, params: unknown[]): Promise<any> {
    if (this.closing) return Promise.reject(new Error("PG client is closing or closed"));
    const pending = Promise.resolve().then(async () => {
      await this.ready();
      if (this.snapshot) await this.snapshot; // a snapshot transaction owns the client until it ends
      return this.client.query(this.pgSql(sql), params);
    });
    this.active.add(pending);
    void pending.then(() => { this.active.delete(pending); }, () => { this.active.delete(pending); });
    return pending;
  }

  /**
   * #176 W1-T4a: run read-only statements in one REPEATABLE READ READ ONLY transaction, so every
   * statement sees the same snapshot of the data. Other queries on this client wait until the
   * transaction has committed or rolled back. The transaction is rolled back and the error
   * rethrown when `fn` or any of its statements fails.
   */
  readSnapshot<T>(fn: (q: SnapshotQueries) => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("PG client is closing or closed"));
    const run = async (): Promise<T> => {
      await this.ready();
      await this.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const result = await fn({
          get: async (sql, params = []) => (await this.client.query(this.pgSql(sql), params)).rows[0] ?? null,
          all: async (sql, params = []) => (await this.client.query(this.pgSql(sql), params)).rows,
        });
        await this.client.query("COMMIT");
        return result;
      } catch (e) {
        try { await this.client.query("ROLLBACK"); } catch (rollbackError) { /* the first error is the one to report; a failed rollback leaves the session to close() */ void rollbackError; }
        throw e;
      }
    };
    const previous = this.snapshot ?? Promise.resolve();
    const mine = previous.then(run, run);
    this.snapshot = mine.then(() => undefined, () => undefined);
    this.active.add(mine);
    void mine.then(() => { this.active.delete(mine); }, () => { this.active.delete(mine); });
    return mine;
  }

  async get(sql: string, params: unknown[] = []): Promise<Record<string, any> | null> {
    return (await this.query(sql, params)).rows[0] ?? null;
  }

  async all(sql: string, params: unknown[] = []): Promise<Record<string, any>[]> {
    return (await this.query(sql, params)).rows;
  }

  closeStrict(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const accepted = [...this.active];
    this.closePromise = Promise.resolve().then(async () => {
      await Promise.allSettled(accepted);
      if (this.connecting) { try { await this.connecting; } catch { /* query caller retains connect error */ } }
      if (this.client) await this.client.end();
      this.client = null;
      this.connecting = null;
    });
    void this.closePromise.catch(() => {});
    return this.closePromise;
  }

  close(): Promise<void> { return this.closeStrict(); }
}

const PG_CREDENTIAL_KEYS = new Set(["user", "password", "passfile", "sslpassword", "sslkey", "sslcert"]);

/** Display a PostgreSQL target without user information or credential values.
 *  Query keys are decoded by URLSearchParams before matching. Unparseable targets
 *  produce a placeholder; the original input is never used as diagnostic text. */
export function redactPgUrl(target: string): string {
  let url: URL;
  try {
    url = new URL(String(target || ""));
  } catch {
    return "(invalid PG URL)";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return "(invalid PG URL)";
  url.username = "";
  url.password = "";
  url.hash = "";
  const params = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    params.append(key, PG_CREDENTIAL_KEYS.has(key.toLowerCase()) ? "***" : value);
  }
  url.search = params.toString();
  return url.toString();
}

/** Factory: create the async adapter for the current workspace DB.
 *  B6：YGL_DB_URL 为 postgres:// 时返回 PgAsyncDb（PG 直连面），否则 SQLite。 */
export function getAsyncDb(db: DB | null, url?: string): AsyncDb {
  const target = url ?? process.env.YGL_DB_URL ?? "";
  if (/^postgres(ql)?:\/\//i.test(target)) return new PgAsyncDb(target);
  if (!db) throw new Error("getAsyncDb: sqlite backend requires a DB instance (or pass YGL_DB_URL for PG)");
  return new SqliteAsyncDb(db);
}

/** #77③: sync delegation is only sound on a synchronous backend (SQLite).
 *  A PG-backed facade has no sync face — calling the legacy sync Store against
 *  it would either lie (fail late, deep in a query) or block the event loop
 *  waiting on a socket. Fail closed at the boundary with a named error. */
export function assertSyncDelegationAllowed(adb: AsyncDb, where: string): void {
  if (adb.dialect !== "sqlite") {
    throw new Error(
      `${where}: sync delegation requires the sqlite dialect; this facade is ${adb.dialect}. ` +
      `Call the async method instead — the sync Store path cannot reach a PG backend (B4).`,
    );
  }
}
