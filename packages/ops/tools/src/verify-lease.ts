/**
 * #205 S2 (first slice): `verify lease` CLI — Central PG lease fencing and read-only receipt lookup.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../../../core/database/src/types";
import { pgOrm } from "../../../core/database/src/orm-access";
import { bad, C, emitJson, out, paint } from "../../../core/text/src/fmt";
import {
  parseGeneration,
  validateToken,
  validateTtlSeconds,
  VerifierLeaseError,
  verifierLeaseClaim,
  verifierLeaseReceiptLookup,
  verifierLeaseRelease,
  verifierLeaseRenew,
} from "../../../research/pipeline/src/verifier-leases";
import { validateEvidenceRef, validateSafeRunId, validateSha256Hex } from "../../../research/pipeline/src/verifier-handback";
import { acceptAndPublishRun, publishAcceptedRun } from "./verify-handback";
import { fingerprintOfRawPublicKey, type SigningKeyTable } from "../../../verify/core/src/signature";

export const USAGE_LEASE = "usage: verify lease claim|renew|release|receipt|accept|publish (see ygl-trees verify --help)";
const OPT_TOKENS = ["registry-id", "registry-incarnation", "incarnation"] as const;
const ACCEPT_FLAGS = ["report", "spec-sha", "archive", "target-sha", "binding-rev", "pack", "pack-version", "release-op-id", "keys"] as const;
export const LEASE_FLAGS = ["holder", "op-id", "ttl", "generation", "attempt-id", "evidence-ref", ...OPT_TOKENS, ...ACCEPT_FLAGS];

const SUB_FLAGS: Record<string, string[]> = {
  claim: ["holder", "op-id", "ttl", "attempt-id"],
  renew: ["holder", "op-id", "ttl", "generation", ...OPT_TOKENS],
  release: ["holder", "op-id", "generation", ...OPT_TOKENS],
  receipt: ["holder"],
  accept: ["holder", "op-id", "generation", "attempt-id", ...OPT_TOKENS, ...ACCEPT_FLAGS],
  publish: ["holder", "evidence-ref"],
};

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** I/O-free usage check (#175 ordering): runs before workspace DB/PG open. */
export function leasePreflight(rest: string[], flags: Record<string, any>): string | null {
  const sub = rest[0];
  const allowed = Object.hasOwn(SUB_FLAGS, sub) ? SUB_FLAGS[sub] : null;
  if (!allowed) return USAGE_LEASE;
  const stray = Object.keys(flags).filter((k) => LEASE_FLAGS.includes(k) && !allowed.includes(k));
  if (stray.length) return `${stray.map((k) => `--${k}`).join(" ")} ${stray.length > 1 ? "do" : "does"} not apply to verify lease ${sub} — ${USAGE_LEASE}`;
  if (!rest[1]) return `verify lease ${sub} needs ${sub === "receipt" ? "<op-id>" : "<instance-id>"} — ${USAGE_LEASE}`;
  if (sub === "publish" && !rest[2]) return `verify lease publish needs <instance-id> <run-id> — ${USAGE_LEASE}`;
  try {
    validateToken(rest[1], sub === "receipt" ? "op_id" : "instance_id");
    validateToken(flags.holder, "--holder");
    if (sub !== "receipt" && sub !== "publish") validateToken(flags["op-id"], "--op-id");
    if (sub === "renew" || sub === "release" || sub === "accept") {
      parseGeneration(flags.generation, "--generation");
      for (const k of OPT_TOKENS) if (flags[k] !== undefined) validateToken(flags[k], `--${k}`);
    }
    if ((sub === "claim" || sub === "renew") && flags.ttl !== undefined) validateTtlSeconds(flags.ttl);
    if (sub === "claim" && flags["attempt-id"] !== undefined) validateToken(flags["attempt-id"], "--attempt-id");
    if (sub === "accept") {
      validateToken(flags["attempt-id"], "--attempt-id");
      if (!optStr(flags.report)) return `verify lease accept needs --report <file> — ${USAGE_LEASE}`;
      validateSha256Hex(flags["spec-sha"], "--spec-sha");
      if (flags["release-op-id"] !== undefined) validateToken(flags["release-op-id"], "--release-op-id");
      if (flags["binding-rev"] !== undefined) {
        const b = Number(String(flags["binding-rev"]).trim());
        if (!Number.isSafeInteger(b) || b < 1) return "--binding-rev must be a positive integer";
      }
    }
    if (sub === "publish") {
      validateSafeRunId(rest[2], "run_id");
      if (flags["evidence-ref"] !== undefined) validateEvidenceRef(flags["evidence-ref"]);
    }
    return null;
  } catch (e: any) {
    return e?.message || String(e);
  }
}

export function runLease(env: Env, rest: string[], args: any): number | Promise<number> {
  const { ctx } = env;
  const f = args.flags ?? {};
  const usage = leasePreflight(rest, f);
  if (usage) { bad(ctx, usage); return 2; }
  if (!env.pgUrl) {
    bad(ctx, "verify lease requires central PG (YGL_DB_URL) — SQLite does not grant S2 leases (#205 D1)");
    return 2;
  }
  const sub = rest[0];
  const holder = String(f.holder).trim();
  const base = {
    instance_id: rest[1],
    holder,
    op_id: String(f["op-id"] ?? "").trim(),
    generation: String(f.generation ?? "").trim(),
    ttl_seconds: f.ttl !== undefined ? validateTtlSeconds(f.ttl) : undefined,
    attempt_id: optStr(f["attempt-id"]),
    registry_id: optStr(f["registry-id"]),
    registry_incarnation: optStr(f["registry-incarnation"]),
    incarnation: optStr(f.incarnation),
  };

  const verifyRoot = join(env.home, "verify");
  const resolveKeys = (): SigningKeyTable | null => {
    const kPath = optStr(f.keys) ?? process.env.YGL_VERIFY_KEYS ?? join(verifyRoot, "keys", "signing-keys.json");
    if (!existsSync(kPath)) return null;
    const table = JSON.parse(readFileSync(kPath, "utf8")) as SigningKeyTable;
    if (!table || typeof table !== "object" || typeof table.keys !== "object") throw new VerifierLeaseError(2, "invalid_evidence", "signing key table invalid");
    for (const [keyId, entry] of Object.entries(table.keys)) {
      const pub = String((entry as any)?.public_key ?? "");
      if (!/^[0-9a-f]{64}$/.test(pub) || fingerprintOfRawPublicKey(Buffer.from(pub, "hex")) !== keyId) {
        throw new VerifierLeaseError(2, "invalid_evidence", `signing key table inconsistent at ${keyId}`);
      }
    }
    return table;
  };

  return pgOrm(env)
    .then((ds): Promise<any> =>
      sub === "claim" ? verifierLeaseClaim(ds, base) :
      sub === "renew" ? verifierLeaseRenew(ds, base) :
      sub === "release" ? verifierLeaseRelease(ds, base) :
      sub === "accept" ? acceptAndPublishRun(verifyRoot, ds, {
        instance_id: rest[1],
        holder,
        op_id: base.op_id,
        generation: base.generation,
        attempt_id: String(f["attempt-id"]).trim(),
        report_path: String(f.report).trim(),
        spec_sha256: String(f["spec-sha"]).trim(),
        archive_path: optStr(f.archive),
        target_sha: optStr(f["target-sha"]),
        registry_id: base.registry_id,
        registry_incarnation: base.registry_incarnation,
        incarnation: base.incarnation,
        binding_rev: f["binding-rev"] !== undefined ? Number(String(f["binding-rev"]).trim()) : undefined,
        pack: optStr(f.pack),
        pack_version: optStr(f["pack-version"]),
        release_op_id: optStr(f["release-op-id"]),
      }, {
        registrationsDir: join(verifyRoot, "registrations"),
        binariesDir: join(verifyRoot, "binaries"),
        resolveKeyTable: resolveKeys,
      }) :
      sub === "publish" ? publishAcceptedRun(verifyRoot, ds, {
        instance_id: rest[1],
        run_id: rest[2],
        evidence_ref: optStr(f["evidence-ref"]),
        actor: holder,
      }) :
      verifierLeaseReceiptLookup(ds, { op_id: rest[1], holder })
    )
    .then((r): number => {
      if (ctx.json) emitJson(ctx, r, 2);
      else if (sub === "receipt") out(ctx, `  · receipt ${r.op_id} (${r.kind}/${r.outcome}) instance=${r.instance_id} gen=${r.generation} authority=${r.authority}`);
      else if (sub === "accept") out(ctx, `  ✓ run accepted: ${r.run_id} (${r.verdict}) instance=${r.instance_id} gen=${r.generation} publish=${r.publish_state}${r.duplicate ? " [duplicate]" : ""}${r.cleanup_pending ? " [cleanup_pending]" : ""}`);
      else if (sub === "publish") out(ctx, `  · publish ${r.run_id}: state=${r.publish_state}${r.changed ? " (updated)" : " (unchanged)"}`);
      else if (sub === "release") out(ctx, `  ✓ lease released: ${r.instance_id} released_gen=${r.released_generation} → next_gen=${r.generation}`);
      else if (r.duplicate) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${sub} ${r.instance_id} gen=${r.generation} until ${r.expires_at}`, ctx.color));
      else out(ctx, `  ✓ lease ${sub}: ${r.instance_id} gen=${r.generation} holder=${r.holder} expires=${r.expires_at}`);
      return 0;
    })
    .catch((e: any): number => {
      if (e instanceof VerifierLeaseError) {
        if (ctx.json) emitJson(ctx, { error: e.message, reason: e.reason });
        else out(ctx, paint(C.red, `  ✗ [${e.reason}] ${e.message}`, ctx.color));
        return e.rc;
      }
      bad(ctx, e?.message || String(e));
      return 1;
    });
}
