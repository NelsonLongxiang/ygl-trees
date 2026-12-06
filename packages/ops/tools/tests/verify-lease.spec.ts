/**
 * #205 S2 (first slice) offline unit & CLI suite:
 *   - Lease CLI preflight, TTL bounds, BigInt-safe generation parsing & overflow refusal
 *   - SQLite D1 fail-closed refusal (verify lease requires central PG)
 *   - Schema v16 → v17 SQLite upgrade & dump replay round-trip
 *   - Shared pure validateReportArtifact seam (zero filesystem write side effects)
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB, SCHEMA_VERSION } from "../../../core/database/src/db";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import {
  DEFAULT_LEASE_TTL_SECONDS,
  MAX_PG_BIGINT,
  canonicalRequestHash,
  nextGeneration,
  parseGeneration,
  validateTtlSeconds,
  VerifierLeaseError,
  verifierLeaseClaim,
  verifierLeaseRelease,
} from "../../../research/pipeline/src/verifier-leases";
import { assertSyncTargetIsMirror, MIRROR_TABLES } from "../src/pgsync";
import { leasePreflight } from "../src/verify-lease";
import { validateReportArtifact } from "../src/verify-report-validate";
import { payloadHash } from "../../../verify/core/src/engine";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

describe("#205 S2 lease validators & BigInt fencing", () => {
  it("validates TTL bounds strictly (integer 1..3600, default 60)", () => {
    expect(validateTtlSeconds(undefined)).toBe(DEFAULT_LEASE_TTL_SECONDS);
    expect(validateTtlSeconds(1)).toBe(1);
    expect(validateTtlSeconds("3600")).toBe(3600);
    for (const bad of [0, -1, 3601, "0", "-5", "3601", "1.5", "NaN", "Infinity", true, "abc"]) {
      expect(() => validateTtlSeconds(bad), String(bad)).toThrow(VerifierLeaseError);
    }
  });

  it("parses BigInt generations strictly (> 2^53 safe) and refuses overflow without wraparound", () => {
    expect(parseGeneration("1")).toBe(1n);
    expect(parseGeneration("9007199254740993")).toBe(9007199254740993n);
    expect(parseGeneration(MAX_PG_BIGINT.toString())).toBe(MAX_PG_BIGINT);
    expect(nextGeneration(9007199254740992n)).toBe(9007199254740993n);
    expect(() => nextGeneration(MAX_PG_BIGINT)).toThrow(/upper bound/);
    for (const bad of ["0", "-1", "1.0", "abc", "", "9223372036854775808", Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseGeneration(bad as any), String(bad)).toThrow(VerifierLeaseError);
    }
  });

  it("leasePreflight rejects missing args, stray flags, and invalid tokens with zero I/O", () => {
    expect(leasePreflight(["claim", "vi_1"], { holder: "w1", "op-id": "op1", ttl: "60" })).toBeNull();
    expect(leasePreflight(["renew", "vi_1"], { holder: "w1", "op-id": "op2", generation: "9007199254740993" })).toBeNull();
    expect(leasePreflight(["release", "vi_1"], { holder: "w1", "op-id": "op3", generation: "2" })).toBeNull();
    expect(leasePreflight(["receipt", "op1"], { holder: "w1" })).toBeNull();
    expect(leasePreflight(["claim", "vi_1"], { holder: "w1" })).toMatch(/--op-id/);
    expect(leasePreflight(["claim", "vi_1"], { holder: "w1", "op-id": "op1", generation: "1" })).toMatch(/--generation does not apply/);
    expect(leasePreflight(["claim", "vi_1"], { holder: "w1", "op-id": "op1", ttl: "0" })).toMatch(/--ttl/);
    expect(leasePreflight(["renew", "vi_1"], { holder: "w1", "op-id": "op2", generation: "0" })).toMatch(/--generation/);
    expect(leasePreflight(["receipt", "op1"], {})).toMatch(/--holder/);
    expect(leasePreflight(["bogus"], {})).toMatch(/usage: verify lease/);
  });

  it("refuses SQLite DataSource directly in verifierLeaseClaim (D1 fail-closed)", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/lease-sqlite-refuse-"));
    const owner = createWorkspaceOrm({ dialect: "sqlite", file: join(dir, "w.db") });
    const db = new DB(join(dir, "w.db"));
    try {
      const ds = await owner.getOrm(join(dir, "w.db"));
      await expect(verifierLeaseClaim(ds, { instance_id: "vi_x", holder: "w1", op_id: "op1" })).rejects.toMatchObject({
        rc: 2,
        reason: "invalid",
      });
    } finally {
      await owner.close();
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("#205 S2 schema v17 SQLite upgrade & dump replay", () => {
  it("upgrades a v16 workspace cleanly, preserving existing runs as historical", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/lease-v17-up-"));
    try {
      const file = join(dir, "w.db");
      const db = new DB(file);
      db.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated)
         VALUES('vi_old','hash_old','pack','ygl-v-pr-gate','1.0.0','{}','alice','manual','active','','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')`
      );
      db.run(
        `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created)
         VALUES('run_old1','vi_old','PASS','2026-11-01T00:01:00Z','abc','','','legacy','0.128.0','2026-11-01T00:01:00Z')`
      );
      db.db.exec("DROP TABLE verifier_op_receipts; DROP TABLE verifier_leases; PRAGMA user_version=16");
      db.close();

      const reopened = new DB(file);
      expect((reopened.get("PRAGMA user_version") as any).user_version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
      for (const t of ["verifier_leases", "verifier_op_receipts"]) {
        expect(reopened.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [t])).toBeTruthy();
      }
      const inst = reopened.get("SELECT id, incarnation, binding_rev FROM verifier_instances WHERE id='vi_old'") as any;
      expect(inst).toMatchObject({ id: "vi_old", binding_rev: 1 });
      const run = reopened.get("SELECT id, mode, lease_generation, publish_state FROM verifier_runs WHERE id='run_old1'") as any;
      expect(run).toMatchObject({ id: "run_old1", mode: "historical", lease_generation: 0, publish_state: "ready" });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe.skipIf(!existsSync(BIN))("#205 S2 verify lease CLI SQLite refusal (real bundle)", () => {
  it("refuses verify lease on SQLite (with or without db init) with rc 2 and creates zero files", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/lease-cli-sqlite-"));
    try {
      for (const args of [
        ["verify", "lease", "claim", "vi_1", "--holder", "w1", "--op-id", "op1"],
        ["verify", "lease", "renew", "vi_1", "--holder", "w1", "--generation", "1", "--op-id", "op2"],
        ["verify", "lease", "release", "vi_1", "--holder", "w1", "--generation", "1", "--op-id", "op3"],
        ["verify", "lease", "receipt", "op1", "--holder", "w1"],
      ]) {
        const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
          encoding: "utf8",
          timeout: 30000,
          env: { ...process.env, YGL_HOME: empty, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" },
        });
        expect(r.status, r.stdout + r.stderr).toBe(2);
        expect(JSON.parse(r.stdout).error).toMatch(/central PG \(YGL_DB_URL\)/);
      }
      expect(readdirSync(empty)).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("#205 S2 shared pure report validation seam", () => {
  it("validates reports without any filesystem writes and rejects tampering/path-traversal", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/report-validate-"));
    try {
      const regDir = join(dir, "registrations");
      const binDir = join(dir, "binaries");
      const base: any = {
        run_id: "run_12345678",
        spec_id: "spec_abcdef",
        spec_version: 1,
        overall: "PASS",
        summary: { pass: 1, fail: 0, error: 0, needs_material: 0 },
        verifier: { spec_version: 1, engine_version: "0.129.0", corpus_version: "1.2" },
        units: [],
      };
      const good = { ...base, payload_sha256: payloadHash(base) };
      const ctx = { registrationsDir: regDir, binariesDir: binDir, resolveKeyTable: () => null };

      const okRes = validateReportArtifact(good, ctx);
      expect(okRes.ok).toBe(true);
      expect(okRes.problems).toEqual([]);
      // Zero filesystem side effects: neither registrations nor binaries nor specs/reports were created.
      expect(readdirSync(dir)).toEqual([]);

      const tampered = { ...good, overall: "FAIL" };
      expect(validateReportArtifact(tampered, ctx).problems.some((p) => /payload tampered/.test(p))).toBe(true);

      const traversalBase = { ...base, run_id: "../outside" };
      const traversal = { ...traversalBase, payload_sha256: payloadHash(traversalBase) };
      expect(validateReportArtifact(traversal, ctx).problems.some((p) => /safe artifact id/.test(p))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("#205 S2 rework guards: syncToPg central-PG refusal & L7 release replay actor check", () => {
  it("excludes authoritative lease/receipt tables from MIRROR_TABLES and refuses central PG targets in assertSyncTargetIsMirror", async () => {
    expect(MIRROR_TABLES).not.toContain("verifier_leases");
    expect(MIRROR_TABLES).not.toContain("verifier_op_receipts");

    // Brand-new mirror without meta table -> allowed
    await expect(assertSyncTargetIsMirror({ query: async () => ({ rows: [] }) })).resolves.toBeUndefined();
    // Disposable SQLite mirror with meta table but no central markers -> allowed
    await expect(
      assertSyncTargetIsMirror({
        query: async (sql) => (sql.includes("information_schema.tables") ? { rows: [{ hit: 1 }] } : { rows: [] }),
      })
    ).resolves.toBeUndefined();
    // Central PG with verifier.registry_id -> refused
    await expect(
      assertSyncTargetIsMirror({
        query: async (sql) =>
          sql.includes("information_schema.tables")
            ? { rows: [{ hit: 1 }] }
            : { rows: [{ key: "verifier.registry_id", value: "reg_abc123" }] },
      })
    ).rejects.toThrow(/refusing db sync pg.*verifier\.registry_id/);
    // Central PG with backend_binding.mode === 'pg' -> refused
    await expect(
      assertSyncTargetIsMirror({
        query: async (sql) =>
          sql.includes("information_schema.tables")
            ? { rows: [{ hit: 1 }] }
            : { rows: [{ key: "backend_binding", value: JSON.stringify({ mode: "pg", url_hash: "deadbeef" }) }] },
      })
    ).rejects.toThrow(/refusing db sync pg.*backend_binding\.mode=pg/);
  });

  it("distinguishes release op_id replay by same actor (stale_acquisition) vs different actor (conflict, kills L7)", async () => {
    const reqHash = canonicalRequestHash({
      kind: "release",
      instance_id: "vi_l7",
      holder: "node-a",
      generation: "1",
      registry_id: null,
      registry_incarnation: null,
      incarnation: null,
    });
    const prior = {
      op_id: "op-rel-l7",
      instance_id: "vi_l7",
      kind: "release",
      actor: "node-a",
      request_sha256: reqHash,
      generation: "2",
      outcome: "accepted",
      result_json: JSON.stringify({ instance_id: "vi_l7", holder: "node-a", generation: "2", op_id: "op-rel-l7" }),
      created: "2026-12-01T00:00:00Z",
    };
    const mockMgr = {
      options: { type: "postgres" },
      query: async (sql: string) => {
        if (sql.includes("INSERT INTO meta")) return [];
        if (sql.includes("FROM meta")) {
          return [
            { key: "verifier.registry_id", value: "reg_1" },
            { key: "verifier.registry_incarnation", value: "rinc_1" },
          ];
        }
        if (sql.includes("FROM verifier_op_receipts")) return [prior];
        return [];
      },
    };
    const mockDs: any = {
      options: { type: "postgres" },
      transaction: async (fn: any) => fn(mockMgr),
    };
    // Same actor replay -> stale_acquisition (authority already revoked)
    await expect(
      verifierLeaseRelease(mockDs, { instance_id: "vi_l7", holder: "node-a", generation: "1", op_id: "op-rel-l7" })
    ).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
    // Different actor replay with same op_id -> conflict (distinct from stale_acquisition)
    await expect(
      verifierLeaseRelease(mockDs, { instance_id: "vi_l7", holder: "node-b", generation: "1", op_id: "op-rel-l7" })
    ).rejects.toMatchObject({ rc: 2, reason: "conflict" });
  });
});
