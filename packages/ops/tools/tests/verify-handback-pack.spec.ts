/**
 * #205 S4 (Slice 5) unit & orchestration suite — S4 × S2 transactional pack-pin enforcement
 * on run hand-back (`verifierRunAccept`, `acceptAndPublishRun`, and `verify lease accept --require-registered-pack`):
 *  - I/O-free CLI preflight (`leasePreflight`) + real bundled CLI zero-file refusal
 *  - Canonical deadlock-free PG lock order (`verifier_packs FOR SHARE` → `verifier_instances FOR UPDATE` → `verifier_leases` → `verifier_runs`)
 *  - Active/signed/trusted pack check, spec `(spec_id, spec_version, spec_sha256)` pin check,
 *    manifest/engine pin check, #213 P1 cross-project & `legacy-repo` refusal, §5 rejection priority,
 *    idempotent replay vs parameter conflict, and zero partial writes on every refusal.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DataSource } from "typeorm";
import type { VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import {
  PACK_SIGNING_SCHEME,
  signPackCanonicalBytes,
  verifierPackId,
  type VerifierPackKeyTable,
} from "../../../research/pipeline/src/verifier-packs";
import { verifierRunAccept, type VerifierRunAcceptInput } from "../../../research/pipeline/src/verifier-handback";
import { acceptAndPublishRun } from "../src/verify-handback";
import { leasePreflight } from "../src/verify-lease";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

const SPEC_ID = "spec_s4_gate";
const SPEC_VER = 2;
const SPEC_SHA = "a".repeat(64);
const WRONG_SPEC_SHA = "c".repeat(64);
const TARGET_SHA = "b".repeat(64);
const SEED_A = Buffer.alloc(32, 0x31);
const SEED_B = Buffer.alloc(32, 0x42);

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeSignedPack(opts: {
  name?: string;
  version?: string;
  scope?: string;
  engine?: string;
  state?: "active" | "retired";
  signed?: boolean;
  seed?: Buffer;
  specs?: Array<{ name: string; spec_id: string; spec_version: number; sha256: string }>;
} = {}) {
  const name = opts.name ?? "@alpha/ygl-v-gate";
  const version = opts.version ?? "1.0.0";
  const scope = opts.scope ?? (name.startsWith("@") ? name.slice(1, name.indexOf("/")) : "global");
  const engine = opts.engine ?? "0.130.0";
  const specs = opts.specs ?? [{ name: "gate", spec_id: SPEC_ID, spec_version: SPEC_VER, sha256: SPEC_SHA }];
  const manifestObj = {
    contract: "ygl-verifier-pack/1",
    pack: name,
    version,
    engine,
    contract_version: "1.3",
    tags: { domain: ["backend"], business: ["pr-gate"], mode: ["gate"] },
    specs,
  };
  const canonical = Buffer.from(JSON.stringify(manifestObj), "utf8");
  const manifestSha = sha256(canonical);
  const signed = opts.signed !== false;
  const sig = signed ? signPackCanonicalBytes(canonical, opts.seed ?? SEED_A) : null;
  const row = {
    id: verifierPackId(name, version),
    name,
    version,
    scope,
    manifest_sha256: manifestSha,
    engine,
    contract_version: "1.3",
    tags_json: JSON.stringify(manifestObj.tags),
    specs_json: JSON.stringify(specs),
    signing_key_id: sig ? sig.signing_key_id : "",
    signature: sig ? sig.signature : "",
    signature_status: signed ? "verified" : "unsigned",
    state: opts.state ?? "active",
    note: "",
    created: "2026-12-06T00:00:00.000Z",
    updated: "2026-12-06T00:00:00.000Z",
  };
  const keyTable: VerifierPackKeyTable = sig
    ? {
        scheme: PACK_SIGNING_SCHEME,
        keys: {
          [sig.signing_key_id]: {
            public_key: sig.public_key_hex,
            note: "release-bot",
          },
        },
      }
    : { scheme: PACK_SIGNING_SCHEME, keys: {} };
  return { row, canonical, manifestSha, sig, keyTable };
}

function makeReport(overrides: Partial<VerifyReport> = {}): VerifyReport {
  const base: VerifyReport = {
    contract_version: "1.1",
    run_id: "run_s4_001",
    spec_id: SPEC_ID,
    data_source: { kind: "sqlite-snapshot", sha256: TARGET_SHA, source: "snap.db", captured_at: "2026-12-06T00:00:00Z" },
    started: "2026-12-06T00:00:00Z",
    finished: "2026-12-06T00:00:05Z",
    verifier: { mode: "open", engine_version: "0.130.0", spec_version: SPEC_VER, corpus_version: "1.0", sealed_review: false },
    as_of: { kind: "commit", ref: "abc1234" },
    summary: { pass: 1, fail: 0, needs_material: 0, error: 0 },
    overall: "PASS",
    reason: "all checks passed",
    vu: [],
    exceptions: [],
    ...overrides,
  };
  return { ...base, payload_sha256: payloadHash({ ...base, payload_sha256: undefined } as VerifyReport) };
}

function createPackMockPg(packRows: Array<Record<string, any>>, instOverride?: Partial<Record<string, any>>) {
  const queries: string[] = [];
  let state = {
    meta: new Map<string, string>([
      ["verifier.registry_id", "reg_s4_000000000001"],
      ["verifier.registry_incarnation", "rinc_s4_000000000001"],
    ]),
    packs: new Map<string, Record<string, any>>(packRows.map((r) => [`${r.name}@${r.version}`, { ...r }])),
    instances: new Map<string, Record<string, any>>([
      [
        "vi_s4_1",
        {
          id: "vi_s4_1",
          kind: "pack",
          state: "active",
          incarnation: "inc_s4_1",
          binding_rev: 1,
          pack: "@alpha/ygl-v-gate",
          pack_version: "1.0.0",
          binding: JSON.stringify({ target: "git:org/alpha", rev: "main", params: {} }),
          ...(instOverride ?? {}),
        },
      ],
    ]),
    leases: new Map<string, Record<string, any>>([
      [
        "vi_s4_1",
        {
          instance_id: "vi_s4_1",
          generation: "9007199254740993",
          holder: "worker-a",
          attempt_id: "att_s4_1",
          terminal_run_id: null,
          is_live: true,
          updated: "2026-12-06T00:00:00.000000Z",
        },
      ],
    ]),
    runs: new Map<string, Record<string, any>>(),
    receipts: new Map<string, Record<string, any>>(),
    events: [] as Array<Record<string, any>>,
  };
  const nowTs = "2026-12-06T00:02:00.000000Z";

  const cloneState = () => ({
    meta: new Map(state.meta),
    packs: new Map([...state.packs.entries()].map(([k, v]) => [k, { ...v }])),
    instances: new Map([...state.instances.entries()].map(([k, v]) => [k, { ...v }])),
    leases: new Map([...state.leases.entries()].map(([k, v]) => [k, { ...v }])),
    runs: new Map([...state.runs.entries()].map(([k, v]) => [k, { ...v }])),
    receipts: new Map([...state.receipts.entries()].map(([k, v]) => [k, { ...v }])),
    events: state.events.map((e) => ({ ...e })),
  });

  async function execQuery(s: typeof state, sql: string, params: any[] = []): Promise<any> {
    const q = sql.trim();
    queries.push(q);
    if (q.startsWith("INSERT INTO meta")) {
      if (!s.meta.has(params[0])) s.meta.set(params[0], params[1]);
      return [];
    }
    if (q.startsWith("SELECT key,value FROM meta")) {
      return [...s.meta.entries()]
        .filter(([k]) => k === "verifier.registry_id" || k === "verifier.registry_incarnation")
        .map(([key, value]) => ({ key, value }));
    }
    if (q.startsWith("SELECT op_id,instance_id,kind,actor")) {
      const r = s.receipts.get(params[0]);
      return r ? [{ ...r }] : [];
    }
    if (q.startsWith("SELECT id,pack,pack_version FROM verifier_instances")) {
      const i = s.instances.get(params[0]);
      return i ? [{ id: i.id, pack: i.pack, pack_version: i.pack_version }] : [];
    }
    if (q.startsWith("SELECT id FROM verifier_packs WHERE name=$1 AND version=$2") || q.startsWith("SELECT * FROM verifier_packs WHERE name=$1 AND version=$2")) {
      const p = s.packs.get(`${params[0]}@${params[1]}`);
      return p ? [{ ...p }] : [];
    }
    if (q.startsWith("SELECT id,state,incarnation")) {
      const i = s.instances.get(params[0]);
      return i ? [{ ...i }] : [];
    }
    if (q.startsWith("SELECT instance_id,generation::text AS generation,holder,attempt_id,terminal_run_id")) {
      const l = s.leases.get(params[0]);
      return l ? [{ ...l }] : [];
    }
    if (q.startsWith("SELECT id,instance_id,tuple_sha256,op_id FROM verifier_runs")) {
      const r = s.runs.get(params[0]);
      return r ? [{ id: r.id, instance_id: r.instance_id, tuple_sha256: r.tuple_sha256, op_id: r.op_id }] : [];
    }
    if (q.startsWith("SELECT id,instance_id,mode,publish_state,evidence_ref FROM verifier_runs")) {
      const r = s.runs.get(params[0]);
      return r && r.instance_id === params[1]
        ? [{ id: r.id, instance_id: r.instance_id, mode: r.mode, publish_state: r.publish_state, evidence_ref: r.evidence_ref }]
        : [];
    }
    if (q.includes("UPDATE verifier_leases SET terminal_run_id=$4")) {
      const [instId, holder, gen, runId, attemptId] = params;
      const l = s.leases.get(instId);
      if (l && l.holder === holder && l.generation === String(gen) && l.attempt_id === attemptId && l.terminal_run_id === null && l.is_live) {
        l.terminal_run_id = runId;
        l.updated = nowTs;
        return [[{ generation: l.generation, updated: l.updated }], 1];
      }
      return [[], 0];
    }
    if (q.startsWith("INSERT INTO verifier_runs")) {
      const [id, instance_id, verdict, judged_at, target_sha, payload_sha256, archive_sha256, executor, engine_version, created, lease_generation, attempt_id, op_id, spec_id, spec_version, spec_sha256, evidence_ref, tuple_sha256] = params;
      s.runs.set(id, { id, instance_id, verdict, judged_at, target_sha, payload_sha256, archive_sha256, executor, engine_version, created, mode: "s2", lease_generation: String(lease_generation), attempt_id, op_id, spec_id, spec_version, spec_sha256, evidence_ref, publish_state: "pending", tuple_sha256 });
      return [];
    }
    if (q.startsWith("UPDATE verifier_runs SET publish_state=$1")) {
      const [nextState, id, instId] = params;
      const r = s.runs.get(id);
      if (r && r.instance_id === instId) r.publish_state = nextState;
      return [];
    }
    if (q.startsWith("INSERT INTO verifier_op_receipts")) {
      const [op_id, instance_id, actor, request_sha256, generation, result_json, created] = params;
      s.receipts.set(op_id, { op_id, instance_id, kind: "accept", actor, request_sha256, generation: String(generation), outcome: "accepted", result_json, created });
      return [];
    }
    if (q.startsWith("INSERT INTO events")) {
      s.events.push({ sql: q, params: [...params] });
      return [];
    }
    throw new Error(`Unhandled mock PG SQL: ${q}`);
  }

  const ds = {
    options: { type: "postgres" },
    query: (sql: string, params?: any[]) => execQuery(state, sql, params),
    transaction: async <T>(fn: (mgr: any) => Promise<T>): Promise<T> => {
      const snap = cloneState();
      try {
        const res = await fn({
          connection: { options: { type: "postgres" } },
          query: (sql: string, params?: any[]) => execQuery(snap, sql, params),
          insert: async (_entity: unknown, row: Record<string, any>) => {
            snap.events.push({ ...row });
            return { identifiers: [{ id: row.id }] };
          },
        });
        state = snap;
        return res;
      } catch (e) {
        throw e;
      }
    },
  } as unknown as DataSource;

  return { ds, getState: () => state, queries };
}

function baseAcceptInput(overrides: Partial<VerifierRunAcceptInput> = {}): VerifierRunAcceptInput {
  return {
    instance_id: "vi_s4_1",
    run_id: "run_s4_001",
    holder: "worker-a",
    op_id: "op_s4_accept_1",
    generation: "9007199254740993",
    attempt_id: "att_s4_1",
    verdict: "PASS",
    judged_at: "2026-12-06T00:01:00Z",
    spec_id: SPEC_ID,
    spec_version: SPEC_VER,
    spec_sha256: SPEC_SHA,
    payload_sha256: "d".repeat(64),
    target_sha: TARGET_SHA,
    engine_version: "0.130.0",
    evidence_ref: `sha256:${"e".repeat(64)}`,
    ...overrides,
  };
}

describe("#205 S4 Slice 5: leasePreflight & bundled CLI pack-pin flag guards", () => {
  const okAccept = {
    holder: "worker-a",
    "op-id": "op_1",
    generation: "1",
    "attempt-id": "att_1",
    report: "/tmp/r.json",
    "spec-sha": SPEC_SHA,
  };

  it("validates --require-registered-pack flag matrix with zero I/O", () => {
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, keys: "/k.json" })).toBeNull();
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "pack-keys": "/pk.json" })).toBeNull();
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "allow-unsigned": true })).toBeNull();
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "pack-keys": "/pk.json", "expect-manifest": "f".repeat(64), "expect-engine": "0.130.0" })).toBeNull();

    // Without --require-registered-pack, S4-only flags must be refused (while standalone --keys stays valid for report sigs).
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, keys: "/k.json" })).toBeNull();
    for (const k of ["allow-unsigned", "pack-keys", "expect-manifest", "expect-engine"]) {
      expect(leasePreflight(["accept", "vi_1"], { ...okAccept, [k]: k === "allow-unsigned" ? true : "x" }), k).toMatch(/only applies with --require-registered-pack/);
    }

    // Signed mode requires explicit --pack-keys or --keys.
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true })).toMatch(/--pack-keys.*--keys/);
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "pack-keys": "  " })).toMatch(/needs a value/);

    // Boolean & format checks.
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": "yes" })).toMatch(/boolean flag/);
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "allow-unsigned": "yes" })).toMatch(/boolean flag/);
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "allow-unsigned": true, "expect-manifest": "not-hex" })).toMatch(/64 hex/);
    expect(leasePreflight(["accept", "vi_1"], { ...okAccept, "require-registered-pack": true, "allow-unsigned": true, "expect-engine": "01.2.3" })).toMatch(/MAJOR\.MINOR\.PATCH/);

    // Stray on other lease subcommands.
    expect(leasePreflight(["claim", "vi_1"], { holder: "w", "op-id": "o", "require-registered-pack": true })).toMatch(/does not apply to verify lease claim/);
  });

  it.skipIf(!existsSync(BIN))("bundled CLI refuses invalid --require-registered-pack usage with rc=2 before PG check and leaves zero files", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(join(ROOT, "tmp/s4-lease-preflight-"));
    try {
      const r = spawnSync(
        process.execPath,
        [
          BIN, "verify", "lease", "accept", "vi_s4_1",
          "--holder", "worker-a", "--op-id", "op_1", "--generation", "1", "--attempt-id", "att_1",
          "--report", "r.json", "--spec-sha", SPEC_SHA,
          "--require-registered-pack",
          "--json",
        ],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, YGL_HOME: home, YGL_DB_URL: "" } }
      );
      expect(r.status).toBe(2);
      expect(r.stdout + r.stderr).toMatch(/--pack-keys.*--keys/);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("#205 S4 Slice 5: transactional pack-pin enforcement in verifierRunAccept", () => {
  it("accepts signed registered pack with matching spec pin, acquires verifier_packs FOR SHARE before verifier_instances FOR UPDATE, and supports idempotent replay", async () => {
    const fx = makeSignedPack();
    const { ds, getState, queries } = createPackMockPg([fx.row]);

    const accepted = await verifierRunAccept(
      ds,
      baseAcceptInput({
        require_registered_pack: true,
        pack_key_table: fx.keyTable,
        pack_canonical_manifest: fx.canonical,
        expected_manifest_sha256: fx.manifestSha,
        expected_engine: "0.130.0",
      })
    );

    expect(accepted.duplicate).toBe(false);
    expect(accepted.pack_id).toBe(fx.row.id);
    expect(accepted.pack_manifest_sha256).toBe(fx.manifestSha);
    expect(getState().leases.get("vi_s4_1")!.terminal_run_id).toBe("run_s4_001");
    expect(getState().runs.has("run_s4_001")).toBe(true);
    expect(getState().events.some((e) => JSON.stringify(e).includes(fx.row.id))).toBe(true);

    // Canonical deadlock-free lock order: verifier_packs FOR SHARE strictly before verifier_instances FOR UPDATE.
    const packLockIdx = queries.findIndex((q) => q.includes("FROM verifier_packs WHERE name=$1 AND version=$2 FOR SHARE"));
    const instLockIdx = queries.findIndex((q) => q.includes("FROM verifier_instances WHERE id=$1 FOR UPDATE"));
    expect(packLockIdx).toBeGreaterThanOrEqual(0);
    expect(instLockIdx).toBeGreaterThan(packLockIdx);

    // Exact replay returns duplicate: true with pack_id preserved.
    const replay = await verifierRunAccept(
      ds,
      baseAcceptInput({
        require_registered_pack: true,
        pack_key_table: fx.keyTable,
        pack_canonical_manifest: fx.canonical,
        expected_manifest_sha256: fx.manifestSha,
        expected_engine: "0.130.0",
      })
    );
    expect(replay.duplicate).toBe(true);
    expect(replay.pack_id).toBe(fx.row.id);

    // Same op_id with altered S4 enforcement parameter must conflict.
    await expect(
      verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: false }))
    ).rejects.toMatchObject({ rc: 2, reason: "conflict" });
  });

  it("refuses unregistered, retired, unsigned, and retired-key packs with invalid_evidence and zero DB writes", async () => {
    // 1. Unregistered pack
    {
      const { ds, getState } = createPackMockPg([]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, allow_unsigned_pack: true }))
      ).rejects.toMatchObject({ rc: 2, reason: "invalid_evidence" });
      expect(getState().leases.get("vi_s4_1")!.terminal_run_id).toBeNull();
      expect(getState().runs.size).toBe(0);
    }

    // 2. Retired pack
    {
      const fx = makeSignedPack({ state: "retired" });
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, pack_key_table: fx.keyTable }))
      ).rejects.toThrow(/retired/);
      expect(getState().leases.get("vi_s4_1")!.terminal_run_id).toBeNull();
      expect(getState().runs.size).toBe(0);
    }

    // 3. Unsigned pack refused by default; allowed only with allow_unsigned_pack: true
    {
      const fx = makeSignedPack({ signed: false });
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true }))
      ).rejects.toThrow(/unsigned/);
      expect(getState().runs.size).toBe(0);

      const ok = await verifierRunAccept(
        ds,
        baseAcceptInput({ require_registered_pack: true, allow_unsigned_pack: true })
      );
      expect(ok.pack_id).toBe(fx.row.id);
    }

    // 4. Signed pack whose key is retired in live key table
    {
      const fx = makeSignedPack();
      const retiredKeys: VerifierPackKeyTable = {
        scheme: PACK_SIGNING_SCHEME,
        keys: {
          [fx.sig!.signing_key_id]: {
            public_key: fx.sig!.public_key_hex,
            retired_at: "2026-12-01T00:00:00Z",
          },
        },
      };
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, pack_key_table: retiredKeys }))
      ).rejects.toMatchObject({ rc: 2, reason: "invalid_evidence" });
      expect(getState().runs.size).toBe(0);
    }

    // 5. Signed pack whose key is not in live key table (different seed key table)
    {
      const fx = makeSignedPack({ seed: SEED_A });
      const otherFx = makeSignedPack({ seed: SEED_B });
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, pack_key_table: otherFx.keyTable }))
      ).rejects.toMatchObject({ rc: 2, reason: "invalid_evidence" });
      expect(getState().runs.size).toBe(0);
    }
  });

  it("refuses spec sha256 mismatch, spec_version mismatch, unpinned spec_id, manifest pin mismatch, and engine pin mismatch", async () => {
    const fx = makeSignedPack();

    // Spec sha256 mismatch
    {
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ spec_sha256: WRONG_SPEC_SHA, require_registered_pack: true, pack_key_table: fx.keyTable }))
      ).rejects.toThrow(/sha256 mismatch/);
      expect(getState().runs.size).toBe(0);
      expect(getState().leases.get("vi_s4_1")!.terminal_run_id).toBeNull();
    }

    // Spec version mismatch
    {
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ spec_version: 99, require_registered_pack: true, pack_key_table: fx.keyTable }))
      ).rejects.toThrow(/version mismatch/);
      expect(getState().runs.size).toBe(0);
    }

    // Unpinned spec_id
    {
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ spec_id: "spec_other", require_registered_pack: true, pack_key_table: fx.keyTable }))
      ).rejects.toThrow(/not pinned/);
      expect(getState().runs.size).toBe(0);
    }

    // Expected manifest sha256 mismatch
    {
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(
          ds,
          baseAcceptInput({
            require_registered_pack: true,
            pack_key_table: fx.keyTable,
            expected_manifest_sha256: "0".repeat(64),
          })
        )
      ).rejects.toThrow(/manifest_sha256 mismatch/);
      expect(getState().runs.size).toBe(0);
    }

    // Expected engine mismatch
    {
      const { ds, getState } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(
          ds,
          baseAcceptInput({
            require_registered_pack: true,
            pack_key_table: fx.keyTable,
            expected_engine: "9.9.9",
          })
        )
      ).rejects.toThrow(/engine pin mismatch/);
      expect(getState().runs.size).toBe(0);
    }
  });

  it("refuses cross-project binding (#213 P1), legacy-repo instance, non-S4 stray options, and preserves §5 Priority 1 conflict over Priority 2 pack failure", async () => {
    const fx = makeSignedPack({ name: "@alpha/ygl-v-gate", version: "1.0.0" });

    // Cross-project target binding (#213 P1)
    {
      const { ds, getState } = createPackMockPg([fx.row], {
        binding: JSON.stringify({ target: "git:org/beta", rev: "main", params: {} }),
      });
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, pack_key_table: fx.keyTable }))
      ).rejects.toThrow(/cross_project/);
      expect(getState().runs.size).toBe(0);
    }

    // legacy-repo instance refused under require_registered_pack
    {
      const { ds, getState } = createPackMockPg([fx.row], { kind: "legacy-repo" });
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, pack_key_table: fx.keyTable }))
      ).rejects.toThrow(/kind=legacy-repo/);
      expect(getState().runs.size).toBe(0);
    }

    // Passing S4 options without require_registered_pack fails closed before PG tx
    {
      const { ds, queries } = createPackMockPg([fx.row]);
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ allow_unsigned_pack: true }))
      ).rejects.toMatchObject({ rc: 2, reason: "invalid" });
      expect(queries).toEqual([]);
    }

    // §5 Priority 1 (run_id conflict) still takes precedence over Priority 2 (pack not registered)
    {
      const { ds, getState } = createPackMockPg([]);
      getState().runs.set("run_s4_001", { id: "run_s4_001", instance_id: "vi_other", tuple_sha256: "f".repeat(64), op_id: "op_old" });
      await expect(
        verifierRunAccept(ds, baseAcceptInput({ require_registered_pack: true, allow_unsigned_pack: true }))
      ).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    }
  });

  it("acceptAndPublishRun enforces registered pack + spec pin end-to-end and writes zero reports/ files on refusal", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-handback-e2e-"));
    try {
      const verifyRoot = join(dir, "verify");
      const reportPath = join(dir, "report.json");
      writeFileSync(reportPath, JSON.stringify(makeReport(), null, 2));
      const fx = makeSignedPack();

      // Refusal path: mismatched spec sha256 writes zero reports/ files.
      const { ds: dsBad, getState: badState } = createPackMockPg([fx.row]);
      await expect(
        acceptAndPublishRun(
          verifyRoot,
          dsBad,
          {
            instance_id: "vi_s4_1",
            holder: "worker-a",
            op_id: "op_e2e_bad",
            generation: "9007199254740993",
            attempt_id: "att_s4_1",
            report_path: reportPath,
            spec_sha256: WRONG_SPEC_SHA,
            require_registered_pack: true,
            pack_key_table: fx.keyTable,
          },
          {}
        )
      ).rejects.toThrow(/sha256 mismatch/);
      expect(badState().runs.size).toBe(0);
      expect(existsSync(join(verifyRoot, "reports"))).toBe(false);

      // Happy path: matching spec sha256 accepts & publishes report with pack_id.
      const { ds: dsOk } = createPackMockPg([fx.row]);
      const res = await acceptAndPublishRun(
        verifyRoot,
        dsOk,
        {
          instance_id: "vi_s4_1",
          holder: "worker-a",
          op_id: "op_e2e_ok",
          generation: "9007199254740993",
          attempt_id: "att_s4_1",
          report_path: reportPath,
          spec_sha256: SPEC_SHA,
          require_registered_pack: true,
          pack_key_table: fx.keyTable,
          expected_manifest_sha256: fx.manifestSha,
          expected_engine: "0.130.0",
        },
        {}
      );
      expect(res.publish_state).toBe("ready");
      expect(res.pack_id).toBe(fx.row.id);
      expect(res.pack_manifest_sha256).toBe(fx.manifestSha);
      expect(existsSync(join(verifyRoot, "reports", "run_s4_001.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
