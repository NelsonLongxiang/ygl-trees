/**
 * #205 S2 (first slice): `verify lease` CLI — Central PG lease fencing and read-only receipt lookup.
 *
 * D1: Central PG (YGL_DB_URL) is the sole write authority for S2 leases; SQLite is refused with rc=2.
 * All usage checks run I/O-free via `leasePreflight` before any database connection is opened.
 */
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

export const USAGE_LEASE = "usage: verify lease claim|renew|release|receipt (see ygl-trees verify --help)";

/** Flags accepted by `verify lease` (verify-cmds ACTION_FLAGS reads this list — one source). */
export const LEASE_FLAGS = [
  "holder",
  "op-id",
  "ttl",
  "generation",
  "attempt-id",
  "registry-id",
  "registry-incarnation",
  "incarnation",
];

const SUB_FLAGS: Record<string, string[]> = {
  claim: ["holder", "op-id", "ttl", "attempt-id"],
  renew: ["holder", "op-id", "ttl", "generation", "registry-id", "registry-incarnation", "incarnation"],
  release: ["holder", "op-id", "generation", "registry-id", "registry-incarnation", "incarnation"],
  receipt: ["holder"],
};

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** I/O-free usage check (#175 ordering): runs before workspace DB/PG open. */
export function leasePreflight(rest: string[], flags: Record<string, any>): string | null {
  const sub = rest[0];
  const allowed = Object.hasOwn(SUB_FLAGS, sub) ? SUB_FLAGS[sub] : null;
  if (!allowed) return USAGE_LEASE;
  const stray = Object.keys(flags).filter((k) => LEASE_FLAGS.includes(k) && !allowed.includes(k));
  if (stray.length) return `${stray.map((k) => `--${k}`).join(" ")} ${stray.length > 1 ? "do" : "does"} not apply to verify lease ${sub} — ${USAGE_LEASE}`;

  try {
    if (sub === "claim") {
      if (!rest[1]) return `verify lease claim needs <instance-id> --holder <id> --op-id <id> — ${USAGE_LEASE}`;
      validateToken(rest[1], "instance_id");
      validateToken(flags.holder, "--holder");
      validateToken(flags["op-id"], "--op-id");
      if (flags.ttl !== undefined) validateTtlSeconds(flags.ttl);
      if (flags["attempt-id"] !== undefined) validateToken(flags["attempt-id"], "--attempt-id");
      return null;
    }
    if (sub === "renew") {
      if (!rest[1]) return `verify lease renew needs <instance-id> --holder <id> --generation <n> --op-id <id> — ${USAGE_LEASE}`;
      validateToken(rest[1], "instance_id");
      validateToken(flags.holder, "--holder");
      parseGeneration(flags.generation, "--generation");
      validateToken(flags["op-id"], "--op-id");
      if (flags.ttl !== undefined) validateTtlSeconds(flags.ttl);
      for (const opt of ["registry-id", "registry-incarnation", "incarnation"] as const) {
        if (flags[opt] !== undefined) validateToken(flags[opt], `--${opt}`);
      }
      return null;
    }
    if (sub === "release") {
      if (!rest[1]) return `verify lease release needs <instance-id> --holder <id> --generation <n> --op-id <id> — ${USAGE_LEASE}`;
      validateToken(rest[1], "instance_id");
      validateToken(flags.holder, "--holder");
      parseGeneration(flags.generation, "--generation");
      validateToken(flags["op-id"], "--op-id");
      for (const opt of ["registry-id", "registry-incarnation", "incarnation"] as const) {
        if (flags[opt] !== undefined) validateToken(flags[opt], `--${opt}`);
      }
      return null;
    }
    if (sub === "receipt") {
      if (!rest[1]) return `verify lease receipt needs <op-id> --holder <id> — ${USAGE_LEASE}`;
      validateToken(rest[1], "op_id");
      validateToken(flags.holder, "--holder");
      return null;
    }
  } catch (e: any) {
    return e?.message || String(e);
  }
  return USAGE_LEASE;
}

function handleLeaseError(ctx: Env["ctx"], e: any): number {
  if (e instanceof VerifierLeaseError) {
    if (ctx.json) emitJson(ctx, { error: e.message, reason: e.reason });
    else out(ctx, paint(C.red, `  ✗ [${e.reason}] ${e.message}`, ctx.color));
    return e.rc;
  }
  bad(ctx, e?.message || String(e));
  return 1;
}

export function runLease(env: Env, rest: string[], args: any): number | Promise<number> {
  const { ctx } = env;
  const flags = args.flags ?? {};
  const usage = leasePreflight(rest, flags);
  if (usage) {
    bad(ctx, usage);
    return 2;
  }
  if (!env.pgUrl) {
    bad(ctx, "verify lease requires central PG (YGL_DB_URL) — SQLite does not grant S2 leases (#205 D1)");
    return 2;
  }
  const sub = rest[0];

  if (sub === "claim") {
    return pgOrm(env)
      .then((ds) =>
        verifierLeaseClaim(ds, {
          instance_id: rest[1],
          holder: String(flags.holder).trim(),
          op_id: String(flags["op-id"]).trim(),
          ttl_seconds: flags.ttl !== undefined ? validateTtlSeconds(flags.ttl) : undefined,
          attempt_id: optStr(flags["attempt-id"]),
        })
      )
      .then((r): number => {
        if (ctx.json) emitJson(ctx, r, 2);
        else if (r.duplicate) {
          out(ctx, paint(C.yellow, `  ⚠ duplicate: lease ${r.instance_id} gen=${r.generation} held by ${r.holder} until ${r.expires_at}`, ctx.color));
        } else {
          out(ctx, `  ✓ lease claimed: ${r.instance_id}  gen=${r.generation}  holder=${r.holder}  expires=${r.expires_at}`);
        }
        return 0;
      })
      .catch((e) => handleLeaseError(ctx, e));
  }

  if (sub === "renew") {
    return pgOrm(env)
      .then((ds) =>
        verifierLeaseRenew(ds, {
          instance_id: rest[1],
          holder: String(flags.holder).trim(),
          generation: String(flags.generation).trim(),
          op_id: String(flags["op-id"]).trim(),
          ttl_seconds: flags.ttl !== undefined ? validateTtlSeconds(flags.ttl) : undefined,
          registry_id: optStr(flags["registry-id"]),
          registry_incarnation: optStr(flags["registry-incarnation"]),
          incarnation: optStr(flags.incarnation),
        })
      )
      .then((r): number => {
        if (ctx.json) emitJson(ctx, r, 2);
        else if (r.duplicate) {
          out(ctx, paint(C.yellow, `  ⚠ duplicate: renew ${r.instance_id} gen=${r.generation} until ${r.expires_at}`, ctx.color));
        } else {
          out(ctx, `  ✓ lease renewed: ${r.instance_id}  gen=${r.generation}  holder=${r.holder}  expires=${r.expires_at}`);
        }
        return 0;
      })
      .catch((e) => handleLeaseError(ctx, e));
  }

  if (sub === "release") {
    return pgOrm(env)
      .then((ds) =>
        verifierLeaseRelease(ds, {
          instance_id: rest[1],
          holder: String(flags.holder).trim(),
          generation: String(flags.generation).trim(),
          op_id: String(flags["op-id"]).trim(),
          registry_id: optStr(flags["registry-id"]),
          registry_incarnation: optStr(flags["registry-incarnation"]),
          incarnation: optStr(flags.incarnation),
        })
      )
      .then((r): number => {
        if (ctx.json) emitJson(ctx, r, 2);
        else out(ctx, `  ✓ lease released: ${r.instance_id}  released_gen=${r.released_generation} → next_gen=${r.generation}`);
        return 0;
      })
      .catch((e) => handleLeaseError(ctx, e));
  }

  if (sub === "receipt") {
    return pgOrm(env)
      .then((ds) =>
        verifierLeaseReceiptLookup(ds, {
          op_id: rest[1],
          holder: String(flags.holder).trim(),
        })
      )
      .then((r): number => {
        if (ctx.json) emitJson(ctx, r, 2);
        else out(ctx, `  · receipt ${r.op_id} (${r.kind}/${r.outcome})  instance=${r.instance_id}  gen=${r.generation}  authority=${r.authority}`);
        return 0;
      })
      .catch((e) => handleLeaseError(ctx, e));
  }

  return 2;
}
