/**
 * #205 S4 (second slice): Transactional verifier pack registry and bound instance creation.
 *
 * Implements Schema v19 (`verifier_packs`) persistence across SQLite and PostgreSQL:
 *  - Immutable registration keyed by `(name, version)`: same `manifest_sha256` is idempotent (`dup: true`);
 *    different `manifest_sha256` for an existing `(name, version)` is refused (`conflict`, rc=2).
 *  - Two-tier naming (#213 G2/P1): unscoped `ygl-v-*` is reserved for `GLOBAL_VERIFIER_PACKS`;
 *    project packs `@<project>/ygl-v-*` verify only their own repository when bound to a `git:` target.
 *  - Signature gate (D5 / S4): registration and resolution require `signature_status === "verified"` with
 *    non-empty `signing_key_id` + `signature` by default (`allow_unsigned` / `require_signed: false` for local dev).
 *  - Bound instance creation (`verifierInstanceCreateBound`): resolves and validates the registered pack
 *    inside the same transaction before creating or updating `verifier_instances` (fail-closed, zero partial writes).
 */
import { createHash, randomBytes } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { nowIso } from "../../../core/text/src/text";
import { logEvent, runTx, type VerifierInstanceInput, type WriteResult } from "./writes";

/** #213 G2: unscoped `ygl-v-<name>` is reserved exclusively for these global packs. */
export const GLOBAL_VERIFIER_PACKS = [
  "ygl-v-core-aggregate",
  "ygl-v-pr-gate",
  "ygl-v-release-audit",
] as const;

/** verifier-pack-plan §4.2 / §5: controlled workflow mode vocabulary. */
export const VERIFIER_PACK_MODES = [
  "gate",
  "patrol",
  "tree",
  "release",
  "construct",
  "loop",
] as const;
export type VerifierPackMode = (typeof VERIFIER_PACK_MODES)[number];

export const VERIFIER_PACK_CONTRACTS = ["1.1", "1.2", "1.3"] as const;
export const VERIFIER_PACK_SIGNATURE_STATUSES = ["unsigned", "verified", "invalid", "untrusted"] as const;
export type VerifierPackSignatureStatus = (typeof VERIFIER_PACK_SIGNATURE_STATUSES)[number];
export const VERIFIER_PACK_STATES = ["active", "retired"] as const;
export type VerifierPackState = (typeof VERIFIER_PACK_STATES)[number];

export type VerifierPackReason =
  | "invalid"
  | "unsigned"
  | "conflict"
  | "not_registered"
  | "retired"
  | "digest_mismatch"
  | "cross_project";

export class VerifierPackError extends Error {
  readonly rc: 1 | 2;
  readonly reason: VerifierPackReason;
  constructor(rc: 1 | 2, reason: VerifierPackReason, message: string) {
    super(message);
    this.name = "VerifierPackError";
    this.rc = rc;
    this.reason = reason;
  }
}

export interface VerifierPackTags {
  mode: VerifierPackMode[];
  domain?: string[];
  business?: string[];
}

export interface VerifierPackSpecPin {
  name: string;
  spec_id: string;
  spec_version: number;
  sha256: string;
  requires?: Record<string, unknown>;
}

export interface VerifierPackRegisterInput {
  name: string;
  version: string;
  manifest_sha256: string;
  engine: string;
  contract_version: string;
  tags: VerifierPackTags;
  specs: VerifierPackSpecPin[];
  signing_key_id?: string;
  signature?: string;
  signature_status?: VerifierPackSignatureStatus;
  note?: string;
}

export interface VerifierPackRegisterOptions {
  /** Allow registering an unsigned pack (e.g. local-only dev pack). `invalid`/`untrusted` remain refused. */
  allow_unsigned?: boolean;
}

export interface VerifierPackResolveInput {
  name: string;
  version: string;
  target?: string;
  expected_manifest_sha256?: string;
  expected_engine?: string;
  expected_spec_digests?: Record<string, string>;
  /** Default `true` (S4 / D5 gate): refuse unsigned or unverified packs unless explicitly opted out. */
  require_signed?: boolean;
}

export interface VerifierPackRetireInput {
  name: string;
  version: string;
  reason: string;
}

export interface VerifierPackListFilter {
  scope?: string;
  state?: VerifierPackState;
  signature_status?: VerifierPackSignatureStatus;
  mode?: string;
  domain?: string;
  business?: string;
}

export interface VerifierPackRecord {
  id: string;
  name: string;
  version: string;
  scope: string;
  manifest_sha256: string;
  engine: string;
  contract_version: string;
  tags: { mode: VerifierPackMode[]; domain: string[]; business: string[] };
  specs: VerifierPackSpecPin[];
  signing_key_id: string;
  signature: string;
  signature_status: VerifierPackSignatureStatus;
  state: VerifierPackState;
  note: string;
  created: string;
  updated: string;
}

export interface VerifierInstanceBoundOptions {
  expected_manifest_sha256?: string;
  expected_engine?: string;
  expected_spec_digests?: Record<string, string>;
  /** Default `true`: bound instance creation refuses unsigned packs unless explicitly overridden. */
  require_signed?: boolean;
}

const PACK_RE = /^(@[a-z0-9][a-z0-9-]*\/)?ygl-v-[a-z0-9][a-z0-9-]*$/;
const SCOPE_RE = /^@([a-z0-9][a-z0-9-]*)\//;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const TAG_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SPEC_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SPEC_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TARGET_RE = /^[a-z][a-z0-9-]{0,31}:\S+$/;
const GLOBAL_SET = new Set<string>(GLOBAL_VERIFIER_PACKS);
const MODE_SET = new Set<string>(VERIFIER_PACK_MODES);
const CONTRACT_SET = new Set<string>(VERIFIER_PACK_CONTRACTS);
const SIG_STATUS_SET = new Set<string>(VERIFIER_PACK_SIGNATURE_STATUSES);

function queryAdapter(mgr: EntityManager | DataSource) {
  const isPg = ormDialect(mgr) === "postgres";
  const q = (sql: string, p: any[] = []) => {
    let i = 0;
    const text = isPg ? sql.replace(/\?/g, () => `$${++i}`) : sql;
    return mgr.query(text, p) as Promise<any[]>;
  };
  return { isPg, q };
}

/** Content-addressed deterministic pack row id for `(name, version)`. */
export function verifierPackId(name: string, version: string): string {
  return "vp_" + createHash("sha256").update(`${name}@${version}`, "utf8").digest("hex").slice(0, 24);
}

/** Validate pack name format and #213 G2 tier rule; returns `"global"` or `<project>`. */
export function parseVerifierPackScope(rawName: unknown): string {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!PACK_RE.test(name)) {
    throw new VerifierPackError(
      2,
      "invalid",
      `pack name must start with ygl-v- (scoped: @<project>/ygl-v-<name>), lowercase [a-z0-9-] — got: ${name || "(empty)"}`
    );
  }
  const m = SCOPE_RE.exec(name);
  if (m) return m[1];
  if (!GLOBAL_SET.has(name)) {
    throw new VerifierPackError(
      2,
      "invalid",
      `unscoped ygl-v-* names are reserved for global packs (${GLOBAL_VERIFIER_PACKS.join(", ")}); got: ${name}`
    );
  }
  return "global";
}

/** Extract lowercase git repository name from a `git:` target; returns `""` for non-git or malformed git targets. */
export function extractGitRepoName(target: string): string {
  const m = /^git:(?:.*\/)?([^/]+?)(?:\.git)?\/?$/.exec(target);
  const name = m ? m[1].toLowerCase() : "";
  return /^[a-z0-9._-]+$/.test(name) && name !== "." && name !== ".." ? name : "";
}

function requireSemver(raw: unknown, field: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!SEMVER_RE.test(s)) throw new VerifierPackError(2, "invalid", `${field} must be MAJOR.MINOR.PATCH — got: ${s || "(empty)"}`);
  return s;
}

function requireSha256(raw: unknown, field: string): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!SHA256_RE.test(s)) throw new VerifierPackError(2, "invalid", `${field} must be 64-char hex sha256 — got: ${s || "(empty)"}`);
  return s;
}

function normalizeTagList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new VerifierPackError(2, "invalid", `tags.${field} must be an array`);
  const out = new Set<string>();
  for (const item of raw) {
    const s = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!TAG_TOKEN_RE.test(s)) throw new VerifierPackError(2, "invalid", `tags.${field} entry invalid: ${String(item)}`);
    out.add(s);
  }
  return [...out].sort();
}

export function canonicalVerifierPackTags(raw: unknown): { mode: VerifierPackMode[]; domain: string[]; business: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new VerifierPackError(2, "invalid", "tags must be an object with mode[]");
  }
  const t = raw as Record<string, unknown>;
  if (!Array.isArray(t.mode) || t.mode.length === 0) {
    throw new VerifierPackError(2, "invalid", `tags.mode must be a non-empty array of [${VERIFIER_PACK_MODES.join("|")}]`);
  }
  const modes = new Set<VerifierPackMode>();
  for (const item of t.mode) {
    const s = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!MODE_SET.has(s)) {
      throw new VerifierPackError(2, "invalid", `tags.mode entry "${String(item)}" not in controlled vocabulary (${VERIFIER_PACK_MODES.join(", ")})`);
    }
    modes.add(s as VerifierPackMode);
  }
  return {
    mode: [...modes].sort() as VerifierPackMode[],
    domain: normalizeTagList(t.domain, "domain"),
    business: normalizeTagList(t.business, "business"),
  };
}

export function canonicalVerifierPackSpecs(raw: unknown): VerifierPackSpecPin[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new VerifierPackError(2, "invalid", "specs must be a non-empty array of pinned specs");
  }
  const seen = new Set<string>();
  const out: VerifierPackSpecPin[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new VerifierPackError(2, "invalid", `specs[${i}] must be an object`);
    }
    const o = item as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    if (!SPEC_NAME_RE.test(name)) throw new VerifierPackError(2, "invalid", `specs[${i}].name invalid: ${name || "(empty)"}`);
    if (seen.has(name)) throw new VerifierPackError(2, "invalid", `duplicate spec name in pack: ${name}`);
    seen.add(name);
    const spec_id = typeof o.spec_id === "string" ? o.spec_id.trim() : "";
    if (!SPEC_ID_RE.test(spec_id)) throw new VerifierPackError(2, "invalid", `specs[${i}].spec_id invalid`);
    const spec_version = typeof o.spec_version === "number" ? o.spec_version : Number.NaN;
    if (!Number.isSafeInteger(spec_version) || spec_version < 1) {
      throw new VerifierPackError(2, "invalid", `specs[${i}].spec_version must be a positive integer`);
    }
    const sha256 = requireSha256(o.sha256, `specs[${i}].sha256`);
    const pin: VerifierPackSpecPin = { name, spec_id, spec_version, sha256 };
    if (o.requires !== undefined) {
      if (!o.requires || typeof o.requires !== "object" || Array.isArray(o.requires)) {
        throw new VerifierPackError(2, "invalid", `specs[${i}].requires must be an object`);
      }
      pin.requires = o.requires as Record<string, unknown>;
    }
    out.push(pin);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function hydratePackRow(row: Record<string, any>): VerifierPackRecord {
  let tags = { mode: [] as VerifierPackMode[], domain: [] as string[], business: [] as string[] };
  try {
    const parsed = JSON.parse(String(row.tags_json || "{}"));
    tags = {
      mode: Array.isArray(parsed?.mode) ? parsed.mode : [],
      domain: Array.isArray(parsed?.domain) ? parsed.domain : [],
      business: Array.isArray(parsed?.business) ? parsed.business : [],
    };
  } catch { /* corrupt json surfaces empty */ }
  let specs: VerifierPackSpecPin[] = [];
  try {
    const parsed = JSON.parse(String(row.specs_json || "[]"));
    if (Array.isArray(parsed)) specs = parsed;
  } catch { /* corrupt json surfaces empty */ }
  return {
    id: String(row.id),
    name: String(row.name),
    version: String(row.version),
    scope: String(row.scope),
    manifest_sha256: String(row.manifest_sha256),
    engine: String(row.engine),
    contract_version: String(row.contract_version),
    tags,
    specs,
    signing_key_id: String(row.signing_key_id || ""),
    signature: String(row.signature || ""),
    signature_status: String(row.signature_status || "unsigned") as VerifierPackSignatureStatus,
    state: String(row.state || "active") as VerifierPackState,
    note: String(row.note || ""),
    created: String(row.created),
    updated: String(row.updated),
  };
}

/** Register an immutable verifier pack in `verifier_packs`. Same `(name, version)` with identical
 *  `manifest_sha256` is idempotent (`dup: true`); a different `manifest_sha256` is refused (`conflict`). */
export async function verifierPackRegister(
  ds: DataSource,
  input: VerifierPackRegisterInput,
  opts?: VerifierPackRegisterOptions
): Promise<{ row: VerifierPackRecord; dup: boolean }> {
  const scope = parseVerifierPackScope(input?.name);
  const name = input.name.trim();
  const version = requireSemver(input?.version, "version");
  const manifest_sha256 = requireSha256(input?.manifest_sha256, "manifest_sha256");
  const engine = requireSemver(input?.engine, "engine");
  const contract_version = typeof input?.contract_version === "string" ? input.contract_version.trim() : "";
  if (!CONTRACT_SET.has(contract_version)) {
    throw new VerifierPackError(2, "invalid", `contract_version must be one of ${VERIFIER_PACK_CONTRACTS.join(", ")} — got: ${contract_version || "(empty)"}`);
  }
  const tags = canonicalVerifierPackTags(input?.tags);
  const specs = canonicalVerifierPackSpecs(input?.specs);
  const signature_status = (typeof input?.signature_status === "string" && input.signature_status.trim()
    ? input.signature_status.trim().toLowerCase()
    : "unsigned") as VerifierPackSignatureStatus;
  if (!SIG_STATUS_SET.has(signature_status)) {
    throw new VerifierPackError(2, "invalid", `signature_status invalid: ${signature_status}`);
  }
  const signing_key_id = typeof input?.signing_key_id === "string" ? input.signing_key_id.trim() : "";
  const signature = typeof input?.signature === "string" ? input.signature.trim() : "";
  if (signature_status === "invalid" || signature_status === "untrusted") {
    throw new VerifierPackError(2, "unsigned", `refusing verifier pack ${name}@${version}: signature_status=${signature_status}`);
  }
  if (signature_status === "verified") {
    if (!signing_key_id || !signature) {
      throw new VerifierPackError(2, "invalid", `verified pack ${name}@${version} requires non-empty signing_key_id and signature`);
    }
  } else if (opts?.allow_unsigned !== true) {
    throw new VerifierPackError(2, "unsigned", `refusing unsigned verifier pack ${name}@${version}: verified signature required`);
  }
  const note = typeof input?.note === "string" ? input.note.trim() : "";
  const id = verifierPackId(name, version);
  const tagsJson = JSON.stringify(tags);
  const specsJson = JSON.stringify(specs);

  return runTx(ds, async (mgr) => {
    const { isPg, q } = queryAdapter(mgr);
    const selSql = `SELECT * FROM verifier_packs WHERE name=? AND version=?${isPg ? " FOR UPDATE" : ""}`;
    let existing = await q(selSql, [name, version]);
    if (!existing.length) {
      const now = nowIso();
      const ins = await q(
        `INSERT INTO verifier_packs(id,name,version,scope,manifest_sha256,engine,contract_version,tags_json,specs_json,signing_key_id,signature,signature_status,state,note,created,updated)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?)${isPg ? " ON CONFLICT (name, version) DO NOTHING RETURNING *" : ""}`,
        [id, name, version, scope, manifest_sha256, engine, contract_version, tagsJson, specsJson, signing_key_id, signature, signature_status, note, now, now]
      );
      if (!isPg || ins.length) {
        await logEvent(mgr, "verifier.pack.register", "verifier_pack", id, {
          name,
          version,
          scope,
          manifest_sha256,
          engine,
          signature_status,
          signing_key_id,
        });
        const row = isPg ? ins[0] : (await q(`SELECT * FROM verifier_packs WHERE id=?`, [id]))[0];
        return { row: hydratePackRow(row), dup: false };
      }
      existing = await q(selSql, [name, version]);
    }
    const row = existing[0];
    if (String(row.manifest_sha256) !== manifest_sha256) {
      throw new VerifierPackError(
        2,
        "conflict",
        `verifier pack ${name}@${version} is already registered with a different manifest_sha256 (${String(row.manifest_sha256).slice(0, 12)} != ${manifest_sha256.slice(0, 12)})`
      );
    }
    return { row: hydratePackRow(row), dup: true };
  });
}

/** Resolve and validate a registered verifier pack inside an active manager/DataSource. */
export async function verifierPackResolveIn(
  mgr: EntityManager | DataSource,
  input: VerifierPackResolveInput,
  lockShare = false
): Promise<VerifierPackRecord> {
  parseVerifierPackScope(input?.name);
  const name = input.name.trim();
  const version = requireSemver(input?.version, "version");
  const target = typeof input?.target === "string" ? input.target.trim() : "";
  if (target) {
    if (!TARGET_RE.test(target)) {
      throw new VerifierPackError(2, "invalid", `target must be <kind>:<ref> — got: ${target}`);
    }
    if (target.startsWith("git:") && !extractGitRepoName(target)) {
      throw new VerifierPackError(2, "invalid", `target ${target} names no repository: use git:<owner>/<repo> or git:<repo>`);
    }
  }
  const expectedManifest = input?.expected_manifest_sha256 !== undefined
    ? requireSha256(input.expected_manifest_sha256, "expected_manifest_sha256")
    : "";
  const expectedEngine = input?.expected_engine !== undefined
    ? requireSemver(input.expected_engine, "expected_engine")
    : "";
  const expectedSpecs: Array<[string, string]> = [];
  if (input?.expected_spec_digests !== undefined) {
    if (!input.expected_spec_digests || typeof input.expected_spec_digests !== "object" || Array.isArray(input.expected_spec_digests)) {
      throw new VerifierPackError(2, "invalid", "expected_spec_digests must be an object");
    }
    for (const [specName, sha] of Object.entries(input.expected_spec_digests)) {
      if (!SPEC_NAME_RE.test(specName)) throw new VerifierPackError(2, "invalid", `expected_spec_digests key invalid: ${specName}`);
      expectedSpecs.push([specName, requireSha256(sha, `expected_spec_digests.${specName}`)]);
    }
  }

  const { isPg, q } = queryAdapter(mgr);
  const rows = await q(
    `SELECT * FROM verifier_packs WHERE name=? AND version=?${lockShare && isPg ? " FOR SHARE" : ""}`,
    [name, version]
  );
  if (!rows.length) {
    throw new VerifierPackError(1, "not_registered", `verifier pack ${name}@${version} is not registered`);
  }
  const pack = hydratePackRow(rows[0]);
  if (pack.state !== "active") {
    throw new VerifierPackError(2, "retired", `verifier pack ${name}@${version} is ${pack.state} and cannot be bound`);
  }
  const requireSigned = input?.require_signed !== false;
  if (requireSigned && (pack.signature_status !== "verified" || !pack.signing_key_id || !pack.signature)) {
    throw new VerifierPackError(
      2,
      "unsigned",
      `verifier pack ${name}@${version} has signature_status=${pack.signature_status}; verified signature required`
    );
  }
  if (expectedManifest && pack.manifest_sha256 !== expectedManifest) {
    throw new VerifierPackError(
      2,
      "digest_mismatch",
      `verifier pack ${name}@${version} manifest_sha256 mismatch (${pack.manifest_sha256.slice(0, 12)} != ${expectedManifest.slice(0, 12)})`
    );
  }
  if (expectedEngine && pack.engine !== expectedEngine) {
    throw new VerifierPackError(
      2,
      "digest_mismatch",
      `verifier pack ${name}@${version} engine pin mismatch (${pack.engine} != ${expectedEngine})`
    );
  }
  if (expectedSpecs.length) {
    const byName = new Map(pack.specs.map((s) => [s.name, s.sha256]));
    for (const [specName, expectedSha] of expectedSpecs) {
      const actualSha = byName.get(specName);
      if (!actualSha || actualSha !== expectedSha) {
        throw new VerifierPackError(
          2,
          "digest_mismatch",
          `verifier pack ${name}@${version} spec "${specName}" sha256 mismatch`
        );
      }
    }
  }
  if (target && pack.scope !== "global") {
    const repo = extractGitRepoName(target);
    if (repo && repo !== pack.scope) {
      throw new VerifierPackError(
        2,
        "cross_project",
        `project pack @${pack.scope} cannot target repository "${repo}" (#213 P1)`
      );
    }
  }
  return pack;
}

/** Resolve and validate a registered verifier pack against a DataSource. */
export async function verifierPackResolve(ds: DataSource, input: VerifierPackResolveInput): Promise<VerifierPackRecord> {
  return verifierPackResolveIn(ds, input, false);
}

/** Retire a registered verifier pack (idempotent: already-retired returns `dup: true`). */
export async function verifierPackRetire(
  ds: DataSource,
  input: VerifierPackRetireInput
): Promise<{ row: VerifierPackRecord; dup: boolean }> {
  parseVerifierPackScope(input?.name);
  const name = input.name.trim();
  const version = requireSemver(input?.version, "version");
  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  if (!reason) throw new VerifierPackError(2, "invalid", "retire reason is required");

  return runTx(ds, async (mgr) => {
    const { isPg, q } = queryAdapter(mgr);
    const rows = await q(`SELECT * FROM verifier_packs WHERE name=? AND version=?${isPg ? " FOR UPDATE" : ""}`, [name, version]);
    if (!rows.length) {
      throw new VerifierPackError(1, "not_registered", `verifier pack ${name}@${version} is not registered`);
    }
    const cur = rows[0];
    if (cur.state === "retired") return { row: hydratePackRow(cur), dup: true };
    const now = nowIso();
    await q(`UPDATE verifier_packs SET state='retired',note=?,updated=? WHERE id=?`, [reason, now, cur.id]);
    await logEvent(mgr, "verifier.pack.retire", "verifier_pack", String(cur.id), { name, version, reason });
    const updated = (await q(`SELECT * FROM verifier_packs WHERE id=?`, [cur.id]))[0];
    return { row: hydratePackRow(updated), dup: false };
  });
}

/** Lookup one registered verifier pack by `(name, version)`. */
export async function verifierPackShow(
  ds: DataSource,
  input: { name: string; version: string }
): Promise<VerifierPackRecord | null> {
  parseVerifierPackScope(input?.name);
  const name = input.name.trim();
  const version = requireSemver(input?.version, "version");
  const { q } = queryAdapter(ds);
  const rows = await q(`SELECT * FROM verifier_packs WHERE name=? AND version=?`, [name, version]);
  return rows.length ? hydratePackRow(rows[0]) : null;
}

/** List registered verifier packs with optional scope/state/signature/tag filters. */
export async function verifierPackList(
  ds: DataSource,
  filter?: VerifierPackListFilter
): Promise<VerifierPackRecord[]> {
  const { q } = queryAdapter(ds);
  const where: string[] = [];
  const params: any[] = [];
  if (filter?.scope) { where.push("scope=?"); params.push(filter.scope.trim().toLowerCase()); }
  if (filter?.state) { where.push("state=?"); params.push(filter.state); }
  if (filter?.signature_status) { where.push("signature_status=?"); params.push(filter.signature_status); }
  const sql = `SELECT * FROM verifier_packs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY name ASC, version ASC`;
  const rows = (await q(sql, params)).map(hydratePackRow);
  const modeF = filter?.mode?.trim().toLowerCase();
  const domainF = filter?.domain?.trim().toLowerCase();
  const businessF = filter?.business?.trim().toLowerCase();
  return rows.filter((r) => {
    if (modeF && !r.tags.mode.includes(modeF as VerifierPackMode)) return false;
    if (domainF && !r.tags.domain.includes(domainF)) return false;
    if (businessF && !r.tags.business.includes(businessF)) return false;
    return true;
  });
}

async function revokeLeaseOnOwnerChangePg(mgr: EntityManager, instanceId: string): Promise<void> {
  const cur = (await mgr.query(
    `SELECT generation::text AS generation,holder FROM verifier_leases WHERE instance_id=$1 FOR UPDATE`,
    [instanceId]
  )) as Array<{ generation: string; holder: string | null }>;
  if (!cur.length) return;
  if (BigInt(cur[0].generation) >= 9223372036854775807n) {
    throw new Error("lease generation reached PG bigint upper bound; refusing wraparound");
  }
  const raw = await mgr.query(
    `WITH d AS MATERIALIZED (SELECT clock_timestamp() t) UPDATE verifier_leases SET generation=generation+1,holder=NULL,attempt_id=NULL,expires_at=NULL,claimed_at=NULL,claim_op_id=NULL,updated=to_char((SELECT t FROM d) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') WHERE instance_id=$1 RETURNING generation::text AS generation`,
    [instanceId]
  );
  const rows = (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0]) && typeof raw[1] === "number"
    ? raw[0]
    : Array.isArray(raw)
      ? raw
      : []) as Array<{ generation: string }>;
  if (cur[0].holder !== null && rows.length) {
    await logEvent(mgr, "verifier.lease.revoke", "verifier_instance", instanceId, {
      reason: "owner_change",
      previous_holder: cur[0].holder,
      next_generation: rows[0].generation,
    });
  }
}

/** S4 bound instance creation: atomically validates the registered pack in `verifier_packs`
 *  (active, signed by default, digest/engine/spec pins, and #213 P1 project scope) inside the same
 *  transaction before creating or updating `verifier_instances`. Refusals leave zero partial writes. */
export async function verifierInstanceCreateBound(
  ds: DataSource,
  o: VerifierInstanceInput,
  opts?: VerifierInstanceBoundOptions
): Promise<WriteResult & { updated: string[]; pack: VerifierPackRecord }> {
  let target = "";
  try {
    const parsed = JSON.parse(String(o?.binding || ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.target !== "string" || !parsed.target.trim()) {
      throw new VerifierPackError(2, "invalid", "binding JSON must be an object containing a non-empty target");
    }
    target = parsed.target.trim();
  } catch (e) {
    if (e instanceof VerifierPackError) throw e;
    throw new VerifierPackError(2, "invalid", "binding must be valid JSON containing a non-empty target");
  }

  return runTx(ds, async (mgr) => {
    const pack = await verifierPackResolveIn(
      mgr,
      {
        name: o.pack,
        version: o.pack_version,
        target,
        expected_manifest_sha256: opts?.expected_manifest_sha256,
        expected_engine: opts?.expected_engine,
        expected_spec_digests: opts?.expected_spec_digests,
        require_signed: opts?.require_signed,
      },
      true
    );
    const { isPg, q } = queryAdapter(mgr);
    const incarnation = `inc_${randomBytes(12).toString("hex")}`;
    const selSql = `SELECT * FROM verifier_instances WHERE identity_sha256=?${isPg ? " FOR UPDATE" : ""}`;
    let ex = await q(selSql, [o.identity_sha256]);
    if (!ex.length) {
      const now = nowIso();
      const params = [o.id, o.identity_sha256, o.kind, o.pack, o.pack_version, o.binding, o.owner, o.schedule || "manual", o.state, now, now, incarnation];
      const ins = await q(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev) VALUES(?,?,?,?,?,?,?,?,?,'',?,?,?,1)${isPg ? " ON CONFLICT (identity_sha256) DO NOTHING RETURNING *" : ""}`,
        params
      );
      if (!isPg || ins.length) {
        await logEvent(mgr, "verifier.instance.create", "verifier_instance", o.id, {
          pack: `${o.pack}@${o.pack_version}`,
          pack_id: pack.id,
          manifest_sha256: pack.manifest_sha256,
          owner: o.owner,
          state: o.state,
        });
        return {
          row: isPg ? ins[0] : (await q(`SELECT * FROM verifier_instances WHERE id=?`, [o.id]))[0],
          pack,
          dup: false,
          updated: [],
        };
      }
      ex = await q(selSql, [o.identity_sha256]);
    }
    const row = ex[0];
    const updated: string[] = [];
    if (o.owner && o.owner !== row.owner) updated.push("owner");
    if (o.schedule && o.schedule !== row.schedule) updated.push("schedule");
    if (updated.length) {
      const ownerChanged = updated.includes("owner");
      await q(`UPDATE verifier_instances SET owner=?,schedule=?,updated=?,binding_rev=binding_rev+? WHERE id=?`, [
        ownerChanged ? o.owner : row.owner,
        updated.includes("schedule") ? o.schedule : row.schedule,
        nowIso(),
        ownerChanged ? 1 : 0,
        row.id,
      ]);
      if (isPg && ownerChanged) await revokeLeaseOnOwnerChangePg(mgr, row.id);
      await logEvent(mgr, "verifier.instance.update", "verifier_instance", row.id, { fields: updated, pack_id: pack.id });
    }
    return { row: (await q(`SELECT * FROM verifier_instances WHERE id=?`, [row.id]))[0], pack, dup: true, updated };
  });
}
