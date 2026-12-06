/**
 * #205 S4 (Slice 3–4) real-PostgreSQL acceptance suite:
 *  - `verify pack register|list|show|resolve|retire` over Central PG (bundled CLI, Schema v19 `verifier_packs`)
 *  - `verify instance create --require-registered-pack` over Central PG (live `--keys` trust check,
 *    digest/engine/spec pins, retired pack/key refusal, and unified #366 D3 owner active quota)
 *  - Zero SQLite residue, zero password leakage, DB-free `verify pack discover` isolation
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { migrateToPg } from "../src/pgsync";
import {
  fingerprintOfRawPublicKey,
  privateKeyFromSeed,
  SIGNING_SCHEME,
  type SigningKeyTable,
} from "../../../verify/core/src/signature";
import { manifestDigest, PACK_CONTRACT, signPackManifest } from "../src/verify-pack";
import { assertNoPgPassword } from "./fixtures/pg-output-guard";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let root = "";
let admin: any;
const dbs: string[] = [];

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function newDb(tag: string): Promise<string> {
  const name = "s4pack_" + tag + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
  await admin.query(`CREATE DATABASE "${name}"`);
  dbs.push(name);
  const u = new URL(adminUrl);
  u.pathname = "/" + name;
  return u.toString();
}

async function withClient<T>(url: string, fn: (c: any) => Promise<T>): Promise<T> {
  const { Client } = require("pg");
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function seedMigratedPg(tag: string): Promise<string> {
  const url = await newDb(tag);
  const seed = new DB(join(root, `${tag}.sqlite`), { managed: true });
  try {
    await migrateToPg(seed, url);
  } finally {
    seed.closeStrict();
  }
  await withClient(url, (c) =>
    c.query(
      `INSERT INTO meta(key,value) VALUES('backend_binding',$1) ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
      [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(url) })]
    )
  );
  return url;
}

function cli(url: string, home: string, args: string[], expectedRc?: number, session = "s4-pack-pg") {
  const p = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      YGL_HOME: home,
      YGL_DB_URL: url,
      YGL_PG_URL: "",
      YGL_PROJECT: "",
      YGL_SESSION: session,
      YGL_NO_UPDATE_CHECK: "1",
      YGL_EVAL_OFFLINE: "1",
    },
  });
  expect(p.error).toBeUndefined();
  expect(p.signal).toBeNull();
  const text = (p.stdout || "") + (p.stderr || "");
  if (adminUrl) assertNoPgPassword(text, adminUrl);
  if (expectedRc !== undefined) expect(p.status, text).toBe(expectedRc);
  return { rc: p.status, json: p.stdout.trim() ? JSON.parse(p.stdout) : null, text };
}

function makeKeyTable(seedByte: number, retired_at?: string): { seed: Buffer; keyId: string; table: SigningKeyTable } {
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

function writePackDir(dir: string, specContent: string, overrides: Record<string, unknown> = {}, seed?: Buffer) {
  mkdirSync(join(dir, "specs"), { recursive: true });
  writeFileSync(join(dir, "specs", "main.json"), specContent);
  const doc: Record<string, unknown> = {
    contract: PACK_CONTRACT,
    pack: "ygl-v-core-aggregate",
    version: "1.0.0",
    engine: "0.130.0",
    contract_version: "1.2",
    tags: { domain: ["verification-infra"], business: ["pr-review"], mode: ["gate", "tree"] },
    specs: [
      {
        name: "main",
        spec_id: "spec_pg_s4_1",
        spec_version: 1,
        sha256: sha256(specContent),
        file: "specs/main.json",
      },
    ],
    nodes: [{ id: "root", spec: "main" }],
    ...overrides,
  };
  if (seed) doc.signature = signPackManifest(doc, seed);
  writeFileSync(join(dir, "pack.json"), JSON.stringify(doc, null, 2));
  return { doc, manifestSha: manifestDigest(doc).sha256 };
}

describe.skipIf(!adminUrl)("#205 S4 central PG verifier pack registry & bound instance CLI (real PG)", () => {
  beforeAll(async () => {
    const target = new URL(adminUrl);
    if (!["127.0.0.1", "[::1]"].includes(target.hostname) || target.pathname !== "/postgres" || !target.port || target.search) {
      throw new Error("isolated numeric-loopback PG admin required");
    }
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    root = mkdtempSync(join(REPO, "tmp/b8-s4-packs-"));
    const { Client } = require("pg");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    vi.stubEnv("YGL_SESSION", "s4-pack-pg");
  }, 60000);

  afterAll(async () => {
    if (admin) {
      for (const name of dbs) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("registers, lists, shows, retires packs and enforces bound instance creation + #366 quota on real PG with zero SQLite residue", async () => {
    const url = await seedMigratedPg("cli");
    const home = join(root, "pg-home");
    const readonlyHome = join(root, "pg-readonly-home");
    mkdirSync(home, { recursive: true });
    mkdirSync(readonlyHome, { recursive: true });

    const goodKey = makeKeyTable(41);
    const retiredKey = makeKeyTable(41, "2026-12-06T00:00:00Z");
    const keysFile = join(root, "keys.json");
    const retiredKeysFile = join(root, "keys-retired.json");
    writeFileSync(keysFile, JSON.stringify(goodKey.table, null, 2));
    writeFileSync(retiredKeysFile, JSON.stringify(retiredKey.table, null, 2));

    const signedDir = join(root, "signed-pack");
    const { manifestSha } = writePackDir(signedDir, '{"pg":1}', {}, goodKey.seed);

    // 1. DB-free discover works even with YGL_DB_URL set and empty YGL_SESSION, creating zero files
    const disc = cli(url, readonlyHome, ["verify", "pack", "discover", "--dir", root], 0, "");
    expect(disc.json.read_only).toBe(true);
    expect(readdirSync(readonlyHome)).toEqual([]);

    // 2. Register signed pack on real PG -> verified, zero SQLite/verify dirs
    const reg = cli(url, home, ["verify", "pack", "register", signedDir, "--keys", keysFile, "--note", "pg-v1"], 0);
    expect(reg.json.signature_status).toBe("verified");
    expect(reg.json.manifest_sha256).toBe(manifestSha);
    expect(existsSync(join(home, "workspace.db"))).toBe(false);
    expect(existsSync(join(home, "verify"))).toBe(false);

    // Idempotent duplicate + conflict check
    const regDup = cli(url, home, ["verify", "pack", "register", signedDir, "--keys", keysFile], 0);
    expect(regDup.json.duplicate).toBe(true);

    const conflictDir = join(root, "conflict-pack");
    writePackDir(conflictDir, '{"pg":2}', {}, goodKey.seed);
    const regConf = cli(url, home, ["verify", "pack", "register", conflictDir, "--keys", keysFile], 2);
    expect(regConf.json.reason).toBe("conflict");

    // 3. Read-only list & show on PG
    const listed = cli(url, home, ["verify", "pack", "list", "--scope", "global", "--tag", "mode=gate"], 0);
    expect(listed.json).toHaveLength(1);
    expect(listed.json[0].id).toBe(reg.json.id);

    const shown = cli(url, home, ["verify", "pack", "show", "ygl-v-core-aggregate@1.0.0"], 0);
    expect(shown.json.manifest_sha256).toBe(manifestSha);

    // 4. Bound instance creation on real PG with live --keys, pins, and --quota 1
    const liveRetired = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/repo-pg-a",
      "--owner", "alice",
      "--require-registered-pack",
      "--keys", retiredKeysFile,
    ], 2);
    expect(liveRetired.json.reason).toBe("untrusted");

    const bound1 = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/repo-pg-a",
      "--owner", "alice",
      "--quota", "1",
      "--require-registered-pack",
      "--keys", keysFile,
      "--expect-manifest", manifestSha,
      "--expect-engine", "0.130.0",
    ], 0);
    expect(bound1.json.pack_id).toBe(reg.json.id);
    expect(bound1.json.pack_manifest_sha256).toBe(manifestSha);

    // Second active instance for alice with --quota 1 -> rc=1 quota_exceeded on real PG
    const overQ = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/repo-pg-b",
      "--owner", "alice",
      "--quota", "1",
      "--require-registered-pack",
      "--keys", keysFile,
    ], 1);
    expect(overQ.json.reason).toBe("quota_exceeded");

    // Draft succeeds under --quota 1
    const draft = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/repo-pg-b",
      "--owner", "alice",
      "--draft",
      "--quota", "1",
      "--require-registered-pack",
      "--keys", keysFile,
    ], 0);
    expect(draft.json.state).toBe("draft");

    // 5. Retire pack on real PG -> subsequent bound create refused (rc=2, retired)
    const ret = cli(url, home, ["verify", "pack", "retire", "ygl-v-core-aggregate@1.0.0", "--reason", "pg-eol"], 0);
    expect(ret.json.state).toBe("retired");

    const afterRet = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/repo-pg-c",
      "--owner", "bob",
      "--require-registered-pack",
      "--keys", keysFile,
    ], 2);
    expect(afterRet.json.reason).toBe("retired");

    expect(existsSync(join(home, "workspace.db"))).toBe(false);
    expect(existsSync(join(home, "verify"))).toBe(false);
  }, 60000);

  it("Central PG CLI E2E: verify pack resolve & bound instance --expect-spec pinning", async () => {
    const url = await seedMigratedPg("resolve");
    const subRoot = join(root, "resolve-suite");
    const home = join(subRoot, "home");
    mkdirSync(home, { recursive: true });

    const goodKey = makeKeyTable(61);
    const retiredKey = makeKeyTable(61, "2026-12-06T00:00:00Z");
    const keysFile = join(subRoot, "keys.json");
    const retiredKeysFile = join(subRoot, "keys-retired.json");
    writeFileSync(keysFile, JSON.stringify(goodKey.table, null, 2));
    writeFileSync(retiredKeysFile, JSON.stringify(retiredKey.table, null, 2));

    const mainSpec = '{"pg_spec":"main-v1"}';
    const auditSpec = '{"pg_spec":"audit-v1"}';
    const mainSha = sha256(mainSpec);
    const auditSha = sha256(auditSpec);
    const multiDir = join(subRoot, "multi-pack");
    mkdirSync(join(multiDir, "specs"), { recursive: true });
    writeFileSync(join(multiDir, "specs", "audit.json"), auditSpec);
    const { manifestSha } = writePackDir(
      multiDir,
      mainSpec,
      {
        specs: [
          { name: "main", spec_id: "spec_pg_main", spec_version: 1, sha256: mainSha, file: "specs/main.json" },
          { name: "audit", spec_id: "spec_pg_audit", spec_version: 1, sha256: auditSha, file: "specs/audit.json" },
        ],
        nodes: [
          { id: "root", spec: "main" },
          { id: "audit", spec: "audit", after: ["root"] },
        ],
      },
      goodKey.seed
    );
    cli(url, home, ["verify", "pack", "register", multiDir, "--keys", keysFile], 0);

    const projDir = join(subRoot, "proj-pack");
    writePackDir(projDir, '{"pg_proj":1}', { pack: "@pg-app/ygl-v-gate", version: "1.0.0" }, goodKey.seed);
    cli(url, home, ["verify", "pack", "register", projDir, "--keys", keysFile], 0);

    // 1. Signed resolve with full manifest verification + repeatable --expect-spec -> rc=0
    const resOk = cli(url, home, [
      "verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0",
      "--keys", keysFile,
      "--manifest", multiDir,
      "--target", "git:org/any-pg-repo",
      "--expect-manifest", manifestSha,
      "--expect-engine", "0.130.0",
      "--expect-spec", `main=${mainSha}`,
      "--expect-spec", `audit=${auditSha}`,
    ], 0);
    expect(resOk.json.ok).toBe(true);
    expect(resOk.json.checks.manifest_verified).toBe(true);
    expect(resOk.json.checks.expected_specs).toEqual(["audit", "main"]);

    // 2. Tampered manifest, retired key, mismatched spec sha, cross-project target, unregistered pack
    const tampered = join(subRoot, "tampered.json");
    writeFileSync(tampered, JSON.stringify({ ...JSON.parse(readFileSync(join(multiDir, "pack.json"), "utf8")), engine: "9.9.9" }));
    expect(cli(url, home, ["verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0", "--keys", keysFile, "--manifest", tampered], 2).json.reason).toBe("digest_mismatch");
    expect(cli(url, home, ["verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0", "--keys", retiredKeysFile], 2).json.reason).toBe("untrusted");
    expect(cli(url, home, ["verify", "pack", "resolve", "ygl-v-core-aggregate@1.0.0", "--keys", keysFile, "--expect-spec", `audit=${"f".repeat(64)}`], 2).json.reason).toBe("digest_mismatch");
    expect(cli(url, home, ["verify", "pack", "resolve", "@pg-app/ygl-v-gate@1.0.0", "--keys", keysFile, "--target", "git:org/other-app"], 2).json.reason).toBe("cross_project");
    expect(cli(url, home, ["verify", "pack", "resolve", "@pg-app/ygl-v-missing@1.0.0", "--keys", keysFile], 1).json.reason).toBe("not_registered");

    // 3. Bound instance create with --expect-spec on Central PG: mismatch refuses (rc=2, zero writes), match succeeds
    const badInst = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/pg-bound-spec",
      "--owner", "alice",
      "--require-registered-pack",
      "--keys", keysFile,
      "--expect-spec", `main=${mainSha}`,
      "--expect-spec", `audit=${"0".repeat(64)}`,
    ], 2);
    expect(badInst.json.reason).toBe("digest_mismatch");
    expect(cli(url, home, ["verify", "instance", "list"], 0).json).toHaveLength(0);

    const okInst = cli(url, home, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:org/pg-bound-spec",
      "--owner", "alice",
      "--require-registered-pack",
      "--keys", keysFile,
      "--expect-spec", `main=${mainSha}`,
      "--expect-spec", `audit=${auditSha}`,
    ], 0);
    expect(okInst.json.pack_manifest_sha256).toBe(manifestSha);
    expect(cli(url, home, ["verify", "instance", "list"], 0).json).toHaveLength(1);
    expect(existsSync(join(home, "workspace.db"))).toBe(false);
    expect(existsSync(join(home, "verify"))).toBe(false);
  }, 60000);
});
