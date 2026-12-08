/**
 * #205 S2 (first slice) real-PostgreSQL acceptance suite (C1–C6, C8–C9):
 *   C1: 8 concurrent real PG connections competing on one instance (1 winner, 7 busy) + parallel
 *       different instances + explicit lock-timeout process_error (rc=1, never disguised as busy).
 *   C2: Same-node release→reclaim ABA, stale renew/release zero-impact, lease row preserved,
 *       BigInt > 2^53 generation round-trip & MAX_PG_BIGINT overflow refusal.
 *   C3: Lock-queued clock_timestamp() boundary (expires_at <= t_decision after lock wait) & takeover.
 *   C4: Owner-change & retire concurrent lock-order lease revocation.
 *   C5: Atomicity under fault injection after lease write / receipt write / audit write (zero residue)
 *       + op_id parameter/actor conflict.
 *   C6: Lost-ACK active replay (no expiry slide, no extra audit) + expired/released write refusal +
 *       strictly read-only receipt lookup (historical:true, authority:true|false, actor auth).
 *   C8: Real PG CLI bundle end-to-end (zero SQLite files, zero verify/ dirs, redacted errors).
 *   C9: SQLite→PG migration boundary (historical runs preserved, live SQLite lease cleared, generation
 *       high-water mark kept) + controlled registry incarnation rotation.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import { verifierInstanceCreate, verifierInstanceRetire } from "../../../research/pipeline/src/writes";
import { payloadHash } from "../../../verify/core/src/engine";
import type { VerifyReport } from "../../../verify/core/src/contract";
import {
  MAX_PG_BIGINT,
  rotateRegistryIncarnation,
  verifierLeaseClaim,
  verifierLeaseReceiptLookup,
  verifierLeaseRelease,
  verifierLeaseRenew,
} from "../../../research/pipeline/src/verifier-leases";
import { SEAL_LEASE_SQL, verifierRunAccept } from "../../../research/pipeline/src/verifier-handback";
import { acceptAndPublishRun, publishAcceptedRun } from "../src/verify-handback";
import { migrateToPg, syncToPg } from "../src/pgsync";
import { assertNoPgPassword } from "./fixtures/pg-output-guard";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let root = "";
let admin: any;
const dbs: string[] = [];

async function newDb(tag: string): Promise<string> {
  const name = "s2lease_" + tag + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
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

async function seedMigratedPg(tag: string, populate?: (db: DB) => void): Promise<string> {
  const url = await newDb(tag);
  const seed = new DB(join(root, `${tag}.sqlite`), { managed: true });
  try {
    if (populate) populate(seed);
    await migrateToPg(seed, url);
  } finally {
    seed.closeStrict();
  }
  await withClient(url, (c) =>
    c.query(`INSERT INTO meta(key,value) VALUES('backend_binding',$1) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [
      JSON.stringify({ mode: "pg", url_hash: pgTargetHash(url) }),
    ])
  );
  return url;
}

function cli(url: string, home: string, args: string[], expectedRc?: number) {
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
      YGL_SESSION: "s2-lease-pg",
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

async function createActiveInstance(
  ds: Parameters<typeof verifierInstanceCreate>[0],
  id: string,
  repo: string
) {
  return (
    await verifierInstanceCreate(ds, {
      id,
      identity_sha256: `sha_${id}`,
      kind: "pack",
      pack: "ygl-v-pr-gate",
      pack_version: "1.0.0",
      binding: JSON.stringify({ params: {}, rev: "main", target: `git:${repo}` }),
      owner: "ops",
      schedule: "manual",
      state: "active",
    })
  ).row;
}

describe.skipIf(!adminUrl)("#205 S2 central PG verifier leases (real PG)", () => {
  beforeAll(async () => {
    const target = new URL(adminUrl);
    if (!["127.0.0.1", "[::1]"].includes(target.hostname) || target.pathname !== "/postgres" || !target.port || target.search) {
      throw new Error("isolated numeric-loopback PG admin required");
    }
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    root = mkdtempSync(join(REPO, "tmp/b8-s2-leases-"));
    const { Client } = require("pg");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    vi.stubEnv("YGL_SESSION", "s2-lease-pg");
  }, 60000);

  afterAll(async () => {
    if (admin) {
      for (const name of dbs) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("C1: 8 independent PG connections compete on one instance → 1 winner, 7 busy; distinct instances run in parallel; lock timeout is rc 1 process_error", async () => {
    const url = await seedMigratedPg("c1");
    const owners = Array.from({ length: 8 }, () => createWorkspaceOrm({ dialect: "postgres", url }));
    try {
      const dsList = await Promise.all(owners.map((o) => o.getPgOrm(url)));
      const instA = (
        await verifierInstanceCreate(dsList[0], {
          id: "vi_c1_a",
          identity_sha256: "sha_c1_a",
          kind: "pack",
          pack: "ygl-v-pr-gate",
          pack_version: "1.0.0",
          binding: '{"params":{},"rev":"main","target":"git:o/r"}',
          owner: "ops",
          schedule: "manual",
          state: "active",
        })
      ).row;
      const instB = (
        await verifierInstanceCreate(dsList[0], {
          id: "vi_c1_b",
          identity_sha256: "sha_c1_b",
          kind: "pack",
          pack: "ygl-v-release-audit",
          pack_version: "1.0.0",
          binding: '{"params":{},"rev":"main","target":"git:o/r2"}',
          owner: "ops",
          schedule: "manual",
          state: "active",
        })
      ).row;

      const settled = await Promise.allSettled(
        dsList.map((ds, idx) =>
          verifierLeaseClaim(ds, {
            instance_id: instA.id,
            holder: `node-${idx}`,
            op_id: `op-c1-${idx}`,
            ttl_seconds: 60,
          })
        )
      );
      const winners = settled.filter((s) => s.status === "fulfilled") as PromiseFulfilledResult<any>[];
      const losers = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(7);
      expect(winners[0].value.generation).toBe("1");
      expect(losers.every((l) => l.reason?.rc === 2 && l.reason?.reason === "busy")).toBe(true);

      // Different instance can be claimed concurrently while instA is held.
      const winB = await verifierLeaseClaim(dsList[1], {
        instance_id: instB.id,
        holder: "node-parallel",
        op_id: "op-c1-b",
        ttl_seconds: 60,
      });
      expect(winB.generation).toBe("1");

      // Explicit PG lock timeout (55P03) surfaces as process_error rc=1, NOT busy rc=2.
      await withClient(url, async (blocker) => {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM verifier_instances WHERE id=$1 FOR UPDATE", [instA.id]);
        try {
          const wrapped = {
            options: dsList[2].options,
            transaction: (fn: any) =>
              dsList[2].transaction(async (mgr: any) => {
                await mgr.query("SET LOCAL lock_timeout = '50ms'");
                return fn(mgr);
              }),
          } as any;
          await expect(
            verifierLeaseClaim(wrapped, { instance_id: instA.id, holder: "node-timeout", op_id: "op-c1-to", ttl_seconds: 60 })
          ).rejects.toMatchObject({ rc: 1, reason: "process_error" });
        } finally {
          await blocker.query("ROLLBACK");
        }
      });
    } finally {
      await Promise.all(owners.map((o) => o.close()));
    }
  }, 60000);

  it("C2: same-node release→reclaim ABA, preserved lease row, BigInt > 2^53 generation & overflow refusal", async () => {
    const url = await seedMigratedPg("c2");
    const owner = createWorkspaceOrm({ dialect: "postgres", url });
    try {
      const ds = await owner.getPgOrm(url);
      await verifierInstanceCreate(ds, {
        id: "vi_c2",
        identity_sha256: "sha_c2",
        kind: "pack",
        pack: "ygl-v-pr-gate",
        pack_version: "1.0.0",
        binding: '{"params":{},"rev":"main","target":"git:o/c2"}',
        owner: "ops",
        schedule: "manual",
        state: "active",
      });

      const l1 = await verifierLeaseClaim(ds, { instance_id: "vi_c2", holder: "node-a", op_id: "op-c2-1", ttl_seconds: 60 });
      expect(l1.generation).toBe("1");
      const rel = await verifierLeaseRelease(ds, { instance_id: "vi_c2", holder: "node-a", generation: l1.generation, op_id: "op-c2-rel" });
      expect(rel.released_generation).toBe("1");
      expect(rel.generation).toBe("2");

      // Row is NEVER deleted after release.
      const afterRel = await withClient(url, async (c) => (await c.query("SELECT generation::text AS g, holder FROM verifier_leases WHERE instance_id='vi_c2'")).rows);
      expect(afterRel).toEqual([{ g: "2", holder: null }]);

      // Same node reclaims → generation advances to 3 (not 1).
      const l2 = await verifierLeaseClaim(ds, { instance_id: "vi_c2", holder: "node-a", op_id: "op-c2-2", ttl_seconds: 60 });
      expect(l2.generation).toBe("3");

      // Stale generation 1 from the SAME node cannot renew or release generation 3.
      await expect(
        verifierLeaseRenew(ds, { instance_id: "vi_c2", holder: "node-a", generation: "1", op_id: "op-c2-stale-ren" })
      ).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      await expect(
        verifierLeaseRelease(ds, { instance_id: "vi_c2", holder: "node-a", generation: "1", op_id: "op-c2-stale-rel" })
      ).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });

      // BigInt > 2^53 (9007199254740992) stays exact decimal string without JS Number rounding.
      await withClient(url, (c) =>
        c.query("UPDATE verifier_leases SET generation = 9007199254740992, holder = NULL, expires_at = NULL WHERE instance_id='vi_c2'")
      );
      const hi = await verifierLeaseClaim(ds, { instance_id: "vi_c2", holder: "node-big", op_id: "op-c2-big1", ttl_seconds: 60 });
      expect(hi.generation).toBe("9007199254740993");
      const hiRenew = await verifierLeaseRenew(ds, { instance_id: "vi_c2", holder: "node-big", generation: "9007199254740993", op_id: "op-c2-big2", ttl_seconds: 90 });
      expect(hiRenew.generation).toBe("9007199254740993");
      const hiRel = await verifierLeaseRelease(ds, { instance_id: "vi_c2", holder: "node-big", generation: "9007199254740993", op_id: "op-c2-big3" });
      expect(hiRel.generation).toBe("9007199254740994");

      // Upper-bound bigint refuses increment without wraparound.
      await withClient(url, (c) =>
        c.query(`UPDATE verifier_leases SET generation = ${MAX_PG_BIGINT.toString()}, holder = NULL, expires_at = NULL WHERE instance_id='vi_c2'`)
      );
      await expect(
        verifierLeaseClaim(ds, { instance_id: "vi_c2", holder: "node-max", op_id: "op-c2-max", ttl_seconds: 60 })
      ).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    } finally {
      await owner.close();
    }
  }, 60000);

  it("C3: queued transaction uses post-lock clock_timestamp() (expires_at <= t_decision is expired) and allows takeover", async () => {
    const url = await seedMigratedPg("c3");
    const ownerA = createWorkspaceOrm({ dialect: "postgres", url });
    const ownerB = createWorkspaceOrm({ dialect: "postgres", url });
    try {
      const dsA = await ownerA.getPgOrm(url);
      const dsB = await ownerB.getPgOrm(url);
      await verifierInstanceCreate(dsA, {
        id: "vi_c3",
        identity_sha256: "sha_c3",
        kind: "pack",
        pack: "ygl-v-pr-gate",
        pack_version: "1.0.0",
        binding: '{"params":{},"rev":"main","target":"git:o/c3"}',
        owner: "ops",
        schedule: "manual",
        state: "active",
      });
      const claimed = await verifierLeaseClaim(dsA, { instance_id: "vi_c3", holder: "node-a", op_id: "op-c3-1", ttl_seconds: 60 });

      // Blocker holds the instance row lock while advancing DB wall clock past expiry;
      // Transaction A starts BEFORE expiry and waits on the row lock, proving transaction_timestamp()
      // would wrongly succeed while post-lock clock_timestamp() correctly rejects.
      await withClient(url, async (blocker) => {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM verifier_instances WHERE id='vi_c3' FOR UPDATE");
        const queuedRenew = verifierLeaseRenew(dsA, {
          instance_id: "vi_c3",
          holder: "node-a",
          generation: claimed.generation,
          op_id: "op-c3-queued-renew",
          ttl_seconds: 60,
        });
        await new Promise((r) => setTimeout(r, 80));
        await blocker.query(
          `UPDATE verifier_leases
           SET expires_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
           WHERE instance_id='vi_c3'`
        );
        await new Promise((r) => setTimeout(r, 20));
        await blocker.query("COMMIT");
        await expect(queuedRenew).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      });

      // Expired lease can immediately be taken over by node-b with generation 2.
      const takeover = await verifierLeaseClaim(dsB, { instance_id: "vi_c3", holder: "node-b", op_id: "op-c3-takeover", ttl_seconds: 60 });
      expect(takeover.generation).toBe("2");
      expect(takeover.holder).toBe("node-b");
    } finally {
      await Promise.all([ownerA.close(), ownerB.close()]);
    }
  }, 60000);

  it("C4: owner change and retire share the instance row lock and revoke active leases atomically", async () => {
    const url = await seedMigratedPg("c4");
    const owner = createWorkspaceOrm({ dialect: "postgres", url });
    try {
      const ds = await owner.getPgOrm(url);
      const inst = (
        await verifierInstanceCreate(ds, {
          id: "vi_c4",
          identity_sha256: "sha_c4",
          kind: "pack",
          pack: "ygl-v-pr-gate",
          pack_version: "1.0.0",
          binding: '{"params":{},"rev":"main","target":"git:o/c4"}',
          owner: "alice",
          schedule: "manual",
          state: "active",
        })
      ).row;

      const l1 = await verifierLeaseClaim(ds, { instance_id: inst.id, holder: "holder-alice", op_id: "op-c4-1", ttl_seconds: 60 });
      expect(l1.binding_rev).toBe(1);

      // Owner change bumps binding_rev and revokes active lease atomically.
      const changed = await verifierInstanceCreate(ds, {
        id: inst.id,
        identity_sha256: "sha_c4",
        kind: "pack",
        pack: "ygl-v-pr-gate",
        pack_version: "1.0.0",
        binding: '{"params":{},"rev":"main","target":"git:o/c4"}',
        owner: "bob",
        schedule: "manual",
        state: "active",
      });
      expect(changed.updated).toEqual(["owner"]);
      expect(Number(changed.row.binding_rev)).toBe(2);

      // Old holder is fenced out immediately.
      await expect(
        verifierLeaseRenew(ds, { instance_id: inst.id, holder: "holder-alice", generation: l1.generation, op_id: "op-c4-stale" })
      ).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });

      // New holder claims generation 3 (1 -> 2 on revoke -> 3 on claim).
      const l2 = await verifierLeaseClaim(ds, { instance_id: inst.id, holder: "holder-bob", op_id: "op-c4-2", ttl_seconds: 60 });
      expect(l2.generation).toBe("3");
      expect(l2.binding_rev).toBe(2);

      // Retire revokes active lease and prevents any subsequent renew or claim.
      await verifierInstanceRetire(ds, inst.id, "done");
      await expect(
        verifierLeaseRenew(ds, { instance_id: inst.id, holder: "holder-bob", generation: l2.generation, op_id: "op-c4-post-retire-ren" })
      ).rejects.toMatchObject({ rc: 2, reason: "inactive" });
      await expect(
        verifierLeaseClaim(ds, { instance_id: inst.id, holder: "holder-bob", op_id: "op-c4-post-retire-clm" })
      ).rejects.toMatchObject({ rc: 2, reason: "inactive" });
    } finally {
      await owner.close();
    }
  }, 60000);

  it("C5 & C6: injected failure rolls back cleanly (zero residue); lost-ACK replay & read-only historical receipt lookup", async () => {
    const url = await seedMigratedPg("c56");
    const owner = createWorkspaceOrm({ dialect: "postgres", url });
    try {
      const ds = await owner.getPgOrm(url);
      await verifierInstanceCreate(ds, {
        id: "vi_c56",
        identity_sha256: "sha_c56",
        kind: "pack",
        pack: "ygl-v-pr-gate",
        pack_version: "1.0.0",
        binding: '{"params":{},"rev":"main","target":"git:o/c56"}',
        owner: "ops",
        schedule: "manual",
        state: "active",
      });

      // C5: Fault injection at each stage leaves ZERO lease, receipt, or audit rows.
      for (const stage of ["afterLeaseWrite", "afterReceiptWrite", "afterAuditWrite"] as const) {
        await expect(
          verifierLeaseClaim(
            ds,
            { instance_id: "vi_c56", holder: "node-fail", op_id: `op-fail-${stage}`, ttl_seconds: 60 },
            { [stage]: async () => { throw new Error(`injected-${stage}`); } }
          )
        ).rejects.toMatchObject({ rc: 1, reason: "process_error" });
      }
      const residue = await withClient(url, async (c) => ({
        leases: (await c.query("SELECT count(*)::int n FROM verifier_leases WHERE instance_id='vi_c56'")).rows[0].n,
        receipts: (await c.query("SELECT count(*)::int n FROM verifier_op_receipts WHERE instance_id='vi_c56'")).rows[0].n,
        events: (await c.query("SELECT count(*)::int n FROM events WHERE entity_id='vi_c56' AND kind LIKE 'verifier.lease.%'")).rows[0].n,
      }));
      expect(residue).toEqual({ leases: 0, receipts: 0, events: 0 });

      // C6: Successful claim + active same-op replay returns duplicate:true with zero extra audit/gen bump.
      const claim1 = await verifierLeaseClaim(ds, { instance_id: "vi_c56", holder: "node-a", op_id: "op-c6-claim", ttl_seconds: 60 });
      const claimReplay = await verifierLeaseClaim(ds, { instance_id: "vi_c56", holder: "node-a", op_id: "op-c6-claim", ttl_seconds: 60 });
      expect(claimReplay).toMatchObject({ ...claim1, duplicate: true });

      // Same op_id with changed params or actor → conflict.
      await expect(
        verifierLeaseClaim(ds, { instance_id: "vi_c56", holder: "node-a", op_id: "op-c6-claim", ttl_seconds: 120 })
      ).rejects.toMatchObject({ rc: 2, reason: "conflict" });
      await expect(
        verifierLeaseClaim(ds, { instance_id: "vi_c56", holder: "node-other", op_id: "op-c6-claim", ttl_seconds: 60 })
      ).rejects.toMatchObject({ rc: 2, reason: "conflict" });

      // Active renew replay does NOT slide expires_at.
      const ren1 = await verifierLeaseRenew(ds, { instance_id: "vi_c56", holder: "node-a", generation: "1", op_id: "op-c6-ren", ttl_seconds: 120 });
      await new Promise((r) => setTimeout(r, 40));
      const renReplay = await verifierLeaseRenew(ds, { instance_id: "vi_c56", holder: "node-a", generation: "1", op_id: "op-c6-ren", ttl_seconds: 120 });
      expect(renReplay).toMatchObject({ expires_at: ren1.expires_at, duplicate: true });

      // Live receipt lookup shows historical:true, authority:true.
      const liveRec = await verifierLeaseReceiptLookup(ds, { op_id: "op-c6-claim", holder: "node-a" });
      expect(liveRec).toMatchObject({ op_id: "op-c6-claim", historical: true, authority: true, generation: "1" });
      // Wrong actor is refused unauthorized.
      await expect(verifierLeaseReceiptLookup(ds, { op_id: "op-c6-claim", holder: "node-evil" })).rejects.toMatchObject({
        rc: 2,
        reason: "unauthorized",
      });

      // Release revokes authority; replaying old claim/renew/release write ops is refused stale_acquisition.
      await verifierLeaseRelease(ds, { instance_id: "vi_c56", holder: "node-a", generation: "1", op_id: "op-c6-rel" });
      await expect(
        verifierLeaseClaim(ds, { instance_id: "vi_c56", holder: "node-a", op_id: "op-c6-claim", ttl_seconds: 60 })
      ).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      await expect(
        verifierLeaseRelease(ds, { instance_id: "vi_c56", holder: "node-a", generation: "1", op_id: "op-c6-rel" })
      ).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      await expect(
        verifierLeaseRelease(ds, { instance_id: "vi_c56", holder: "node-b", generation: "1", op_id: "op-c6-rel" })
      ).rejects.toMatchObject({ rc: 2, reason: "conflict" });

      // Read-only receipt lookup after release reports historical:true, authority:false with ZERO audit writes.
      const eventsBefore = await withClient(url, async (c) => (await c.query("SELECT count(*)::int n FROM events WHERE entity_id='vi_c56'")).rows[0].n);
      const histClaim = await verifierLeaseReceiptLookup(ds, { op_id: "op-c6-claim", holder: "node-a" });
      const histRel = await verifierLeaseReceiptLookup(ds, { op_id: "op-c6-rel", holder: "node-a" });
      expect(histClaim).toMatchObject({ historical: true, authority: false, generation: "1" });
      expect(histRel).toMatchObject({ historical: true, authority: false, released_generation: "1", generation: "2" });
      const eventsAfter = await withClient(url, async (c) => (await c.query("SELECT count(*)::int n FROM events WHERE entity_id='vi_c56'")).rows[0].n);
      expect(eventsAfter).toBe(eventsBefore);
    } finally {
      await owner.close();
    }
  }, 60000);

  it("C8 & C9: PG CLI bundle end-to-end, SQLite→PG migration clears live leases while keeping high-water marks, and registry incarnation rotation fences all leases", async () => {
    const url = await seedMigratedPg("c89", (seed) => {
      seed.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES('vi_mig','sha_mig','pack','ygl-v-pr-gate','1.0.0','{"params":{},"rev":"main","target":"git:o/mig"}','alice','manual','active','','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','',1)`
      );
      seed.run(
        `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created)
         VALUES('run_hist1','vi_mig','PASS','2026-11-01T00:01:00Z','abc','','','legacy','0.128.0','2026-11-01T00:01:00Z')`
      );
      seed.run(
        `INSERT INTO verifier_leases(instance_id,generation,holder,attempt_id,expires_at,claimed_at,claim_op_id,terminal_run_id,updated)
         VALUES('vi_mig',42,'stale-sqlite-holder','att_0','2099-01-01T00:00:00Z','2026-11-01T00:00:00Z','op_0',NULL,'2026-11-01T00:00:00Z')`
      );
    });

    // C9 migration check: incarnation backfilled, run stays historical, lease generation 42 preserved, live holder/expiry cleared.
    await withClient(url, async (c) => {
      const inst = (await c.query("SELECT incarnation FROM verifier_instances WHERE id='vi_mig'")).rows[0];
      expect(inst.incarnation).toMatch(/^inc_[0-9a-f]{24}$/);
      const run = (await c.query("SELECT mode FROM verifier_runs WHERE id='run_hist1'")).rows[0];
      expect(run.mode).toBe("historical");
      const lease = (await c.query("SELECT generation::text AS g, holder, expires_at FROM verifier_leases WHERE instance_id='vi_mig'")).rows[0];
      expect(lease).toEqual({ g: "42", holder: null, expires_at: null });
    });

    // C8: Real PG CLI bundle end-to-end (creates no SQLite DB and no $YGL_HOME/verify dir).
    const pgHome = join(root, "pg-cli-home");
    const created = cli(url, pgHome, [
      "verify", "instance", "create",
      "--pack", "ygl-v-core-aggregate@1.0.0",
      "--target", "git:NelsonLongxiang/ygl-trees",
      "--rev", "origin/master",
      "--owner", "supervisor",
      "--allow-unregistered",
    ], 0).json;
    expect(created.incarnation).toMatch(/^inc_[0-9a-f]{24}$/);

    // First claim on vi_mig advances high-water generation 42 → 43.
    const claimedMig = cli(url, pgHome, [
      "verify", "lease", "claim", "vi_mig", "--holder", "exec-1", "--op-id", "op-cli-1", "--ttl", "120",
    ], 0).json;
    expect(claimedMig.generation).toBe("43");

    const shown = cli(url, pgHome, ["verify", "instance", "show", "vi_mig"], 0).json;
    expect(shown.lease).toMatchObject({ generation: "43", holder: "exec-1" });
    expect(shown.runs[0]).toMatchObject({ id: "run_hist1", mode: "historical" });

    const renewed = cli(url, pgHome, [
      "verify", "lease", "renew", "vi_mig",
      "--holder", "exec-1",
      "--generation", "43",
      "--op-id", "op-cli-2",
      "--ttl", "180",
      "--registry-id", claimedMig.registry_id,
      "--registry-incarnation", claimedMig.registry_incarnation,
      "--incarnation", claimedMig.incarnation,
    ], 0).json;
    expect(renewed.generation).toBe("43");

    // Controlled registry incarnation rotation invalidates all live leases.
    const owner = createWorkspaceOrm({ dialect: "postgres", url });
    try {
      const ds = await owner.getPgOrm(url);
      const rot = await rotateRegistryIncarnation(ds, "snapshot-recovery-drill");
      expect(rot.registry_incarnation).not.toBe(claimedMig.registry_incarnation);
      expect(rot.invalidated).toBeGreaterThanOrEqual(1);
    } finally {
      await owner.close();
    }

    // Old acquisition is now stale on renew, and receipt lookup reports authority:false.
    const staleAfterRot = cli(url, pgHome, [
      "verify", "lease", "renew", "vi_mig",
      "--holder", "exec-1",
      "--generation", "43",
      "--op-id", "op-cli-3",
      "--registry-incarnation", claimedMig.registry_incarnation,
    ], 2).json;
    expect(staleAfterRot.reason).toBe("stale_acquisition");

    const recAfterRot = cli(url, pgHome, [
      "verify", "lease", "receipt", "op-cli-1", "--holder", "exec-1",
    ], 0).json;
    expect(recAfterRot).toMatchObject({ historical: true, authority: false, generation: "43" });

    // No SQLite database or $YGL_HOME/verify folder was created in PG mode.
    expect(existsSync(join(pgHome, "ygl-trees.db"))).toBe(false);
    expect(existsSync(join(pgHome, "verify"))).toBe(false);
    expect(readdirSync(pgHome)).toEqual(["pg-binding.json"]);
  }, 60000);

  it("refuses db sync pg against a bound central PG workspace and preserves gen-3 lease fences, receipts, instances, and meta", async () => {
    const url = await seedMigratedPg("syncguard");
    await withClient(url, (c) =>
      c.query(`INSERT INTO meta(key,value) VALUES('backend_binding',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [
        JSON.stringify({ mode: "pg", url_hash: pgTargetHash(url) }),
      ])
    );
    const owner = createWorkspaceOrm({ dialect: "postgres", url });
    const emptyLocal = new DB(join(root, "syncguard-empty-local.db"), { lock: false });
    try {
      const ds = await owner.getPgOrm(url);
      await createActiveInstance(ds, "vi_syncguard", "o/syncguard");
      const c1 = await verifierLeaseClaim(ds, { instance_id: "vi_syncguard", holder: "node-a", op_id: "op-sg-1", ttl_seconds: 60 });
      expect(c1.generation).toBe("1");
      const rel = await verifierLeaseRelease(ds, { instance_id: "vi_syncguard", holder: "node-a", generation: "1", op_id: "op-sg-2" });
      expect(rel.generation).toBe("2");
      const c3 = await verifierLeaseClaim(ds, { instance_id: "vi_syncguard", holder: "node-b", op_id: "op-sg-3", ttl_seconds: 60 });
      expect(c3.generation).toBe("3");

      // Concurrent same-op_id replay on active instance serializes and returns duplicate:true.
      const dupReplay = await verifierLeaseClaim(ds, { instance_id: "vi_syncguard", holder: "node-b", op_id: "op-sg-3", ttl_seconds: 60 });
      expect(dupReplay).toMatchObject({ duplicate: true, generation: "3" });

      // Attempting db sync pg from an empty local SQLite MUST be refused without wiping anything.
      await expect(syncToPg(emptyLocal, url)).rejects.toThrow(/refusing db sync pg: target PG is a central workspace/);

      const after = await withClient(url, async (c) => ({
        lease: (await c.query("SELECT generation::text AS g, holder FROM verifier_leases WHERE instance_id='vi_syncguard'")).rows[0],
        receipts: (await c.query("SELECT count(*)::int n FROM verifier_op_receipts WHERE instance_id='vi_syncguard'")).rows[0].n,
        instances: (await c.query("SELECT count(*)::int n FROM verifier_instances WHERE id='vi_syncguard'")).rows[0].n,
        metaKeys: (await c.query("SELECT key FROM meta WHERE key IN ('backend_binding','verifier.registry_id') ORDER BY key")).rows.map((r: any) => r.key),
      }));
      expect(after.lease).toEqual({ g: "3", holder: "node-b" });
      expect(after.receipts).toBe(3);
      expect(after.instances).toBe(1);
      expect(after.metaKeys).toEqual(["backend_binding", "verifier.registry_id"]);
    } finally {
      emptyLocal.close();
      await owner.close();
    }
  }, 60000);

  it("S2 Slice 2 (C5/C6/C7): real PG claim → atomic hand-back → duplicate → second-terminal conflict → post-commit release & publish recovery", async () => {
    const url = await seedMigratedPg("handback");
    const owner = createWorkspaceOrm({ dialect: "postgres", url });
    const verifyRoot = join(root, "hb-verify");
    mkdirSync(join(verifyRoot, "registrations"), { recursive: true });
    mkdirSync(join(verifyRoot, "binaries"), { recursive: true });
    const specSha = "a".repeat(64);
    const targetSha = "b".repeat(64);
    const baseReport: VerifyReport = {
      contract_version: "1.1",
      run_id: "run_pg_hb_1",
      spec_id: "spec_pg_hb",
      data_source: { kind: "sqlite-snapshot", sha256: targetSha, source: "snap.db", captured_at: "2026-12-06T00:00:00Z" },
      started: "2026-12-06T00:00:00Z",
      finished: "2026-12-06T00:00:05Z",
      verifier: { mode: "open", engine_version: "0.129.0", spec_version: 1, corpus_version: "1.0", sealed_review: false },
      as_of: { kind: "commit", ref: "abc1234" },
      summary: { pass: 1, fail: 0, needs_material: 0, error: 0 },
      overall: "PASS",
      reason: "pg handback ok",
      vu: [],
      exceptions: [],
    };
    const report: VerifyReport = { ...baseReport, payload_sha256: payloadHash({ ...baseReport, payload_sha256: undefined } as VerifyReport) };
    const reportFile = join(root, "pg-hb-report.json");
    writeFileSync(reportFile, JSON.stringify(report));

    try {
      const ds = await owner.getPgOrm(url);
      await createActiveInstance(ds, "vi_hb_pg", "o/hb");
      const lease = await verifierLeaseClaim(ds, { instance_id: "vi_hb_pg", holder: "node-a", op_id: "op-hb-claim", ttl_seconds: 60, attempt_id: "att-hb-1" });

      const baseAccept = {
        instance_id: "vi_hb_pg", run_id: "run_pg_hb_guard", holder: "node-a", op_id: "op-hb-guard",
        generation: lease.generation, attempt_id: "att-hb-1", verdict: "PASS", judged_at: report.finished,
        spec_id: "spec_pg_hb", spec_version: 1, spec_sha256: specSha, payload_sha256: report.payload_sha256!,
        engine_version: "0.129.0", evidence_ref: `sha256:${specSha}`,
      };
      const countResidue = () => withClient(url, async (c) => ({
        runs: (await c.query("SELECT count(*)::int n FROM verifier_runs WHERE instance_id='vi_hb_pg'")).rows[0].n,
        receipts: (await c.query("SELECT count(*)::int n FROM verifier_op_receipts WHERE instance_id='vi_hb_pg' AND kind='accept'")).rows[0].n,
        events: (await c.query("SELECT count(*)::int n FROM events WHERE kind='verifier.run.accept'")).rows[0].n,
        term: (await c.query("SELECT terminal_run_id FROM verifier_leases WHERE instance_id='vi_hb_pg'")).rows[0].terminal_run_id,
      }));

      // S3: attempt_id mismatch rejected by real PG SEAL_LEASE_SQL with zero residue
      await expect(verifierRunAccept(ds, { ...baseAccept, attempt_id: "att-wrong", op_id: "op-hb-s3" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      expect(await countResidue()).toEqual({ runs: 0, receipts: 0, events: 0, term: null });

      // I2: wrong incarnation rejected as stale_acquisition with zero residue
      await expect(verifierRunAccept(ds, { ...baseAccept, incarnation: "inc_wrong", op_id: "op-hb-i2" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      expect(await countResidue()).toEqual({ runs: 0, receipts: 0, events: 0, term: null });

      // S4: concurrent terminal_run_id set right before SEAL_LEASE_SQL is blocked by SQL `terminal_run_id IS NULL`
      await expect(verifierRunAccept(ds, { ...baseAccept, op_id: "op-hb-s4" }, {
        beforeSeal: async (mgr) => {
          await mgr.query("UPDATE verifier_leases SET terminal_run_id='run_raced' WHERE instance_id=$1", ["vi_hb_pg"]);
        },
      })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      expect(await countResidue()).toEqual({ runs: 0, receipts: 0, events: 0, term: null });

      // S1 & S2: expired lease & exact expires_at == t boundary rejected by real PG SEAL_LEASE_SQL
      const savedExp = await withClient(url, async (c) => (await c.query("SELECT expires_at FROM verifier_leases WHERE instance_id='vi_hb_pg'")).rows[0].expires_at);
      await withClient(url, (c) => c.query("UPDATE verifier_leases SET expires_at='2000-01-01T00:00:00.000000Z' WHERE instance_id='vi_hb_pg'"));
      await expect(verifierRunAccept(ds, { ...baseAccept, op_id: "op-hb-s1" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
      expect(await countResidue()).toEqual({ runs: 0, receipts: 0, events: 0, term: null });
      // Exact equality boundary (expires_at == t_decision): strict `>` returns 0 rows (kills `>` -> `>=` mutation S2)
      const boundaryEq = await withClient(url, async (c) => {
        const pinnedSql = SEAL_LEASE_SQL.replace("clock_timestamp()", "'2000-01-01T00:00:00.000000Z'::timestamptz");
        const r = await c.query(pinnedSql, ["vi_hb_pg", "node-a", lease.generation, "run_eq_boundary", "att-hb-1"]);
        return r.rows.length;
      });
      expect(boundaryEq).toBe(0);
      await withClient(url, (c) => c.query("UPDATE verifier_leases SET expires_at=$1 WHERE instance_id='vi_hb_pg'", [savedExp]));

      // Fault injection after run write rolls back atomically (zero residue in PG)
      await expect(verifierRunAccept(ds, {
        ...baseAccept, run_id: "run_pg_hb_fail", op_id: "op-hb-fail",
      }, { afterRunWrite: async () => { throw new Error("injected-pg-rollback"); } })).rejects.toMatchObject({ rc: 1, reason: "process_error" });
      expect(await countResidue()).toEqual({ runs: 0, receipts: 0, events: 0, term: null });

      // Full stage + atomic accept + publish (hold lease first to test combined §5 priority on 2nd terminal run)
      const accepted = await acceptAndPublishRun(verifyRoot, ds, {
        instance_id: "vi_hb_pg", holder: "node-a", op_id: "op-hb-acc", generation: lease.generation,
        attempt_id: "att-hb-1", report_path: reportFile, spec_sha256: specSha,
        registry_id: lease.registry_id, registry_incarnation: lease.registry_incarnation, incarnation: lease.incarnation,
      }, { registrationsDir: join(verifyRoot, "registrations"), binariesDir: join(verifyRoot, "binaries"), resolveKeyTable: () => null });
      expect(accepted).toMatchObject({ run_id: "run_pg_hb_1", mode: "s2", publish_state: "ready", duplicate: false });
      expect(existsSync(accepted.report_path!)).toBe(true);

      // Combined §5 priority on live PG: 2nd terminal run + pack/binding_rev mismatch MUST return conflict (Priority 1 > 2/3)
      await expect(verifierRunAccept(ds, { ...baseAccept, run_id: "run_pg_hb_2", op_id: "op-hb-2p", pack: "ygl-v-other" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
      await expect(verifierRunAccept(ds, { ...baseAccept, run_id: "run_pg_hb_2", op_id: "op-hb-2b", binding_rev: 99 })).rejects.toMatchObject({ rc: 2, reason: "conflict" });

      // Post-commit release, then post-release write replay MUST refuse stale_acquisition (no prior-first bypass)
      await verifierLeaseRelease(ds, {
        instance_id: "vi_hb_pg", holder: "node-a", generation: lease.generation, op_id: "op-hb-rel",
        registry_id: lease.registry_id, registry_incarnation: lease.registry_incarnation, incarnation: lease.incarnation,
      });
      await expect(verifierRunAccept(ds, {
        instance_id: "vi_hb_pg", run_id: "run_pg_hb_1", holder: "node-a", op_id: "op-hb-acc",
        generation: lease.generation, attempt_id: "att-hb-1", verdict: "PASS", judged_at: report.finished,
        spec_id: "spec_pg_hb", spec_version: 1, spec_sha256: specSha, payload_sha256: report.payload_sha256!,
        target_sha: targetSha, engine_version: "0.129.0", evidence_ref: accepted.evidence_ref,
        registry_id: lease.registry_id, registry_incarnation: lease.registry_incarnation, incarnation: lease.incarnation,
      })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });

      // I1: fresh op_id accept on retired instance refuses inactive
      await verifierInstanceRetire(ds, "vi_hb_pg", "s2-done");
      await expect(verifierRunAccept(ds, { ...baseAccept, run_id: "run_pg_after_retire", op_id: "op-hb-i1" })).rejects.toMatchObject({ rc: 2, reason: "inactive" });

      // Read-only receipt lookup succeeds with historical=true, authority=false
      const rec = await verifierLeaseReceiptLookup(ds, { op_id: "op-hb-acc", holder: "node-a" });
      expect(rec).toMatchObject({ kind: "accept", historical: true, authority: false, run_id: "run_pg_hb_1" });

      // Idempotent publish recovery no-op
      const pubAgain = await publishAcceptedRun(verifyRoot, ds, { instance_id: "vi_hb_pg", run_id: "run_pg_hb_1", evidence_ref: accepted.evidence_ref, actor: "node-a" });
      expect(pubAgain).toMatchObject({ publish_state: "ready", changed: false });
    } finally {
      await owner.close();
    }
  }, 60000);
});
