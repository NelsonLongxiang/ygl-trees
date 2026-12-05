/**
 * #205 S2 (first slice): `verify lease` CLI — Central PG lease fencing and read-only receipt lookup.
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
const OPT_TOKENS = ["registry-id", "registry-incarnation", "incarnation"] as const;
export const LEASE_FLAGS = ["holder", "op-id", "ttl", "generation", "attempt-id", ...OPT_TOKENS];

const SUB_FLAGS: Record<string, string[]> = {
  claim: ["holder", "op-id", "ttl", "attempt-id"],
  renew: ["holder", "op-id", "ttl", "generation", ...OPT_TOKENS],
  release: ["holder", "op-id", "generation", ...OPT_TOKENS],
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
  if (!rest[1]) return `verify lease ${sub} needs ${sub === "receipt" ? "<op-id>" : "<instance-id>"} — ${USAGE_LEASE}`;
  try {
    validateToken(rest[1], sub === "receipt" ? "op_id" : "instance_id");
    validateToken(flags.holder, "--holder");
    if (sub !== "receipt") validateToken(flags["op-id"], "--op-id");
    if (sub === "renew" || sub === "release") {
      parseGeneration(flags.generation, "--generation");
      for (const k of OPT_TOKENS) if (flags[k] !== undefined) validateToken(flags[k], `--${k}`);
    }
    if ((sub === "claim" || sub === "renew") && flags.ttl !== undefined) validateTtlSeconds(flags.ttl);
    if (sub === "claim" && flags["attempt-id"] !== undefined) validateToken(flags["attempt-id"], "--attempt-id");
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

  return pgOrm(env)
    .then((ds): Promise<any> =>
      sub === "claim" ? verifierLeaseClaim(ds, base) :
      sub === "renew" ? verifierLeaseRenew(ds, base) :
      sub === "release" ? verifierLeaseRelease(ds, base) :
      verifierLeaseReceiptLookup(ds, { op_id: rest[1], holder })
    )
    .then((r): number => {
      if (ctx.json) emitJson(ctx, r, 2);
      else if (sub === "receipt") out(ctx, `  · receipt ${r.op_id} (${r.kind}/${r.outcome}) instance=${r.instance_id} gen=${r.generation} authority=${r.authority}`);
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
