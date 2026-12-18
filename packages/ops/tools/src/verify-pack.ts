/**
 * #205 S4 (Slice 1): Read-only `ygl-verifier-pack/1` manifest linter, spec digest pinner,
 * Ed25519 signature verifier, and pure-data pack discovery (`verify pack lint|inspect|discover`).
 *
 * Implements docs/reviews/verifier-pack-plan.md §§3–5 and verifier-scale-plan.md §2.1 (G2/P1/P2):
 *  - Pure data only (zero require/import/eval of pack contents; forbids executable keys).
 *  - Hard `ygl-v-*` prefix; unscoped names restricted to GLOBAL_PACKS (G2);
 *    scoped `@<project>/ygl-v-<name>` restricted to matching git repo targets (P1).
 *  - Controlled 6-mode vocabulary (`gate|patrol|tree|release|construct|loop`) + open domain/business tags.
 *  - Content-addressed `manifest_sha256` (JCS excluding `signature`) and realpath-contained
 *    on-disk spec digest verification.
 *  - Domain-separated Ed25519 signature verification against repository signing key table
 *    ("认表不认报文", rejecting unknown, retired, or inconsistent keys).
 *  - Strictly read-only & DB-free (runs before SQLite/PG workspace boot).
 */
import { createHash, sign, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Ctx } from "../../../core/database/src/types";
import { bad, C, emitJson, head, out, paint, table } from "../../../core/text/src/fmt";
import {
  fingerprintOfRawPublicKey,
  privateKeyFromSeed,
  publicKeyFromRaw,
  SIGNING_SCHEME,
  type SigningKeyTable,
} from "../../../verify/core/src/signature";
import { jcsCanonical } from "./jcs";

/** #213 G2: unscoped `ygl-v-<name>` reserved global packs (kept in sync with verify-instance.ts; verified by unit test). */
export const PACK_GLOBAL_NAMES = ["ygl-v-core-aggregate", "ygl-v-pr-gate", "ygl-v-release-audit"];

export const PACK_CONTRACT = "ygl-verifier-pack/1";
export const PACK_SIGNATURE_DOMAIN = "YGLVERIFY-PACK-v1\0";
export const PACK_MODES = ["gate", "patrol", "tree", "release", "construct", "loop"] as const;
export const PACK_CONTRACT_VERSIONS = ["1.1", "1.2", "1.3"] as const;
export type PackMode = (typeof PACK_MODES)[number];

export const PACK_READONLY_SUBS = ["lint", "inspect", "discover"] as const;
export const PACK_REGISTRY_SUBS = ["register", "list", "show", "resolve", "retire"] as const;
const PACK_STATES = ["active", "retired"] as const;
const PACK_SIG_STATUSES = ["unsigned", "verified", "invalid", "untrusted"] as const;

export const USAGE_PACK = "usage: verify pack lint|inspect|discover|register|list|show|resolve|retire [<path>|<name@version>] [--dir <dir>]... [--keys <file>] [--require-signed|--allow-unsigned] [--manifest <path>] [--target <kind:ref>] [--expect-manifest <sha>] [--expect-engine <semver>] [--expect-spec <name=sha>]... [--scope <s>] [--state active|retired] [--signature-status unsigned|verified] [--tag <axis=val>]... [--note <text>] [--reason <why>] (see ygl-trees verify --help)";
export const PACK_FLAGS = ["dir", "keys", "require-signed", "target", "scope", "tag", "allow-unsigned", "note", "state", "signature-status", "reason", "manifest", "expect-manifest", "expect-engine", "expect-spec"];

const SUB_FLAGS: Record<string, string[]> = {
  lint: ["keys", "require-signed", "target"],
  inspect: ["keys", "target"],
  discover: ["dir", "keys", "require-signed", "scope", "tag"],
  register: ["keys", "allow-unsigned", "note"],
  list: ["scope", "state", "signature-status", "tag"],
  show: [],
  resolve: ["keys", "allow-unsigned", "manifest", "target", "expect-manifest", "expect-engine", "expect-spec"],
  retire: ["reason"],
};

const PACK_NAME_RE = /^(@[a-z0-9][a-z0-9-]*\/)?ygl-v-[a-z0-9][a-z0-9-]*$/;
const SCOPE_RE = /^@([a-z0-9][a-z0-9-]*)\//;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TARGET_RE = /^[a-z][a-z0-9-]{0,31}:\S+$/;
const EXEC_EXT_RE = /\.(c|m)?(j|t)s$|\.sh$|\.ps1$|\.bat$/i;
const FORBIDDEN_TOP_KEYS = new Set(["apply", "main", "module", "bin", "scripts", "exports", "entry", "handler", "exec"]);
const FORBIDDEN_CMD_KEYS = new Set(["apply", "run", "exec", "handler", "script", "bin"]);

export interface PackSignature {
  signing_scheme: string;
  key_id: string;
  signature: string;
}

export interface PackSpecRef {
  name: string;
  spec_id: string;
  spec_version: number;
  sha256: string;
  file?: string;
  requires?: Record<string, unknown>;
}

export interface PackTreeRef {
  name: string;
  tree_spec_id: string;
  sha256: string;
  file?: string;
}

export interface PackManifest {
  contract: typeof PACK_CONTRACT;
  pack: string;
  version: string;
  engine: string;
  contract_version: string;
  tags: {
    domain: string[];
    business: string[];
    mode: PackMode[];
  };
  specs: PackSpecRef[];
  /** #518 S7: pinned tree specs inside a pack (sha256 verified like specs[]). */
  trees?: PackTreeRef[];
  nodes?: Array<{ id: string; spec: string; binding?: string }>;
  commands?: Record<string, { mode: PackMode; tree?: string }>;
  fixtures?: { good?: string; bad?: string[] };
  signature?: PackSignature;
}

export type SignatureStatus = "verified" | "unsigned" | "unverified" | "invalid";

export interface PackLintResult {
  ok: boolean;
  read_only: true;
  manifest_path: string;
  pack: string;
  version: string;
  scope: string;
  engine: string;
  contract_version: string;
  manifest_sha256: string;
  tags: { domain: string[]; business: string[]; mode: string[] };
  specs: Array<{ name: string; spec_id: string; spec_version: number; sha256: string; file?: string; digest_checked: boolean }>;
  trees?: Array<{ name: string; tree_spec_id: string; sha256: string; file?: string; digest_checked: boolean }>;
  signature_status: SignatureStatus;
  problems: string[];
}

export interface PackDiscoveryResult {
  read_only: true;
  scanned_dirs: string[];
  filters: { scope: string | null; tags: Array<{ axis: string; value: string }>; require_signed: boolean };
  summary: { packs_found: number; valid: number; invalid: number };
  packs: PackLintResult[];
  invalid: PackLintResult[];
}

const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function packSignaturePayload(canonicalWithoutSignature: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(canonicalWithoutSignature.length, 0);
  return Buffer.concat([Buffer.from(PACK_SIGNATURE_DOMAIN, "binary"), len, canonicalWithoutSignature]);
}

export function stripPackSignature(doc: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k !== "signature") copy[k] = v;
  }
  return copy;
}

export function manifestDigest(doc: Record<string, unknown>): { canonical: Buffer; sha256: string } {
  const canonical = Buffer.from(jcsCanonical(stripPackSignature(doc)), "utf8");
  return { canonical, sha256: createHash("sha256").update(canonical).digest("hex") };
}

export function signPackManifest(doc: Record<string, unknown>, seed: Buffer): PackSignature {
  const { canonical } = manifestDigest(doc);
  const { privateKey, rawPublicKey } = privateKeyFromSeed(seed);
  const sig = sign(null, packSignaturePayload(canonical), privateKey);
  return {
    signing_scheme: SIGNING_SCHEME,
    key_id: fingerprintOfRawPublicKey(rawPublicKey),
    signature: sig.toString("base64"),
  };
}

export function loadSigningKeyTable(path: string): SigningKeyTable {
  const raw = JSON.parse(readFileSync(path, "utf8")) as SigningKeyTable;
  if (!raw || typeof raw !== "object" || raw.scheme !== SIGNING_SCHEME || !raw.keys || typeof raw.keys !== "object") {
    throw new Error(`signing key table invalid (expected scheme=${SIGNING_SCHEME} and keys map)`);
  }
  for (const [keyId, entry] of Object.entries(raw.keys)) {
    const pub = String((entry as any)?.public_key ?? "");
    if (!SHA256_RE.test(pub) || fingerprintOfRawPublicKey(Buffer.from(pub, "hex")) !== keyId) {
      throw new Error(`signing key table inconsistent at ${keyId}`);
    }
  }
  return raw;
}

export function verifyPackSignature(
  canonicalWithoutSignature: Buffer,
  sigObj: unknown,
  table: SigningKeyTable
): { ok: true } | { ok: false; problem: string } {
  if (!sigObj || typeof sigObj !== "object" || Array.isArray(sigObj)) return { ok: false, problem: "pack is unsigned" };
  const s = sigObj as Record<string, unknown>;
  const scheme = typeof s.signing_scheme === "string" ? s.signing_scheme : "";
  const keyId = typeof s.key_id === "string" ? s.key_id : "";
  const sig = typeof s.signature === "string" ? s.signature : "";
  if (scheme !== SIGNING_SCHEME) return { ok: false, problem: `unsupported pack signing_scheme: ${scheme || "(empty)"}` };
  if (!SHA256_RE.test(keyId)) return { ok: false, problem: "pack signature key_id must be 64 lowercase hex chars" };
  if (!sig) return { ok: false, problem: "pack signature value missing" };
  if (table.scheme !== SIGNING_SCHEME) return { ok: false, problem: `key table scheme is ${table.scheme}, expected ${SIGNING_SCHEME}` };
  const entry = table.keys[keyId];
  if (!entry) return { ok: false, problem: `pack signing key ${keyId} is not in the trusted key table` };
  if (entry.retired_at) return { ok: false, problem: `pack signing key ${keyId} was retired at ${entry.retired_at}` };
  const pubHex = String(entry.public_key || "");
  if (!SHA256_RE.test(pubHex) || fingerprintOfRawPublicKey(Buffer.from(pubHex, "hex")) !== keyId) {
    return { ok: false, problem: `key table entry ${keyId} failed public key fingerprint self-check` };
  }
  let ok = false;
  try {
    ok = verify(null, packSignaturePayload(canonicalWithoutSignature), publicKeyFromRaw(Buffer.from(pubHex, "hex")), Buffer.from(sig, "base64"));
  } catch { ok = false; }
  return ok ? { ok: true } : { ok: false, problem: `pack Ed25519 signature verification failed for key ${keyId}` };
}

function gitRepoName(target: string): string {
  const m = /^git:(?:.*\/)?([^/]+?)(?:\.git)?\/?$/.exec(target);
  const name = m ? m[1].toLowerCase() : "";
  return /^[a-z0-9._-]+$/.test(name) && name !== "." && name !== ".." ? name : "";
}

/** #213 G2/P1: resolve scope and validate project pack target boundary. */
export function resolvePackScope(packName: string): { scope: string; problem?: string } {
  if (!PACK_NAME_RE.test(packName)) {
    return { scope: "", problem: `pack name "${packName}" must match (@<scope>/)?ygl-v-<name>` };
  }
  const m = SCOPE_RE.exec(packName);
  if (m) return { scope: m[1] };
  if (PACK_GLOBAL_NAMES.includes(packName)) return { scope: "global" };
  return { scope: "", problem: `unscoped pack "${packName}" is reserved for global packs (${PACK_GLOBAL_NAMES.join(", ")}); project packs must use @<project>/ygl-v-<name> (#213 G2)` };
}

export function validatePackTargetScope(packName: string, target: string): string | null {
  if (!TARGET_RE.test(target)) return `target "${target}" must be <kind>:<ref>`;
  const { scope, problem } = resolvePackScope(packName);
  if (problem) return problem;
  if (scope === "global") return null;
  if (target.startsWith("git:")) {
    const repo = gitRepoName(target);
    if (!repo) return `git target "${target}" names no repository`;
    if (repo !== scope) return `cross-project target rejected: project pack "${packName}" (scope ${scope}) cannot bind to repository "${repo}" (#213 P1)`;
  }
  return null;
}

function containedFile(packDir: string, relPath: string): { ok: true; abs: string } | { ok: false; problem: string } {
  if (!relPath || isAbsolute(relPath) || relPath.includes("\0")) {
    return { ok: false, problem: `pack file reference "${relPath}" must be a relative path inside the pack directory` };
  }
  const rootReal = realpathSync(packDir);
  const abs = resolve(rootReal, relPath);
  const rel = relative(rootReal, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, problem: `pack file reference "${relPath}" escapes the pack directory` };
  }
  if (!existsSync(abs)) return { ok: false, problem: `referenced pack file not found: ${relPath}` };
  const targetReal = realpathSync(abs);
  const realRel = relative(rootReal, targetReal);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    return { ok: false, problem: `pack file symlink "${relPath}" escapes the pack directory` };
  }
  return { ok: true, abs: targetReal };
}

export function lintPackPath(
  inputPath: string,
  opts: { keyTable?: SigningKeyTable | null; requireSigned?: boolean; target?: string } = {}
): PackLintResult {
  const absIn = resolve(inputPath);
  const manifestPath = existsSync(absIn) && statSync(absIn).isDirectory() ? join(absIn, "pack.json") : absIn;
  const packDir = dirname(manifestPath);
  const problems: string[] = [];

  const failSkeleton = (err: string): PackLintResult => ({
    ok: false,
    read_only: true,
    manifest_path: manifestPath,
    pack: "",
    version: "",
    scope: "",
    engine: "",
    contract_version: "",
    manifest_sha256: "",
    tags: { domain: [], business: [], mode: [] },
    specs: [],
    signature_status: "unsigned",
    problems: [err],
  });

  if (!existsSync(manifestPath)) return failSkeleton(`pack manifest not found: ${manifestPath}`);

  let doc: any;
  try {
    doc = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (e: any) {
    return failSkeleton(`manifest is not valid JSON: ${e?.message || e}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return failSkeleton("manifest root must be a JSON object");

  // Pure data guard (F3/P1/P2/P4): reject any executable entry fields.
  for (const k of Object.keys(doc)) {
    if (FORBIDDEN_TOP_KEYS.has(k)) problems.push(`executable field "${k}" is forbidden in pure-data verifier packs (P1/P2/P4)`);
  }
  if (doc.commands !== undefined) {
    if (!doc.commands || typeof doc.commands !== "object" || Array.isArray(doc.commands)) {
      problems.push("commands must be an object mapping command names to preset mode declarations");
    } else {
      for (const [cmd, cfg] of Object.entries(doc.commands)) {
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
          problems.push(`commands.${cmd} must be an object`);
          continue;
        }
        for (const ck of Object.keys(cfg as Record<string, unknown>)) {
          if (FORBIDDEN_CMD_KEYS.has(ck)) problems.push(`commands.${cmd}.${ck} is forbidden in pure-data verifier packs`);
        }
        const cm = (cfg as any).mode;
        if (typeof cm !== "string" || !(PACK_MODES as readonly string[]).includes(cm)) {
          problems.push(`commands.${cmd}.mode must be one of ${PACK_MODES.join("|")}`);
        }
      }
    }
  }

  if (doc.contract !== PACK_CONTRACT) problems.push(`contract must be "${PACK_CONTRACT}" (got ${JSON.stringify(doc.contract ?? null)})`);

  const packName = typeof doc.pack === "string" ? doc.pack.trim() : "";
  const { scope, problem: scopeErr } = resolvePackScope(packName);
  if (scopeErr) problems.push(scopeErr);
  if (opts.target && !scopeErr) {
    const tErr = validatePackTargetScope(packName, opts.target);
    if (tErr) problems.push(tErr);
  }

  const version = typeof doc.version === "string" ? doc.version.trim() : "";
  if (!SEMVER_RE.test(version)) problems.push(`version must be semver X.Y.Z (got ${JSON.stringify(doc.version ?? null)})`);

  const engine = typeof doc.engine === "string" ? doc.engine.trim() : "";
  if (!SEMVER_RE.test(engine)) problems.push(`engine must be pinned semver X.Y.Z (got ${JSON.stringify(doc.engine ?? null)})`);

  const contractVersion = typeof doc.contract_version === "string" ? doc.contract_version.trim() : "";
  if (!(PACK_CONTRACT_VERSIONS as readonly string[]).includes(contractVersion)) {
    problems.push(`contract_version must be one of ${PACK_CONTRACT_VERSIONS.join("|")} (got ${JSON.stringify(doc.contract_version ?? null)})`);
  }

  // Tags: domain (open slugs), business (open slugs), mode (controlled 6-mode vocabulary, non-empty).
  const tagsOut = { domain: [] as string[], business: [] as string[], mode: [] as string[] };
  if (!doc.tags || typeof doc.tags !== "object" || Array.isArray(doc.tags)) {
    problems.push("tags object missing (requires domain, business, mode arrays)");
  } else {
    for (const axis of ["domain", "business"] as const) {
      const arr = doc.tags[axis];
      if (!Array.isArray(arr) || arr.some((x: unknown) => typeof x !== "string" || !SLUG_RE.test(x))) {
        problems.push(`tags.${axis} must be an array of lowercase slug strings`);
      } else tagsOut[axis] = [...arr];
    }
    const modes = doc.tags.mode;
    if (!Array.isArray(modes) || modes.length === 0 || modes.some((x: unknown) => typeof x !== "string" || !(PACK_MODES as readonly string[]).includes(x))) {
      problems.push(`tags.mode must be a non-empty array of ${PACK_MODES.join("|")}`);
    } else tagsOut.mode = [...modes];
  }

  // Specs + on-disk digest pinning.
  const specsOut: PackLintResult["specs"] = [];
  const specNames = new Set<string>();
  if (!Array.isArray(doc.specs) || doc.specs.length === 0) {
    problems.push("specs must be a non-empty array");
  } else {
    for (let i = 0; i < doc.specs.length; i++) {
      const s = doc.specs[i];
      if (!s || typeof s !== "object" || Array.isArray(s)) { problems.push(`specs[${i}] must be an object`); continue; }
      const name = typeof s.name === "string" ? s.name.trim() : "";
      const specId = typeof s.spec_id === "string" ? s.spec_id.trim() : "";
      const specVer = Number(s.spec_version);
      const sha = typeof s.sha256 === "string" ? s.sha256.trim().toLowerCase() : "";
      if (!SLUG_RE.test(name)) problems.push(`specs[${i}].name must be a slug`);
      else if (specNames.has(name)) problems.push(`duplicate spec name: ${name}`);
      else specNames.add(name);
      if (!specId || !/^[A-Za-z0-9_-]{1,128}$/.test(specId)) problems.push(`specs[${i}].spec_id invalid`);
      if (!Number.isSafeInteger(specVer) || specVer < 1) problems.push(`specs[${i}].spec_version must be an integer >= 1`);
      if (!SHA256_RE.test(sha)) problems.push(`specs[${i}].sha256 must be 64 lowercase hex chars`);

      let digestChecked = false;
      const relFile = typeof s.file === "string" ? s.file.trim() : undefined;
      if (relFile !== undefined) {
        if (EXEC_EXT_RE.test(relFile)) {
          problems.push(`specs[${i}].file "${relFile}" has a forbidden executable extension`);
        } else {
          const cf = containedFile(packDir, relFile);
          if (!cf.ok) problems.push(cf.problem);
          else {
            const actual = createHash("sha256").update(readFileSync(cf.abs)).digest("hex");
            digestChecked = true;
            if (SHA256_RE.test(sha) && actual !== sha) {
              problems.push(`spec "${name || i}" digest mismatch: manifest ${sha} ≠ file ${actual}`);
            }
          }
        }
      }
      specsOut.push({ name, spec_id: specId, spec_version: Number.isSafeInteger(specVer) ? specVer : 0, sha256: sha, ...(relFile ? { file: relFile } : {}), digest_checked: digestChecked });
    }
  }

  // #518 S7: pack-internal tree SHA pinning (`trees[]`).
  let treesOut: Array<{ name: string; tree_spec_id: string; sha256: string; file?: string; digest_checked: boolean }> | undefined;
  if (doc.trees !== undefined) {
    treesOut = [];
    if (!Array.isArray(doc.trees)) {
      problems.push("trees must be an array of { name, tree_spec_id, sha256[, file] }");
    } else {
      const treeNames = new Set<string>();
      for (let i = 0; i < doc.trees.length; i++) {
        const t = doc.trees[i];
        if (!t || typeof t !== "object" || Array.isArray(t)) { problems.push(`trees[${i}] must be an object`); continue; }
        const tName = typeof t.name === "string" ? t.name.trim() : "";
        const tid = typeof t.tree_spec_id === "string" ? t.tree_spec_id.trim() : "";
        const sha = typeof t.sha256 === "string" ? t.sha256.trim().toLowerCase() : "";
        const relFile = typeof t.file === "string" && t.file.trim() ? t.file.trim() : undefined;
        if (!SLUG_RE.test(tName)) problems.push(`trees[${i}].name "${tName}" must match ${SLUG_RE}`);
        else if (treeNames.has(tName)) problems.push(`duplicate tree name "${tName}"`);
        else treeNames.add(tName);
        if (!tid) problems.push(`trees[${i}].tree_spec_id is required`);
        if (!SHA256_RE.test(sha)) problems.push(`trees[${i}].sha256 must be 64 lowercase hex chars`);
        let checked = false;
        if (relFile !== undefined) {
          const cf = containedFile(packDir, relFile);
          if (!cf.ok) problems.push(cf.problem);
          else if (SHA256_RE.test(sha)) {
            const raw = readFileSync(cf.abs);
            const fileSha = createHash("sha256").update(raw).digest("hex");
            let specSha = "";
            try { specSha = String(JSON.parse(raw.toString("utf8"))?.tree_spec_sha256 ?? "").toLowerCase(); } catch { /* raw file */ }
            if (fileSha === sha || specSha === sha) checked = true;
            else problems.push(`tree "${tName || i}" digest mismatch: manifest ${sha} ≠ file ${fileSha}`);
          }
        }
        treesOut.push({ name: tName, tree_spec_id: tid, sha256: sha, ...(relFile ? { file: relFile } : {}), digest_checked: checked });
      }
    }
  }

  if (doc.nodes !== undefined) {
    if (!Array.isArray(doc.nodes)) problems.push("nodes must be an array");
    else {
      for (let i = 0; i < doc.nodes.length; i++) {
        const n = doc.nodes[i];
        if (!n || typeof n !== "object" || typeof n.id !== "string" || !n.id.trim() || typeof n.spec !== "string" || !specNames.has(n.spec)) {
          problems.push(`nodes[${i}] must reference a declared spec name`);
        }
      }
    }
  }

  // Manifest digest & Ed25519 signature verification.
  const { canonical, sha256: manifestSha } = manifestDigest(doc);
  let sigStatus: SignatureStatus = doc.signature ? "unverified" : "unsigned";
  if (doc.signature !== undefined) {
    if (opts.keyTable) {
      const vr = verifyPackSignature(canonical, doc.signature, opts.keyTable);
      if (vr.ok) sigStatus = "verified";
      else { sigStatus = "invalid"; problems.push(vr.problem); }
    } else if (opts.requireSigned) {
      sigStatus = "invalid";
      problems.push("--require-signed requires a trusted signing key table (--keys <signing-keys.json>)");
    }
  } else if (opts.requireSigned) {
    sigStatus = "unsigned";
    problems.push("pack is unsigned (--require-signed requires a verified Ed25519 signature)");
  }

  return {
    ok: problems.length === 0,
    read_only: true,
    manifest_path: manifestPath,
    pack: packName,
    version,
    scope,
    engine,
    contract_version: contractVersion,
    manifest_sha256: manifestSha,
    tags: tagsOut,
    specs: specsOut,
    ...(treesOut !== undefined ? { trees: treesOut } : {}),
    signature_status: sigStatus,
    problems,
  };
}

function collectPackManifests(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const found: string[] = [];
  if (existsSync(join(dir, "pack.json"))) found.push(join(dir, "pack.json"));
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const sub = join(dir, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of readdirSync(sub, { withFileTypes: true })) {
        if (!scoped.isDirectory()) continue;
        const m = join(sub, scoped.name, "pack.json");
        if (existsSync(m)) found.push(m);
      }
    } else {
      const m = join(sub, "pack.json");
      if (existsSync(m)) found.push(m);
    }
  }
  return found;
}

export function discoverVerifierPacks(
  dirs: string[],
  opts: {
    keyTable?: SigningKeyTable | null;
    requireSigned?: boolean;
    scope?: string;
    tags?: Array<{ axis: "domain" | "business" | "mode"; value: string }>;
  } = {}
): PackDiscoveryResult {
  const scannedDirs = dirs.map((d) => resolve(d));
  const seen = new Set<string>();
  const valid: PackLintResult[] = [];
  const invalid: PackLintResult[] = [];
  const scopeFilter = opts.scope?.trim() || null;
  const tagFilters = opts.tags ?? [];

  for (const d of scannedDirs) {
    for (const mf of collectPackManifests(d)) {
      const real = realpathSync(mf);
      if (seen.has(real)) continue;
      seen.add(real);
      const res = lintPackPath(real, { keyTable: opts.keyTable, requireSigned: opts.requireSigned });
      if (!res.ok) {
        invalid.push(res);
        continue;
      }
      if (scopeFilter && res.scope !== scopeFilter) continue;
      if (tagFilters.some((tf) => !res.tags[tf.axis].includes(tf.value))) continue;
      valid.push(res);
    }
  }

  const byKey = (a: PackLintResult, b: PackLintResult) => `${a.pack}@${a.version}:${a.manifest_path}`.localeCompare(`${b.pack}@${b.version}:${b.manifest_path}`);
  valid.sort(byKey);
  invalid.sort(byKey);

  return {
    read_only: true,
    scanned_dirs: scannedDirs,
    filters: { scope: scopeFilter, tags: tagFilters, require_signed: Boolean(opts.requireSigned) },
    summary: { packs_found: valid.length + invalid.length, valid: valid.length, invalid: invalid.length },
    packs: valid,
    invalid,
  };
}

export function parseTagFilter(raw: string): { axis: "domain" | "business" | "mode"; value: string } | string {
  const idx = raw.indexOf("=");
  if (idx <= 0 || idx === raw.length - 1) return `--tag must be <domain|business|mode>=<value> (got ${JSON.stringify(raw)})`;
  const axis = raw.slice(0, idx).trim();
  const value = raw.slice(idx + 1).trim();
  if (axis !== "domain" && axis !== "business" && axis !== "mode") return `--tag axis must be domain|business|mode (got ${JSON.stringify(axis)})`;
  if (axis === "mode" && !(PACK_MODES as readonly string[]).includes(value)) return `--tag mode must be one of ${PACK_MODES.join("|")} (got ${JSON.stringify(value)})`;
  if (!SLUG_RE.test(value)) return `--tag value must be a lowercase slug (got ${JSON.stringify(value)})`;
  return { axis, value };
}

export function parsePackRef(raw: string): { name: string; version: string } | string {
  const s = typeof raw === "string" ? raw.trim() : "";
  const at = s.lastIndexOf("@");
  if (at <= 0) return `pack reference must be <name>@<version>, got: ${s || "(empty)"}`;
  const name = s.slice(0, at);
  const version = s.slice(at + 1);
  const { problem } = resolvePackScope(name);
  if (problem) return problem;
  if (!SEMVER_RE.test(version)) return `pack version must be semver X.Y.Z, got: ${version || "(empty)"}`;
  return { name, version };
}

export function parseExpectSpecFlags(raw: unknown): Record<string, string> | string {
  if (raw === undefined) return {};
  const out: Record<string, string> = {};
  for (const item of list(raw)) {
    if (typeof item !== "string" || !item.trim()) return "--expect-spec needs <name>=<64 hex sha256>";
    const eq = item.indexOf("=");
    if (eq <= 0 || eq === item.length - 1) return `--expect-spec must be <name>=<64 hex sha256>, got: ${item}`;
    const name = item.slice(0, eq).trim();
    const sha = item.slice(eq + 1).trim().toLowerCase();
    if (!SLUG_RE.test(name)) return `--expect-spec spec name must be a lowercase slug, got: ${name || "(empty)"}`;
    if (!SHA256_RE.test(sha)) return `--expect-spec sha256 for "${name}" must be 64 hex chars`;
    if (Object.hasOwn(out, name) && out[name] !== sha) return `conflicting --expect-spec digests for "${name}"`;
    out[name] = sha;
  }
  return out;
}

/** I/O-free usage check (#175 ordering): runs before any disk or DB access. */
export function packPreflight(rest: string[], flags: Record<string, any>): string | null {
  const sub = rest[0];
  const allowed = Object.hasOwn(SUB_FLAGS, sub) ? SUB_FLAGS[sub] : null;
  if (!allowed) return USAGE_PACK;
  const stray = Object.keys(flags).filter((k) => PACK_FLAGS.includes(k) && !allowed.includes(k));
  if (stray.length) return `${stray.map((k) => `--${k}`).join(" ")} ${stray.length > 1 ? "do" : "does"} not apply to verify pack ${sub} — ${USAGE_PACK}`;
  if ((sub === "lint" || sub === "inspect" || sub === "register") && !rest[1]) return `verify pack ${sub} needs <pack-dir|pack.json> — ${USAGE_PACK}`;
  if (flags["require-signed"] !== undefined && flags["require-signed"] !== true) return "--require-signed takes no value";
  if (flags["allow-unsigned"] !== undefined && flags["allow-unsigned"] !== true) return "--allow-unsigned takes no value";
  for (const k of ["keys", "target", "scope", "note", "state", "signature-status", "reason", "manifest", "expect-manifest", "expect-engine"]) {
    if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
  }
  if (flags.target !== undefined && !TARGET_RE.test(String(flags.target).trim())) return `--target must be <kind>:<ref>`;
  if (flags["expect-manifest"] !== undefined && !SHA256_RE.test(String(flags["expect-manifest"]).trim().toLowerCase())) {
    return "--expect-manifest must be 64 hex chars (sha256)";
  }
  if (flags["expect-engine"] !== undefined && !SEMVER_RE.test(String(flags["expect-engine"]).trim())) {
    return "--expect-engine must be MAJOR.MINOR.PATCH";
  }
  if (flags["expect-spec"] !== undefined) {
    const parsedSpecs = parseExpectSpecFlags(flags["expect-spec"]);
    if (typeof parsedSpecs === "string") return parsedSpecs;
  }
  for (const d of list(flags.dir)) {
    if (typeof d !== "string" || !d.trim()) return "--dir needs a directory path";
  }
  for (const t of list(flags.tag)) {
    if (typeof t !== "string" || !t.trim()) return "--tag needs <axis>=<value>";
    const parsed = parseTagFilter(t);
    if (typeof parsed === "string") return parsed;
  }
  if (sub === "register") {
    if (rest.length > 2) return `verify pack register takes a single <pack-dir|pack.json> — ${USAGE_PACK}`;
    if (flags["allow-unsigned"] !== true && !flags.keys) {
      return "verify pack register requires --keys <signing-keys.json> (or pass --allow-unsigned for an unsigned local pack)";
    }
  }
  if (sub === "list") {
    if (rest.length > 1) return `verify pack list takes no positional arguments — ${USAGE_PACK}`;
    if (flags.state !== undefined && !(PACK_STATES as readonly string[]).includes(String(flags.state).trim())) {
      return `--state must be one of ${PACK_STATES.join("|")}, got: ${String(flags.state)}`;
    }
    if (flags["signature-status"] !== undefined && !(PACK_SIG_STATUSES as readonly string[]).includes(String(flags["signature-status"]).trim())) {
      return `--signature-status must be one of ${PACK_SIG_STATUSES.join("|")}, got: ${String(flags["signature-status"])}`;
    }
  }
  if (sub === "show") {
    if (!rest[1] || rest.length > 2) return `verify pack show needs <name@version> — ${USAGE_PACK}`;
    const parsed = parsePackRef(rest[1]);
    if (typeof parsed === "string") return parsed;
  }
  if (sub === "resolve") {
    if (!rest[1] || rest.length > 2) return `verify pack resolve needs <name@version> — ${USAGE_PACK}`;
    const parsed = parsePackRef(rest[1]);
    if (typeof parsed === "string") return parsed;
    if (flags["allow-unsigned"] !== true && !flags.keys) {
      return "verify pack resolve requires --keys <signing-keys.json> to verify live key trust (or pass --allow-unsigned for an unsigned local pack)";
    }
  }
  if (sub === "retire") {
    if (!rest[1] || rest.length > 2) return `verify pack retire needs <name@version> and --reason — ${USAGE_PACK}`;
    const parsed = parsePackRef(rest[1]);
    if (typeof parsed === "string") return parsed;
    if (!flags.reason) return `verify pack retire needs --reason <why> — ${USAGE_PACK}`;
  }
  return null;
}

export function runPackCommand(ctx: Ctx, rest: string[], flags: Record<string, any>, cwd = process.cwd()): number {
  const usage = packPreflight(rest, flags);
  if (usage) { bad(ctx, usage); return 2; }

  let keyTable: SigningKeyTable | null = null;
  if (flags.keys) {
    try { keyTable = loadSigningKeyTable(String(flags.keys).trim()); }
    catch (e: any) { bad(ctx, `signing key table error: ${e?.message || e}`); return 1; }
  }

  const sub = rest[0];
  const requireSigned = flags["require-signed"] === true;
  const target = typeof flags.target === "string" ? flags.target.trim() : undefined;

  if (sub === "lint" || sub === "inspect") {
    const res = lintPackPath(rest[1], { keyTable, requireSigned, target });
    if (ctx.json) emitJson(ctx, res, 2);
    else if (res.ok) {
      out(ctx, `  ✓ pack ${res.pack}@${res.version}  scope=${res.scope}  engine=${res.engine}  sig=${res.signature_status}  sha=${res.manifest_sha256.slice(0, 12)}`);
    } else {
      out(ctx, paint(C.red, `  ✗ pack lint failed (${res.problems.length} problem(s))`, ctx.color));
      for (const p of res.problems) out(ctx, `    - ${p}`);
    }
    return sub === "lint" ? (res.ok ? 0 : 1) : 0;
  }

  const dirs = list(flags.dir).length
    ? list(flags.dir).map((d) => String(d).trim())
    : [join(cwd, "verify", "packs"), join(cwd, ".ygl-trees", "plugins")];
  const tags = list(flags.tag).map((t) => parseTagFilter(String(t)) as { axis: "domain" | "business" | "mode"; value: string });
  const res = discoverVerifierPacks(dirs, {
    keyTable,
    requireSigned,
    scope: typeof flags.scope === "string" ? flags.scope.trim() : undefined,
    tags,
  });
  if (ctx.json) { emitJson(ctx, res, 2); return 0; }
  head(ctx, `Verifier packs discovered (read-only · ${res.summary.valid} valid · ${res.summary.invalid} invalid)`);
  if (res.packs.length) {
    table(ctx, res.packs.map((p) => ({ pack_ref: `${p.pack}@${p.version}`, scope: p.scope, modes: p.tags.mode.join(","), sig: p.signature_status, sha: p.manifest_sha256.slice(0, 12) })),
      ["pack", "scope", "modes", "sig", "sha"],
      ["pack_ref", "scope", "modes", "sig", "sha"]);
  } else out(ctx, "  · no valid packs found");
  for (const inv of res.invalid) {
    out(ctx, paint(C.yellow, `  ⚠ invalid pack ${inv.manifest_path}: ${inv.problems.join("; ")}`, ctx.color));
  }
  return 0;
}
