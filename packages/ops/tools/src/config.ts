/**
 * Config layer (schema v6): user-tunable settings, distinct from `meta`
 * (runtime state the tool writes itself). The REGISTRY is the single
 * source of truth for known keys — defaults, types, notes; reads fall
 * back to defaults, so an empty config table is a valid state.
 *
 * Resolution order at call sites: environment override (if any) >
 * config table value > registry default.
 */
import type { DB } from "../../../core/database/src/db";
import { CONFIG_REGISTRY, specOf, isSecretKey } from "../../../core/database/src/config";
import type { ConfigSpec } from "../../../core/database/src/config";
import { verifyPgBinding } from "../../../core/database/src/pg-workspace";

// Compatibility for existing ops imports; domain readers use core/database directly.
export { CONFIG_REGISTRY, specOf, isSecretKey, configGet, configGetNumber, configGetBool } from "../../../core/database/src/config";
export type { ConfigSpec } from "../../../core/database/src/config";
import { nowIso } from "../../../core/text/src/text";

export const REDACTED = "[redacted]";

// Only the last 4 chars of a long secret survive.
export function maskSecret(v: string): string {
  if (!v) return "";
  return v.length > 12 ? `••••${v.slice(-4)}` : "••••";
}

export function displayValue(key: string, v: string): string {
  return isSecretKey(key) ? maskSecret(v) : v;
}

const SECRET_KEYS = CONFIG_REGISTRY.filter((c) => c.secret).map((c) => c.key);
const SECRET_WHERE = `kind='config.set' AND payload != ? AND entity_id IN (${SECRET_KEYS.map(() => "?").join(",")})`;

export function countSecretEvents(db: DB): number {
  return Number(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE ${SECRET_WHERE}`, [REDACTED, ...SECRET_KEYS])?.n ?? 0);
}

// Keep the audit row (who/when/which key), drop the value.
export function redactSecretEvents(db: DB): number {
  const n = countSecretEvents(db);
  if (n) db.run(`UPDATE events SET payload=? WHERE ${SECRET_WHERE}`, [REDACTED, REDACTED, ...SECRET_KEYS]);
  return n;
}

// Rows leaving the workspace: secret config dropped (migrate keeps it), events redacted.
export function exportableRows(db: DB, table: string, keepSecretConfig = false, options?: { safeIntegers?: boolean }): any[] {
  const rows = db.all(`SELECT * FROM ${table}`, [], options);
  if (table === "config" && !keepSecretConfig) return rows.filter((r) => !isSecretKey(String(r.key)));
  if (table === "events") {
    return rows.map((r) => (r.kind === "config.set" && isSecretKey(String(r.entity_id)) && r.payload !== REDACTED
      ? { ...r, payload: REDACTED } : r));
  }
  return rows;
}

const SQL_VAL = "SELECT value FROM config WHERE key=?";
const SQL_DEL = "DELETE FROM config WHERE key=?";
const SQL_UPSERT = "INSERT INTO config(key,value,note,updated) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated";
const SQL_EVENT = "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload) VALUES(?,?,?,?,?,?,?)";
const toPg = (s: string) => { let i = 0; return s.replace(/\?/g, () => "$" + ++i); };
const mapConfig = (rawOf: (k: string) => string) =>
  CONFIG_REGISTRY.map((c) => {
    const raw = rawOf(c.key);
    return { ...c, value: displayValue(c.key, raw === "" ? c.def : raw), is_default: raw === "" };
  });
const requireSpec = (key: string, hint = true): ConfigSpec => {
  const s = specOf(key);
  if (!s) throw new Error(`unknown config key: ${key}${hint ? " (config list 查看全部)" : ""}`);
  return s;
};
const eventRow = (key: string, v: string, secret: boolean | undefined, ts: string) =>
  [`${key}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, ts, "cli", "config.set", "config", key, secret ? REDACTED : v];

function validateConfigWrite(key: string, value: string): { spec: ConfigSpec; v: string } {
  const spec = requireSpec(key);
  const v = String(value);
  if (spec.type === "number" && !/^-?\d+(\.\d+)?$/.test(v)) throw new Error(`${key} 需要数值，收到: ${v}`);
  if (spec.type === "boolean" && !/^(true|false|1|0|yes|no)$/i.test(v)) throw new Error(`${key} 需要布尔（true/false），收到: ${v}`);
  if (key === "default_confidence" && !/^[ABC]$/.test(v)) throw new Error(`default_confidence 取值 A|B|C，收到: ${v}`);
  if ((key === "eval.pass_threshold" || key === "eval.fail_threshold") && (Number(v) < 0 || Number(v) > 1)) {
    throw new Error(`${key} 取值范围 [0,1]，收到: ${v}`);
  }
  return { spec, v };
}

/** All keys resolved (list rendering / audit). */
export function configAll(db: DB): Array<ConfigSpec & { value: string; is_default: boolean }> {
  return mapConfig((k) => db.get<{ value: string }>(SQL_VAL, [k])?.value ?? "");
}

/** Validate + persist. Type-checked against the registry; unknown keys and
 *  bad values throw (caller maps to rc=2). */
export function configSet(db: DB, key: string, value: string): { key: string; value: string } {
  const { spec, v } = validateConfigWrite(key, value);
  const ts = nowIso();
  db.run(SQL_UPSERT, [key, v, spec.note, ts]);
  db.run(SQL_EVENT, eventRow(key, v, spec.secret, ts));
  if (spec.secret) redactSecretEvents(db);
  return { key, value: displayValue(key, v) };
}

/** Drop the override — back to the registry default. */
export function configReset(db: DB, key: string): { key: string; value: string } {
  const spec = requireSpec(key, false);
  db.run(SQL_DEL, [key]);
  if (spec.secret) redactSecretEvents(db);
  return { key, value: spec.def };
}

export type PgQueryable = { query(sql: string, params?: any[]): Promise<any[]> };
export type PgDataSourceLike = PgQueryable & { transaction<T>(fn: (mgr: any) => Promise<T>): Promise<T> };

async function pgTx(ds: PgDataSourceLike, secret: boolean | undefined, body: (mgr: any) => Promise<unknown>): Promise<void> {
  await ds.transaction(async (mgr) => {
    if (!(process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "").trim()) throw new Error("PG session required");
    const url = (mgr.connection?.options as any)?.url as string | undefined;
    if (!url) throw new Error("PG URL missing");
    await verifyPgBinding(mgr, url, true);
    await body(mgr);
    if (secret && SECRET_KEYS.length) {
      await mgr.query("UPDATE events SET payload=$1 WHERE kind='config.set' AND payload != $2 AND entity_id = ANY($3)", [REDACTED, REDACTED, SECRET_KEYS]);
    }
  });
}

/** #176 W1-C1: PostgreSQL read/write seam & usage preflight for `config`. */
export const configPg = {
  preflight(action: string, rest: string[]): string | null {
    try {
      if (!action || action === "list") return null;
      if (action === "get" || action === "reset") return rest[0] ? (requireSpec(rest[0], action === "get"), null) : `usage: config ${action} <key>`;
      if (action === "set") {
        if (!rest[0] || rest[1] === undefined) return "usage: config set <key> <value>   (config list 查看全部键)";
        validateConfigWrite(rest[0], rest.slice(1).join(" "));
        return null;
      }
      return `unknown config action: ${action} (list | get | set | reset)`;
    } catch (e: any) { return e?.message || String(e); }
  },
  async all(db: PgQueryable): Promise<Array<ConfigSpec & { value: string; is_default: boolean }>> {
    const byKey = new Map((await db.query("SELECT key, value FROM config")).map((r: any) => [String(r.key), String(r.value ?? "")]));
    return mapConfig((k) => byKey.get(k) ?? "");
  },
  async get(db: PgQueryable, key: string): Promise<string> {
    const spec = requireSpec(key);
    const raw = String((await db.query(toPg(SQL_VAL), [key]))[0]?.value ?? "");
    return raw === "" ? spec.def : raw;
  },
  async set(ds: PgDataSourceLike, key: string, value: string): Promise<{ key: string; value: string }> {
    const { spec, v } = validateConfigWrite(key, value);
    await pgTx(ds, spec.secret, async (mgr) => {
      const ts = nowIso();
      await mgr.query(toPg(SQL_UPSERT), [key, v, spec.note, ts]);
      await mgr.query(toPg(SQL_EVENT), eventRow(key, v, spec.secret, ts));
    });
    return { key, value: displayValue(key, v) };
  },
  async reset(ds: PgDataSourceLike, key: string): Promise<{ key: string; value: string }> {
    const spec = requireSpec(key, false);
    await pgTx(ds, spec.secret, (mgr) => mgr.query(toPg(SQL_DEL), [key]));
    return { key, value: spec.def };
  },
};
