/**
 * #205 S4 (second slice): Transactional verifier pack registry and bound instance creation.
 *
 * Implements Schema v19 (`verifier_packs`) persistence across SQLite and PostgreSQL:
 *  - Immutable registration keyed by `(name, version)`: same `manifest_sha256` is idempotent (`dup: true`);
 *    different `manifest_sha256` for an existing `(name, version)` is refused (`conflict`, rc=2).
 *  - Two-tier naming (#213 G2/P1): unscoped `ygl-v-*` is reserved for `GLOBAL_VERIFIER_PACKS`;
 *    project packs `@<project>/ygl-v-*` verify only their own repository when bound to a `git:` target.
 *  - Cryptographic signature gate (D5 / S4, aligned with #368 `YGLVERIFY-PACK-v1\0` & key tables):
 *    `verifierPackRegister` NEVER trusts a caller-claimed `signature_status`. Signed packs are verified
 *    with Node `node:crypto` Ed25519 against the supplied trusted `key_table` over the domain-separated
 *    canonical manifest bytes (`YGLVERIFY-PACK-v1\0` + u32le(len) + canonical_manifest) whose SHA-256
 *    must equal `manifest_sha256` AND whose parsed fields (`pack`, `version`, `engine`, `contract_version`,
 *    `tags`, `specs`) must match every registered column field-for-field (preventing cross-pack signature
 *    replay). Unknown keys, retired keys, malformed/forged signatures, or tampered manifests/fields are
 *    refused fail-closed (rc=2). Unsigned packs are refused unless `allow_unsigned: true`.
 *  - Bound instance creation (`verifierInstanceCreateBound`): resolves and validates the registered pack
 *    (including optional live key-table trust and Ed25519 re-verification) inside the same transaction
 *    before creating or updating `verifier_instances` (fail-closed, zero partial writes).
 *    Note for S4 Slice 3 CLI wiring: CLI callers must pass the workspace's live `key_table` on resolve/bind
 *    and unify bound creation with `#366`'s quota admission (`verifierInstanceCreateWithQuota`).
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { nowIso } from "../../../core/text/src/text";
import { logEvent, runTx, type VerifierInstanceInput, type WriteResult } from "./writes";
import { S3_D3_DEFAULTS } from "./verifier-lifecycle";
import { assertOwnerActiveQuota, VerifierLifecycleError } from "./verifier-lifecycle-apply";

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

/** Domain separation & scheme byte-for-byte identical to #368 (`verify-pack.ts`) and `verify/core/signature.ts`. */
export const PACK_SIGNING_SCHEME = "ed25519";
export const PACK_SIGNATURE_DOMAIN = "YGLVERIFY-PACK-v1\0";

export type VerifierPackReason =
  | "invalid"
  | "unsigned"
  | "untrusted"
  | "invalid_signature"
  | "conflict"
  | "not_registered"
  | "retired"
  | "digest_mismatch"
  | "cross_project"
  | "not_found"
  | "invalid_kind"
  | "already_retired";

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

export interface VerifierPackSigningKeyEntry {
  /** Raw 32-byte Ed25519 public key encoded as 64 lowercase hex characters. */
  public_key: string;
  created?: string;
  retired_at?: string;
  note?: string;
}

export interface VerifierPackKeyTable {
  scheme: string;
  keys: Record<string, VerifierPackSigningKeyEntry>;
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
  /** Exact canonical manifest bytes (without `"signature"`) required whenever registering a signed pack. */
  canonical_manifest?: Buffer | string;
  signing_scheme?: string;
  signing_key_id?: string;
  signature?: string;
  note?: string;
}

export interface VerifierPackRegisterOptions {
  /** Trusted signing key table (`scheme: "ed25519"`). Required to cryptographically verify signed packs. */
  key_table?: VerifierPackKeyTable | null;
  /** Allow registering an unsigned pack (e.g. local-only dev pack). Signed packs are STILL verified fail-closed. */
  allow_unsigned?: boolean;
}

export interface VerifierPackResolveInput {
  name: string;
  version: string;
  target?: string;
  expected_manifest_sha256?: string;
  expected_engine?: string;
  expected_spec_digests?: Record<string, string>;
  /** Default `true` (S4 / D5 gate): refuse unsigned packs unless explicitly opted out. */
  require_signed?: boolean;
  /** Optional live key table: re-checks stored `signing_key_id` is trusted and unretired at resolve time. */
  key_table?: VerifierPackKeyTable | null;
  /** Optional canonical manifest bytes: when supplied alongside `key_table`, re-verifies Ed25519 signature at resolve time. */
  canonical_manifest?: Buffer | string;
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
  /** Optional live key table for re-checking pack key trust & non-retirement at bind time. */
  key_table?: VerifierPackKeyTable | null;
  /** Optional canonical manifest bytes for full Ed25519 re-verification at bind time. */
  canonical_manifest?: Buffer | string;
  /** Optional D3 owner active quota override (defaults to S3_D3_DEFAULTS.owner_active_quota). */
  owner_active_quota?: number;
}

const PACK_RE = /^(@[a-z0-9][a-z0-9-]*\/)?ygl-v-[a-z0-9][a-z0-9-]*$/;
const SCOPE_RE = /^@([a-z0-9][a-z0-9-]*)\//;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const TAG_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SPEC_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SPEC_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TARGET_RE = /^[a-z][a-z0-9-]{0,31}:\S+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const GLOBAL_SET = new Set<string>(GLOBAL_VERIFIER_PACKS);
const MODE_SET = new Set<string>(VERIFIER_PACK_MODES);
const CONTRACT_SET = new Set<string>(VERIFIER_PACK_CONTRACTS);
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function queryAdapter(mgr: EntityManager | DataSource) {
  const isPg = ormDialect(mgr) === "postgres";
  const q = (sql: string, p: any[] = []) => {
    let i = 0;
    const text = isPg ? sql.replace(/\?/g, () => `$${++i}`) : sql;
    return mgr.query(text, p) as Promise<any[]>;
  };
  return { isPg, q };
}

/** Domain-separated Ed25519 signing payload: `YGLVERIFY-PACK-v1\0` + u32le(len) + canonical manifest bytes. */
export function packSignaturePayload(canonicalWithoutSignature: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(canonicalWithoutSignature.length, 0);
  return Buffer.concat([Buffer.from(PACK_SIGNATURE_DOMAIN, "binary"), len, canonicalWithoutSignature]);
}

/** SHA-256 hex fingerprint of a raw 32-byte Ed25519 public key (matches `verify signature` key tables). */
export function fingerprintRawEd25519PublicKey(rawPublicKey: Buffer): string {
  if (rawPublicKey.length !== 32) {
    throw new VerifierPackError(2, "invalid", `ed25519 public key must be 32 bytes, got ${rawPublicKey.length}`);
  }
  return createHash("sha256").update(rawPublicKey).digest("hex");
}

function publicKeyFromRaw(raw: Buffer): ReturnType<typeof createPublicKey> {
  if (raw.length !== 32) {
    throw new VerifierPackError(2, "invalid", `ed25519 public key must be 32 bytes, got ${raw.length}`);
  }
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

/** Derive Ed25519 keypair + sign canonical pack bytes using a 32-byte seed (compatible with #368 `signPackManifest`). */
export function signPackCanonicalBytes(
  canonicalWithoutSignature: Buffer | string,
  seed: Buffer
): { signing_scheme: string; signing_key_id: string; signature: string; public_key_hex: string; manifest_sha256: string } {
  if (seed.length !== 32) throw new VerifierPackError(2, "invalid", `ed25519 seed must be 32 bytes, got ${seed.length}`);
  const canonical = Buffer.isBuffer(canonicalWithoutSignature)
    ? canonicalWithoutSignature
    : Buffer.from(canonicalWithoutSignature, "utf8");
  if (!canonical.length) throw new VerifierPackError(2, "invalid", "canonical_manifest must be non-empty");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const sig = sign(null, packSignaturePayload(canonical), privateKey);
  return {
    signing_scheme: PACK_SIGNING_SCHEME,
    signing_key_id: fingerprintRawEd25519PublicKey(rawPub),
    signature: sig.toString("base64"),
    public_key_hex: rawPub.toString("hex"),
    manifest_sha256: createHash("sha256").update(canonical).digest("hex"),
  };
}

function lookupTrustedKey(keyId: string, keyTable?: VerifierPackKeyTable | null): Buffer {
  if (!SHA256_RE.test(keyId)) {
    throw new VerifierPackError(2, "invalid_signature", `signing_key_id must be 64 lowercase hex chars — got: ${keyId || "(empty)"}`);
  }
  if (!keyTable || typeof keyTable !== "object" || keyTable.scheme !== PACK_SIGNING_SCHEME || !keyTable.keys || typeof keyTable.keys !== "object") {
    throw new VerifierPackError(2, "untrusted", `trusted Ed25519 key_table (scheme=${PACK_SIGNING_SCHEME}) is required to verify key ${keyId}`);
  }
  if (!Object.prototype.hasOwnProperty.call(keyTable.keys, keyId)) {
    throw new VerifierPackError(2, "untrusted", `pack signing key ${keyId} is not in the trusted key table`);
  }
  const entry = keyTable.keys[keyId];
  if (!entry || typeof entry !== "object") {
    throw new VerifierPackError(2, "untrusted", `key table entry for ${keyId} is malformed`);
  }
  if (entry.retired_at) {
    throw new VerifierPackError(2, "untrusted", `pack signing key ${keyId} was retired at ${entry.retired_at}`);
  }
  const pubHex = typeof entry.public_key === "string" ? entry.public_key.trim().toLowerCase() : "";
  if (!SHA256_RE.test(pubHex)) {
    throw new VerifierPackError(2, "untrusted", `key table entry ${keyId} has invalid public_key hex`);
  }
  const rawPub = Buffer.from(pubHex, "hex");
  if (fingerprintRawEd25519PublicKey(rawPub) !== keyId) {
    throw new VerifierPackError(2, "untrusted", `key table entry ${keyId} failed public key fingerprint self-check`);
  }
  return rawPub;
}

/** Cryptographically verify an Ed25519 pack signature against a trusted key table (D5 / S4). */
export function verifyPackCanonicalSignature(
  canonicalWithoutSignature: Buffer,
  parts: { signing_scheme?: string; signing_key_id?: string; signature?: string },
  keyTable?: VerifierPackKeyTable | null
): void {
  const scheme = typeof parts.signing_scheme === "string" && parts.signing_scheme.trim()
    ? parts.signing_scheme.trim().toLowerCase()
    : PACK_SIGNING_SCHEME;
  if (scheme !== PACK_SIGNING_SCHEME) {
    throw new VerifierPackError(2, "invalid_signature", `unsupported signing_scheme: ${scheme} (expected ${PACK_SIGNING_SCHEME})`);
  }
  const keyId = typeof parts.signing_key_id === "string" ? parts.signing_key_id.trim().toLowerCase() : "";
  const sigStr = typeof parts.signature === "string" ? parts.signature.trim() : "";
  if (!sigStr || sigStr.length % 4 !== 0 || !BASE64_RE.test(sigStr)) {
    throw new VerifierPackError(2, "invalid_signature", "pack signature must be valid base64-encoded Ed25519 bytes");
  }
  const sigBytes = Buffer.from(sigStr, "base64");
  if (sigBytes.length !== 64) {
    throw new VerifierPackError(2, "invalid_signature", `Ed25519 signature must decode to 64 bytes, got ${sigBytes.length}`);
  }
  const rawPub = lookupTrustedKey(keyId, keyTable);
  let ok = false;
  try {
    ok = verify(null, packSignaturePayload(canonicalWithoutSignature), publicKeyFromRaw(rawPub), sigBytes);
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new VerifierPackError(2, "invalid_signature", `Ed25519 signature verification failed for key ${keyId}`);
  }
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + stableJson(o[k])).join(",") + "}";
}

function assertCanonicalManifestMatches(
  canonicalBuf: Buffer,
  expected: {
    name: string;
    version: string;
    engine: string;
    contract_version: string;
    tags: { mode: VerifierPackMode[]; domain: string[]; business: string[] };
    specs: VerifierPackSpecPin[];
  }
): void {
  let doc: unknown;
  try {
    doc = JSON.parse(canonicalBuf.toString("utf8"));
  } catch {
    throw new VerifierPackError(2, "invalid", "canonical_manifest must be valid JSON");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new VerifierPackError(2, "invalid", "canonical_manifest root must be a JSON object");
  }
  const m = doc as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(m, "signature")) {
    throw new VerifierPackError(2, "invalid", "canonical_manifest must exclude the signature field");
  }
  const signedPack = typeof m.pack === "string" ? m.pack.trim() : "";
  const signedVersion = typeof m.version === "string" ? m.version.trim() : "";
  const signedEngine = typeof m.engine === "string" ? m.engine.trim() : "";
  const signedContract = typeof m.contract_version === "string" ? m.contract_version.trim() : "";
  if (signedPack !== expected.name) {
    throw new VerifierPackError(2, "digest_mismatch", `signed manifest pack "${signedPack}" does not match registered name "${expected.name}"`);
  }
  if (signedVersion !== expected.version) {
    throw new VerifierPackError(2, "digest_mismatch", `signed manifest version "${signedVersion}" does not match registered version "${expected.version}"`);
  }
  if (signedEngine !== expected.engine) {
    throw new VerifierPackError(2, "digest_mismatch", `signed manifest engine "${signedEngine}" does not match registered engine "${expected.engine}"`);
  }
  if (signedContract !== expected.contract_version) {
    throw new VerifierPackError(2, "digest_mismatch", `signed manifest contract_version "${signedContract}" does not match registered contract_version "${expected.contract_version}"`);
  }
  let signedTags: ReturnType<typeof canonicalVerifierPackTags>;
  let signedSpecs: VerifierPackSpecPin[];
  try {
    signedTags = canonicalVerifierPackTags(m.tags);
    signedSpecs = canonicalVerifierPackSpecs(m.specs);
  } catch {
    throw new VerifierPackError(2, "digest_mismatch", "signed manifest tags/specs do not match registered metadata");
  }
  if (stableJson(signedTags) !== stableJson(expected.tags)) {
    throw new VerifierPackError(2, "digest_mismatch", "signed manifest tags do not match registered tags");
  }
  if (stableJson(signedSpecs) !== stableJson(expected.specs)) {
    throw new VerifierPackError(2, "digest_mismatch", "signed manifest specs do not match registered specs");
  }
}

function toCanonicalBuffer(raw: Buffer | string | undefined, expectedSha256: string): Buffer {
  if (raw === undefined || raw === null) {
    throw new VerifierPackError(2, "invalid", "canonical_manifest bytes are required to verify pack signature");
  }
  const buf = Buffer.isBuffer(raw) ? raw : typeof raw === "string" ? Buffer.from(raw, "utf8") : null;
  if (!buf || buf.length === 0) {
    throw new VerifierPackError(2, "invalid", "canonical_manifest must be non-empty Buffer or string");
  }
  const actualSha = createHash("sha256").update(buf).digest("hex");
  if (actualSha !== expectedSha256) {
    throw new VerifierPackError(
      2,
      "digest_mismatch",
      `canonical_manifest sha256 mismatch (${actualSha.slice(0, 12)} != ${expectedSha256.slice(0, 12)})`
    );
  }
  return buf;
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

/** Register an immutable verifier pack in `verifier_packs`.
 *  `signature_status` is NEVER accepted from callers: signed packs are cryptographically verified via
 *  Ed25519 against `opts.key_table` over `canonical_manifest` (whose SHA-256 must match `manifest_sha256`).
 *  Same `(name, version)` with identical `manifest_sha256` is idempotent (`dup: true`); a different
 *  `manifest_sha256` is refused (`conflict`, rc=2). */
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

  const rawKeyId = typeof input?.signing_key_id === "string" ? input.signing_key_id.trim().toLowerCase() : "";
  const rawSig = typeof input?.signature === "string" ? input.signature.trim() : "";
  const hasSigMaterial = Boolean(rawKeyId || rawSig);

  let signature_status: VerifierPackSignatureStatus;
  let signing_key_id = "";
  let signature = "";
  if (hasSigMaterial) {
    // Cryptographic Ed25519 verification against trusted key_table (even when allow_unsigned=true)
    // AND field-by-field content binding between signed canonical_manifest and every registered column.
    const canonicalBuf = toCanonicalBuffer(input?.canonical_manifest, manifest_sha256);
    verifyPackCanonicalSignature(
      canonicalBuf,
      { signing_scheme: input?.signing_scheme, signing_key_id: rawKeyId, signature: rawSig },
      opts?.key_table
    );
    assertCanonicalManifestMatches(canonicalBuf, { name, version, engine, contract_version, tags, specs });
    signature_status = "verified";
    signing_key_id = rawKeyId;
    signature = rawSig;
  } else {
    if (opts?.allow_unsigned !== true) {
      throw new VerifierPackError(2, "unsigned", `refusing unsigned verifier pack ${name}@${version}: Ed25519 signature verified against key_table required`);
    }
    signature_status = "unsigned";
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
  if (requireSigned) {
    if (pack.signature_status !== "verified" || !pack.signing_key_id || !pack.signature) {
      throw new VerifierPackError(
        2,
        "unsigned",
        `verifier pack ${name}@${version} has signature_status=${pack.signature_status}; verified Ed25519 signature required`
      );
    }
    if (input?.canonical_manifest !== undefined) {
      const canonicalBuf = toCanonicalBuffer(input.canonical_manifest, pack.manifest_sha256);
      verifyPackCanonicalSignature(
        canonicalBuf,
        { signing_scheme: PACK_SIGNING_SCHEME, signing_key_id: pack.signing_key_id, signature: pack.signature },
        input.key_table
      );
      assertCanonicalManifestMatches(canonicalBuf, {
        name: pack.name,
        version: pack.version,
        engine: pack.engine,
        contract_version: pack.contract_version,
        tags: pack.tags,
        specs: pack.specs,
      });
    } else if (input?.key_table !== undefined) {
      // Re-check live key table trust and non-retirement even when canonical manifest bytes are not passed.
      lookupTrustedKey(pack.signing_key_id, input.key_table);
    }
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

async function revokeLeaseOnOwnerChangePg(mgr: EntityManager, instanceId: string, reason = "owner_change"): Promise<void> {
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
      reason,
      previous_holder: cur[0].holder,
      next_generation: rows[0].generation,
    });
  }
}

/** S4 bound instance creation: atomically validates the registered pack in `verifier_packs`
 *  (active, Ed25519-verified by default, optional live key_table / canonical_manifest re-check,
 *  digest/engine/spec pins, and #213 P1 project scope) inside the same transaction before creating
 *  or updating `verifier_instances`. Refusals leave zero partial writes. */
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

  const limit = opts?.owner_active_quota ?? S3_D3_DEFAULTS.owner_active_quota;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new VerifierLifecycleError(2, "invalid", "owner_active_quota must be a positive integer");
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
        key_table: opts?.key_table,
        canonical_manifest: opts?.canonical_manifest,
      },
      true
    );
    const { isPg, q } = queryAdapter(mgr);
    const incarnation = `inc_${randomBytes(12).toString("hex")}`;
    const selSql = `SELECT * FROM verifier_instances WHERE identity_sha256=?${isPg ? " FOR UPDATE" : ""}`;
    let ex = await q(selSql, [o.identity_sha256]);
    if (!ex.length) {
      if (o.state === "active") {
        await assertOwnerActiveQuota(mgr, isPg, o.owner, limit);
      }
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
      if (ownerChanged && row.state === "active") {
        await assertOwnerActiveQuota(mgr, isPg, o.owner, limit, row.id);
      }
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

export interface VerifierInstanceRebindInput {
  legacy_id: string;
  pack: string;
  pack_version: string;
  target?: string;
  rev?: string;
  params?: Record<string, string>;
  owner?: string;
  schedule?: string;
  state?: "draft" | "active";
  retire?: boolean;
  retire_reason?: string;
  /** Caller supplies the exact canonical binding serializer + identity digest used by `verify instance create`. */
  buildIdentity: (args: {
    pack: string;
    version: string;
    binding: { target: string; rev: string; params: Record<string, string> };
  }) => { id: string; identity_sha256: string; binding: string };
}

export interface VerifierInstanceRebindResult {
  legacy: Record<string, any>;
  instance: Record<string, any>;
  pack: VerifierPackRecord;
  dup: boolean;
  updated: string[];
  retired: boolean;
}

/** #205 S5 Slice 2: atomically rebind a `legacy-repo` instance to a registered `verifier_packs` entry,
 *  with optional same-transaction retirement of the legacy instance (quota-neutral when owner stays active).
 *  Any validation, pack-trust, scope, or quota failure rolls back with zero partial writes. */
export async function verifierInstanceRebind(
  ds: DataSource,
  input: VerifierInstanceRebindInput,
  opts?: VerifierInstanceBoundOptions
): Promise<VerifierInstanceRebindResult> {
  const legacyId = typeof input?.legacy_id === "string" ? input.legacy_id.trim() : "";
  if (!legacyId) throw new VerifierPackError(2, "invalid", "legacy_id is required");
  const packName = typeof input?.pack === "string" ? input.pack.trim() : "";
  parseVerifierPackScope(packName);
  const packVersion = requireSemver(input?.pack_version, "pack_version");
  const retire = input.retire === true;
  const retireReason = typeof input.retire_reason === "string" ? input.retire_reason.trim() : "";
  if (retire && !retireReason) {
    throw new VerifierPackError(2, "invalid", "retire_reason is required when retire is true");
  }
  const limit = opts?.owner_active_quota ?? S3_D3_DEFAULTS.owner_active_quota;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new VerifierLifecycleError(2, "invalid", "owner_active_quota must be a positive integer");
  }

  return runTx(ds, async (mgr) => {
    const { isPg, q } = queryAdapter(mgr);
    const legacyRows = await q(`SELECT * FROM verifier_instances WHERE id=?${isPg ? " FOR UPDATE" : ""}`, [legacyId]);
    if (!legacyRows.length) {
      throw new VerifierPackError(1, "not_found", `legacy verifier instance not found: ${legacyId}`);
    }
    const legacy = legacyRows[0];
    if (legacy.kind !== "legacy-repo") {
      throw new VerifierPackError(
        2,
        "invalid_kind",
        `verifier instance ${legacyId} has kind "${legacy.kind}", expected "legacy-repo"; rebind only applies to legacy-repo instances`
      );
    }
    if (legacy.state === "retired") {
      throw new VerifierPackError(
        2,
        "already_retired",
        `legacy verifier instance ${legacyId} is already retired`
      );
    }

    let parsedLegacy: Record<string, any> = {};
    try {
      const raw = JSON.parse(String(legacy.binding || "{}"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) parsedLegacy = raw;
    } catch {
      parsedLegacy = {};
    }
    const inheritedTarget = typeof parsedLegacy.target === "string" ? parsedLegacy.target.trim() : "";
    const inheritedRev = typeof parsedLegacy.rev === "string" ? parsedLegacy.rev.trim() : "";
    const inheritedParams: Record<string, string> = {};
    if (parsedLegacy.params && typeof parsedLegacy.params === "object" && !Array.isArray(parsedLegacy.params)) {
      for (const [k, v] of Object.entries(parsedLegacy.params)) {
        if (typeof v === "string") inheritedParams[k] = v;
      }
    }

    const target = (input.target !== undefined ? input.target.trim() : inheritedTarget);
    if (!target) {
      throw new VerifierPackError(2, "invalid", `legacy instance ${legacyId} has no target; pass --target <kind>:<ref>`);
    }
    if (target.startsWith("git:") && !extractGitRepoName(target)) {
      throw new VerifierPackError(2, "invalid", `target "${target}" names no repository: use git:<owner>/<repo> or git:<repo>`);
    }
    const rev = input.rev !== undefined ? input.rev.trim() : inheritedRev;
    const params = input.params !== undefined ? input.params : inheritedParams;
    const owner = (input.owner !== undefined ? input.owner.trim() : String(legacy.owner || "").trim());
    if (!owner) {
      throw new VerifierPackError(2, "invalid", `legacy instance ${legacyId} has no owner; pass --owner <who>`);
    }
    const schedule = input.schedule !== undefined
      ? input.schedule.trim()
      : (String(legacy.schedule || "").trim() || "manual");
    const state: "draft" | "active" = input.state ?? "active";

    const pack = await verifierPackResolveIn(
      mgr,
      {
        name: packName,
        version: packVersion,
        target,
        expected_manifest_sha256: opts?.expected_manifest_sha256,
        expected_engine: opts?.expected_engine,
        expected_spec_digests: opts?.expected_spec_digests,
        require_signed: opts?.require_signed,
        key_table: opts?.key_table,
        canonical_manifest: opts?.canonical_manifest,
      },
      true
    );

    const built = input.buildIdentity({ pack: packName, version: packVersion, binding: { target, rev, params } });
    const quotaExclude = retire && legacy.owner === owner && legacy.state === "active" ? String(legacy.id) : undefined;
    const selSql = `SELECT * FROM verifier_instances WHERE identity_sha256=?${isPg ? " FOR UPDATE" : ""}`;
    let ex = await q(selSql, [built.identity_sha256]);
    let targetRow: Record<string, any> | null = null;
    let dup = false;
    const updated: string[] = [];

    if (!ex.length) {
      if (state === "active") {
        await assertOwnerActiveQuota(mgr, isPg, owner, limit, quotaExclude);
      }
      const now = nowIso();
      const incarnation = `inc_${randomBytes(12).toString("hex")}`;
      const ins = await q(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev) VALUES(?,?,?,?,?,?,?,?,?,'',?,?,?,1)${isPg ? " ON CONFLICT (identity_sha256) DO NOTHING RETURNING *" : ""}`,
        [built.id, built.identity_sha256, "pack", packName, packVersion, built.binding, owner, schedule, state, now, now, incarnation]
      );
      if (!isPg || ins.length) {
        await logEvent(mgr, "verifier.instance.create", "verifier_instance", built.id, {
          pack: `${packName}@${packVersion}`,
          pack_id: pack.id,
          manifest_sha256: pack.manifest_sha256,
          owner,
          state,
          rebound_from: legacyId,
        });
        targetRow = isPg ? ins[0] : (await q(`SELECT * FROM verifier_instances WHERE id=?`, [built.id]))[0];
      } else {
        ex = await q(selSql, [built.identity_sha256]);
      }
    }

    if (!targetRow) {
      dup = true;
      const row = ex[0];
      if (owner && owner !== row.owner) updated.push("owner");
      if (schedule && schedule !== row.schedule) updated.push("schedule");
      if (updated.length) {
        const ownerChanged = updated.includes("owner");
        if (ownerChanged && row.state === "active") {
          await assertOwnerActiveQuota(mgr, isPg, owner, limit, quotaExclude ?? String(row.id));
        }
        await q(`UPDATE verifier_instances SET owner=?,schedule=?,updated=?,binding_rev=binding_rev+? WHERE id=?`, [
          ownerChanged ? owner : row.owner,
          updated.includes("schedule") ? schedule : row.schedule,
          nowIso(),
          ownerChanged ? 1 : 0,
          row.id,
        ]);
        if (isPg && ownerChanged) await revokeLeaseOnOwnerChangePg(mgr, row.id);
        await logEvent(mgr, "verifier.instance.update", "verifier_instance", row.id, { fields: updated, pack_id: pack.id, rebound_from: legacyId });
      }
      targetRow = (await q(`SELECT * FROM verifier_instances WHERE id=?`, [row.id]))[0];
    }

    if (retire) {
      const now = nowIso();
      await q(`UPDATE verifier_instances SET state='retired',note=?,updated=? WHERE id=?`, [retireReason, now, legacyId]);
      if (isPg) await revokeLeaseOnOwnerChangePg(mgr, legacyId, "rebind_retire");
      await logEvent(mgr, "verifier.instance.retire", "verifier_instance", legacyId, {
        reason: retireReason,
        rebound_to: String(targetRow!.id),
        pack_id: pack.id,
      });
    }

    await logEvent(mgr, "verifier.instance.rebind", "verifier_instance", String(targetRow!.id), {
      legacy_id: legacyId,
      pack: `${packName}@${packVersion}`,
      pack_id: pack.id,
      manifest_sha256: pack.manifest_sha256,
      retired_legacy: retire,
      ...(retire ? { retire_reason: retireReason } : {}),
    });

    const freshLegacy = (await q(`SELECT * FROM verifier_instances WHERE id=?`, [legacyId]))[0];
    return { legacy: freshLegacy, instance: targetRow!, pack, dup, updated, retired: retire };
  });
}
