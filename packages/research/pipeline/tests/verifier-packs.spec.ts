import { afterEach, describe, expect, it } from "vitest";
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
  VerifierPackError,
  extractGitRepoName,
  parseVerifierPackScope,
  verifierInstanceCreateBound,
  verifierPackId,
  verifierPackList,
  verifierPackRegister,
  verifierPackResolve,
  verifierPackRetire,
  verifierPackShow,
  type VerifierPackRegisterInput,
} from "../src/verifier-packs";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SPEC_SHA_1 = "1".repeat(64);
const SPEC_SHA_2 = "2".repeat(64);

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

function signedPackInput(overrides: Partial<VerifierPackRegisterInput> = {}): VerifierPackRegisterInput {
  return {
    name: "ygl-v-core-aggregate",
    version: "1.0.0",
    manifest_sha256: SHA_A,
    engine: "0.126.0",
    contract_version: "1.3",
    tags: { mode: ["tree", "gate"], domain: ["verification-infra"], business: ["any"] },
    specs: [
      { name: "aggregate", spec_id: "spec_agg001", spec_version: 2, sha256: SPEC_SHA_1 },
    ],
    signing_key_id: "key-prod-1",
    signature: "ed25519:deadbeef01",
    signature_status: "verified",
    note: "official aggregate pack",
    ...overrides,
  };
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

  it("upgrades a v18 workspace to the exact same verifier_packs structure as a fresh v19 DB", () => {
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
    const root = mkdtempSync(join(process.cwd(), "tmp/pack-v18-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const upgradedFile = join(root, "upgraded.db");
    const freshFile = join(root, "fresh.db");

    // Seed a realistic v18 database (no verifier_packs table or index, user_version=18).
    const native = new Sqlite(upgradedFile);
    try {
      const v18Sql = SCHEMA_SQL
        .replace(/CREATE TABLE IF NOT EXISTS verifier_packs [^\n]+\n/, "")
        .replace(/CREATE INDEX IF NOT EXISTS idx_verifier_packs_scope [^\n]+\n/, "");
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
      expect(SCHEMA_VERSION).toBe(19);
      expect(upgraded.get("PRAGMA user_version")).toEqual({ user_version: 19 });
      expect(packShape(upgraded)).toEqual(expected);
      expect(expected.columns.map((c: any) => c.name)).toHaveLength(16);
      expect(expected.indexes.some((i: any) => i.name === "idx_verifier_packs_scope")).toBe(true);
      expect(expected.indexes.some((i: any) => i.unique === 1)).toBe(true);
      expect(upgraded.get("SELECT id,name FROM projects WHERE id='p1'")).toEqual({ id: "p1", name: "kept" });
      expect(upgraded.all("SELECT version,note FROM schema_migrations WHERE backend='sqlite' AND version=18")).toEqual([{ version: 18, note: "v18 fixture" }]);
      expect(upgraded.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=19")).toHaveLength(1);
    } finally {
      upgraded.closeStrict();
    }

    // Reopening is idempotent.
    const reopened = new DB(upgradedFile, { managed: true });
    try {
      expect(packShape(reopened)).toEqual(expected);
      expect(reopened.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=19")).toHaveLength(1);
    } finally {
      reopened.closeStrict();
    }
  });

  it("includes verifier_packs in MIRROR_TABLES, CORE_ENTITY_MANIFEST, Store/AsyncStore stats, and db export round-trip", async () => {
    expect(MIRROR_TABLES).toContain("verifier_packs");
    expect(CORE_ENTITY_MANIFEST.entities).toContainEqual({ key: "VerifierPack", table: "verifier_packs" });

    const { root, db, ds } = await openFixture();
    const reg = await verifierPackRegister(ds, signedPackInput());
    expect(reg.dup).toBe(false);

    // Sync Store.stats() and AsyncResearchStore.stats() both count verifier_packs accurately.
    const store = new Store(db);
    expect(store.stats().verifier_packs).toBe(1);
    const astore = new AsyncResearchStore(db);
    expect((await astore.stats()).verifier_packs).toBe(1);

    // db export dumps both DDL and verifier_packs rows, and replays cleanly into a fresh SQLite DB.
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
      const rows = replayed.prepare("SELECT id,name,version,scope,manifest_sha256,signature_status,state FROM verifier_packs").all();
      expect(rows).toEqual([{
        id: reg.row.id,
        name: "ygl-v-core-aggregate",
        version: "1.0.0",
        scope: "global",
        manifest_sha256: SHA_A,
        signature_status: "verified",
        state: "active",
      }]);
    } finally {
      replayed.close();
    }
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
    const first = await verifierPackRegister(ds, signedPackInput({
      tags: { mode: ["tree", "gate", "tree"], domain: ["Frontend", "infra"], business: ["pr-review"] },
      specs: [
        { name: "z-leaf", spec_id: "spec_z", spec_version: 1, sha256: SPEC_SHA_2 },
        { name: "a-leaf", spec_id: "spec_a", spec_version: 3, sha256: SPEC_SHA_1 },
      ],
    }));
    expect(first.dup).toBe(false);
    expect(first.row.id).toBe(verifierPackId("ygl-v-core-aggregate", "1.0.0"));
    expect(first.row.scope).toBe("global");
    expect(first.row.tags).toEqual({ mode: ["gate", "tree"], domain: ["frontend", "infra"], business: ["pr-review"] });
    expect(first.row.specs.map((s) => s.name)).toEqual(["a-leaf", "z-leaf"]);

    const eventsAfterFirst = db.all("SELECT kind,entity_id FROM events WHERE kind='verifier.pack.register'");
    expect(eventsAfterFirst).toHaveLength(1);

    // Same name@version + same manifest_sha256 => idempotent dup: true, no duplicate audit event.
    const second = await verifierPackRegister(ds, signedPackInput());
    expect(second.dup).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(db.all("SELECT kind FROM events WHERE kind='verifier.pack.register'")).toHaveLength(1);

    // Same name@version + different manifest_sha256 => refused conflict (rc=2), original preserved.
    await expect(verifierPackRegister(ds, signedPackInput({ manifest_sha256: SHA_B })))
      .rejects.toMatchObject({ rc: 2, reason: "conflict" });
    const stored = await verifierPackShow(ds, { name: "ygl-v-core-aggregate", version: "1.0.0" });
    expect(stored?.manifest_sha256).toBe(SHA_A);
  });

  it("enforces signature gate on registration (unsigned refused by default; invalid/untrusted always refused)", async () => {
    const { ds } = await openFixture();
    // Default rejects unsigned.
    await expect(verifierPackRegister(ds, signedPackInput({
      signature_status: "unsigned", signing_key_id: "", signature: "",
    }))).rejects.toMatchObject({ rc: 2, reason: "unsigned" });

    // Verified without key_id or signature is invalid.
    await expect(verifierPackRegister(ds, signedPackInput({
      signature_status: "verified", signing_key_id: "", signature: "sig",
    }))).rejects.toMatchObject({ rc: 2, reason: "invalid" });

    // invalid / untrusted are refused EVEN when allow_unsigned=true.
    await expect(verifierPackRegister(ds, signedPackInput({ signature_status: "invalid" }), { allow_unsigned: true }))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });
    await expect(verifierPackRegister(ds, signedPackInput({ signature_status: "untrusted" }), { allow_unsigned: true }))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });

    // Explicit allow_unsigned=true permits local unsigned registration.
    const local = await verifierPackRegister(ds, signedPackInput({
      name: "@demo/ygl-v-local-check",
      signature_status: "unsigned",
      signing_key_id: "",
      signature: "",
    }), { allow_unsigned: true });
    expect(local.dup).toBe(false);
    expect(local.row.signature_status).toBe("unsigned");
    expect(local.row.scope).toBe("demo");
  });

  it("rejects malformed inputs (unknown mode, bad semver, duplicate spec names, bad contract)", async () => {
    const { ds } = await openFixture();
    await expect(verifierPackRegister(ds, signedPackInput({ name: "ygl-v-not-global" })))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackInput({ version: "1.0" })))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackInput({ contract_version: "9.9" })))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackInput({ tags: { mode: ["unknown-mode" as any] } })))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackInput({
      specs: [
        { name: "dup", spec_id: "s1", spec_version: 1, sha256: SPEC_SHA_1 },
        { name: "dup", spec_id: "s2", spec_version: 1, sha256: SPEC_SHA_2 },
      ],
    }))).rejects.toMatchObject({ rc: 2, reason: "invalid" });
    await expect(verifierPackRegister(ds, signedPackInput({ specs: [] })))
      .rejects.toMatchObject({ rc: 2, reason: "invalid" });
  });

  it("resolves packs enforcing registration, active state, signature, manifest/engine/spec digests, and #213 P1 project scope", async () => {
    const { ds } = await openFixture();
    await verifierPackRegister(ds, signedPackInput({
      name: "@alpha/ygl-v-ui-check",
      version: "2.0.0",
      manifest_sha256: SHA_A,
      engine: "0.126.0",
      specs: [{ name: "views", spec_id: "spec_views", spec_version: 4, sha256: SPEC_SHA_1 }],
    }));
    await verifierPackRegister(ds, signedPackInput({
      name: "@alpha/ygl-v-dev-unsigned",
      version: "0.1.0",
      manifest_sha256: SHA_B,
      signature_status: "unsigned",
      signing_key_id: "",
      signature: "",
    }), { allow_unsigned: true });

    // Happy path with all pins + matching project target.
    const ok = await verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check",
      version: "2.0.0",
      target: "git:org/alpha.git",
      expected_manifest_sha256: SHA_A,
      expected_engine: "0.126.0",
      expected_spec_digests: { views: SPEC_SHA_1 },
    });
    expect(ok.scope).toBe("alpha");

    // Unregistered pack => rc=1 not_registered.
    await expect(verifierPackResolve(ds, { name: "ygl-v-pr-gate", version: "1.0.0" }))
      .rejects.toMatchObject({ rc: 1, reason: "not_registered" });

    // Unsigned pack => refused by default, allowed when require_signed=false.
    await expect(verifierPackResolve(ds, { name: "@alpha/ygl-v-dev-unsigned", version: "0.1.0" }))
      .rejects.toMatchObject({ rc: 2, reason: "unsigned" });
    const dev = await verifierPackResolve(ds, {
      name: "@alpha/ygl-v-dev-unsigned", version: "0.1.0", require_signed: false,
    });
    expect(dev.signature_status).toBe("unsigned");

    // Digest / engine / spec pin mismatches => rc=2 digest_mismatch.
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", expected_manifest_sha256: SHA_C,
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

    // #213 P1 cross-project refusal + malformed git target fail-closed refusal.
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", target: "git:org/beta",
    })).rejects.toMatchObject({ rc: 2, reason: "cross_project" });
    await expect(verifierPackResolve(ds, {
      name: "@alpha/ygl-v-ui-check", version: "2.0.0", target: "git:org/..",
    })).rejects.toMatchObject({ rc: 2, reason: "invalid" });

    // Retire => subsequent resolve refuses with rc=2 retired; repeat retire is idempotent.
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
    await verifierPackRegister(ds, signedPackInput({
      name: "ygl-v-core-aggregate",
      version: "1.0.0",
      tags: { mode: ["tree"], domain: ["infra"], business: ["fleet"] },
    }));
    await verifierPackRegister(ds, signedPackInput({
      name: "@web/ygl-v-views",
      version: "1.0.0",
      manifest_sha256: SHA_B,
      tags: { mode: ["gate"], domain: ["frontend"], business: ["pr-review"] },
    }));
    await verifierPackRegister(ds, signedPackInput({
      name: "@web/ygl-v-draft",
      version: "0.1.0",
      manifest_sha256: SHA_C,
      tags: { mode: ["patrol"], domain: ["frontend"], business: ["nightly"] },
      signature_status: "unsigned",
      signing_key_id: "",
      signature: "",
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
    await verifierPackRegister(ds, signedPackInput({
      name: "@alpha/ygl-v-ui",
      version: "1.0.0",
      manifest_sha256: SHA_A,
      engine: "0.126.0",
      specs: [{ name: "views", spec_id: "spec_v1", spec_version: 1, sha256: SPEC_SHA_1 }],
    }));

    const inp = instanceInput("@alpha/ygl-v-ui", "1.0.0", "git:org/alpha");
    const first = await verifierInstanceCreateBound(ds, inp, {
      expected_manifest_sha256: SHA_A,
      expected_engine: "0.126.0",
      expected_spec_digests: { views: SPEC_SHA_1 },
    });
    expect(first.dup).toBe(false);
    expect(first.pack.id).toBe(verifierPackId("@alpha/ygl-v-ui", "1.0.0"));
    expect(first.row.binding_rev).toBe(1);

    // Idempotent repeat updates mutable owner & bumps binding_rev.
    const second = await verifierInstanceCreateBound(ds, { ...inp, owner: "node-b", schedule: "every:15m" });
    expect(second.dup).toBe(true);
    expect(second.updated).toEqual(["owner", "schedule"]);
    expect(second.row.owner).toBe("node-b");
    expect(second.row.binding_rev).toBe(2);
    expect(db.all("SELECT id FROM verifier_instances")).toHaveLength(1);
  });

  it("fails closed with zero rows and zero events on unregistered, unsigned, retired, digest-mismatch, cross-project, or bad-binding inputs", async () => {
    const { db, ds } = await openFixture();
    await verifierPackRegister(ds, signedPackInput({
      name: "@alpha/ygl-v-unsigned",
      version: "1.0.0",
      manifest_sha256: SHA_A,
      signature_status: "unsigned",
      signing_key_id: "",
      signature: "",
    }), { allow_unsigned: true });
    await verifierPackRegister(ds, signedPackInput({
      name: "@alpha/ygl-v-retired",
      version: "1.0.0",
      manifest_sha256: SHA_B,
    }));
    await verifierPackRetire(ds, { name: "@alpha/ygl-v-retired", version: "1.0.0", reason: "old" });
    await verifierPackRegister(ds, signedPackInput({
      name: "@alpha/ygl-v-active",
      version: "1.0.0",
      manifest_sha256: SHA_C,
      specs: [{ name: "views", spec_id: "spec_v1", spec_version: 1, sha256: SPEC_SHA_1 }],
    }));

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
    const packRow = {
      id: verifierPackId("ygl-v-pr-gate", "1.0.0"),
      name: "ygl-v-pr-gate",
      version: "1.0.0",
      scope: "global",
      manifest_sha256: SHA_A,
      engine: "0.126.0",
      contract_version: "1.3",
      tags_json: JSON.stringify({ mode: ["gate"], domain: [], business: [] }),
      specs_json: JSON.stringify([{ name: "gate", spec_id: "spec_g1", spec_version: 1, sha256: SPEC_SHA_1 }]),
      signing_key_id: "key-1",
      signature: "ed25519:sig",
      signature_status: "verified",
      state: "active",
      note: "",
      created: "2026-12-06T00:00:00.000Z",
      updated: "2026-12-06T00:00:00.000Z",
    };
    const existingInst = {
      id: "vi_existing",
      identity_sha256: SHA_B,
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

    const reg = await verifierPackRegister(fakePgDs, signedPackInput({
      name: "ygl-v-pr-gate",
      specs: [{ name: "gate", spec_id: "spec_g1", spec_version: 1, sha256: SPEC_SHA_1 }],
    }));
    expect(reg.dup).toBe(false);
    expect(queries.some((s) => s.includes("ON CONFLICT (name, version) DO NOTHING RETURNING *"))).toBe(true);

    const bound = await verifierInstanceCreateBound(fakePgDs, {
      ...instanceInput("ygl-v-pr-gate", "1.0.0", "git:org/app"),
      id: "vi_existing",
      identity_sha256: SHA_B,
      owner: "node-new",
      schedule: "manual",
    });
    expect(bound.dup).toBe(true);
    expect(bound.updated).toEqual(["owner"]);
    expect(queries.some((s) => s.includes("verifier_packs WHERE name=$1 AND version=$2 FOR SHARE"))).toBe(true);
    expect(queries.some((s) => s.includes("UPDATE verifier_leases SET generation=generation+1"))).toBe(true);
    expect(insertedEvents.map((e) => e.kind)).toEqual(["verifier.pack.register", "verifier.lease.revoke", "verifier.instance.update"]);
  });
});
