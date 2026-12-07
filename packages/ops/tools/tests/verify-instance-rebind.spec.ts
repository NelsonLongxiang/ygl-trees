/**
 * #205 S5 Slice 2: `verify instance rebind` — atomic legacy-repo → registered pack rebind
 * with optional same-transaction quota-neutral retirement of the legacy-repo instance.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { INSTANCE_FLAGS, instanceIdentity, instancePreflight, parseRebind } from "../src/verify-instance";
import { preflightUsage } from "../src/verify-cmds";
import { manifestDigest, PACK_CONTRACT, signPackManifest } from "../src/verify-pack";
import { fingerprintOfRawPublicKey, privateKeyFromSeed, SIGNING_SCHEME } from "../../../verify/core/src/signature";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

function runCli(home: string, args: string[], envExtra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    env: { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "", ...envExtra },
    encoding: "utf8",
  });
  let json: any = null;
  try { json = JSON.parse(r.stdout); } catch { /* non-json */ }
  return { rc: r.status ?? -1, out: r.stdout, err: r.stderr, json };
}

function writePackDir(dir: string, opts: {
  pack: string;
  version: string;
  seed?: Buffer;
  specBody?: string;
}): { packDir: string; keysFile?: string; manifestSha: string; specSha: string } {
  mkdirSync(join(dir, "specs"), { recursive: true });
  const specText = opts.specBody ?? JSON.stringify({ spec_id: "check-a", spec_version: 1, checks: [] }, null, 2);
  writeFileSync(join(dir, "specs/check-a.json"), specText, "utf8");
  const specSha = createHash("sha256").update(Buffer.from(specText, "utf8")).digest("hex");
  const doc: Record<string, any> = {
    contract: PACK_CONTRACT,
    pack: opts.pack,
    version: opts.version,
    engine: "0.130.0",
    contract_version: "1.3",
    tags: { mode: ["gate"], domain: ["verification-infra"], business: ["pr-review"] },
    specs: [{ name: "check-a", spec_id: "check-a", spec_version: 1, file: "specs/check-a.json", sha256: specSha }],
    nodes: [{ id: "root", spec: "check-a" }],
  };
  const manifestSha = manifestDigest(doc).sha256;
  let keysFile: string | undefined;
  if (opts.seed) {
    const { rawPublicKey } = privateKeyFromSeed(opts.seed);
    const keyId = fingerprintOfRawPublicKey(rawPublicKey);
    doc.signature = signPackManifest(doc, opts.seed);
    keysFile = join(dir, "signing-keys.json");
    writeFileSync(keysFile, JSON.stringify({
      scheme: SIGNING_SCHEME,
      keys: {
        [keyId]: { public_key: rawPublicKey.toString("hex"), created: "2026-12-01T00:00:00Z" },
      },
    }, null, 2), "utf8");
  }
  writeFileSync(join(dir, "pack.json"), JSON.stringify(doc, null, 2), "utf8");
  return { packDir: dir, keysFile, manifestSha, specSha };
}

function writeLatest(file: string, opts: {
  verifier: string;
  repoUrl: string;
  rev?: string;
  runId: string;
  verdict?: string;
}): string {
  writeFileSync(file, JSON.stringify({
    contract: "ygl-verifier-latest/1",
    verifier: opts.verifier,
    target: { repo: opts.verifier, repo_url: opts.repoUrl, rev: opts.rev ?? "main", sha: "a".repeat(40) },
    overall: opts.verdict ?? "PASS",
    root_run_id: opts.runId,
    judged_at: "2026-12-07T08:00:00Z",
  }), "utf8");
  return file;
}

describe("#205 S5 Slice 2: verify instance rebind preflight (I/O-free)", () => {
  it("validates rebind flags and enforces outer whitelist + --retire/--reason pairing", () => {
    expect(INSTANCE_FLAGS).toContain("retire");
    expect(instancePreflight(["rebind"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true })).toMatch(/needs <legacy-id> and --pack/);
    expect(instancePreflight(["rebind", "vi_abc"], { "allow-unsigned": true })).toMatch(/needs <legacy-id> and --pack/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0" })).toMatch(/requires --keys/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "ygl-v-unlisted@1.0.0", "allow-unsigned": true })).toMatch(/unscoped ygl-v-\* names are reserved/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", target: "git:org/other", "allow-unsigned": true })).toMatch(/does not match the target repository/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, retire: true })).toMatch(/--retire requires --reason/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, reason: "orphan" })).toMatch(/--reason only applies with --retire/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, retire: "yes" })).toMatch(/--retire takes no value/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, kind: "pack" })).toMatch(/--kind does not apply to verify instance rebind/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, quota: "0" })).toMatch(/--quota must be a positive integer/);
    expect(instancePreflight(["rebind", "vi_abc"], { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true })).toBeNull();
    expect(instancePreflight(["rebind", "vi_abc"], {
      pack: "@myrepo/ygl-v-gate@1.0.0",
      keys: "k.json",
      retire: true,
      reason: "cutover",
      "expect-manifest": "a".repeat(64),
      "expect-engine": "0.130.0",
      "expect-spec": `check-a=${"b".repeat(64)}`,
    })).toBeNull();
    expect(preflightUsage("instance", ["rebind", "vi_abc"], { flags: { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, retire: true, reason: "cutover" } })).toBeNull();
    expect(preflightUsage("instance", ["rebind", "vi_abc"], { flags: { pack: "@myrepo/ygl-v-gate@1.0.0", "allow-unsigned": true, bogus: "1" } })).toMatch(/unknown flag/);
    const parsed = parseRebind(["rebind", "vi_abc"], {
      pack: "@myrepo/ygl-v-gate@1.0.0",
      param: ["env=prod", "tier=1"],
      retire: true,
      reason: "cutover",
    });
    expect(parsed).toMatchObject({
      legacy_id: "vi_abc",
      pack: "@myrepo/ygl-v-gate",
      version: "1.0.0",
      params: { env: "prod", tier: "1" },
      state: "active",
      retire: true,
      retire_reason: "cutover",
    });
  });
});

describe.skipIf(!existsSync(BIN))("#205 S5 Slice 2: verify instance rebind CLI (real bundle)", () => {
  let root: string;
  let home: string;
  let keysFile: string;
  let otherKeysFile: string;
  let signedManifestSha: string;
  let signedSpecSha: string;
  let legacyAliceId: string;
  let legacyBobId: string;
  let legacyCarolId: string;
  let packOnlyId: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ygl-s5-rebind-"));
    home = join(root, "home");
    const init = runCli(home, ["db", "init"]);
    expect(init.rc, init.err).toBe(0);

    // Register 1 signed project pack (@myrepo/ygl-v-gate@1.0.0), 1 signed other-project pack (@other/ygl-v-gate@1.0.0),
    // and 1 unsigned global pack (ygl-v-pr-gate@1.0.0).
    const seedA = Buffer.alloc(32, 0x11);
    const seedB = Buffer.alloc(32, 0x22);
    const p1 = writePackDir(join(root, "pack-myrepo"), { pack: "@myrepo/ygl-v-gate", version: "1.0.0", seed: seedA });
    keysFile = p1.keysFile!;
    signedManifestSha = p1.manifestSha;
    signedSpecSha = p1.specSha;
    const reg1 = runCli(home, ["verify", "pack", "register", p1.packDir, "--keys", keysFile]);
    expect(reg1.rc, reg1.out + reg1.err).toBe(0);

    const pOther = writePackDir(join(root, "pack-other"), { pack: "@other/ygl-v-gate", version: "1.0.0", seed: seedB });
    otherKeysFile = pOther.keysFile!;
    const regOther = runCli(home, ["verify", "pack", "register", pOther.packDir, "--keys", otherKeysFile]);
    expect(regOther.rc, regOther.out + regOther.err).toBe(0);

    const pGlobal = writePackDir(join(root, "pack-global"), { pack: "ygl-v-pr-gate", version: "1.0.0" });
    const regGlobal = runCli(home, ["verify", "pack", "register", pGlobal.packDir, "--allow-unsigned"]);
    expect(regGlobal.rc, regGlobal.out + regGlobal.err).toBe(0);

    // Import 3 legacy-repo instances via S1 bridge (alice, bob, carol) + 1 regular pack instance.
    const impA = runCli(home, [
      "verify", "instance", "import-latest",
      writeLatest(join(root, "latest-alice.json"), { verifier: "myrepo-legacy-a", repoUrl: "https://github.com/org/myrepo.git", rev: "main", runId: "run_1111111111111111" }),
      "--owner", "alice",
    ]);
    expect(impA.rc, impA.out + impA.err).toBe(0);
    legacyAliceId = impA.json.instance.id;

    const impB = runCli(home, [
      "verify", "instance", "import-latest",
      writeLatest(join(root, "latest-bob.json"), { verifier: "myrepo-legacy-b", repoUrl: "https://github.com/org/myrepo.git", rev: "release/1", runId: "run_2222222222222222" }),
      "--owner", "bob",
    ]);
    expect(impB.rc, impB.out + impB.err).toBe(0);
    legacyBobId = impB.json.instance.id;

    const impC = runCli(home, [
      "verify", "instance", "import-latest",
      writeLatest(join(root, "latest-carol.json"), { verifier: "myrepo-legacy-c", repoUrl: "https://github.com/org/myrepo.git", rev: "dev", runId: "run_3333333333333333" }),
      "--owner", "carol",
    ]);
    expect(impC.rc, impC.out + impC.err).toBe(0);
    legacyCarolId = impC.json.instance.id;

    const created = runCli(home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-pr-gate@1.0.0",
      "--target", "git:org/other",
      "--owner", "dana",
      "--require-registered-pack", "--allow-unsigned",
    ]);
    expect(created.rc, created.out + created.err).toBe(0);
    packOnlyId = created.json.id;
  });

  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  it("refuses missing, non-legacy, unregistered, cross-project, and untrusted-key rebinds with zero DB writes", () => {
    const db = new Database(join(home, "ygl-trees.db"), { readonly: true });
    const countInstances = () => (db.prepare("SELECT COUNT(*) AS c FROM verifier_instances").get() as { c: number }).c;
    const before = countInstances();
    try {
      const missing = runCli(home, ["verify", "instance", "rebind", "vi_doesnotexist", "--pack", "@myrepo/ygl-v-gate@1.0.0", "--keys", keysFile]);
      expect(missing.rc).toBe(1);
      expect(missing.json?.reason).toBe("not_found");

      const wrongKind = runCli(home, ["verify", "instance", "rebind", packOnlyId, "--pack", "@myrepo/ygl-v-gate@1.0.0", "--keys", keysFile]);
      expect(wrongKind.rc).toBe(2);
      expect(wrongKind.json?.reason).toBe("invalid_kind");

      const unreg = runCli(home, ["verify", "instance", "rebind", legacyAliceId, "--pack", "@myrepo/ygl-v-missing@1.0.0", "--allow-unsigned"]);
      expect(unreg.rc).toBe(1);
      expect(unreg.json?.reason).toBe("not_registered");

      const crossProj = runCli(home, ["verify", "instance", "rebind", legacyAliceId, "--pack", "@other/ygl-v-gate@1.0.0", "--keys", otherKeysFile]);
      expect(crossProj.rc).toBe(2);
      expect(crossProj.json?.reason).toBe("cross_project");

      const badKeys = runCli(home, ["verify", "instance", "rebind", legacyAliceId, "--pack", "@myrepo/ygl-v-gate@1.0.0", "--keys", otherKeysFile]);
      expect(badKeys.rc).toBe(2);
      expect(badKeys.json?.reason).toBe("untrusted");

      const badDigest = runCli(home, ["verify", "instance", "rebind", legacyAliceId, "--pack", "@myrepo/ygl-v-gate@1.0.0", "--keys", keysFile, "--expect-manifest", "0".repeat(64)]);
      expect(badDigest.rc).toBe(2);
      expect(badDigest.json?.reason).toBe("digest_mismatch");

      expect(countInstances()).toBe(before);
    } finally {
      db.close();
    }
  });

  it("rebinds in dual-run mode (inherits target/rev/owner, enforces quota, keeps legacy active, idempotent on repeat)", () => {
    // Owner alice already has 1 active legacy instance: quota=1 MUST refuse dual-run without --retire.
    const blocked = runCli(home, [
      "verify", "instance", "rebind", legacyAliceId,
      "--pack", "@myrepo/ygl-v-gate@1.0.0",
      "--keys", keysFile,
      "--quota", "1",
    ]);
    expect(blocked.rc).toBe(1);
    expect(blocked.json?.reason).toBe("quota_exceeded");

    // With quota=2: creates active pack instance inheriting target/rev/owner and keeps legacy active.
    const ok = runCli(home, [
      "verify", "instance", "rebind", legacyAliceId,
      "--pack", "@myrepo/ygl-v-gate@1.0.0",
      "--keys", keysFile,
      "--expect-manifest", signedManifestSha,
      "--expect-spec", `check-a=${signedSpecSha}`,
      "--quota", "2",
    ]);
    expect(ok.rc, ok.out + ok.err).toBe(0);
    const expected = instanceIdentity("@myrepo/ygl-v-gate", "1.0.0", { target: "git:org/myrepo", rev: "main", params: {} });
    expect(ok.json).toMatchObject({
      retired: false,
      pack_manifest_sha256: signedManifestSha,
      legacy: { id: legacyAliceId, kind: "legacy-repo", state: "active", owner: "alice" },
      instance: {
        id: expected.id,
        identity_sha256: expected.identity_sha256,
        kind: "pack",
        scope: "myrepo",
        pack: "@myrepo/ygl-v-gate",
        pack_version: "1.0.0",
        owner: "alice",
        state: "active",
        binding: { target: "git:org/myrepo", rev: "main", params: {} },
      },
    });

    // Repeating is idempotent (duplicate: true).
    const again = runCli(home, [
      "verify", "instance", "rebind", legacyAliceId,
      "--pack", "@myrepo/ygl-v-gate@1.0.0",
      "--keys", keysFile,
      "--quota", "2",
    ]);
    expect(again.rc, again.out + again.err).toBe(0);
    expect(again.json.duplicate).toBe(true);
    expect(again.json.instance.id).toBe(expected.id);
  });

  it("atomically rebinds and retires legacy-repo at full owner quota (quota-neutral) and refuses rebinding retired legacy", () => {
    // bob has 1 active legacy instance; quota=1 succeeds because --retire frees bob's legacy slot in the same tx.
    const cutover = runCli(home, [
      "verify", "instance", "rebind", legacyBobId,
      "--pack", "@myrepo/ygl-v-gate@1.0.0",
      "--keys", keysFile,
      "--retire", "--reason", "cutover to @myrepo/ygl-v-gate@1.0.0",
      "--quota", "1",
    ]);
    expect(cutover.rc, cutover.out + cutover.err).toBe(0);
    expect(cutover.json).toMatchObject({
      retired: true,
      legacy: { id: legacyBobId, kind: "legacy-repo", state: "retired", note: "cutover to @myrepo/ygl-v-gate@1.0.0" },
      instance: { kind: "pack", owner: "bob", state: "active", binding: { target: "git:org/myrepo", rev: "release/1", params: {} } },
    });

    // Verify S5 Slice 1 inventory reflects 0 active legacy-repo instances for bob.
    const activeLegacy = runCli(home, ["verify", "instance", "list", "--kind", "legacy-repo", "--owner", "bob", "--state", "active"]);
    expect(activeLegacy.rc).toBe(0);
    expect(activeLegacy.json).toEqual([]);

    // Verify both audit events recorded atomically.
    const db = new Database(join(home, "ygl-trees.db"), { readonly: true });
    try {
      const retireEvt = db.prepare("SELECT payload FROM events WHERE kind='verifier.instance.retire' AND entity_id=?").get(legacyBobId) as { payload: string } | undefined;
      expect(retireEvt).toBeTruthy();
      expect(JSON.parse(retireEvt!.payload)).toMatchObject({
        reason: "cutover to @myrepo/ygl-v-gate@1.0.0",
        rebound_to: cutover.json.instance.id,
      });
      const rebindEvt = db.prepare("SELECT payload FROM events WHERE kind='verifier.instance.rebind' AND entity_id=?").get(cutover.json.instance.id) as { payload: string } | undefined;
      expect(rebindEvt).toBeTruthy();
      expect(JSON.parse(rebindEvt!.payload)).toMatchObject({
        legacy_id: legacyBobId,
        retired_legacy: true,
      });
    } finally {
      db.close();
    }

    // Rebinding an already-retired legacy instance is refused fail-closed.
    const retryRetired = runCli(home, [
      "verify", "instance", "rebind", legacyBobId,
      "--pack", "@myrepo/ygl-v-gate@1.0.0",
      "--keys", keysFile,
    ]);
    expect(retryRetired.rc).toBe(2);
    expect(retryRetired.json?.reason).toBe("already_retired");
  });

  it("supports explicit overrides (--owner, --schedule, --param, --draft, --allow-unsigned) and PG route wiring", () => {
    const overridden = runCli(home, [
      "verify", "instance", "rebind", legacyCarolId,
      "--pack", "ygl-v-pr-gate@1.0.0",
      "--owner", "erin",
      "--schedule", "on-push",
      "--param", "mode=strict",
      "--draft",
      "--allow-unsigned",
    ]);
    expect(overridden.rc, overridden.out + overridden.err).toBe(0);
    expect(overridden.json).toMatchObject({
      retired: false,
      instance: {
        kind: "pack",
        scope: "global",
        pack: "ygl-v-pr-gate",
        pack_version: "1.0.0",
        owner: "erin",
        schedule: "on-push",
        state: "draft",
        binding: { target: "git:org/myrepo", rev: "dev", params: { mode: "strict" } },
      },
    });

    // PG mode: preflight still catches bad usage before PG open (rc=2), and valid rebind is routed to PG (requires session, not "SQLite workspace face").
    const pgBadUsage = runCli(home, [
      "verify", "instance", "rebind", legacyCarolId,
      "--pack", "ygl-v-pr-gate@1.0.0", "--allow-unsigned", "--retire",
    ], { YGL_DB_URL: "postgres://u:p@127.0.0.1:1/db" });
    expect(pgBadUsage.rc).toBe(2);
    expect(pgBadUsage.json?.error).toMatch(/--retire requires --reason/);

    const pgHome = join(root, "pg-home");
    const pgRouted = runCli(pgHome, [
      "verify", "instance", "rebind", legacyCarolId,
      "--pack", "ygl-v-pr-gate@1.0.0", "--allow-unsigned",
    ], { YGL_DB_URL: "postgres://u:p@127.0.0.1:1/db", YGL_SESSION: "", DSH_SESSION_ID: "" });
    expect(pgRouted.rc).toBe(2);
    expect(pgRouted.json?.error).toMatch(/YGL_SESSION or DSH_SESSION_ID/);
  });
});
