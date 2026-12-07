/**
 * #205 S4 (Slice 1) unit & CLI suite — read-only `ygl-verifier-pack/1` linter,
 * spec digest pinning, path containment, domain-separated Ed25519 verification,
 * G2/P1 two-tier scope, and pure-data discovery.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  fingerprintOfRawPublicKey,
  privateKeyFromSeed,
  signFooter,
  SIGNING_SCHEME,
  type SigningKeyTable,
} from "../../../verify/core/src/signature";
import {
  discoverVerifierPacks,
  lintPackPath,
  loadSigningKeyTable,
  manifestDigest,
  PACK_CONTRACT,
  PACK_GLOBAL_NAMES,
  PACK_MODES,
  packPreflight,
  parseExpectSpecFlags,
  signPackManifest,
} from "../src/verify-pack";
import { GLOBAL_PACKS } from "../src/verify-instance";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeKeyFixture(seedByte = 7, retired_at?: string): { seed: Buffer; keyId: string; table: SigningKeyTable } {
  const seed = Buffer.alloc(32, seedByte);
  const { rawPublicKey } = privateKeyFromSeed(seed);
  const keyId = fingerprintOfRawPublicKey(rawPublicKey);
  return {
    seed,
    keyId,
    table: {
      scheme: SIGNING_SCHEME,
      keys: {
        [keyId]: { public_key: rawPublicKey.toString("hex"), created: "2026-12-01T00:00:00Z", ...(retired_at ? { retired_at } : {}) },
      },
    },
  };
}

function writePack(dir: string, specContent: string, overrides: Record<string, unknown> = {}, seed?: Buffer) {
  mkdirSync(join(dir, "specs"), { recursive: true });
  writeFileSync(join(dir, "specs", "main.json"), specContent);
  const base: Record<string, unknown> = {
    contract: PACK_CONTRACT,
    pack: "ygl-v-core-aggregate",
    version: "1.0.0",
    engine: "0.130.0",
    contract_version: "1.2",
    tags: { domain: ["verification-infra"], business: ["pr-review"], mode: ["tree"] },
    specs: [{ name: "main", spec_id: "spec_agg_1", spec_version: 1, sha256: sha256(specContent), file: "specs/main.json" }],
    nodes: [{ id: "root", spec: "main" }],
    ...overrides,
  };
  if (seed) base.signature = signPackManifest(base, seed);
  writeFileSync(join(dir, "pack.json"), JSON.stringify(base, null, 2));
  return base;
}

describe("#205 S4 Slice 1 preflight & DB-free CLI usage", () => {
  it("validates verify pack preflight strictly with zero I/O", () => {
    expect(packPreflight(["lint", "p"], {})).toBeNull();
    expect(packPreflight(["lint", "p"], { keys: "k.json", "require-signed": true, target: "git:o/r" })).toBeNull();
    expect(packPreflight(["inspect", "p"], { keys: "k.json" })).toBeNull();
    expect(packPreflight(["discover"], { dir: ["a", "b"], scope: "global", tag: ["mode=gate", "domain=release-eng"], "require-signed": true })).toBeNull();

    expect(packPreflight(["unknown"], {})).toMatch(/usage: verify pack/);
    expect(packPreflight(["lint"], {})).toMatch(/needs <pack-dir\|pack\.json>/);
    expect(packPreflight(["lint", "p"], { dir: "x" })).toMatch(/--dir does not apply/);
    expect(packPreflight(["discover"], { target: "git:o/r" })).toMatch(/--target does not apply/);
    expect(packPreflight(["discover"], { tag: "mode=bogus" })).toMatch(/--tag mode must be one of/);
    expect(packPreflight(["discover"], { tag: "badaxis=val" })).toMatch(/--tag axis must be/);
    expect(packPreflight(["lint", "p"], { "require-signed": "yes" })).toMatch(/takes no value/);
    expect(packPreflight(["lint", "p"], { target: "not-a-target" })).toMatch(/<kind>:<ref>/);
    expect(PACK_MODES).toEqual(["gate", "patrol", "tree", "release", "construct", "loop"]);
    expect(PACK_GLOBAL_NAMES).toEqual(GLOBAL_PACKS);
  });

  it("validates parseExpectSpecFlags and verify pack resolve preflight with zero I/O", () => {
    const shaA = "a".repeat(64);
    const shaB = "B".repeat(64);
    expect(parseExpectSpecFlags(undefined)).toEqual({});
    expect(parseExpectSpecFlags(`main=${shaA}`)).toEqual({ main: shaA });
    expect(parseExpectSpecFlags([`main=${shaA}`, `sec-check=${shaB}`, `main=${shaA.toUpperCase()}`])).toEqual({
      main: shaA,
      "sec-check": shaB.toLowerCase(),
    });
    expect(parseExpectSpecFlags([`main=${shaA}`, `main=${"c".repeat(64)}`])).toMatch(/conflicting --expect-spec/);
    expect(parseExpectSpecFlags(true)).toMatch(/needs <name>=<64 hex sha256>/);
    expect(parseExpectSpecFlags("main")).toMatch(/must be <name>=<64 hex sha256>/);
    expect(parseExpectSpecFlags(`BAD_NAME=${shaA}`)).toMatch(/lowercase slug/);
    expect(parseExpectSpecFlags("main=not-hex")).toMatch(/64 hex chars/);

    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json" })).toBeNull();
    expect(
      packPreflight(["resolve", "@demo/ygl-v-gate@1.2.3"], {
        keys: "k.json",
        manifest: "./pack.json",
        target: "git:org/demo",
        "expect-manifest": shaA,
        "expect-engine": "0.130.0",
        "expect-spec": [`main=${shaA}`, `sec=${shaB}`],
      })
    ).toBeNull();
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { "allow-unsigned": true })).toBeNull();

    expect(packPreflight(["resolve"], { keys: "k.json" })).toMatch(/needs <name@version>/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0", "extra"], { keys: "k.json" })).toMatch(/needs <name@version>/);
    expect(packPreflight(["resolve", "ygl-v-unofficial@1.0.0"], { keys: "k.json" })).toMatch(/reserved for global packs/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@bad"], { keys: "k.json" })).toMatch(/semver/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], {})).toMatch(/requires --keys/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json", reason: "nope" })).toMatch(/--reason does not apply/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json", note: "nope" })).toMatch(/--note does not apply/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json", "expect-manifest": "bad" })).toMatch(/64 hex/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json", "expect-engine": "1.2" })).toMatch(/MAJOR\.MINOR\.PATCH/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json", "expect-spec": "main=bad" })).toMatch(/64 hex/);
    expect(packPreflight(["resolve", "ygl-v-core-aggregate@1.0.0"], { keys: "k.json", target: "bad-target" })).toMatch(/<kind>:<ref>/);
  });

  it.skipIf(!existsSync(BIN))("bundled CLI refuses bad pack flags with rc 2 and touches zero workspace files even under YGL_DB_URL", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s4-pack-pre-"));
    try {
      const env = { ...process.env, YGL_HOME: empty, YGL_DB_URL: "postgres://invalid.local:1/none", YGL_NO_UPDATE_CHECK: "1" };
      const r1 = spawnSync(process.execPath, [BIN, "verify", "pack", "discover", "--tag", "mode=nope", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r1.status).toBe(2);
      expect(JSON.parse(r1.stdout).error).toMatch(/--tag mode/);
      expect(readdirSync(empty)).toEqual([]);
    } finally { rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S4 Slice 1 pure-data lint, G2/P1 scope, spec pinning & path containment", () => {
  it("enforces G2/P1 scope rules, pure-data restrictions, mode vocabulary, spec digest pinning, and path containment", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-lint-"));
    try {
      // 1. Valid global pack
      const pGlobal = join(dir, "global");
      writePack(pGlobal, '{"spec":"aggregate"}');
      const okG = lintPackPath(pGlobal, { target: "git:org/any-repo" });
      expect(okG.ok).toBe(true);
      expect(okG.scope).toBe("global");
      expect(okG.specs[0].digest_checked).toBe(true);
      expect(okG.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);

      // 2. Unscoped non-global pack refused (G2)
      const pBadG2 = join(dir, "bad-g2");
      writePack(pBadG2, '{"s":1}', { pack: "ygl-v-unofficial" });
      const resG2 = lintPackPath(pBadG2);
      expect(resG2.ok).toBe(false);
      expect(resG2.problems.join(" ")).toMatch(/reserved for global packs/);

      // 3. Project pack cross-project target refused (P1), matching repo passes
      const pProj = join(dir, "proj");
      writePack(pProj, '{"s":2}', { pack: "@my-app/ygl-v-webui", tags: { domain: ["frontend"], business: ["pr-review"], mode: ["gate"] } });
      expect(lintPackPath(pProj, { target: "git:org/my-app" }).ok).toBe(true);
      const cross = lintPackPath(pProj, { target: "git:org/other-app" });
      expect(cross.ok).toBe(false);
      expect(cross.problems.join(" ")).toMatch(/cross-project target rejected/);

      // 4. Executable fields & executable extensions rejected (pure data F3/P1/P2/P4)
      const pExec = join(dir, "exec");
      writePack(pExec, '{"s":3}', {
        apply: "./evil.js",
        commands: { gate: { mode: "gate", exec: "rm -rf /" } },
      });
      const resExec = lintPackPath(pExec);
      expect(resExec.ok).toBe(false);
      expect(resExec.problems.some((p) => /executable field "apply"/.test(p))).toBe(true);
      expect(resExec.problems.some((p) => /commands\.gate\.exec/.test(p))).toBe(true);

      // 5. Controlled mode vocabulary & unknown node spec ref rejected
      const pMode = join(dir, "mode");
      writePack(pMode, '{"s":4}', {
        tags: { domain: ["ops"], business: ["ci"], mode: ["invalid-mode"] },
        nodes: [{ id: "n1", spec: "missing-spec" }],
      });
      const resMode = lintPackPath(pMode);
      expect(resMode.ok).toBe(false);
      expect(resMode.problems.some((p) => /tags\.mode/.test(p))).toBe(true);
      expect(resMode.problems.some((p) => /declared spec name/.test(p))).toBe(true);

      // 6. Spec digest mismatch on disk rejected
      const pTamper = join(dir, "tamper");
      writePack(pTamper, '{"original":true}');
      writeFileSync(join(pTamper, "specs", "main.json"), '{"tampered":true}');
      const resTamper = lintPackPath(pTamper);
      expect(resTamper.ok).toBe(false);
      expect(resTamper.problems.join(" ")).toMatch(/digest mismatch/);

      // 7. Path traversal & symlink escape rejected
      const outside = join(dir, "secret.json");
      writeFileSync(outside, '{"secret":1}');
      const pTrav = join(dir, "trav");
      writePack(pTrav, '{"s":5}', {
        specs: [{ name: "main", spec_id: "s1", spec_version: 1, sha256: sha256('{"secret":1}'), file: "../secret.json" }],
      });
      expect(lintPackPath(pTrav).problems.join(" ")).toMatch(/escapes the pack directory/);

      const pSym = join(dir, "sym");
      writePack(pSym, '{"s":6}', {
        specs: [{ name: "main", spec_id: "s1", spec_version: 1, sha256: sha256('{"secret":1}'), file: "specs/link.json" }],
      });
      symlinkSync(outside, join(pSym, "specs", "link.json"));
      expect(lintPackPath(pSym).problems.join(" ")).toMatch(/symlink.*escapes/);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S4 Slice 1 Ed25519 signature verification (domain-separated, key-table anchored)", () => {
  it("verifies signed packs, rejects tampering, domain-replay, unknown/retired keys, and unsigned packs under --require-signed", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-sig-"));
    try {
      const k1 = makeKeyFixture(7);
      const kRetired = makeKeyFixture(9, "2026-12-05T00:00:00Z");
      const kUnknown = makeKeyFixture(11);

      const pSigned = join(dir, "signed");
      const doc = writePack(pSigned, '{"v":1}', {}, k1.seed);
      const ok = lintPackPath(pSigned, { keyTable: k1.table, requireSigned: true });
      expect(ok.ok).toBe(true);
      expect(ok.signature_status).toBe("verified");

      // Tamper version after signing → invalid
      writeFileSync(join(pSigned, "pack.json"), JSON.stringify({ ...doc, version: "1.0.1" }, null, 2));
      const badTamper = lintPackPath(pSigned, { keyTable: k1.table, requireSigned: true });
      expect(badTamper.ok).toBe(false);
      expect(badTamper.signature_status).toBe("invalid");

      // Replay sealed-binary footer signature (wrong domain separator!) → invalid
      const { canonical } = manifestDigest(doc);
      const footerSig = signFooter(canonical, k1.seed);
      writeFileSync(join(pSigned, "pack.json"), JSON.stringify({
        ...doc,
        signature: { signing_scheme: footerSig.signing_scheme, key_id: footerSig.public_key_fingerprint, signature: footerSig.signature },
      }, null, 2));
      const badDomain = lintPackPath(pSigned, { keyTable: k1.table, requireSigned: true });
      expect(badDomain.ok).toBe(false);
      expect(badDomain.signature_status).toBe("invalid");

      // Retired key rejected
      const pRet = join(dir, "retired");
      writePack(pRet, '{"v":2}', {}, kRetired.seed);
      expect(lintPackPath(pRet, { keyTable: kRetired.table, requireSigned: true }).problems.join(" ")).toMatch(/was retired/);

      // Unknown key rejected
      const pUnk = join(dir, "unknown");
      writePack(pUnk, '{"v":3}', {}, kUnknown.seed);
      expect(lintPackPath(pUnk, { keyTable: k1.table, requireSigned: true }).problems.join(" ")).toMatch(/not in the trusted key table/);

      // Unsigned rejected under requireSigned
      const pUnsig = join(dir, "unsigned");
      writePack(pUnsig, '{"v":4}');
      const resUnsig = lintPackPath(pUnsig, { keyTable: k1.table, requireSigned: true });
      expect(resUnsig.ok).toBe(false);
      expect(resUnsig.signature_status).toBe("unsigned");

      // Inconsistent key table rejected by loadSigningKeyTable
      const badTablePath = join(dir, "bad-keys.json");
      writeFileSync(badTablePath, JSON.stringify({
        scheme: SIGNING_SCHEME,
        keys: { ["f".repeat(64)]: { public_key: k1.table.keys[k1.keyId].public_key, created: "2026-12-01T00:00:00Z" } },
      }));
      expect(() => loadSigningKeyTable(badTablePath)).toThrow(/inconsistent/);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S4 Slice 1 read-only discovery & bundled CLI E2E", () => {
  it.skipIf(!existsSync(BIN))("discovers scoped/unscoped packs, filters by scope & tags, isolates invalid manifests, and stays DB-free/read-only", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s4-disc-"));
    const home = join(dir, "empty-home");
    mkdirSync(home, { recursive: true });
    try {
      const k1 = makeKeyFixture(5);
      const keysFile = join(dir, "signing-keys.json");
      writeFileSync(keysFile, JSON.stringify(k1.table));

      const rootPacks = join(dir, "verify", "packs");
      const pluginsRoot = join(dir, ".ygl-trees", "plugins");
      writePack(join(rootPacks, "core"), '{"core":1}', {
        pack: "ygl-v-core-aggregate",
        tags: { domain: ["verification-infra"], business: ["fleet"], mode: ["tree"] },
      }, k1.seed);
      writePack(join(pluginsRoot, "@alpha", "ygl-v-pr-check"), '{"alpha":1}', {
        pack: "@alpha/ygl-v-pr-check",
        tags: { domain: ["release-eng"], business: ["pr-review"], mode: ["gate"] },
      }, k1.seed);
      // Invalid unsigned pack
      writePack(join(rootPacks, "broken"), '{"b":1}', { pack: "ygl-v-not-global" });

      // Direct unit check with deduplicated dirs
      const disc = discoverVerifierPacks([rootPacks, rootPacks, pluginsRoot], {
        keyTable: k1.table,
        requireSigned: true,
      });
      expect(disc.read_only).toBe(true);
      expect(disc.summary).toEqual({ packs_found: 3, valid: 2, invalid: 1 });

      // Bundled CLI E2E (works even with unreachable YGL_DB_URL — strictly DB-free!)
      const env = { ...process.env, YGL_HOME: home, YGL_DB_URL: "postgres://invalid.local:1/none", YGL_NO_UPDATE_CHECK: "1" };
      const rDisc = spawnSync(process.execPath, [BIN, "verify", "pack", "discover", "--dir", rootPacks, "--dir", pluginsRoot, "--keys", keysFile, "--require-signed", "--tag", "mode=gate", "--scope", "alpha", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(rDisc.status).toBe(0);
      const discOut = JSON.parse(rDisc.stdout);
      expect(discOut.packs).toHaveLength(1);
      expect(discOut.packs[0]).toMatchObject({ pack: "@alpha/ygl-v-pr-check", scope: "alpha", signature_status: "verified" });
      expect(discOut.invalid).toHaveLength(1);

      const rLintOk = spawnSync(process.execPath, [BIN, "verify", "pack", "lint", join(pluginsRoot, "@alpha", "ygl-v-pr-check"), "--keys", keysFile, "--require-signed", "--target", "git:org/alpha", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(rLintOk.status).toBe(0);
      expect(JSON.parse(rLintOk.stdout).ok).toBe(true);

      const rLintCross = spawnSync(process.execPath, [BIN, "verify", "pack", "lint", join(pluginsRoot, "@alpha", "ygl-v-pr-check"), "--target", "git:org/beta", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(rLintCross.status).toBe(1);
      expect(JSON.parse(rLintCross.stdout).ok).toBe(false);

      // Zero workspace files created
      expect(readdirSync(home)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});
