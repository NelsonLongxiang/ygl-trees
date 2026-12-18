import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Sqlite from "better-sqlite3";
import { DB, SCHEMA_SQL, SCHEMA_VERSION } from "../../../core/database/src/db";
import { CORE_ENTITY_MANIFEST } from "../../../core/database/src/entity-manifest";
import { MIRROR_TABLES } from "../../../ops/tools/src/pgsync";
import { run as runDbCmd } from "../../../ops/tools/src/db-cmds";
import { Store } from "../src/reads";
import { AsyncResearchStore } from "../src/async-store";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import {
  PACK_SIGNING_SCHEME,
  VerifierPackError,
  extractGitRepoName,
  parseVerifierPackScope,
  signPackCanonicalBytes,
  verifierInstanceCreateBound,
  verifierPackId,
  verifierPackList,
  verifierPackRegister,
  verifierPackResolve,
  verifierPackRetire,
  verifierPackShow,
  type VerifierPackKeyTable,
  type VerifierPackRegisterInput,
} from "../src/verifier-packs";

const SPEC_SHA_1 = "1".repeat(64);
const SPEC_SHA_2 = "2".repeat(64);

// Deterministic 32-byte test Ed25519 seeds (test fixtures only).
const SEED_TRUSTED = Buffer.alloc(32, 0x11);
const SEED_OTHER = Buffer.alloc(32, 0x22);
const SEED_RETIRED = Buffer.alloc(32, 0x33);

function makeKeyTable(entries: Array<{ seed: Buffer; retired_at?: string; tamperPub?: boolean }>): VerifierPackKeyTable {
  const keys: VerifierPackKeyTable["keys"] = {};
  for (const e of entries) {
    const sample = signPackCanonicalBytes(Buffer.from("{}"), e.seed);
    keys[sample.signing_key_id] = {
      public_key: e.tamperPub ? "f".repeat(64) : sample.public_key_hex,
      created: "2026-12-06T00:00:00.000Z",
      ...(e.retired_at ? { retired_at: e.retired_at } : {}),
    };
  }
  return { scheme: PACK_SIGNING_SCHEME, keys };
}

const TRUSTED_KEY_TABLE = makeKeyTable([
  { seed: SEED_TRUSTED },
  { seed: SEED_RETIRED, retired_at: "2026-12-05T00:00:00.000Z" },
]);

function signedPackFixture(
  overrides: Partial<VerifierPackRegisterInput> = {},
  seed: Buffer = SEED_TRUSTED,
  canonicalPayload?: string
): { input: VerifierPackRegisterInput; canonical: Buffer; manifest_sha256: string; key_id: string } {
  const name = overrides.name ?? "ygl-v-core-aggregate";
  const version = overrides.version ?? "1.0.0";
  const engine = overrides.engine ?? "0.130.0";
  const contract_version = overrides.contract_version ?? "1.3";
  const tags = overrides.tags ?? { mode: ["tree", "gate"], domain: ["verification-infra"], business: ["any"] };
  const specs = overrides.specs ?? [{ name: "aggregate", spec_id: "spec_agg001", spec_version: 2, sha256: SPEC_SHA_1 }];
  const canonical = Buffer.from(
    canonicalPayload ?? JSON.stringify({ contract: "ygl-verifier-pack/1", contract_version, engine, pack: name, specs, tags, version }),
    "utf8"
  );
  const signed = signPackCanonicalBytes(canonical, seed);
  const input: VerifierPackRegisterInput = {
    name,
    version,
    manifest_sha256: signed.manifest_sha256,
    engine,
    contract_version,
    tags,
    specs,
    canonical_manifest: canonical,
    signing_scheme: signed.signing_scheme,
    signing_key_id: signed.signing_key_id,
    signature: signed.signature,
    note: "official signed pack",
    ...overrides,
  };
  return { input, canonical, manifest_sha256: signed.manifest_sha256, key_id: signed.signing_key_id };
}

function unsignedPackInput(overrides: Partial<VerifierPackRegisterInput> = {}): VerifierPackRegisterInput {
  const canonical = Buffer.from(JSON.stringify({ pack: overrides.name ?? "@demo/ygl-v-local-check", version: overrides.version ?? "0.1.0" }), "utf8");
  return {
    name: "@demo/ygl-v-local-check",
    version: "0.1.0",
    manifest_sha256: createHash("sha256").update(canonical).digest("hex"),
    engine: "0.130.0",
    contract_version: "1.3",
    tags: { mode: ["patrol"], domain: ["frontend"], business: ["nightly"] },
    specs: [{ name: "local", spec_id: "spec_local", spec_version: 1, sha256: SPEC_SHA_1 }],
    ...overrides,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function openFixture() {
  mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), "tmp/verifier-packs-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = join(root, "ygl-trees.db");
  const db = new DB(file, { lock: false });
  cleanups.push(() => db.close());
  const owner = createWorkspaceOrm({ dialect: "sqlite", file });
  cleanups.push(() => owner.close());
  const ds = await owner.getOrm(file);
  return { root, file, db, ds, owner };
}

function instanceInput(pack: string, version: string, target: string, overrides: Record<string, any> = {}) {
  const binding = JSON.stringify({ params: {}, rev: "main", target });
  const idHash = `${pack}@${version}|${target}`;
  const digest = Buffer.from(idHash).toString("hex").padEnd(64, "0").slice(0, 64);
  return {
    id: `vi_${digest.slice(0, 24)}`,
    identity_sha256: digest,
    kind: "pack",
    pack,
    pack_version: version,
    binding,
    owner: "node-ops",
    schedule: "on-push",
    state: "active",
    ...overrides,
  };
}

describe("Schema v19 (verifier_packs) migration & 9-touchpoint parity", () => {
  const packShape = (db: DB) => ({
    columns: db.all("PRAGMA table_info(verifier_packs)").map((c: any) => ({
      name: c.name, type: c.type, notnull: c.notnull, pk: c.pk, dflt_value: c.dflt_value,
    })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
    indexes: db.all("PRAGMA index_list(verifier_packs)").map((i: any) => ({
      name: i.name, unique: i.unique, origin: i.origin,
    })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
    sql: String(db.get("SELECT sql AS s FROM sqlite_master WHERE type='table' AND name='verifier_packs'")?.s).replace(/\s+/g, " "),
  });

  it("upgrades a v18 workspace to the exact same verifier_packs structure as a fresh DB", () => {
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
    const root = mkdtempSync(join(process.cwd(), "tmp/pack-v18-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const upgradedFile = join(root, "upgraded.db");
    const freshFile = join(root, "fresh.db");

    const native = new Sqlite(upgradedFile);
    try {
      // A true v18 database: neither the v19 pack registry nor the v20 identity table exists yet.
      const v18Sql = SCHEMA_SQL
        .replace(/CREATE TABLE IF NOT EXISTS verifier_packs [^\n]+\n/, "")
        .replace(/CREATE INDEX IF NOT EXISTS idx_verifier_packs_scope [^\n]+\n/, "")
        .replace(/CREATE TABLE IF NOT EXISTS workspace_identity \([\s\S]*?\n\);\n/, "");
      native.exec(v18Sql);
      expect(native.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='verifier_packs'").all()).toEqual([]);
      native.pragma("user_version=18");
      native.prepare("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p1','kept','','','','active','old','old')").run();
      native.prepare("INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('sqlite',18,'old','v18 fixture')").run();
    } finally {
      native.close();
    }

    const fresh = new DB(freshFile, { managed: true });
    let expected: ReturnType<typeof packShape>;
    try { expected = packShape(fresh); } finally { fresh.closeStrict(); }

    const upgraded = new DB(upgradedFile, { managed: true });
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
      expect(upgraded.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect(packShape(upgraded)).toEqual(expected);
      expect(expected.columns.map((c: any) => c.name)).toHaveLength(16);
      expect(expected.indexes.some((i: any) => i.name === "idx_verifier_packs_scope")).toBe(true);
      expect(expected.indexes.some((i: any) => i.unique === 1)).toBe(true);
      expect(upgraded.get("SELECT id,name FROM projects WHERE id='p1'")).toEqual({ id: "p1", name: "kept" });
      expect(upgraded.all("SELECT version,note FROM schema_migrations WHERE backend='sqlite' AND version=18")).toEqual([{ version: 18, note: "v18 fixture" }]);
      // One open takes v18 straight to the current version, which records a single ledger row for it.
      expect(upgraded.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=?", [SCHEMA_VERSION])).toHaveLength(1);
      expect(upgraded.get("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='workspace_identity'")).toEqual({ hit: 1 });
    } finally {
      upgraded.closeStrict();
    }

    const reopened = new DB(upgradedFile, { managed: true });
    try {
      expect(packShape(reopened)).toEqual(expected);
      // Reopening adds nothing: the single ledger row for the current version is still the only one.
      expect(reopened.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=?", [SCHEMA_VERSION])).toHaveLength(1);
    } finally {
      reopened.closeStrict();
    }
  });

  it("includes verifier_packs in MIRROR_TABLES, CORE_ENTITY_MANIFEST, Store/AsyncResearchStore stats, and db export round-trip", async () => {
    expect(MIRROR_TABLES).toContain("verifier_packs");
    expect(CORE_ENTITY_MANIFEST.entities).toContainEqual({ key: "VerifierPack", table: "verifier_packs" });

    const { root, db, ds } = await openFixture();
    const fx = signedPackFixture();
    const reg = await verifierPackRegister(ds, fx.input, { key_table: TRUSTED_KEY_TABLE });
    expect(reg.dup).toBe(false);
    expect(reg.row.signature_status).toBe("verified");

    const store = new Store(db);
    expect(store.stats().verifier_packs).toBe(1);
    const astore = new AsyncResearchStore(db);
    expect((await astore.stats()).verifier_packs).toBe(1);

    const dumpPath = join(root, "dump.sql");
    const rc = await runDbCmd(
      {
        ctx: { json: true, quiet: true, color: false, emit: () => {} } as any,
        db,
        home: root,
        store,
      } as any,
      "export",
      [dumpPath],
      { flags: {} }
    );
    expect(rc).toBe(0);
    const dumpSql = readFileSync(dumpPath, "utf8");
    expect(dumpSql).toContain("CREATE TABLE verifier_packs");
    expect(dumpSql).toContain("idx_verifier_packs_scope");
    expect(dumpSql).toContain("INSERT OR REPLACE INTO verifier_packs(");
    expect(dumpSql).toContain("ygl-v-core-aggregate");

    const replayedFile = join(root, "replayed.db");
    const replayed = new Sqlite(replayedFile);
    try {
      replayed.exec(dumpSql);
      const rows = replayed.prepare("SELECT id,name,version,scope,manifest_sha256,signing_key_id,signature_status,state FROM verifier_packs").all();
      expect(rows).toEqual([{
        id: reg.row.id,
        name: "ygl-v-core-aggregate",
        version: "1.0.0",
        scope: "global",
        manifest_sha256: fx.manifest_sha256,
        signing_key_id: fx.key_id,
        signature_status: "verified",
        state: "active",
      }]);
    } finally {
      replayed.close();
    }
  });
});

describe("Cryptographic Ed25519 & key-table signature gate (D5 / S4)", () => {
  it("refuses forged/self-reported signatures, unknown keys, retired keys, missing key table, and tampered manifests", async () => {
    const { db, ds } = await openFixture();
    const validFx = signedPackFixture();

    // Attack 1 (#376 review probe): arbitrary key_id + forged signature + caller attempting to self-report signature_status='verified'.
    await expect(verifierPackRegister(ds, {
      ...validFx.input,
      signing_key_id: "no-such-key-in-any-table",
      signature: "ed25519:" + "0".repeat(128),
      signature_status: "verified",
    } as any, { key_table: TRUSTED_KEY_TABLE })).rejects.toMatchObject({ rc: 2, reason: "invalid_signature" });

    // Attack 2: valid 64-byte base64 signature from an UNTRUSTED Ed25519 keypair not in key_table.
    const untrustedFx = signedPackFixture({}, SEED_OTHER);
    await expect(verifierPackRegister(ds, untrustedFx.input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "untrusted" });

    // Attack 3: missing key_table when registering a signed pack.
    await expect(verifierPackRegister(ds, validFx.input))
      .rejects.toMatchObject({ rc: 2, reason: "untrusted" });

    // Attack 4: signed by a RETIRED key in key_table.
    const retiredFx = signedPackFixture({}, SEED_RETIRED);
    await expect(verifierPackRegister(ds, retiredFx.input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "untrusted" });

    // Attack 5: key table entry whose public_key fingerprint does not match its key_id.
    const tamperedTable = makeKeyTable([{ seed: SEED_TRUSTED, tamperPub: true }]);
    await expect(verifierPackRegister(ds, validFx.input, { key_table: tamperedTable }))
      .rejects.toMatchObject({ rc: 2, reason: "untrusted" });

    // Attack 6: valid signature over bytes A, but canonical_manifest tampered to bytes B (same sha256 mismatch).
    await expect(verifierPackRegister(ds, {
      ...validFx.input,
      canonical_manifest: Buffer.from("{\"tampered\":true}", "utf8"),
    }, { key_table: TRUSTED_KEY_TABLE })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });

    // Attack 7: tampered signature bytes (valid 64-byte base64, wrong Ed25519 signature) — refused EVEN with allow_unsigned=true!
    const badSig = Buffer.from(validFx.input.signature!, "base64");
    badSig[0] ^= 0xff;
    await expect(verifierPackRegister(ds, {
      ...validFx.input,
      signature: badSig.toString("base64"),
    }, { key_table: TRUSTED_KEY_TABLE, allow_unsigned: true })).rejects.toMatchObject({ rc: 2, reason: "invalid_signature" });

    // Attack 8: signed pack missing canonical_manifest bytes.
    const { canonical_manifest: _drop, ...withoutCanonical } = validFx.input;
    await expect(verifierPackRegister(ds, withoutCanonical, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });

    // Attack 9: unsigned pack refused by default; allowed ONLY with explicit allow_unsigned=true.
    await expect(verifierPackRegister(ds, unsignedPackInput()))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });

    // Confirm ZERO rows were written by any of the refused attempts above.
    expect(db.all("SELECT id FROM verifier_packs")).toEqual([]);

    // Local unsigned pack succeeds only with allow_unsigned=true and stores signature_status='unsigned'.
    const local = await verifierPackRegister(ds, unsignedPackInput(), { allow_unsigned: true });
    expect(local.dup).toBe(false);
    expect(local.row.signature_status).toBe("unsigned");
    expect(local.row.signing_key_id).toBe("");
    expect(local.row.signature).toBe("");
  });

  it("re-checks live key_table trust and optional Ed25519 re-verification at resolve and bound-instance time", async () => {
    const { db, ds } = await openFixture();
    const fx = signedPackFixture({ name: "@alpha/ygl-v-sec", version: "1.0.0" });
    await verifierPackRegister(ds, fx.input, { key_table: TRUSTED_KEY_TABLE });

    // Resolve & bind succeed against active key table + matching canonical manifest.
    const ok = await verifierPackResolve(ds, {
      name: "@alpha/ygl-v-sec",
      version: "1.0.0",
      target: "git:org/alpha",
      key_table: TRUSTED_KEY_TABLE,
      canonical_manifest: fx.canonical,
    });
    expect(ok.signing_key_id).toBe(fx.key_id);

    // Later key retirement in the live key table immediately blocks resolve AND bound instance creation!
    const retiredNowTable = makeKeyTable([{ seed: SEED_TRUSTED, retired_at: "2026-12-06T12:00:00.000Z" }]);
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-sec",
      version: "1.0.0",
      key_table: retiredNowTable,
    })).rejects.toMatchObject({ rc: 2, reason: "untrusted" });

    await expect(verifierInstanceCreateBound(ds, instanceInput("@alpha/ygl-v-sec", "1.0.0", "git:org/alpha"), {
      key_table: retiredNowTable,
    })).rejects.toMatchObject({ rc: 2, reason: "untrusted" });

    expect(db.all("SELECT id FROM verifier_instances")).toEqual([]);
  });

  it("binds the Ed25519 signature to every registered field (refuses cross-pack/version/engine/tags/specs signature replay)", async () => {
    const { db, ds } = await openFixture();
    const alphaFx = signedPackFixture({
      name: "@proja/ygl-v-alpha",
      version: "1.0.0",
      engine: "0.130.0",
      contract_version: "1.3",
      tags: { mode: ["gate"], domain: ["infra"], business: ["pr-review"] },
      specs: [{ name: "alpha-spec", spec_id: "spec_a1", spec_version: 1, sha256: SPEC_SHA_1 }],
    });
    const ok = await verifierPackRegister(ds, alphaFx.input, { key_table: TRUSTED_KEY_TABLE });
    expect(ok.dup).toBe(false);

    // Exact node-a attack probe: reuse valid signature + canonical_manifest from @proja/ygl-v-alpha@1.0.0
    // while swapping caller fields to another project, version, engine, contract_version, tags, or specs.
    await expect(verifierPackRegister(ds, {
      ...alphaFx.input,
      name: "@projb/ygl-v-other",
      version: "9.9.9",
      engine: "0.999.0",
      specs: [{ name: "swapped", spec_id: "spec_evil", spec_version: 7, sha256: SPEC_SHA_2 }],
    }, { key_table: TRUSTED_KEY_TABLE })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });

    // Single-field swaps (each field independently verified against signed canonical_manifest).
    await expect(verifierPackRegister(ds, { ...alphaFx.input, name: "@projb/ygl-v-alpha" }, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackRegister(ds, { ...alphaFx.input, version: "2.0.0" }, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackRegister(ds, { ...alphaFx.input, engine: "0.999.0" }, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackRegister(ds, { ...alphaFx.input, contract_version: "1.2" }, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackRegister(ds, { ...alphaFx.input, tags: { mode: ["patrol"], domain: ["infra"], business: ["pr-review"] } }, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackRegister(ds, { ...alphaFx.input, specs: [{ name: "alpha-spec", spec_id: "spec_a1", spec_version: 1, sha256: SPEC_SHA_2 }] }, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });

    // canonical_manifest still containing a "signature" property is also refused.
    const withEmbeddedSig = Buffer.from(JSON.stringify({ ...JSON.parse(alphaFx.canonical.toString("utf8")), signature: "x" }), "utf8");
    const signedEmbedded = signPackCanonicalBytes(withEmbeddedSig, SEED_TRUSTED);
    await expect(verifierPackRegister(ds, {
      ...alphaFx.input,
      manifest_sha256: signedEmbedded.manifest_sha256,
      canonical_manifest: withEmbeddedSig,
      signing_key_id: signedEmbedded.signing_key_id,
      signature: signedEmbedded.signature,
    }, { key_table: TRUSTED_KEY_TABLE })).rejects.toMatchObject({ rc: 2, reason: "invalid" });

    // Only the original legitimate @proja/ygl-v-alpha@1.0.0 row exists.
    expect(db.all("SELECT name,version FROM verifier_packs")).toEqual([{ name: "@proja/ygl-v-alpha", version: "1.0.0" }]);
  });

  it("closes S3/S9/B5 edge cases (verified row missing key/sig, non-kind:ref target, JSON binding without target)", async () => {
    const { db, ds } = await openFixture();
    const fx = signedPackFixture({ name: "@alpha/ygl-v-edge", version: "1.0.0" });
    await verifierPackRegister(ds, fx.input, { key_table: TRUSTED_KEY_TABLE });

    // S9: malformed target without <kind>:<ref> format is refused fail-closed.
    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-edge", version: "1.0.0", target: "no-colon-target" }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-edge", version: "1.0.0", target: "UPPER:org/alpha" }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });

    // B5: valid JSON binding object missing target (or whitespace-only target, or array) is refused.
    await expect(verifierInstanceCreateBound(ds, { ...instanceInput("@alpha/ygl-v-edge", "1.0.0", "git:org/alpha"), binding: "{}" }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierInstanceCreateBound(ds, { ...instanceInput("@alpha/ygl-v-edge", "1.0.0", "git:org/alpha"), binding: JSON.stringify({ target: "   " }) }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierInstanceCreateBound(ds, { ...instanceInput("@alpha/ygl-v-edge", "1.0.0", "git:org/alpha"), binding: "[]" }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });

    // S3: a corrupted DB row with signature_status='verified' but missing signing_key_id or signature is still refused.
    db.run("UPDATE verifier_packs SET signature='' WHERE name='@alpha/ygl-v-edge' AND version='1.0.0'");
    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-edge", version: "1.0.0" }))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });
    db.run("UPDATE verifier_packs SET signature='sig', signing_key_id='' WHERE name='@alpha/ygl-v-edge' AND version='1.0.0'");
    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-edge", version: "1.0.0" }))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });
  });
});

describe("verifierPackRegister, verifierPackResolve, verifierPackRetire, list/show", () => {
  it("validates #213 G2 scope rules and git target extraction", () => {
    expect(parseVerifierPackScope("ygl-v-core-aggregate")).toBe("global");
    expect(parseVerifierPackScope("ygl-v-pr-gate")).toBe("global");
    expect(parseVerifierPackScope("ygl-v-release-audit")).toBe("global");
    expect(parseVerifierPackScope("@my-repo/ygl-v-ui-views")).toBe("my-repo");
    expect(() => parseVerifierPackScope("ygl-v-unofficial")).toThrow(VerifierPackError);
    expect(() => parseVerifierPackScope("bad-prefix")).toThrow(VerifierPackError);

    expect(extractGitRepoName("git:org/my-repo")).toBe("my-repo");
    expect(extractGitRepoName("git:org/My-Repo.git")).toBe("my-repo");
    expect(extractGitRepoName("git:/")).toBe("");
    expect(extractGitRepoName("git:////")).toBe("");
    expect(extractGitRepoName("git:org/..")).toBe("");
    expect(extractGitRepoName("db:main")).toBe("");
  });

  it("registers signed packs idempotently, canonicalizes tags/specs, and refuses conflicting digest for same name@version", async () => {
    const { db, ds } = await openFixture();
    const fx1 = signedPackFixture({
      tags: { mode: ["tree", "gate", "tree"], domain: ["Frontend", "infra"], business: ["pr-review"] },
      specs: [
        { name: "z-leaf", spec_id: "spec_z", spec_version: 1, sha256: SPEC_SHA_2 },
        { name: "a-leaf", spec_id: "spec_a", spec_version: 3, sha256: SPEC_SHA_1 },
      ],
    });
    const first = await verifierPackRegister(ds, fx1.input, { key_table: TRUSTED_KEY_TABLE });
    expect(first.dup).toBe(false);
    expect(first.row.id).toBe(verifierPackId("ygl-v-core-aggregate", "1.0.0"));
    expect(first.row.scope).toBe("global");
    expect(first.row.tags).toEqual({ mode: ["gate", "tree"], domain: ["frontend", "infra"], business: ["pr-review"] });
    expect(first.row.specs.map((s) => s.name)).toEqual(["a-leaf", "z-leaf"]);
    expect(db.all("SELECT kind,entity_id FROM events WHERE kind='verifier.pack.register'")).toHaveLength(1);

    // Same name@version + same manifest_sha256 => idempotent dup: true, no duplicate audit event.
    const second = await verifierPackRegister(ds, fx1.input, { key_table: TRUSTED_KEY_TABLE });
    expect(second.dup).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(db.all("SELECT kind FROM events WHERE kind='verifier.pack.register'")).toHaveLength(1);

    // Same name@version + validly signed DIFFERENT canonical manifest => refused conflict (rc=2), original preserved.
    const fxConflict = signedPackFixture({
      tags: { mode: ["tree", "gate"], domain: ["frontend", "infra"], business: ["pr-review"] },
      specs: [{ name: "a-leaf", spec_id: "spec_a", spec_version: 3, sha256: SPEC_SHA_2 }],
    });
    await expect(verifierPackRegister(ds, fxConflict.input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "conflict" });
    const stored = await verifierPackShow(ds, { name: "ygl-v-core-aggregate", version: "1.0.0" });
    expect(stored?.manifest_sha256).toBe(fx1.manifest_sha256);
  });

  it("rejects malformed inputs (unknown mode, bad semver, duplicate spec names, bad contract)", async () => {
    const { ds } = await openFixture();
    await expect(verifierPackRegister(ds, signedPackFixture({ name: "ygl-v-not-global" }).input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackFixture({ version: "1.0" }).input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackFixture({ contract_version: "9.9" }).input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackFixture({ tags: { mode: ["unknown-mode" as any] } }).input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackFixture({
      specs: [
        { name: "dup", spec_id: "s1", spec_version: 1, sha256: SPEC_SHA_1 },
        { name: "dup", spec_id: "s2", spec_version: 1, sha256: SPEC_SHA_2 },
      ],
    }).input, { key_table: TRUSTED_KEY_TABLE })).rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackFixture({ specs: [] }).input, { key_table: TRUSTED_KEY_TABLE }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
  });

  it("resolves packs enforcing registration, active state, signature, manifest/engine/spec digests, and #213 P1 project scope", async () => {
    const { ds } = await openFixture();
    const uiFx = signedPackFixture({
      name: "@alpha/ygl-v-ui-check",
      version: "2.0.0",
      engine: "0.130.0",
      specs: [{ name: "views", spec_id: "spec_views", spec_version: 4, sha256: SPEC_SHA_1 }],
    });
    await verifierPackRegister(ds, uiFx.input, { key_table: TRUSTED_KEY_TABLE });
    await verifierPackRegister(ds, unsignedPackInput({
      name: "@alpha/ygl-v-dev-unsigned",
      version: "0.1.0",
    }), { allow_unsigned: true });

    const ok = await verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check",
      version: "2.0.0",
      target: "git:org/alpha.git",
      expected_manifest_sha256: uiFx.manifest_sha256,
      expected_engine: "0.130.0",
      expected_spec_digests: { views: SPEC_SHA_1 },
    });
    expect(ok.scope).toBe("alpha");

    await expect(verifierPackResolve(ds, { name: "ygl-v-pr-gate", version: "1.0.0" }))
      .rejects.toMatchObject({ rc: 1, reason: "not_registered" });

    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-dev-unsigned", version: "0.1.0" }))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });
    const dev = await verifierPackResolve(ds, {
      name: "@alpha/ygl-v-dev-unsigned", version: "0.1.0", require_signed: false,
    });
    expect(dev.signature_status).toBe("unsigned");

    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", expected_manifest_sha256: "c".repeat(64),
    })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", expected_engine: "0.125.0",
    })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", expected_spec_digests: { views: SPEC_SHA_2 },
    })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", expected_spec_digests: { missing: SPEC_SHA_1 },
    })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });

    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", target: "git:org/beta",
    })).rejects.toMatchObject({ rc: 2, reason: "cross_project" });
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", target: "git:org/..",
    })).rejects.toMatchObject({ rc: 2, reason: "invalid" });

    const r1 = await verifierPackRetire(ds, { name: "@alpha/ygl-v-ui-check", version: "2.0.0", reason: "superseded by 3.0.0" });
    expect(r1.dup).toBe(false);
    expect(r1.row.state).toBe("retired");
    expect(r1.row.note).toBe("superseded by 3.0.0");
    const r2 = await verifierPackRetire(ds, { name: "@alpha/ygl-v-ui-check", version: "2.0.0", reason: "repeat" });
    expect(r2.dup).toBe(true);
    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-ui-check", version: "2.0.0" }))
      .rejects.toMatchObject({ rc: 2, reason: "retired" });
    await expect(verifierPackRetire(ds, { name: "@alpha/ygl-v-ui-check", version: "2.0.0", reason: "  " }))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRetire(ds, { name: "ygl-v-pr-gate", version: "9.9.9", reason: "missing" }))
      .rejects.toMatchObject({ rc: 1, reason: "not_registered" });
  });

  it("lists and filters packs by scope, state, signature_status, mode, domain, and business", async () => {
    const { ds } = await openFixture();
    await verifierPackRegister(ds, signedPackFixture({
      name: "ygl-v-core-aggregate",
      version: "1.0.0",
      tags: { mode: ["tree"], domain: ["infra"], business: ["fleet"] },
    }).input, { key_table: TRUSTED_KEY_TABLE });
    await verifierPackRegister(ds, signedPackFixture({
      name: "@web/ygl-v-views",
      version: "1.0.0",
      tags: { mode: ["gate"], domain: ["frontend"], business: ["pr-review"] },
    }).input, { key_table: TRUSTED_KEY_TABLE });
    await verifierPackRegister(ds, unsignedPackInput({
      name: "@web/ygl-v-draft",
      version: "0.1.0",
      tags: { mode: ["patrol"], domain: ["frontend"], business: ["nightly"] },
    }), { allow_unsigned: true });
    await verifierPackRetire(ds, { name: "@web/ygl-v-draft", version: "0.1.0", reason: "obsolete" });

    expect((await verifierPackList(ds)).map((p) => p.name)).toEqual(["@web/ygl-v-draft", "@web/ygl-v-views", "ygl-v-core-aggregate"]);
    expect((await verifierPackList(ds, { scope: "global" })).map((p) => p.name)).toEqual(["ygl-v-core-aggregate"]);
    expect((await verifierPackList(ds, { scope: "web", state: "active" })).map((p) => p.name)).toEqual(["@web/ygl-v-views"]);
    expect((await verifierPackList(ds, { signature_status: "unsigned" })).map((p) => p.name)).toEqual(["@web/ygl-v-draft"]);
    expect((await verifierPackList(ds, { mode: "gate" })).map((p) => p.name)).toEqual(["@web/ygl-v-views"]);
    expect((await verifierPackList(ds, { domain: "frontend", business: "pr-review" })).map((p) => p.name)).toEqual(["@web/ygl-v-views"]);
    expect(await verifierPackShow(ds, { name: "ygl-v-pr-gate", version: "1.0.0" })).toBeNull();
  });
});

describe("verifierInstanceCreateBound (atomic S4 pack-bound instance creation)", () => {
  it("creates and idempotently updates an instance only when the registered pack passes all S4 checks", async () => {
    const { db, ds } = await openFixture();
    const fx = signedPackFixture({
      name: "@alpha/ygl-v-ui",
      version: "1.0.0",
      engine: "0.130.0",
      specs: [{ name: "views", spec_id: "spec_v1", spec_version: 1, sha256: SPEC_SHA_1 }],
    });
    await verifierPackRegister(ds, fx.input, { key_table: TRUSTED_KEY_TABLE });

    const inp = instanceInput("@alpha/ygl-v-ui", "1.0.0", "git:org/alpha");
    const first = await verifierInstanceCreateBound(ds, inp, {
      expected_manifest_sha256: fx.manifest_sha256,
      expected_engine: "0.130.0",
      expected_spec_digests: { views: SPEC_SHA_1 },
      key_table: TRUSTED_KEY_TABLE,
      canonical_manifest: fx.canonical,
    });
    expect(first.dup).toBe(false);
    expect(first.pack.id).toBe(verifierPackId("@alpha/ygl-v-ui", "1.0.0"));
    expect(first.row.binding_rev).toBe(1);

    const second = await verifierInstanceCreateBound(ds, { ...inp, owner: "node-b", schedule: "every:15m" });
    expect(second.dup).toBe(true);
    expect(second.updated).toEqual(["owner", "schedule"]);
    expect(second.row.owner).toBe("node-b");
    expect(second.row.binding_rev).toBe(2);
    expect(db.all("SELECT id FROM verifier_instances")).toHaveLength(1);
  });

  it("fails closed with zero rows and zero events on unregistered, unsigned, retired, digest-mismatch, cross-project, or bad-binding inputs", async () => {
    const { db, ds } = await openFixture();
    await verifierPackRegister(ds, unsignedPackInput({
      name: "@alpha/ygl-v-unsigned",
      version: "1.0.0",
    }), { allow_unsigned: true });
    await verifierPackRegister(ds, signedPackFixture({
      name: "@alpha/ygl-v-retired",
      version: "1.0.0",
    }).input, { key_table: TRUSTED_KEY_TABLE });
    await verifierPackRetire(ds, { name: "@alpha/ygl-v-retired", version: "1.0.0", reason: "old" });
    await verifierPackRegister(ds, signedPackFixture({
      name: "@alpha/ygl-v-active",
      version: "1.0.0",
      specs: [{ name: "views", spec_id: "spec_v1", spec_version: 1, sha256: SPEC_SHA_1 }],
    }).input, { key_table: TRUSTED_KEY_TABLE });

    const eventsBefore = db.all("SELECT id FROM events WHERE kind LIKE 'verifier.instance%'").length;

    await expect(verifierInstanceCreateBound(ds, instanceInput("ygl-v-pr-gate", "1.0.0", "git:org/alpha")))
      .rejects.toMatchObject({ rc: 1, reason: "not_registered" });
    await expect(verifierInstanceCreateBound(ds, instanceInput("@alpha/ygl-v-unsigned", "1.0.0", "git:org/alpha")))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });
    await expect(verifierInstanceCreateBound(ds, instanceInput("@alpha/ygl-v-retired", "1.0.0", "git:org/alpha")))
      .rejects.toMatchObject({ rc: 2, reason: "retired" });
    await expect(verifierInstanceCreateBound(ds, instanceInput("@alpha/ygl-v-active", "1.0.0", "git:org/beta")))
      .rejects.toMatchObject({ rc: 2, reason: "cross_project" });
    await expect(verifierInstanceCreateBound(ds, instanceInput("@alpha/ygl-v-active", "1.0.0", "git:org/alpha"), {
      expected_spec_digests: { views: SPEC_SHA_2 },
    })).rejects.toMatchObject({ rc: 2, reason: "digest_mismatch" });
    await expect(verifierInstanceCreateBound(ds, {
      ...instanceInput("@alpha/ygl-v-active", "1.0.0", "git:org/alpha"),
      binding: "not-json",
    })).rejects.toMatchObject({ rc: 2, reason: "invalid" });

    expect(db.all("SELECT id FROM verifier_instances")).toEqual([]);
    expect(db.all("SELECT id FROM events WHERE kind LIKE 'verifier.instance%'")).toHaveLength(eventsBefore);
  });
});

describe("PostgreSQL dialect & row-locking SQL verification (mock PG)", () => {
  it("uses $N placeholders, FOR UPDATE / ON CONFLICT on register, and FOR SHARE + lease revocation on bound instance create", async () => {
    const queries: string[] = [];
    const fx = signedPackFixture({
      name: "ygl-v-pr-gate",
      tags: { mode: ["gate"], domain: [], business: [] },
      specs: [{ name: "gate", spec_id: "spec_g1", spec_version: 1, sha256: SPEC_SHA_1 }],
    });
    const packRow = {
      id: verifierPackId("ygl-v-pr-gate", "1.0.0"),
      name: "ygl-v-pr-gate",
      version: "1.0.0",
      scope: "global",
      manifest_sha256: fx.manifest_sha256,
      engine: "0.130.0",
      contract_version: "1.3",
      tags_json: JSON.stringify({ mode: ["gate"], domain: [], business: [] }),
      specs_json: JSON.stringify([{ name: "gate", spec_id: "spec_g1", spec_version: 1, sha256: SPEC_SHA_1 }]),
      signing_key_id: fx.key_id,
      signature: fx.input.signature!,
      signature_status: "verified",
      state: "active",
      note: "",
      created: "2026-12-06T00:00:00.000Z",
      updated: "2026-12-06T00:00:00.000Z",
    };
    const existingInst = {
      id: "vi_existing",
      identity_sha256: "b".repeat(64),
      kind: "pack",
      pack: "ygl-v-pr-gate",
      pack_version: "1.0.0",
      binding: JSON.stringify({ target: "git:org/app", rev: "main", params: {} }),
      owner: "node-old",
      schedule: "manual",
      state: "active",
      note: "",
      created: "2026-12-06T00:00:00.000Z",
      updated: "2026-12-06T00:00:00.000Z",
      incarnation: "inc_abc",
      binding_rev: 1,
    };

    let registered = false;
    const insertedEvents: Array<Record<string, any>> = [];
    const mgr: any = {
      connection: { options: { type: "postgres" } },
      async insert(_entity: any, row: Record<string, any>) {
        insertedEvents.push(row);
        return { identifiers: [{ id: row.id }] };
      },
      async query(sql: string) {
        queries.push(sql);
        expect(sql).not.toContain("?");
        if (/SELECT \* FROM verifier_packs WHERE name=\$1 AND version=\$2 FOR UPDATE/.test(sql)) {
          return registered ? [packRow] : [];
        }
        if (/INSERT INTO verifier_packs/.test(sql)) {
          registered = true;
          return [packRow];
        }
        if (/SELECT \* FROM verifier_packs WHERE name=\$1 AND version=\$2 FOR SHARE/.test(sql)) {
          return [packRow];
        }
        if (/SELECT \* FROM verifier_instances WHERE identity_sha256=\$1 FOR UPDATE/.test(sql)) {
          return [existingInst];
        }
        if (/SELECT generation::text AS generation,holder FROM verifier_leases WHERE instance_id=\$1 FOR UPDATE/.test(sql)) {
          return [{ generation: "3", holder: "node-old" }];
        }
        if (/UPDATE verifier_leases SET generation=generation\+1/.test(sql)) {
          return [[{ generation: "4" }], 1];
        }
        if (/SELECT \* FROM verifier_instances WHERE id=\$1/.test(sql)) {
          return [{ ...existingInst, owner: "node-new", binding_rev: 2 }];
        }
        return [];
      },
    };
    const fakePgDs: any = {
      options: { type: "postgres" },
      query: mgr.query.bind(mgr),
      transaction: (fn: (m: any) => Promise<any>) => fn(mgr),
    };

    const reg = await verifierPackRegister(fakePgDs, fx.input, { key_table: TRUSTED_KEY_TABLE });
    expect(reg.dup).toBe(false);
    expect(queries.some((s) => s.includes("ON CONFLICT (name, version) DO NOTHING RETURNING *"))).toBe(true);

    const bound = await verifierInstanceCreateBound(fakePgDs, {
      ...instanceInput("ygl-v-pr-gate", "1.0.0", "git:org/app"),
      id: "vi_existing",
      identity_sha256: "b".repeat(64),
      owner: "node-new",
      schedule: "manual",
    }, { key_table: TRUSTED_KEY_TABLE, canonical_manifest: fx.canonical });
    expect(bound.dup).toBe(true);
    expect(bound.updated).toEqual(["owner"]);
    expect(queries.some((s) => s.includes("verifier_packs WHERE name=$1 AND version=$2 FOR SHARE"))).toBe(true);
    expect(queries.some((s) => s.includes("UPDATE verifier_leases SET generation=generation+1"))).toBe(true);
    expect(insertedEvents.map((e) => e.kind)).toEqual(["verifier.pack.register", "verifier.lease.revoke", "verifier.instance.update"]);
  });

  it("unifies #366 D3 owner_active_quota inside verifierInstanceCreateBound transaction", async () => {
    const { db, ds } = await openFixture();
    const fx = signedPackFixture();
    await verifierPackRegister(ds, fx.input, { key_table: TRUSTED_KEY_TABLE });

    const inst = (tag: string, owner: string, state: string) => ({
      ...instanceInput("ygl-v-core-aggregate", "1.0.0", `git:org/${tag}`),
      id: `vi_quota_${tag}`,
      identity_sha256: createHash("sha256").update(`quota:${tag}`).digest("hex"),
      owner,
      state,
    });

    await expect(
      verifierInstanceCreateBound(ds, inst("q0", "alice", "active"), {
        key_table: TRUSTED_KEY_TABLE,
        owner_active_quota: 0,
      })
    ).rejects.toMatchObject({ rc: 2, reason: "invalid" });

    const first = await verifierInstanceCreateBound(ds, inst("q1", "alice", "active"), {
      key_table: TRUSTED_KEY_TABLE,
      owner_active_quota: 1,
    });
    expect(first.dup).toBe(false);

    // Second distinct active instance for alice hits quota (rc=1, quota_exceeded) with zero row written
    await expect(
      verifierInstanceCreateBound(ds, inst("q2", "alice", "active"), {
        key_table: TRUSTED_KEY_TABLE,
        owner_active_quota: 1,
      })
    ).rejects.toMatchObject({ rc: 1, reason: "quota_exceeded" });

    // Draft instance is not blocked by active quota
    const draft = await verifierInstanceCreateBound(ds, inst("q2", "alice", "draft"), {
      key_table: TRUSTED_KEY_TABLE,
      owner_active_quota: 1,
    });
    expect(draft.row.state).toBe("draft");

    // Reassigning an active instance to bob when bob is already at quota=1 fails closed
    await verifierInstanceCreateBound(ds, inst("q3", "bob", "active"), {
      key_table: TRUSTED_KEY_TABLE,
      owner_active_quota: 1,
    });
    await expect(
      verifierInstanceCreateBound(ds, inst("q1", "bob", "active"), {
        key_table: TRUSTED_KEY_TABLE,
        owner_active_quota: 1,
      })
    ).rejects.toMatchObject({ rc: 1, reason: "quota_exceeded" });

    expect(db.all("SELECT id,owner,state FROM verifier_instances ORDER BY created ASC")).toHaveLength(3);
  });
});
