/**
 * #205 S4 (Slice 3) CLI wiring suite:
 *  - `verify pack register|list|show|retire` (SQLite bundled CLI, Ed25519 + key table + fail-closed gates)
 *  - `verify instance create --require-registered-pack` (live `--keys` trust re-check, digest/engine pins,
 *    retired pack/key refusal, unsigned opt-in, and unified #366 D3 owner active quota)
 *  - DB-free `verify pack lint|inspect|discover` isolation preserved
 *  - I/O-free preflight (`rc=2` before workspace/PG open)
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  fingerprintOfRawPublicKey,
  privateKeyFromSeed,
  SIGNING_SCHEME,
  type SigningKeyTable,
} from "../../../verify/core/src/signature";
import {
  manifestDigest,
  PACK_CONTRACT,
  packPreflight,
  signPackManifest,
} from "../src/verify-pack";
import { instancePreflight } from "../src/verify-instance";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1", ...extraEnv },
  });
}

function makeKeyTable(seedByte = 11, retired_at?: string): { seed: Buffer; keyId: string; table: SigningKeyTable } {
  const seed = Buffer.alloc(32, seedByte);
  const { rawPublicKey } = privateKeyFromSeed(seed);
  const keyId = fingerprintOfRawPublicKey(rawPublicKey);
  return {
    seed,
    keyId,
    table: {
      scheme: SIGNING_SCHEME,
      keys: {
        [keyId]: {
          public_key: rawPublicKey.toString("hex"),
          created: "2026-12-01T00:00:00Z",
          ...(retired_at ? { retired_at } : {}),
        },
      },
    },
  };
}

function writePackDir(
  dir: string,
  specContent: string,
  overrides: Record<string, unknown> = {},
  seed?: Buffer
): { doc: Record<string, unknown>; manifestSha: string } {
  mkdirSync(join(dir, "specs"), { recursive: true });
  writeFileSync(join(dir, "specs", "main.json"), specContent);
  const doc: Record<string, unknown> = {
    contract: PACK_CONTRACT,
    pack: "ygl-v-core-aggregate",
    version: "1.0.0",
    engine: "0.130.0",
    contract_version: "1.2",
    tags: { domain: ["verification-infra", "ci-quality"], business: ["pr-review"], mode: ["tree", "gate"] },
    specs: [
      {
        name: "main",
        spec_id: "spec_s4_cli_1",
        spec_version: 1,
        sha256: sha256(specContent),
        file: "specs/main.json",
        requires: { min_rows: 1 },
      },
    ],
    nodes: [{ id: "root", spec: "main" }],
    ...overrides,
  };
  if (seed) doc.signature = signPackManifest(doc, seed);
  writeFileSync(join(dir, "pack.json"), JSON.stringify(doc, null, 2));
  return { doc, manifestSha: manifestDigest(doc).sha256 };
}

describe("#205 S4 Slice 3 preflight (I/O-free rc=2)", () => {
  it("validates pack register|list|show|retire and instance --require-registered-pack preflight", () => {
    // Pack registry preflight
    expect(packPreflight(["register", "./p"], {})).toMatch(/requires --keys/);
    expect(packPreflight(["register", "./p"], { keys: "k.json" })).toBeNull();
    expect(packPreflight(["register", "./p"], { "allow-unsigned": true })).toBeNull();
    expect(packPreflight(["register", "./p"], { "allow-unsigned": "yes" })).toMatch(/takes no value/);
    expect(packPreflight(["register"], { keys: "k.json" })).toMatch(/needs <pack-dir\|pack\.json>/);
    expect(packPreflight(["register", "./p", "./extra"], { keys: "k.json" })).toMatch(/single <pack-dir\|pack\.json>/);
    expect(packPreflight(["register", "./p"], { keys: "k.json", target: "git:o/r" })).toMatch(/--target does not apply/);

    expect(packPreflight(["list"], {})).toBeNull();
    expect(packPreflight(["list"], { scope: "global", state: "active", "signature-status": "verified", tag: ["mode=gate", "domain=ci"] })).toBeNull();
    expect(packPreflight(["list", "extra"], {})).toMatch(/takes no positional/);
    expect(packPreflight(["list"], { state: "bogus" })).toMatch(/--state must be one of/);
    expect(packPreflight(["list"], { "signature-status": "bogus" })).toMatch(/--signature-status must be one of/);

    expect(packPreflight(["show", "ygl-v-core-aggregate@1.0.0"], {})).toBeNull();
    expect(packPreflight(["show", "@demo/ygl-v-gate@2.3.4"], {})).toBeNull();
    expect(packPreflight(["show"], {})).toMatch(/needs <name@version>/);
    expect(packPreflight(["show", "ygl-v-unofficial@1.0.0"], {})).toMatch(/reserved for global packs/);
    expect(packPreflight(["show", "ygl-v-core-aggregate@bad"], {})).toMatch(/semver/);

    expect(packPreflight(["retire", "ygl-v-core-aggregate@1.0.0"], { reason: "superseded" })).toBeNull();
    expect(packPreflight(["retire", "ygl-v-core-aggregate@1.0.0"], {})).toMatch(/needs --reason/);
    expect(packPreflight(["retire", "bad-ref"], { reason: "why" })).toMatch(/<name>@<version>/);

    // Instance --require-registered-pack preflight
    const baseInst = { pack: "ygl-v-core-aggregate@1.0.0", target: "git:org/repo", owner: "alice" };
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true })).toMatch(/requires --keys/);
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true, keys: "k.json" })).toBeNull();
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true, "allow-unsigned": true })).toBeNull();
    expect(instancePreflight(["create"], { ...baseInst, keys: "k.json" })).toMatch(/only applies with --require-registered-pack/);
    expect(instancePreflight(["create"], { ...baseInst, "allow-unsigned": true })).toMatch(/only applies with --require-registered-pack/);
    expect(instancePreflight(["create"], { ...baseInst, "expect-manifest": "a".repeat(64) })).toMatch(/only applies with --require-registered-pack/);
    expect(instancePreflight(["create"], { ...baseInst, "expect-engine": "0.130.0" })).toMatch(/only applies with --require-registered-pack/);
    expect(instancePreflight(["create"], { ...baseInst, "expect-spec": `main=${"a".repeat(64)}` })).toMatch(/only applies with --require-registered-pack/);
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": "yes", keys: "k.json" })).toMatch(/takes no value/);
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true, keys: "k.json", "expect-manifest": "bad" })).toMatch(/64 hex/);
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true, keys: "k.json", "expect-engine": "1.2" })).toMatch(/MAJOR\.MINOR\.PATCH/);
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true, keys: "k.json", "expect-spec": `main=${"a".repeat(64)}` })).toBeNull();
    expect(instancePreflight(["create"], { ...baseInst, "require-registered-pack": true, keys: "k.json", "expect-spec": "main=bad" })).toMatch(/64 hex/);
  });

  it.skipIf(!existsSync(BIN))("refuses missing --keys on pack register & bound instance create with rc=2 BEFORE DB open", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s4-cli-pre-"));
    try {
      const r1 = runCli(empty, ["verify", "pack", "register", "./nonexistent", "--json"]);
      expect(r1.status).toBe(2);
      expect(JSON.parse(r1.stdout).error).toMatch(/requires --keys/);
      expect(readdirSync(empty)).toEqual([]);

      const r2 = runCli(empty, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo",
        "--owner", "alice",
        "--require-registered-pack",
        "--json",
      ]);
      expect(r2.status).toBe(2);
      expect(JSON.parse(r2.stdout).error).toMatch(/requires --keys/);
      expect(readdirSync(empty)).toEqual([]);

      // DB-free verify pack discover STILL touches zero workspace files even under unreachable YGL_DB_URL
      const r3 = runCli(empty, ["verify", "pack", "discover", "--dir", empty, "--json"], {
        YGL_DB_URL: "postgres://invalid.local:1/none",
      });
      expect(r3.status).toBe(0);
      expect(JSON.parse(r3.stdout).read_only).toBe(true);
      expect(readdirSync(empty)).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("#205 S4 Slice 3 bundled CLI E2E (SQLite): pack registry & bound instance creation", () => {
  it.skipIf(!existsSync(BIN))("registers, lists, shows, retires packs and enforces cryptographic + conflict + lint gates", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-cli-reg-"));
    const home = join(dir, "home");
    try {
      expect(runCli(home, ["db", "init", "--json"]).status).toBe(0);

      const goodKey = makeKeyTable(21);
      const retiredKey = makeKeyTable(21, "2026-12-05T00:00:00Z");
      const otherKey = makeKeyTable(22);
      const keysFile = join(dir, "keys.json");
      const retiredKeysFile = join(dir, "keys-retired.json");
      const otherKeysFile = join(dir, "keys-other.json");
      writeFileSync(keysFile, JSON.stringify(goodKey.table, null, 2));
      writeFileSync(retiredKeysFile, JSON.stringify(retiredKey.table, null, 2));
      writeFileSync(otherKeysFile, JSON.stringify(otherKey.table, null, 2));

      const signedDir = join(dir, "signed-global");
      const { manifestSha } = writePackDir(signedDir, '{"v":1}', {}, goodKey.seed);

      // 1. Register signed global pack with live keys -> rc=0, verified
      const reg1 = runCli(home, ["verify", "pack", "register", signedDir, "--keys", keysFile, "--note", "release-v1", "--json"]);
      expect(reg1.status).toBe(0);
      const p1 = JSON.parse(reg1.stdout);
      expect(p1.name).toBe("ygl-v-core-aggregate");
      expect(p1.version).toBe("1.0.0");
      expect(p1.scope).toBe("global");
      expect(p1.signature_status).toBe("verified");
      expect(p1.signing_key_id).toBe(goodKey.keyId);
      expect(p1.manifest_sha256).toBe(manifestSha);
      expect(p1.specs[0].requires).toEqual({ min_rows: 1 });
      expect(p1.note).toBe("release-v1");
      expect(p1.duplicate).toBeUndefined();

      // 2. Idempotent repeat -> rc=0, duplicate: true
      const regDup = runCli(home, ["verify", "pack", "register", signedDir, "--keys", keysFile, "--json"]);
      expect(regDup.status).toBe(0);
      expect(JSON.parse(regDup.stdout).duplicate).toBe(true);

      // 3. Conflict: same name@version with different manifest content -> rc=2, reason: conflict
      const conflictDir = join(dir, "conflict-global");
      writePackDir(conflictDir, '{"v":2}', {}, goodKey.seed);
      const regConflict = runCli(home, ["verify", "pack", "register", conflictDir, "--keys", keysFile, "--json"]);
      expect(regConflict.status).toBe(2);
      expect(JSON.parse(regConflict.stdout).reason).toBe("conflict");

      // 4. Forged / untrusted / retired key -> rc=2, zero DB writes
      const otherPackDir = join(dir, "other-pack");
      writePackDir(otherPackDir, '{"v":1}', { pack: "@demo-repo/ygl-v-sec", version: "1.0.0" }, goodKey.seed);
      const regUntrusted = runCli(home, ["verify", "pack", "register", otherPackDir, "--keys", otherKeysFile, "--json"]);
      expect(regUntrusted.status).toBe(2);
      expect(JSON.parse(regUntrusted.stdout).reason).toBe("untrusted");

      const regRetiredKey = runCli(home, ["verify", "pack", "register", otherPackDir, "--keys", retiredKeysFile, "--json"]);
      expect(regRetiredKey.status).toBe(2);
      expect(JSON.parse(regRetiredKey.stdout).reason).toBe("untrusted");

      // Signed pack with --allow-unsigned and NO --keys MUST STILL FAIL CLOSED!
      const regSignedNoKeys = runCli(home, ["verify", "pack", "register", otherPackDir, "--allow-unsigned", "--json"]);
      expect(regSignedNoKeys.status).toBe(2);
      expect(JSON.parse(regSignedNoKeys.stdout).reason).toBe("untrusted");

      // Tampered on-disk spec file -> lint fails with rc=1, zero DB writes
      const tamperedDir = join(dir, "tampered-spec");
      writePackDir(tamperedDir, '{"v":1}', { pack: "@demo-repo/ygl-v-tampered", version: "1.0.0" }, goodKey.seed);
      writeFileSync(join(tamperedDir, "specs", "main.json"), '{"v":"TAMPERED"}');
      const regTampered = runCli(home, ["verify", "pack", "register", tamperedDir, "--keys", keysFile, "--json"]);
      expect(regTampered.status).toBe(1);
      expect(JSON.parse(regTampered.stdout).error).toMatch(/digest mismatch/);

      // 5. Unsigned pack refused with --keys alone (rc=2, unsigned), accepted with --allow-unsigned (rc=0)
      const unsignedDir = join(dir, "unsigned-proj");
      writePackDir(unsignedDir, '{"u":1}', {
        pack: "@demo-repo/ygl-v-gate",
        version: "1.2.0",
        tags: { domain: ["security"], business: ["ops"], mode: ["patrol"] },
      });
      const regUnsignedDenied = runCli(home, ["verify", "pack", "register", unsignedDir, "--keys", keysFile, "--json"]);
      expect(regUnsignedDenied.status).toBe(2);
      expect(JSON.parse(regUnsignedDenied.stdout).reason).toBe("unsigned");

      const regUnsignedOk = runCli(home, ["verify", "pack", "register", unsignedDir, "--allow-unsigned", "--json"]);
      expect(regUnsignedOk.status).toBe(0);
      const p2 = JSON.parse(regUnsignedOk.stdout);
      expect(p2.signature_status).toBe("unsigned");
      expect(p2.scope).toBe("demo-repo");

      // 6. List + multi-axis & multi-value tag filtering
      const listAll = JSON.parse(runCli(home, ["verify", "pack", "list", "--json"]).stdout);
      expect(listAll.map((r: any) => `${r.name}@${r.version}`)).toEqual([
        "@demo-repo/ygl-v-gate@1.2.0",
        "ygl-v-core-aggregate@1.0.0",
      ]);
      const listFiltered = JSON.parse(runCli(home, [
        "verify", "pack", "list",
        "--scope", "global",
        "--signature-status", "verified",
        "--tag", "mode=gate",
        "--tag", "domain=verification-infra",
        "--tag", "domain=ci-quality",
        "--json",
      ]).stdout);
      expect(listFiltered).toHaveLength(1);
      expect(listFiltered[0].name).toBe("ygl-v-core-aggregate");

      // 7. Show (existing & missing)
      const showOk = runCli(home, ["verify", "pack", "show", "ygl-v-core-aggregate@1.0.0", "--json"]);
      expect(showOk.status).toBe(0);
      expect(JSON.parse(showOk.stdout).manifest_sha256).toBe(manifestSha);

      const showMiss = runCli(home, ["verify", "pack", "show", "@demo-repo/ygl-v-missing@1.0.0", "--json"]);
      expect(showMiss.status).toBe(1);
      expect(JSON.parse(showMiss.stdout).reason).toBe("not_registered");

      // 8. Retire + idempotent repeat + missing
      const ret1 = runCli(home, ["verify", "pack", "retire", "@demo-repo/ygl-v-gate@1.2.0", "--reason", "replaced", "--json"]);
      expect(ret1.status).toBe(0);
      expect(JSON.parse(ret1.stdout).state).toBe("retired");
      expect(JSON.parse(ret1.stdout).note).toBe("replaced");

      const ret2 = runCli(home, ["verify", "pack", "retire", "@demo-repo/ygl-v-gate@1.2.0", "--reason", "again", "--json"]);
      expect(ret2.status).toBe(0);
      expect(JSON.parse(ret2.stdout).duplicate).toBe(true);

      const retMiss = runCli(home, ["verify", "pack", "retire", "@demo-repo/ygl-v-missing@1.0.0", "--reason", "nope", "--json"]);
      expect(retMiss.status).toBe(1);
      expect(JSON.parse(retMiss.stdout).reason).toBe("not_registered");

      const listRetired = JSON.parse(runCli(home, ["verify", "pack", "list", "--state", "retired", "--json"]).stdout);
      expect(listRetired.map((r: any) => r.name)).toEqual(["@demo-repo/ygl-v-gate"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.skipIf(!existsSync(BIN))("binds instances with --require-registered-pack, live key re-check, digest/engine pins, and #366 quota", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-cli-bind-"));
    const home = join(dir, "home");
    try {
      expect(runCli(home, ["db", "init", "--json"]).status).toBe(0);

      const goodKey = makeKeyTable(31);
      const retiredKey = makeKeyTable(31, "2026-12-06T00:00:00Z");
      const keysFile = join(dir, "keys.json");
      const retiredKeysFile = join(dir, "keys-retired.json");
      writeFileSync(keysFile, JSON.stringify(goodKey.table, null, 2));
      writeFileSync(retiredKeysFile, JSON.stringify(retiredKey.table, null, 2));

      const signedDir = join(dir, "signed");
      const { manifestSha } = writePackDir(signedDir, '{"b":1}', {}, goodKey.seed);
      const regPack = JSON.parse(runCli(home, ["verify", "pack", "register", signedDir, "--keys", keysFile, "--json"]).stdout);

      const unsignedDir = join(dir, "unsigned");
      writePackDir(unsignedDir, '{"u":1}', { pack: "@demo-repo/ygl-v-local", version: "1.0.0" });
      expect(runCli(home, ["verify", "pack", "register", unsignedDir, "--allow-unsigned", "--json"]).status).toBe(0);

      // 1. Unregistered pack -> rc=1, not_registered
      const miss = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-pr-gate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "alice",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(miss.status).toBe(1);
      expect(JSON.parse(miss.stdout).reason).toBe("not_registered");

      // 2. Wrong --expect-manifest & --expect-engine -> rc=2, digest_mismatch
      const badMan = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "alice",
        "--require-registered-pack",
        "--keys", keysFile,
        "--expect-manifest", "0".repeat(64),
        "--json",
      ]);
      expect(badMan.status).toBe(2);
      expect(JSON.parse(badMan.stdout).reason).toBe("digest_mismatch");

      const badEng = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "alice",
        "--require-registered-pack",
        "--keys", keysFile,
        "--expect-engine", "9.9.9",
        "--json",
      ]);
      expect(badEng.status).toBe(2);
      expect(JSON.parse(badEng.stdout).reason).toBe("digest_mismatch");

      // 3. Live retired key in --keys -> rc=2, untrusted (even though pack was verified at register time!)
      const liveRetired = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "alice",
        "--require-registered-pack",
        "--keys", retiredKeysFile,
        "--json",
      ]);
      expect(liveRetired.status).toBe(2);
      expect(JSON.parse(liveRetired.stdout).reason).toBe("untrusted");

      // 4. Valid bound creation with matching pins + --quota 1 -> rc=0, emits pack_id & pack_manifest_sha256
      const ok1 = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "alice",
        "--quota", "1",
        "--require-registered-pack",
        "--keys", keysFile,
        "--expect-manifest", manifestSha,
        "--expect-engine", "0.130.0",
        "--json",
      ]);
      expect(ok1.status).toBe(0);
      const inst1 = JSON.parse(ok1.stdout);
      expect(inst1.pack_id).toBe(regPack.id);
      expect(inst1.pack_manifest_sha256).toBe(manifestSha);
      expect(inst1.state).toBe("active");

      // 5. #366 D3 owner active quota unified into bound create: second active instance for alice with --quota 1 -> rc=1 quota_exceeded!
      const overQuota = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-b",
        "--owner", "alice",
        "--quota", "1",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(overQuota.status).toBe(1);
      const oq = JSON.parse(overQuota.stdout);
      expect(oq.reason).toBe("quota_exceeded");
      expect(oq.retire_candidates).toContain(inst1.id);

      // 6. Duplicate same binding with --quota 1 -> rc=0 duplicate: true (does not double-count self)
      const dup1 = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "alice",
        "--quota", "1",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(dup1.status).toBe(0);
      expect(JSON.parse(dup1.stdout).duplicate).toBe(true);

      // 7. Draft bound instance for alice with --quota 1 -> rc=0 (drafts excluded from active quota)
      const draftOk = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-b",
        "--owner", "alice",
        "--draft",
        "--quota", "1",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(draftOk.status).toBe(0);
      expect(JSON.parse(draftOk.stdout).state).toBe("draft");

      // 8. Unsigned registered pack refused without --allow-unsigned (rc=2), allowed with --allow-unsigned (rc=0)
      const unsDenied = runCli(home, [
        "verify", "instance", "create",
        "--pack", "@demo-repo/ygl-v-local@1.0.0",
        "--target", "git:org/demo-repo",
        "--owner", "bob",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(unsDenied.status).toBe(2);
      expect(JSON.parse(unsDenied.stdout).reason).toBe("unsigned");

      const unsOk = runCli(home, [
        "verify", "instance", "create",
        "--pack", "@demo-repo/ygl-v-local@1.0.0",
        "--target", "git:org/demo-repo",
        "--owner", "bob",
        "--quota", "1",
        "--require-registered-pack",
        "--allow-unsigned",
        "--json",
      ]);
      expect(unsOk.status).toBe(0);

      // Reassigning alice's active instance to bob when bob is already at --quota 1 -> rc=1 quota_exceeded
      const reassignOver = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-a",
        "--owner", "bob",
        "--quota", "1",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(reassignOver.status).toBe(1);
      expect(JSON.parse(reassignOver.stdout).reason).toBe("quota_exceeded");

      // 9. Retire signed pack -> bound create now fails closed (rc=2, retired)
      expect(runCli(home, ["verify", "pack", "retire", "ygl-v-core-aggregate@1.0.0", "--reason", "eol", "--json"]).status).toBe(0);
      const afterRetire = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-c",
        "--owner", "carol",
        "--require-registered-pack",
        "--keys", keysFile,
        "--json",
      ]);
      expect(afterRetire.status).toBe(2);
      expect(JSON.parse(afterRetire.stdout).reason).toBe("retired");

      // 10. #440: without --require-registered-pack the pack must still be registered; --allow-unregistered opts out
      const bare = [
        "verify", "instance", "create",
        "--pack", "ygl-v-pr-gate@1.0.0",
        "--target", "git:org/repo-c",
        "--owner", "carol",
        "--json",
      ];
      const refused = runCli(home, bare);
      expect(refused.status).toBe(1);
      expect(JSON.parse(refused.stdout).reason).toBe("not_registered");
      const compat = runCli(home, [...bare, "--allow-unregistered"]);
      expect(compat.status).toBe(0);
      expect(JSON.parse(compat.stdout)).toMatchObject({ pack: "ygl-v-pr-gate", unregistered_allowed: true });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("#205 S4 Slice 4 bundled CLI E2E (SQLite): verify pack resolve & --expect-spec pinning", () => {
  it.skipIf(!existsSync(BIN))("refuses verify pack resolve / --expect-spec preflight errors with rc=2 BEFORE DB open", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s4-cli-res-pre-"));
    try {
      const r1 = runCli(empty, ["verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0", "--json"]);
      expect(r1.status).toBe(2);
      expect(JSON.parse(r1.stdout).error).toMatch(/requires --keys/);
      expect(readdirSync(empty)).toEqual([]);

      const r2 = runCli(empty, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", "k.json",
        "--expect-spec", "main=not-a-sha",
        "--json",
      ]);
      expect(r2.status).toBe(2);
      expect(JSON.parse(r2.stdout).error).toMatch(/64 hex/);
      expect(readdirSync(empty)).toEqual([]);

      const r3 = runCli(empty, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo",
        "--owner", "alice",
        "--expect-spec", `main=${"a".repeat(64)}`,
        "--json",
      ]);
      expect(r3.status).toBe(2);
      expect(JSON.parse(r3.stdout).error).toMatch(/only applies with --require-registered-pack/);
      expect(readdirSync(empty)).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.skipIf(!existsSync(BIN))("resolves signed/unsigned packs with manifest re-verification, key trust, scope, and --expect-spec pins", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-cli-res-"));
    const home = join(dir, "home");
    try {
      expect(runCli(home, ["db", "init", "--json"]).status).toBe(0);

      const goodKey = makeKeyTable(51);
      const retiredKey = makeKeyTable(51, "2026-12-06T00:00:00Z");
      const otherKey = makeKeyTable(52);
      const keysFile = join(dir, "keys.json");
      const retiredKeysFile = join(dir, "keys-retired.json");
      const otherKeysFile = join(dir, "keys-other.json");
      writeFileSync(keysFile, JSON.stringify(goodKey.table, null, 2));
      writeFileSync(retiredKeysFile, JSON.stringify(retiredKey.table, null, 2));
      writeFileSync(otherKeysFile, JSON.stringify(otherKey.table, null, 2));

      // Multi-spec signed global pack
      const mainSpec = '{"rule":"main-v1"}';
      const secSpec = '{"rule":"sec-v1"}';
      const mainSha = sha256(mainSpec);
      const secSha = sha256(secSpec);
      const globalDir = join(dir, "global-multi");
      mkdirSync(join(globalDir, "specs"), { recursive: true });
      writeFileSync(join(globalDir, "specs", "sec.json"), secSpec);
      const { manifestSha: globalManifestSha } = writePackDir(
        globalDir,
        mainSpec,
        {
          specs: [
            { name: "main", spec_id: "spec_main_1", spec_version: 1, sha256: mainSha, file: "specs/main.json" },
            { name: "sec", spec_id: "spec_sec_1", spec_version: 2, sha256: secSha, file: "specs/sec.json" },
          ],
          nodes: [
            { id: "root", spec: "main" },
            { id: "sec", spec: "sec", after: ["root"] },
          ],
        },
        goodKey.seed
      );
      expect(runCli(home, ["verify", "pack", "register", globalDir, "--keys", keysFile, "--json"]).status).toBe(0);

      // Signed project pack
      const projDir = join(dir, "proj-signed");
      writePackDir(projDir, '{"p":1}', { pack: "@demo-repo/ygl-v-gate", version: "1.0.0" }, goodKey.seed);
      expect(runCli(home, ["verify", "pack", "register", projDir, "--keys", keysFile, "--json"]).status).toBe(0);

      // Unsigned local pack
      const unsignedDir = join(dir, "local-unsigned");
      const { manifestSha: unsignedManifestSha } = writePackDir(unsignedDir, '{"u":1}', {
        pack: "@local-app/ygl-v-dev",
        version: "1.0.0",
      });
      expect(runCli(home, ["verify", "pack", "register", unsignedDir, "--allow-unsigned", "--json"]).status).toBe(0);

      // 1. Signed resolve happy path with full manifest Ed25519 re-verification + all pins
      const resOk = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--manifest", globalDir,
        "--target", "git:org/any-repo",
        "--expect-manifest", globalManifestSha,
        "--expect-engine", "0.130.0",
        "--expect-spec", `main=${mainSha}`,
        "--expect-spec", `sec=${secSha}`,
        "--json",
      ]);
      expect(resOk.status).toBe(0);
      const okPayload = JSON.parse(resOk.stdout);
      expect(okPayload.ok).toBe(true);
      expect(okPayload.pack.manifest_sha256).toBe(globalManifestSha);
      expect(okPayload.checks).toEqual({
        require_signed: true,
        key_table: true,
        manifest_verified: true,
        target: "git:org/any-repo",
        expected_manifest: true,
        expected_engine: true,
        expected_specs: ["main", "sec"],
      });

      // Human output mode succeeds and mentions resolved + manifest verified
      const resHuman = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--manifest", join(globalDir, "pack.json"),
        "--expect-spec", `main=${mainSha}`,
      ]);
      expect(resHuman.status).toBe(0);
      expect(resHuman.stdout).toMatch(/verifier pack resolved: ygl-v-core-aggregate@1\.0\.0/);
      expect(resHuman.stdout).toMatch(/\[manifest verified\]/);

      // 2. Tampered local --manifest rejected (rc=2, digest_mismatch)
      const tamperedManifest = join(dir, "tampered-pack.json");
      const origDoc = { ...JSON.parse(readFileSync(join(globalDir, "pack.json"), "utf8")), engine: "9.9.9" };
      writeFileSync(tamperedManifest, JSON.stringify(origDoc, null, 2));
      const resTampered = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--manifest", tamperedManifest,
        "--json",
      ]);
      expect(resTampered.status).toBe(2);
      expect(JSON.parse(resTampered.stdout).reason).toBe("digest_mismatch");

      // 3. Retired / untrusted signing key rejected (rc=2, untrusted)
      const resRetiredKey = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", retiredKeysFile,
        "--manifest", globalDir,
        "--json",
      ]);
      expect(resRetiredKey.status).toBe(2);
      expect(JSON.parse(resRetiredKey.stdout).reason).toBe("untrusted");

      const resOtherKey = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", otherKeysFile,
        "--json",
      ]);
      expect(resOtherKey.status).toBe(2);
      expect(JSON.parse(resOtherKey.stdout).reason).toBe("untrusted");

      // 4. Mismatched --expect-manifest, --expect-engine, and --expect-spec (bad sha & unknown spec) -> rc=2 digest_mismatch
      const resBadManifestPin = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--expect-manifest", "0".repeat(64),
        "--json",
      ]);
      expect(resBadManifestPin.status).toBe(2);
      expect(JSON.parse(resBadManifestPin.stdout).reason).toBe("digest_mismatch");

      const resBadEnginePin = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--expect-engine", "0.129.0",
        "--json",
      ]);
      expect(resBadEnginePin.status).toBe(2);
      expect(JSON.parse(resBadEnginePin.stdout).reason).toBe("digest_mismatch");

      const resBadSpecSha = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--expect-spec", `main=${mainSha}`,
        "--expect-spec", `sec=${"f".repeat(64)}`,
        "--json",
      ]);
      expect(resBadSpecSha.status).toBe(2);
      expect(JSON.parse(resBadSpecSha.stdout).reason).toBe("digest_mismatch");

      const resUnknownSpec = runCli(home, [
        "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
        "--keys", keysFile,
        "--expect-spec", `nonexistent=${mainSha}`,
        "--json",
      ]);
      expect(resUnknownSpec.status).toBe(2);
      expect(JSON.parse(resUnknownSpec.stdout).reason).toBe("digest_mismatch");

      // 5. Project pack cross-project target rejected (rc=2, cross_project); matching repo passes
      const resProjOk = runCli(home, [
        "verify", "pack", "resolve", "@demo-repo/ygl-v-gate@1.0.0",
        "--keys", keysFile,
        "--target", "git:org/demo-repo",
        "--json",
      ]);
      expect(resProjOk.status).toBe(0);

      const resProjCross = runCli(home, [
        "verify", "pack", "resolve", "@demo-repo/ygl-v-gate@1.0.0",
        "--keys", keysFile,
        "--target", "git:org/other-repo",
        "--json",
      ]);
      expect(resProjCross.status).toBe(2);
      expect(JSON.parse(resProjCross.stdout).reason).toBe("cross_project");

      // 6. Unsigned pack: refused under --keys (rc=2, unsigned), accepted under --allow-unsigned + matching --manifest,
      //    and STILL refused on tampered --manifest under --allow-unsigned (rc=2, digest_mismatch)!
      const resUnsignedDenied = runCli(home, [
        "verify", "pack", "resolve", "@local-app/ygl-v-dev@1.0.0",
        "--keys", keysFile,
        "--json",
      ]);
      expect(resUnsignedDenied.status).toBe(2);
      expect(JSON.parse(resUnsignedDenied.stdout).reason).toBe("unsigned");

      const resUnsignedOk = runCli(home, [
        "verify", "pack", "resolve", "@local-app/ygl-v-dev@1.0.0",
        "--allow-unsigned",
        "--manifest", unsignedDir,
        "--expect-manifest", unsignedManifestSha,
        "--json",
      ]);
      expect(resUnsignedOk.status).toBe(0);
      expect(JSON.parse(resUnsignedOk.stdout).checks.manifest_verified).toBe(true);

      const resUnsignedTampered = runCli(home, [
        "verify", "pack", "resolve", "@local-app/ygl-v-dev@1.0.0",
        "--allow-unsigned",
        "--manifest", tamperedManifest,
        "--json",
      ]);
      expect(resUnsignedTampered.status).toBe(2);
      expect(JSON.parse(resUnsignedTampered.stdout).reason).toBe("digest_mismatch");

      // 7. Unregistered pack -> rc=1 not_registered; retired pack -> rc=2 retired
      const resMiss = runCli(home, [
        "verify", "pack", "resolve", "@demo-repo/ygl-v-missing@1.0.0",
        "--keys", keysFile,
        "--json",
      ]);
      expect(resMiss.status).toBe(1);
      expect(JSON.parse(resMiss.stdout).reason).toBe("not_registered");

      expect(runCli(home, ["verify", "pack", "retire", "@demo-repo/ygl-v-gate@1.0.0", "--reason", "eol", "--json"]).status).toBe(0);
      const resRetired = runCli(home, [
        "verify", "pack", "resolve", "@demo-repo/ygl-v-gate@1.0.0",
        "--keys", keysFile,
        "--json",
      ]);
      expect(resRetired.status).toBe(2);
      expect(JSON.parse(resRetired.stdout).reason).toBe("retired");

      // 8. verify instance create --require-registered-pack --expect-spec: mismatch refuses with rc=2 & zero DB writes; match succeeds
      const instBadSpec = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-s4",
        "--owner", "alice",
        "--require-registered-pack",
        "--keys", keysFile,
        "--expect-spec", `main=${mainSha}`,
        "--expect-spec", `sec=${"e".repeat(64)}`,
        "--json",
      ]);
      expect(instBadSpec.status).toBe(2);
      expect(JSON.parse(instBadSpec.stdout).reason).toBe("digest_mismatch");
      expect(JSON.parse(runCli(home, ["verify", "instance", "list", "--json"]).stdout)).toHaveLength(0);

      const instOkSpec = runCli(home, [
        "verify", "instance", "create",
        "--pack", "ygl-v-core-aggregate@1.0.0",
        "--target", "git:org/repo-s4",
        "--owner", "alice",
        "--require-registered-pack",
        "--keys", keysFile,
        "--expect-spec", `main=${mainSha}`,
        "--expect-spec", `sec=${secSha}`,
        "--json",
      ]);
      expect(instOkSpec.status).toBe(0);
      const created = JSON.parse(instOkSpec.stdout);
      expect(created.pack_manifest_sha256).toBe(globalManifestSha);
      expect(JSON.parse(runCli(home, ["verify", "instance", "list", "--json"]).stdout)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
