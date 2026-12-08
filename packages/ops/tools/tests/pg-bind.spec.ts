/**
 * #176: Read-only PG binding entry (`ensurePgBinding` + `ygl-trees db bind-pg [--read-only]`).
 * Covers:
 *  - fresh binding creation (meta.backend_binding + local pg-binding.json), zero business writes
 *  - idempotent re-run when DB binding & local binding already exist (created=false, local_created=false)
 *  - existing matching DB binding + absent local pg-binding.json (created=false, local_created=true)
 *  - mismatching DB binding or corrupt DB binding refused fail-closed (PgCapabilityError, ROLLBACK, no local file)
 *  - schema version mismatch (older/newer/missing ledger) and missing generated kb_notes.ngram_tsv refused fail-closed
 *  - conflicting local pg-binding.json or existing SQLite workspace refused before opening DB transaction
 *  - credentials never enter pg-binding.json, return payload, or error messages
 *  - CLI bundle preflight checks (rc=2 on SQLite mode, positional args, unknown flags, --read-only=val, SQLite conflict)
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SCHEMA_VERSION } from "../../../core/database/src/db";
import {
  ensurePgBinding,
  PgCapabilityError,
  pgTargetHash,
} from "../../../core/database/src/pg-workspace";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");

interface MockPgState {
  hasLedger: boolean;
  schemaVersion: number | null;
  ngramGenerated: string | null;
  hasMetaTable: boolean;
  backendBinding: string | null;
  queries: string[];
  commits: number;
  rollbacks: number;
}

function makeMockPg(overrides: Partial<MockPgState> = {}) {
  const state: MockPgState = {
    hasLedger: true,
    schemaVersion: SCHEMA_VERSION,
    ngramGenerated: "ALWAYS",
    hasMetaTable: true,
    backendBinding: null,
    queries: [],
    commits: 0,
    rollbacks: 0,
    ...overrides,
  };
  let txBinding: string | null = state.backendBinding;
  let inTx = false;

  const client = {
    async query(sql: string, params?: any[]) {
      state.queries.push(sql);
      if (sql === "BEGIN") {
        inTx = true;
        txBinding = state.backendBinding;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "COMMIT") {
        if (inTx) state.backendBinding = txBinding;
        inTx = false;
        state.commits += 1;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "ROLLBACK") {
        inTx = false;
        txBinding = state.backendBinding;
        state.rollbacks += 1;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("table_name='schema_migrations'")) {
        return { rows: state.hasLedger ? [{ hit: 1 }] : [] };
      }
      if (sql.includes("MAX(version)")) {
        return { rows: [{ version: state.schemaVersion }] };
      }
      if (sql.includes("table_name='kb_notes'") && sql.includes("column_name='ngram_tsv'")) {
        return { rows: state.ngramGenerated ? [{ is_generated: state.ngramGenerated }] : [] };
      }
      if (sql.includes("table_name='meta'")) {
        return { rows: state.hasMetaTable ? [{ hit: 1 }] : [] };
      }
      if (sql.startsWith("INSERT INTO meta(key,value)")) {
        const current = inTx ? txBinding : state.backendBinding;
        if (current === null) {
          if (inTx) txBinding = String(params?.[1] ?? "");
          else state.backendBinding = String(params?.[1] ?? "");
          return { rows: [{ key: "backend_binding" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("SELECT value FROM meta WHERE key=$1")) {
        const current = inTx ? txBinding : state.backendBinding;
        return { rows: current === null ? [] : [{ value: current }] };
      }
      throw new Error(`unexpected SQL in ensurePgBinding mock: ${sql}`);
    },
  };
  return { client, state };
}

describe("#176 ensurePgBinding (read-only PG binding entry)", () => {
  const URL_A = "postgres://secretuser:supersecretpass@127.0.0.1:5432/ygl_ro_a";
  const URL_B = "postgres://otheruser:otherpass@127.0.0.1:5432/ygl_ro_b";

  it("creates meta.backend_binding + local pg-binding.json once, stays idempotent, performs zero business writes, and leaks no credentials", async () => {
    const home = mkdtempSync(join(tmpdir(), "ygl-pg-bind-ok-"));
    try {
      const { client, state } = makeMockPg();
      const r1 = await ensurePgBinding(client, home, URL_A, "0.131.0", SCHEMA_VERSION, {
        sqliteFile: join(home, "ygl-trees.db"),
        readOnly: true,
      });
      expect(r1).toMatchObject({
        mode: "pg",
        url_hash: pgTargetHash(URL_A),
        created: true,
        local_created: true,
        read_only: true,
        schema_version: SCHEMA_VERSION,
        engine_version: "0.131.0",
      });
      expect(state.commits).toBe(1);
      expect(state.rollbacks).toBe(0);
      // Zero business table writes (no events/config/projects/nodes/etc.)
      const writeSql = state.queries.filter((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q));
      expect(writeSql).toHaveLength(1);
      expect(writeSql[0]).toContain("INSERT INTO meta(key,value)");
      // Credentials never enter return payload, DB binding, or local pg-binding.json
      const localRaw = readFileSync(join(home, "pg-binding.json"), "utf8");
      const combined = JSON.stringify(r1) + localRaw + String(state.backendBinding);
      expect(combined).not.toMatch(/secretuser|supersecretpass/i);
      expect(readdirSync(home)).toEqual(["pg-binding.json"]);

      // Re-run on same home: idempotent (created=false, local_created=false)
      const r2 = await ensurePgBinding(client, home, URL_A, "0.131.0", SCHEMA_VERSION, {
        sqliteFile: join(home, "ygl-trees.db"),
        readOnly: true,
      });
      expect(r2).toMatchObject({
        mode: "pg",
        url_hash: pgTargetHash(URL_A),
        created: false,
        local_created: false,
        read_only: true,
      });
      expect(state.commits).toBe(2);

      // Fresh local home against already-bound DB: verifies DB binding & writes local pg-binding.json
      const home2 = mkdtempSync(join(tmpdir(), "ygl-pg-bind-home2-"));
      try {
        const r3 = await ensurePgBinding(client, home2, URL_A, "0.131.0", SCHEMA_VERSION);
        expect(r3).toMatchObject({ created: false, local_created: true, url_hash: pgTargetHash(URL_A) });
        expect(readdirSync(home2)).toEqual(["pg-binding.json"]);
      } finally {
        rmSync(home2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses mismatched or corrupt meta.backend_binding fail-closed with ROLLBACK and writes no local pg-binding.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "ygl-pg-bind-mismatch-"));
    try {
      const foreign = JSON.stringify({ mode: "pg", url_hash: pgTargetHash(URL_B) });
      for (const badVal of [foreign, "{corrupt-json", JSON.stringify({ mode: "sqlite", url_hash: pgTargetHash(URL_A) })]) {
        const { client, state } = makeMockPg({ backendBinding: badVal });
        await expect(ensurePgBinding(client, home, URL_A, "0.131.0", SCHEMA_VERSION)).rejects.toThrow(PgCapabilityError);
        expect(state.rollbacks).toBe(1);
        expect(state.commits).toBe(0);
        expect(state.backendBinding).toBe(badVal);
        expect(existsSync(join(home, "pg-binding.json"))).toBe(false);
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses unmigrated/older/newer schema or missing generated ngram_tsv without mutating meta or writing pg-binding.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "ygl-pg-bind-schema-"));
    try {
      const cases: Array<[string, Partial<MockPgState>, RegExp]> = [
        ["no ledger", { hasLedger: false, schemaVersion: null }, /schema_migrations/],
        ["older schema", { schemaVersion: SCHEMA_VERSION - 1 }, /db upgrade/],
        ["newer schema", { schemaVersion: SCHEMA_VERSION + 1 }, /Upgrade ygl-trees/],
        ["non-generated ngram_tsv", { ngramGenerated: "NEVER" }, /ngram_tsv/],
        ["missing meta table", { hasMetaTable: false }, /missing meta table/],
      ];
      for (const [label, overrides, pattern] of cases) {
        const { client, state } = makeMockPg(overrides);
        await expect(ensurePgBinding(client, home, URL_A, "0.131.0", SCHEMA_VERSION), label).rejects.toThrow(pattern);
        expect(state.rollbacks, label).toBe(1);
        expect(state.backendBinding, label).toBeNull();
        expect(existsSync(join(home, "pg-binding.json")), label).toBe(false);
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses conflicting local pg-binding.json or existing SQLite file BEFORE starting any DB transaction", async () => {
    const home = mkdtempSync(join(tmpdir(), "ygl-pg-bind-local-"));
    try {
      // 1) Local pg-binding.json bound to URL_B -> refused before BEGIN
      writeFileSync(join(home, "pg-binding.json"), JSON.stringify({ mode: "pg", url_hash: pgTargetHash(URL_B) }), "utf8");
      const m1 = makeMockPg();
      await expect(ensurePgBinding(m1.client, home, URL_A, "0.131.0", SCHEMA_VERSION)).rejects.toThrow(/conflicts/);
      expect(m1.state.queries).toEqual([]);

      // 2) Existing SQLite workspace file -> refused before BEGIN
      rmSync(join(home, "pg-binding.json"));
      const sqFile = join(home, "ygl-trees.db");
      writeFileSync(sqFile, "placeholder", "utf8");
      const m2 = makeMockPg();
      await expect(ensurePgBinding(m2.client, home, URL_A, "0.131.0", SCHEMA_VERSION, { sqliteFile: sqFile })).rejects.toThrow(/conflicting targets/);
      expect(m2.state.queries).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe.skipIf(!existsSync(BIN))("#176 db bind-pg CLI surface (offline preflight, no PG)", () => {
  it("fails closed with rc=2 on SQLite mode, positional args, unknown flags, non-boolean --read-only, and existing SQLite workspace without creating files", () => {
    const home = mkdtempSync(join(tmpdir(), "ygl-pg-bind-cli-"));
    try {
      const baseEnv = { ...process.env, YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1", YGL_DB_URL: "", YGL_SESSION: "" };
      const pgEnv = { ...baseEnv, YGL_DB_URL: "postgres://secretu:secretp@127.0.0.1:1/ygl_test" };

      // 1) SQLite mode (no YGL_DB_URL) on empty home -> rc2 without creating DB
      const noPg = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--read-only", "--json"], { env: baseEnv, encoding: "utf8" });
      expect(noPg.status, noPg.stdout + noPg.stderr).toBe(2);
      expect(JSON.parse(noPg.stdout).error).toMatch(/YGL_DB_URL/);
      expect(readdirSync(home)).toEqual([]);

      // 2) Positional arg (e.g. accidental URL in argv) -> rc2
      const posArg = spawnSync(process.execPath, [BIN, "db", "bind-pg", "postgres://u:p@127.0.0.1:5432/x", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(posArg.status).toBe(2);
      expect(JSON.parse(posArg.stdout).error).toMatch(/no positional arguments/);

      // 3) Unknown flag -> rc2
      const badFlag = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--bogus", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(badFlag.status).toBe(2);

      // 4) Non-boolean --read-only value or empty --home -> rc2
      const badRo = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--read-only", "yes", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(badRo.status).toBe(2);
      const badHome = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--home", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(badHome.status).toBe(2);

      // 5) Conflicting local pg-binding.json -> rc2 before connecting
      writeFileSync(join(home, "pg-binding.json"), JSON.stringify({ mode: "pg", url_hash: pgTargetHash("postgres://127.0.0.1:5432/other_db") }), "utf8");
      const bindConflict = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--read-only", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(bindConflict.status).toBe(2);
      expect(bindConflict.stdout + bindConflict.stderr).not.toMatch(/secretu|secretp/);
      rmSync(join(home, "pg-binding.json"));

      // 6) Existing SQLite workspace in YGL_HOME -> rc2 (no SQLite fallback)
      writeFileSync(join(home, "ygl-trees.db"), "sqlite-sentinel", "utf8");
      const conflict = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--read-only", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(conflict.status).toBe(2);
      expect(JSON.parse(conflict.stdout).error).toMatch(/conflicting targets/);
      expect(conflict.stdout + conflict.stderr).not.toMatch(/secretu|secretp/);
      expect(existsSync(join(home, "pg-binding.json"))).toBe(false);

      // 6) Unreachable PG target (no SQLite file) -> rc1 with credential-free diagnostic
      rmSync(join(home, "ygl-trees.db"));
      const unreach = spawnSync(process.execPath, [BIN, "db", "bind-pg", "--read-only", "--json"], { env: pgEnv, encoding: "utf8" });
      expect(unreach.status).toBe(1);
      expect(JSON.parse(unreach.stdout).error).toMatch(/bind-pg failed/);
      expect(unreach.stdout + unreach.stderr).not.toMatch(/secretu|secretp/);
      expect(existsSync(join(home, "pg-binding.json"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
