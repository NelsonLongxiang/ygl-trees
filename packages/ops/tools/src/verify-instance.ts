import { pgOrm, sqliteOrm, workspaceOrm } from "../../../core/database/src/orm-access";
/**
 * #206 (verifier scale S0): `verify instance` — the registry entry point.
 *
 * An instance is a binding — pack@version × target × params — kept as a row, not a git repository
 * (docs/reviews/verifier-scale-plan.md §2–§3). Its identity is content-addressed:
 *   identity_sha256 = sha256(JCS({pack, version, target, rev, params}))   id = "vi_" + first 24 hex
 * so creating the same binding twice is a duplicate, whatever order the params came in. Owner and
 * schedule are mutable attributes outside the identity.
 *
 * Every usage check runs before any store or DB access (#175 ordering); writes go through the
 * transactional services in research/pipeline/src/writes.ts.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Env } from "../../../core/database/src/types";

import { emitJson, bad, head, out, paint, C, table } from "../../../core/text/src/fmt";
import { verifierInstanceRetire as writes_verifierInstanceRetire, verifierRunRecord as writes_verifierRunRecord } from "../../../research/pipeline/src/writes";
import {
  evaluateCutoverReadiness,
  evaluateVerifierFleet,
  planVerifierLifecyclePatrol,
  planVerifierRetention,
  type CutoverInstanceRow,
  type CutoverRunRow,
  type LifecycleInstanceRow,
  type LifecycleLeaseRow,
  type LifecycleRunRow,
} from "../../../research/pipeline/src/verifier-lifecycle";
import {
  applyVerifierLifecyclePatrol,
  LIFECYCLE_STATES,
  verifierInstanceCreateWithQuota,
  verifierInstanceTransition,
  VerifierLifecycleError,
  type LifecycleState,
} from "../../../research/pipeline/src/verifier-lifecycle-apply";
import {
  verifierInstanceCreateBound,
  verifierInstanceRebind,
  VerifierPackError,
} from "../../../research/pipeline/src/verifier-packs";
import { loadSigningKeyTable, parseExpectSpecFlags } from "./verify-pack";
import type { SigningKeyTable } from "../../../verify/core/src/signature";
import { applyVerifierRetention, persistRetentionPlan } from "./verify-lifecycle-fs";
import { jcsCanonical } from "./jcs";
import { strictIsoTimestamp } from "./as-of";

export const USAGE_INSTANCE = "usage: verify instance create|list|show|runs|retire|state|rebind|cutover-check|fleet|import-latest|patrol|retention (see ygl-trees verify --help)";

/** Pack names follow verifier-pack-plan §4.1: the `ygl-v-` prefix is a hard rule (scoped form allowed). */
const PACK_RE = /^(@[a-z0-9][a-z0-9-]*\/)?ygl-v-[a-z0-9][a-z0-9-]*$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TARGET_RE = /^[a-z][a-z0-9-]{0,31}:\S+$/;
const PARAM_KEY_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SCHEDULE_RE = /^(manual|on-push|every:[1-9]\d{0,5}m)$/;
const STATES: readonly string[] = LIFECYCLE_STATES;
/** #205 S5: the closed set of instance kinds a row can carry — 'pack' (registry-bound) or 'legacy-repo' (S1 bridge). */
const INSTANCE_KINDS: readonly string[] = ["pack", "legacy-repo"];
const SHOW_RUNS = 20;
/** #205 runs query face: read-only filters; verdict closed set. */
const RUNS_FLAGS = ["all", "since", "until", "spec", "verdict", "limit"];
const RUNS_VERDICTS: readonly string[] = ["pass", "fail", "error", "needs-material", "skipped"];
/** Flags `verify instance` accepts (verify-cmds ACTION_FLAGS reads this list — one source). */
const PATROL_FLAGS = ["now", "draft-ttl-days", "sla-multiplier", "stale-days", "orphan-grace-days", "quota", "active-owner", "scope", "owner", "apply"];
const RETENTION_FLAGS = ["instance", "keep-last", "release-run", "scope", "persist", "apply", "plan-sha"];
const STATE_FLAGS = ["to", "reason", "owner", "quota"];
const CREATE_PACK_FLAGS = ["require-registered-pack", "allow-unregistered", "keys", "allow-unsigned", "expect-manifest", "expect-engine", "expect-spec"];
const REBIND_FLAGS = ["pack", "target", "rev", "param", "owner", "schedule", "draft", "quota", "keys", "allow-unsigned", "expect-manifest", "expect-engine", "expect-spec", "retire", "reason"];
const CUTOVER_FLAGS = ["owner", "scope", "strict"];
const FLEET_FLAGS = ["owner", "scope", "kind", "strict"];
export const INSTANCE_FLAGS = [...new Set(["pack", "target", "rev", "param", "owner", "schedule", "draft", "state", "reason", "scope", "kind", "quota", "retire", ...CREATE_PACK_FLAGS, ...PATROL_FLAGS, ...RETENTION_FLAGS, ...STATE_FLAGS, ...CUTOVER_FLAGS, ...FLEET_FLAGS, ...RUNS_FLAGS])];

/** #213 G2: unscoped `ygl-v-<name>` is reserved for the global packs (verifier-pack-plan §4). The list lives only
 *  here, so adding a global pack is a reviewed ygl-trees change; every other pack is `@<project>/ygl-v-<name>`. */
export const GLOBAL_PACKS = ["ygl-v-core-aggregate", "ygl-v-pr-gate", "ygl-v-release-audit"];
const SCOPE_RE = /^@([a-z0-9][a-z0-9-]*)\//;

/** Repository name of a git target (`git:owner/repo` or `git:repo`), lowercase; "" for any other kind and for a
 *  git target that names no repository (`git:/`, `git:////`, `git:o/..`) — callers must refuse those, never skip. */
function gitRepoName(target: string): string {
  const m = /^git:(?:.*\/)?([^/]+?)(?:\.git)?\/?$/.exec(target);
  const name = m ? m[1].toLowerCase() : "";
  return /^[a-z0-9._-]+$/.test(name) && name !== "." && name !== ".." ? name : "";
}

/** Scope shown for an instance that names no project. It contains parentheses, which no repository or npm scope
 *  name can, so it never collides with a real project (a repository may well be called "unscoped": review of 0f9b818). */
export const NO_SCOPE = "(none)";

/** #213: an instance's tier — `global` for the reserved packs, otherwise its project: the pack's @scope, or for a
 *  legacy-repo instance the target repository. Derived on read, never stored, so it cannot drift from the name. */
export function scopeOf(kind: string, pack: string, target: string): string {
  if (kind === "legacy-repo") return gitRepoName(target) || NO_SCOPE;
  const m = SCOPE_RE.exec(pack);
  return m ? m[1] : GLOBAL_PACKS.includes(pack) ? "global" : NO_SCOPE;
}

export interface InstanceBinding {
  target: string;
  rev: string;
  params: Record<string, string>;
}

/** Content-addressed identity of pack@version + binding (exported for tests and the S1 bridge). */
export function instanceIdentity(pack: string, version: string, binding: InstanceBinding): { id: string; identity_sha256: string } {
  const sha = createHash("sha256")
    .update(jcsCanonical({ pack, version, target: binding.target, rev: binding.rev, params: binding.params }), "utf8")
    .digest("hex");
  return { id: "vi_" + sha.slice(0, 24), identity_sha256: sha };
}

const list = (v: unknown): string[] => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const flag = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Parse and validate `create` flags. Returns a usage-error message, or the validated fields. */
export function parseCreate(flags: Record<string, any>): string | {
  pack: string; version: string; binding: InstanceBinding; owner: string; schedule: string; state: string;
} {
  const packRef = flag(flags.pack), target = flag(flags.target), owner = flag(flags.owner);
  if (!packRef || !target || !owner) return `--pack, --target and --owner are required — ${USAGE_INSTANCE}`;
  const at = packRef.lastIndexOf("@");
  if (at <= 0) return `--pack must be <name>@<version>, got: ${packRef}`;
  const pack = packRef.slice(0, at), version = packRef.slice(at + 1);
  if (!PACK_RE.test(pack)) return `--pack name must start with ygl-v- (scoped: @scope/ygl-v-…), lowercase [a-z0-9-] — got: ${pack}`;
  if (!SEMVER_RE.test(version)) return `--pack version must be MAJOR.MINOR.PATCH, got: ${version}`;
  if (!TARGET_RE.test(target)) return `--target must be <kind>:<ref> (kind lowercase, e.g. git:owner/repo), got: ${target}`;
  // #213 review on 273f140: an unparseable git target used to skip the P1 scope check (fail-open).
  if (target.startsWith("git:") && !gitRepoName(target)) return `--target ${target} names no repository: use git:<owner>/<repo> or git:<repo>`;
  if (flags.rev === true) return "--rev needs a value";
  const rev = flag(flags.rev);
  // A Map, not an object literal: keys such as `constructor` are legal and must not hit Object.prototype.
  const seen = new Map<string, string>();
  for (const raw of list(flags.param)) {
    const eq = raw.indexOf("=");
    if (eq <= 0) return `--param must be k=v, got: ${raw}`;
    const k = raw.slice(0, eq), v = raw.slice(eq + 1);
    if (!PARAM_KEY_RE.test(k)) return `--param key must match [a-z][a-z0-9_.-]*, got: ${k}`;
    if (seen.has(k) && seen.get(k) !== v) return `--param ${k} given twice with different values`;
    seen.set(k, v);
  }
  const params: Record<string, string> = Object.fromEntries(seen);
  if (flags.schedule === true) return "--schedule needs a value";
  const schedule = flag(flags.schedule);
  if (schedule && !SCHEDULE_RE.test(schedule)) return `--schedule must be manual | on-push | every:<N>m, got: ${schedule}`;
  const state = flags.draft === true || flags.draft === "true" ? "draft" : "active";
  // #213 tiers: unscoped names belong to the global packs; a project pack verifies only its own project.
  const scope = SCOPE_RE.exec(pack)?.[1];
  if (!scope && !GLOBAL_PACKS.includes(pack)) return `--pack ${pack}: unscoped ygl-v-* names are reserved for the global packs (${GLOBAL_PACKS.join(", ")}); a project pack is @<project>/ygl-v-<name>`;
  const repo = gitRepoName(target);
  if (scope && repo && scope !== repo) return `--pack scope @${scope} does not match the target repository ${repo}: a project pack verifies only its own project (use @${repo}/…)`;
  return { pack, version, binding: { target, rev, params }, owner, schedule, state };
}

/** Parse and validate `rebind` flags (pure, I/O-free). Target/rev/owner/schedule are optional and inherit from the legacy instance. */
export function parseRebind(rest: string[], flags: Record<string, any>): string | {
  legacy_id: string;
  pack: string;
  version: string;
  target?: string;
  rev?: string;
  params?: Record<string, string>;
  owner?: string;
  schedule?: string;
  state: "draft" | "active";
  retire: boolean;
  retire_reason?: string;
} {
  const legacyId = (rest[1] ?? "").trim();
  const packRef = flag(flags.pack);
  if (!legacyId || !packRef) return `verify instance rebind needs <legacy-id> and --pack <name@version> — ${USAGE_INSTANCE}`;
  const at = packRef.lastIndexOf("@");
  if (at <= 0) return `--pack must be <name>@<version>, got: ${packRef}`;
  const pack = packRef.slice(0, at), version = packRef.slice(at + 1);
  if (!PACK_RE.test(pack)) return `--pack name must start with ygl-v- (scoped: @scope/ygl-v-…), lowercase [a-z0-9-] — got: ${pack}`;
  if (!SEMVER_RE.test(version)) return `--pack version must be MAJOR.MINOR.PATCH, got: ${version}`;
  const scope = SCOPE_RE.exec(pack)?.[1];
  if (!scope && !GLOBAL_PACKS.includes(pack)) return `--pack ${pack}: unscoped ygl-v-* names are reserved for the global packs (${GLOBAL_PACKS.join(", ")}); a project pack is @<project>/ygl-v-<name>`;
  let target: string | undefined;
  if (flags.target !== undefined) {
    target = flag(flags.target);
    if (!target || !TARGET_RE.test(target)) return `--target must be <kind>:<ref> (kind lowercase, e.g. git:owner/repo), got: ${String(flags.target)}`;
    if (target.startsWith("git:") && !gitRepoName(target)) return `--target ${target} names no repository: use git:<owner>/<repo> or git:<repo>`;
    const repo = gitRepoName(target);
    if (scope && repo && scope !== repo) return `--pack scope @${scope} does not match the target repository ${repo}: a project pack verifies only its own project (use @${repo}/…)`;
  }
  if (flags.rev === true) return "--rev needs a value";
  const rev = flags.rev !== undefined ? flag(flags.rev) : undefined;
  let params: Record<string, string> | undefined;
  if (flags.param !== undefined) {
    const seen = new Map<string, string>();
    for (const raw of list(flags.param)) {
      const eq = raw.indexOf("=");
      if (eq <= 0) return `--param must be k=v, got: ${raw}`;
      const k = raw.slice(0, eq), v = raw.slice(eq + 1);
      if (!PARAM_KEY_RE.test(k)) return `--param key must match [a-z][a-z0-9_.-]*, got: ${k}`;
      if (seen.has(k) && seen.get(k) !== v) return `--param ${k} given twice with different values`;
      seen.set(k, v);
    }
    params = Object.fromEntries(seen);
  }
  if (flags.owner !== undefined && !flag(flags.owner)) return "--owner needs a value";
  const owner = flags.owner !== undefined ? flag(flags.owner) : undefined;
  if (flags.schedule === true) return "--schedule needs a value";
  const schedule = flags.schedule !== undefined ? flag(flags.schedule) : undefined;
  if (schedule !== undefined && (!schedule || !SCHEDULE_RE.test(schedule))) return `--schedule must be manual | on-push | every:<N>m, got: ${String(flags.schedule)}`;
  const state: "draft" | "active" = flags.draft === true || flags.draft === "true" ? "draft" : "active";
  const rBoolErr = boolFlagErr(flags, "retire");
  if (rBoolErr) return rBoolErr;
  const retire = flags.retire === true;
  if (retire && !flag(flags.reason)) return "--retire requires --reason <why>";
  if (!retire && flags.reason !== undefined) return "--reason only applies with --retire";
  return {
    legacy_id: legacyId,
    pack,
    version,
    ...(target !== undefined ? { target } : {}),
    ...(rev !== undefined ? { rev } : {}),
    ...(params !== undefined ? { params } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
    state,
    retire,
    ...(retire ? { retire_reason: flag(flags.reason) } : {}),
  };
}

// ---------------------------------------------------------------- #207 S1: legacy-repo bridge

const VERDICTS = ["PASS", "FAIL", "NEEDS-MATERIAL", "ERROR"];

const GITHUB_RE = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
const isAbs = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);

/** Legacy verifier repos name their target as a local path, owner/repo or a GitHub URL; the bridge maps them
 *  onto the `<kind>:<ref>` target form. A GitHub URL wins — target.repo_url first, then the origin of a local
 *  checkout (`originOf`) — so copies of one verifier on different machines (different checkout paths, same
 *  upstream) land on the same instance. A path only stays a path when no upstream is known. */
export function legacyTarget(target: { repo?: unknown; repo_url?: unknown }, base = "", originOf: (dir: string) => string = () => ""): string {
  const url = typeof target.repo_url === "string" ? target.repo_url.trim() : "";
  let repo = typeof target.repo === "string" ? target.repo.trim() : "";
  if (/^\.\.?([\\/]|$)/.test(repo) && isAbs(base)) repo = resolve(base, repo);
  for (const v of [url, repo]) {
    const m = GITHUB_RE.exec(v);
    if (m) return `git:${m[1]}`;
  }
  if (/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) return `git:${repo}`;
  if (isAbs(repo)) {
    const m = GITHUB_RE.exec(originOf(repo));
    return m ? `git:${m[1]}` : `path:${repo.replace(/\\/g, "/")}`;
  }
  return `ref:${repo}`;
}

/** origin URL of a local git checkout, read from .git/config (no git spawn); "" when there is none. */
export function checkoutOrigin(dir: string): string {
  try {
    const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(readFileSync(join(dir, ".git", "config"), "utf8"));
    return m ? m[1] : "";
  } catch { return ""; }
}

export interface LegacyLatest {
  verifier: string;
  binding: InstanceBinding;
  run: { id: string; verdict: string; judged_at: string; target_sha: string };
  archive: string;
  result_file: string;
  repo: string;
}

/** Validate one `ygl-verifier-latest/1` document and normalize it. Returns every problem by name, or the
 *  fields the registry keeps. Relative paths resolve against the document's own `repo` (the verifier repo),
 *  else against `dir` (where the latest.json sits). */
export function parseLatest(doc: any, dir = "", originOf: (dir: string) => string = () => ""): string[] | LegacyLatest {
  const problems: string[] = [];
  const str = (v: unknown) => typeof v === "string" && v.trim() !== "";
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["document is not a JSON object"];
  if (doc.contract !== "ygl-verifier-latest/1") problems.push(`contract must be "ygl-verifier-latest/1" (got ${JSON.stringify(doc.contract ?? null)})`);
  if (!str(doc.verifier)) problems.push("verifier missing");
  const t = doc.target;
  if (!t || typeof t !== "object") problems.push("target missing");
  else {
    if (!str(t.repo) && !str(t.repo_url)) problems.push("target.repo missing");
    if (!str(t.rev)) problems.push("target.rev missing");
    if (!str(t.sha)) problems.push("target.sha missing");
  }
  if (!VERDICTS.includes(doc.overall)) problems.push(`overall must be one of ${VERDICTS.join("|")} (got ${JSON.stringify(doc.overall ?? null)})`);
  if (!(typeof doc.root_run_id === "string" && /^run_[0-9a-f]{8,}$/.test(doc.root_run_id))) problems.push("root_run_id missing or not run_<hex>");
  // Strict ISO with an explicit zone (shared with --as-of): Date.parse would take "0" or "11/04/2026" in the local
  // zone and roll 2026-02-30 into March, writing a time nobody judged at (#212 review).
  let judgedAt = "";
  try { judgedAt = strictIsoTimestamp(doc.judged_at, "judged_at"); } catch (e: any) { problems.push(e.message); }
  if (problems.length) return problems;
  const repo = str(doc.repo) ? doc.repo.trim() : "";
  const base = isAbs(repo) ? repo : dir;
  const at = (v: unknown) => (str(v) ? (isAbs(v as string) || !base ? (v as string) : resolve(base, v as string)) : "");
  return {
    verifier: doc.verifier.trim(),
    binding: { target: legacyTarget(t, base, originOf), rev: t.rev.trim(), params: {} },
    run: { id: doc.root_run_id, verdict: doc.overall, judged_at: judgedAt, target_sha: t.sha.trim() },
    archive: at(doc.archive),
    result_file: at(doc.result_file),
    repo,
  };
}

const fileSha = (p: string): string => (p && existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "");

/** Which instance flags each subcommand reads; any other instance flag is a usage error, not silently ignored. */
const SUB_FLAGS: Record<string, string[]> = {
  create: ["pack", "target", "rev", "param", "owner", "schedule", "draft", "quota", ...CREATE_PACK_FLAGS],
  list: ["owner", "state", "pack", "scope", "kind"],
  show: [],
  retire: ["reason"],
  state: STATE_FLAGS,
  rebind: REBIND_FLAGS,
  "cutover-check": CUTOVER_FLAGS,
  fleet: FLEET_FLAGS,
  "import-latest": ["owner"],
  patrol: PATROL_FLAGS,
  retention: RETENTION_FLAGS,
  runs: RUNS_FLAGS,
};

const posIntFlag = (flags: Record<string, any>, name: string): string | null => {
  const v = flags[name];
  if (v === undefined) return null;
  if (typeof v !== "string" || !/^[1-9]\d{0,5}$/.test(v.trim())) return `--${name} must be a positive integer`;
  return null;
};

const boolFlagErr = (flags: Record<string, any>, name: string): string | null =>
  flags[name] !== undefined && flags[name] !== true ? `--${name} takes no value` : null;

const multiStrFlag = (v: unknown): string[] =>
  (v === undefined ? [] : Array.isArray(v) ? v : [v]).map((x) => (typeof x === "string" ? x.trim() : ""));

/** I/O-free usage check (#175 ordering): bin runs it before the workspace DB gate and open. */
export function instancePreflight(rest: string[], flags: Record<string, any>): string | null {
  const sub = rest[0];
  const allowed = Object.hasOwn(SUB_FLAGS, sub) ? SUB_FLAGS[sub] : null;
  const stray = allowed ? Object.keys(flags).filter((k) => INSTANCE_FLAGS.includes(k) && !allowed.includes(k)) : [];
  if (stray.length) return `${stray.map((k) => `--${k}`).join(" ")} ${stray.length > 1 ? "do" : "does"} not apply to verify instance ${sub} — ${USAGE_INSTANCE}`;
  if (sub === "create") {
    const qErr = posIntFlag(flags, "quota");
    if (qErr) return qErr;
    for (const b of ["require-registered-pack", "allow-unregistered", "allow-unsigned"]) {
      const bErr = boolFlagErr(flags, b);
      if (bErr) return bErr;
    }
    const requirePack = flags["require-registered-pack"] === true;
    if (requirePack && flags["allow-unregistered"] === true) return "--allow-unregistered and --require-registered-pack contradict each other — pass one";
    if (!requirePack) {
      for (const k of ["keys", "allow-unsigned", "expect-manifest", "expect-engine", "expect-spec"]) {
        if (flags[k] !== undefined) return `--${k} only applies with --require-registered-pack`;
      }
    } else {
      const allowUnsigned = flags["allow-unsigned"] === true;
      for (const k of ["keys", "expect-manifest", "expect-engine"]) {
        if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
      }
      if (!allowUnsigned && !flags.keys) {
        return "--require-registered-pack requires --keys <signing-keys.json> to verify live key trust (or pass --allow-unsigned for unsigned local packs)";
      }
      if (flags["expect-manifest"] !== undefined && !/^[0-9a-f]{64}$/i.test(String(flags["expect-manifest"]).trim())) {
        return "--expect-manifest must be 64 hex chars (sha256)";
      }
      if (flags["expect-engine"] !== undefined && !SEMVER_RE.test(String(flags["expect-engine"]).trim())) {
        return "--expect-engine must be MAJOR.MINOR.PATCH";
      }
      if (flags["expect-spec"] !== undefined) {
        const parsedSpecs = parseExpectSpecFlags(flags["expect-spec"]);
        if (typeof parsedSpecs === "string") return parsedSpecs;
      }
    }
    const p = parseCreate(flags);
    return typeof p === "string" ? p : null;
  }
  if (sub === "list") {
    for (const k of ["owner", "state", "pack", "scope", "kind"]) {
      const v = flags[k];
      if (v === undefined) continue;
      if (typeof v !== "string" || !v.trim()) return `--${k} needs a value`;
      if (k === "state" && !STATES.includes(v)) return `--state must be one of ${STATES.join("|")}, got: ${v}`;
      // #205 S5: kind is a closed set (registry rows are 'pack', the S1 bridge rows are 'legacy-repo');
      // reject anything else instead of silently matching nothing.
      if (k === "kind" && !INSTANCE_KINDS.includes(v)) return `--kind must be one of ${INSTANCE_KINDS.join("|")}, got: ${v}`;
    }
    return null;
  }
  if (sub === "runs") {
    const id = rest[1];
    if (flags.all !== undefined && flags.all !== true) return "--all takes no value";
    if (!id && flags.all !== true) return "verify instance runs needs <id> or --all";
    if (id && flags.all === true) return "verify instance runs takes either <id> or --all, not both";
    if (id && id.startsWith("--")) return "verify instance runs needs <id> as the positional argument";
    for (const k of ["since", "until"]) {
      const v = flags[k];
      if (v === undefined) continue;
      if (typeof v !== "string" || !v.trim()) return `--${k} needs a value (ISO 8601)`;
      const t = Date.parse(v.trim());
      if (Number.isNaN(t)) return `--${k} must parse as a date (ISO 8601), got: ${v}`;
    }
    if (flags.since !== undefined && flags.until !== undefined && Date.parse(String(flags.since).trim()) > Date.parse(String(flags.until).trim())) return "--since is after --until";
    for (const k of ["spec", "verdict"]) {
      const v = flags[k];
      if (v === undefined) continue;
      if (typeof v !== "string" || !v.trim()) return `--${k} needs a value`;
    }
    if (flags.verdict !== undefined && !RUNS_VERDICTS.includes(String(flags.verdict).trim())) return `--verdict must be one of ${RUNS_VERDICTS.join("|")}, got: ${flags.verdict}`;
    const lErr = posIntFlag(flags, "limit");
    if (lErr) return lErr;
    if (id && !id.startsWith("vi_")) return `instance id must start with vi_, got: ${id}`;
    return null;
  }
  if (sub === "show") return rest[1] ? null : USAGE_INSTANCE;
  if (sub === "retire") return rest[1] && flag(flags.reason) ? null : `verify instance retire needs <id> and --reason — ${USAGE_INSTANCE}`;
  if (sub === "state") {
    if (!rest[1] || !flag(flags.to) || !flag(flags.reason)) return `verify instance state needs <id>, --to <state>, and --reason — ${USAGE_INSTANCE}`;
    if (!STATES.includes(String(flags.to).trim())) return `--to must be one of ${STATES.join("|")}, got: ${String(flags.to)}`;
    if (flags.owner !== undefined && (typeof flags.owner !== "string" || !flags.owner.trim())) return "--owner needs a value";
    return posIntFlag(flags, "quota");
  }
  if (sub === "rebind") {
    const qErr = posIntFlag(flags, "quota");
    if (qErr) return qErr;
    const uErr = boolFlagErr(flags, "allow-unsigned");
    if (uErr) return uErr;
    const allowUnsigned = flags["allow-unsigned"] === true;
    for (const k of ["keys", "expect-manifest", "expect-engine"]) {
      if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
    }
    if (!allowUnsigned && !flags.keys) {
      return "verify instance rebind requires --keys <signing-keys.json> to verify registered pack trust (or pass --allow-unsigned for unsigned local packs)";
    }
    if (flags["expect-manifest"] !== undefined && !/^[0-9a-f]{64}$/i.test(String(flags["expect-manifest"]).trim())) {
      return "--expect-manifest must be 64 hex chars (sha256)";
    }
    if (flags["expect-engine"] !== undefined && !SEMVER_RE.test(String(flags["expect-engine"]).trim())) {
      return "--expect-engine must be MAJOR.MINOR.PATCH";
    }
    if (flags["expect-spec"] !== undefined) {
      const parsedSpecs = parseExpectSpecFlags(flags["expect-spec"]);
      if (typeof parsedSpecs === "string") return parsedSpecs;
    }
    const p = parseRebind(rest, flags);
    return typeof p === "string" ? p : null;
  }
  if (sub === "cutover-check") {
    if (rest.length > 1) return `verify instance cutover-check takes no positional arguments — ${USAGE_INSTANCE}`;
    const sErr = boolFlagErr(flags, "strict");
    if (sErr) return sErr;
    for (const k of ["owner", "scope"]) {
      if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
    }
    return null;
  }
  if (sub === "fleet") {
    if (rest.length > 1) return `verify instance fleet takes no positional arguments — ${USAGE_INSTANCE}`;
    const sErr = boolFlagErr(flags, "strict");
    if (sErr) return sErr;
    for (const k of ["owner", "scope", "kind"]) {
      if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
    }
    if (flags.kind !== undefined && !INSTANCE_KINDS.includes(flags.kind.trim())) {
      return `--kind must be ${INSTANCE_KINDS.join("|")}`;
    }
    return null;
  }
  if (sub === "import-latest") return rest[1] && flag(flags.owner) ? null : `verify instance import-latest needs <latest.json> and --owner — ${USAGE_INSTANCE}`;
  if (sub === "patrol") {
    const aErr = boolFlagErr(flags, "apply");
    if (aErr) return aErr;
    if (flags.now !== undefined) {
      if (typeof flags.now !== "string" || !flags.now.trim()) return "--now needs an ISO-8601 timestamp with timezone";
      try { strictIsoTimestamp(flags.now, "--now"); } catch (e: any) { return e.message; }
    }
    for (const k of ["draft-ttl-days", "sla-multiplier", "stale-days", "orphan-grace-days", "quota"]) {
      const err = posIntFlag(flags, k);
      if (err) return err;
    }
    for (const k of ["scope", "owner"]) {
      if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
    }
    if (flags["active-owner"] !== undefined) {
      const vals = multiStrFlag(flags["active-owner"]);
      if (vals.some((v) => !v)) return "--active-owner needs a non-empty owner name";
    }
    return null;
  }
  if (sub === "retention") {
    for (const b of ["persist", "apply"]) {
      const bErr = boolFlagErr(flags, b);
      if (bErr) return bErr;
    }
    if (flags.persist === true && flags.apply === true) return "--persist and --apply are mutually exclusive";
    if (flags.apply === true) {
      const sha = typeof flags["plan-sha"] === "string" ? flags["plan-sha"].trim().toLowerCase() : "";
      if (!/^[0-9a-f]{64}$/.test(sha)) return "--apply requires --plan-sha <64 lowercase hex> matching the reviewed keep-set plan";
    } else if (flags["plan-sha"] !== undefined) {
      return "--plan-sha only applies with --apply";
    }
    const err = posIntFlag(flags, "keep-last");
    if (err) return err;
    for (const k of ["instance", "scope"]) {
      if (flags[k] !== undefined && (typeof flags[k] !== "string" || !flags[k].trim())) return `--${k} needs a value`;
    }
    if (flags["release-run"] !== undefined) {
      const vals = multiStrFlag(flags["release-run"]);
      if (vals.some((v) => !v)) return "--release-run needs a non-empty run id";
    }
    return null;
  }
  return USAGE_INSTANCE;
}

/** Row as the CLI shows it: binding parsed back to an object, last-run fields from verifier_runs. */
function present(row: any): Record<string, any> {
  let binding: any = row.binding;
  try { binding = JSON.parse(row.binding); } catch { /* keep the stored text */ }
  return {
    id: row.id, identity_sha256: row.identity_sha256, kind: row.kind, scope: scopeOf(row.kind, row.pack, binding?.target ?? ""),
    pack: row.pack, pack_version: row.pack_version,
    binding, owner: row.owner, schedule: row.schedule, state: row.state, note: row.note, created: row.created, updated: row.updated,
    incarnation: row.incarnation ?? "", binding_rev: Number(row.binding_rev ?? 1),
    last_run_id: row.last_run_id ?? null, last_verdict: row.last_verdict ?? null, last_judged_at: row.last_judged_at ?? null,
  };
}

const LAST_RUN = (col: string) =>
  `(SELECT r.${col} FROM verifier_runs r WHERE r.instance_id=i.id ORDER BY r.judged_at DESC, r.id DESC LIMIT 1)`;
const SELECT_INSTANCE = `SELECT i.*, ${LAST_RUN("id")} AS last_run_id, ${LAST_RUN("verdict")} AS last_verdict, ${LAST_RUN("judged_at")} AS last_judged_at FROM verifier_instances i`;

async function queryRows(env: Env, sql: string, params: any[]): Promise<any[]> {
  if (env.pgUrl) {
    let i = 0;
    return (await pgOrm(env)).query(sql.replace(/\?/g, () => `$${++i}`), params) as Promise<any[]>;
  }
  return env.store.db.all(sql, params);
}

const queryInstanceRow = async (env: Env, id: string): Promise<any> => (await queryRows(env, `${SELECT_INSTANCE} WHERE i.id=?`, [id]))[0] ?? null;

const queryLeaseRow = async (env: Env, id: string): Promise<Record<string, any> | null> =>
  (await queryRows(env, `SELECT instance_id,CAST(generation AS TEXT) AS generation,holder,attempt_id,expires_at,claimed_at,claim_op_id,terminal_run_id,updated FROM verifier_leases WHERE instance_id=?`, [id]))[0] ?? null;

export function runInstance(env: Env, rest: string[], args: any): number | Promise<number> {
  const { ctx } = env;
  const sub = rest[0];
  const fail = (e: any): number => {
    if (e instanceof VerifierLifecycleError) {
      if (ctx.json) emitJson(ctx, { error: e.message, reason: e.reason, ...(e.details ?? {}) });
      else bad(ctx, e.message);
      return e.rc;
    }
    if (e instanceof VerifierPackError) {
      if (ctx.json) emitJson(ctx, { error: e.message, reason: e.reason });
      else bad(ctx, e.message);
      return e.rc;
    }
    bad(ctx, e?.message || String(e));
    return 1;
  };
  const usage = instancePreflight(rest, args.flags ?? {});
  if (usage) { bad(ctx, usage); return 2; }

  if (sub === "create") {
    const f = args.flags ?? {};
    const p = parseCreate(f) as Exclude<ReturnType<typeof parseCreate>, string>;
    const ids = instanceIdentity(p.pack, p.version, p.binding);
    const quota = f.quota !== undefined ? Number(f.quota) : undefined;
    const input = {
      ...ids, kind: "pack", pack: p.pack, pack_version: p.version, binding: jcsCanonical(p.binding),
      owner: p.owner, schedule: p.schedule, state: p.state,
    };
    if (f["require-registered-pack"] === true) {
      let keyTable: SigningKeyTable | null = null;
      if (f.keys) {
        try { keyTable = loadSigningKeyTable(String(f.keys).trim()); }
        catch (e: any) { bad(ctx, `signing key table error: ${e?.message || e}`); return 1; }
      }
      const expectedSpecs = parseExpectSpecFlags(f["expect-spec"]) as Record<string, string>;
      return workspaceOrm(env)
        .then((ds) => verifierInstanceCreateBound(ds, input, {
          require_signed: f["allow-unsigned"] !== true,
          key_table: keyTable,
          expected_manifest_sha256: f["expect-manifest"] !== undefined ? String(f["expect-manifest"]).trim().toLowerCase() : undefined,
          expected_engine: f["expect-engine"] !== undefined ? String(f["expect-engine"]).trim() : undefined,
          expected_spec_digests: Object.keys(expectedSpecs).length ? expectedSpecs : undefined,
          owner_active_quota: quota,
        }))
        .then(async (r): Promise<number> => {
          const base = present((await queryInstanceRow(env, r.row.id)) ?? r.row);
          const row: Record<string, any> = { ...base, pack_id: r.pack.id, pack_manifest_sha256: r.pack.manifest_sha256 };
          if (ctx.json) emitJson(ctx, r.dup ? { ...row, duplicate: true, updated: r.updated } : row, 2);
          else if (r.dup) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${row.id} already registered (${row.pack}@${row.pack_version})${r.updated.length ? ` — updated: ${r.updated.join(", ")}` : ""}`, ctx.color));
          else out(ctx, `  ✓ verifier instance registered: ${row.id}  ${row.pack}@${row.pack_version} → ${p.binding.target}  [${row.state} · pack=${r.pack.id}]`);
          return 0;
        })
        .catch(fail);
    }
    // #440 (#205 S4): by default the pack must be registered and not retired; a signature is not required here
    // (--require-registered-pack asks for that). --allow-unregistered lets only an unregistered pack through.
    const allowUnregistered = f["allow-unregistered"] === true;
    return workspaceOrm(env)
      .then(async (ds) => {
        try {
          const r = await verifierInstanceCreateBound(ds, input, { require_signed: false, owner_active_quota: quota });
          return { ...r, pack: r.pack as typeof r.pack | null };
        } catch (e) {
          if (!(e instanceof VerifierPackError) || e.reason !== "not_registered") throw e;
          if (!allowUnregistered) {
            throw new VerifierPackError(e.rc, e.reason, `${e.message} — register it first (verify pack register <dir>), or pass --allow-unregistered to bind it anyway`);
          }
          return { ...(await verifierInstanceCreateWithQuota(ds, input, { owner_active_quota: quota })), pack: null };
        }
      })
      .then(async (r): Promise<number> => {
        const base = present((await queryInstanceRow(env, r.row.id)) ?? r.row);
        const row: Record<string, any> = r.pack
          ? { ...base, pack_id: r.pack.id, pack_manifest_sha256: r.pack.manifest_sha256 }
          : { ...base, unregistered_allowed: true };
        if (ctx.json) emitJson(ctx, r.dup ? { ...row, duplicate: true, updated: r.updated } : row, 2);
        else {
          if (r.dup) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${row.id} already registered (${row.pack}@${row.pack_version})${r.updated.length ? ` — updated: ${r.updated.join(", ")}` : ""}`, ctx.color));
          else out(ctx, `  ✓ verifier instance registered: ${row.id}  ${row.pack}@${row.pack_version} → ${p.binding.target}  [${row.state}${r.pack ? ` · pack=${r.pack.id}` : ""}]`);
          if (!r.pack) out(ctx, paint(C.yellow, `  ⚠ pack ${row.pack}@${row.pack_version} is not registered — allowed by --allow-unregistered`, ctx.color));
        }
        return 0;
      })
      .catch(fail);
  }

  if (sub === "list") {
    const scope = args.flags?.scope === undefined ? null : String(args.flags.scope).trim();
    const where: string[] = [], params: string[] = [];
    for (const [k, col] of [["owner", "i.owner"], ["state", "i.state"], ["pack", "i.pack"], ["kind", "i.kind"]] as const) {
      if (args.flags?.[k] !== undefined) { where.push(`${col}=?`); params.push(String(args.flags[k]).trim()); }
    }
    return queryRows(env, `${SELECT_INSTANCE}${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY i.created, i.id`, params)
      .then((rawRows): number => {
        const rows = rawRows.map(present).filter((r: Record<string, any>) => scope === null || r.scope === scope);
        if (ctx.json) { emitJson(ctx, rows, 2); return 0; }
        head(ctx, `Verifier instances (${rows.length})`);
        table(ctx, rows.map((r: Record<string, any>) => ({ ...r, target: r.binding?.target ?? "", pack_ref: `${r.pack}@${r.pack_version}`, last: r.last_verdict ?? "—" })),
          ["id", "scope", "pack", "target", "owner", "state", "last"], ["id", "scope", "pack_ref", "target", "owner", "state", "last"]);
        return 0;
      })
      .catch(fail);
  }

  if (sub === "show") {
    const id = rest[1];
    return (async (): Promise<number> => {
      const row = await queryInstanceRow(env, id);
      if (!row) { bad(ctx, `verifier instance not found: ${id}`); return 1; }
      const runs = await queryRows(env, `SELECT id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,mode,CAST(lease_generation AS TEXT) AS lease_generation,attempt_id,op_id,spec_id,spec_version,spec_sha256,evidence_ref,publish_state,tuple_sha256 FROM verifier_runs WHERE instance_id=? ORDER BY judged_at DESC,id DESC LIMIT ${SHOW_RUNS}`, [id]);
      const lease = await queryLeaseRow(env, id);
      const shown = { ...present(row), lease, runs };
      if (ctx.json) { emitJson(ctx, shown, 2); return 0; }
      for (const [k, v] of Object.entries(present(row))) out(ctx, `  ${k.padEnd(16)} ${typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—")}`);
      out(ctx, `  ${"lease".padEnd(16)} ${lease ? `gen=${lease.generation} holder=${lease.holder ?? "—"} expires=${lease.expires_at ?? "—"}` : "—"}`);
      out(ctx, `  ${"runs".padEnd(16)} ${runs.length ? "" : "—"}`);
      for (const r of runs as Array<Record<string, any>>) out(ctx, `    ${r.judged_at}  ${String(r.verdict).padEnd(14)} ${r.id}  ${String(r.target_sha).slice(0, 12)}${r.archive_sha256 ? "" : "  (no archive)"}`);
      return 0;
    })().catch(fail);
  }

  if (sub === "import-latest") {
    if (env.pgUrl) {
      bad(ctx, "PG mode: verify instance import-latest is the S1 SQLite legacy-repo bridge and cannot bypass S2 PG lease fencing");
      return 2;
    }
    const file = rest[1];
    let doc: any;
    try { doc = JSON.parse(readFileSync(file, "utf8")); } catch (e: any) { bad(ctx, `cannot read ${file}: ${e?.code === "ENOENT" ? "no such file" : e?.message || e}`); return 1; }
    const p = parseLatest(doc, dirname(resolve(file)), checkoutOrigin);
    if (Array.isArray(p)) { bad(ctx, `${file} does not satisfy ygl-verifier-latest/1: ${p.join("; ")}`); return 1; }
    // #213 P3: a legacy-repo instance is project-level, so its target must resolve to a named GitHub project —
    // a git: target that names no repository (owner/., owner/.., post-merge review of 86e56f3) is refused too.
    if (!gitRepoName(p.binding.target)) { bad(ctx, `${file}: target ${p.binding.target} names no GitHub project, so it cannot be attributed to one — set target.repo_url, or an origin remote on the checkout (#213 P3)`); return 1; }
    const ids = instanceIdentity(p.verifier, "legacy", p.binding);
    const archiveSha = fileSha(p.archive);
    return sqliteOrm(env)
      .then((ds) => writes_verifierRunRecord(ds,
        { ...ids, kind: "legacy-repo", pack: p.verifier, pack_version: "legacy", binding: jcsCanonical(p.binding), owner: flag(args.flags.owner), schedule: "", state: "active" },
        { ...p.run, payload_sha256: fileSha(p.result_file), archive_sha256: archiveSha, executor: `legacy-repo:${p.repo || p.verifier}`, engine_version: "" }))
      .then((r): number => {
        const inst = present(env.store.db.get(`${SELECT_INSTANCE} WHERE i.id=?`, [r.instance.id]) ?? r.instance);
        const payload = { instance: inst, instance_created: r.instance_created, run: r.run, archive_ok: archiveSha !== "", ...(r.run_dup ? { duplicate: true } : {}) };
        if (ctx.json) emitJson(ctx, payload, 2);
        else if (r.run_dup) out(ctx, paint(C.yellow, `  ⚠ duplicate: run ${r.run.id} already recorded for ${inst.id}`, ctx.color));
        else out(ctx, `  ✓ ${r.instance_created ? "registered" : "updated"} ${inst.id} (${p.verifier}) ← ${r.run.id} ${r.run.verdict}${archiveSha ? "" : "  [archive not found: archive_ok=false]"}`);
        return 0;
      })
      .catch(fail);
  }

  if (sub === "retire") {
    const id = rest[1];
    const reason = flag(args.flags?.reason);
    return workspaceOrm(env)
      .then((ds) => writes_verifierInstanceRetire(ds, id, reason))
      .then(async (r): Promise<number> => {
        const row = present((await queryInstanceRow(env, id)) ?? r.row);
        if (ctx.json) emitJson(ctx, r.dup ? { ...row, duplicate: true } : row, 2);
        else out(ctx, r.dup ? paint(C.yellow, `  ⚠ duplicate: ${id} was already retired`, ctx.color) : `  ✓ verifier instance retired: ${id}  (${reason})`);
        return 0;
      })
      .catch((e: any): number => (/not found/.test(String(e?.message)) ? (bad(ctx, e.message), 1) : fail(e)));
  }

  if (sub === "state") {
    const f = args.flags ?? {};
    const id = rest[1];
    const to = String(f.to).trim() as LifecycleState;
    const reason = flag(f.reason);
    return workspaceOrm(env)
      .then((ds) => verifierInstanceTransition(ds, {
        id,
        to,
        reason,
        owner: f.owner !== undefined ? String(f.owner).trim() : undefined,
        owner_active_quota: f.quota !== undefined ? Number(f.quota) : undefined,
      }))
      .then(async (r): Promise<number> => {
        const row = present((await queryInstanceRow(env, id)) ?? r.row);
        const payload = { ...row, previous_state: r.previous_state, changed: r.changed, ...(r.duplicate ? { duplicate: true } : {}) };
        if (ctx.json) emitJson(ctx, payload, 2);
        else if (r.duplicate) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${id} is already ${r.state}`, ctx.color));
        else out(ctx, `  ✓ verifier instance transitioned: ${id}  ${r.previous_state}→${r.state}  (${reason})`);
        return 0;
      })
      .catch(fail);
  }

  if (sub === "rebind") {
    const f = args.flags ?? {};
    const p = parseRebind(rest, f) as Exclude<ReturnType<typeof parseRebind>, string>;
    let keyTable: SigningKeyTable | null = null;
    if (f.keys) {
      try { keyTable = loadSigningKeyTable(String(f.keys).trim()); }
      catch (e: any) { bad(ctx, `signing key table error: ${e?.message || e}`); return 1; }
    }
    const expectedSpecs = parseExpectSpecFlags(f["expect-spec"]) as Record<string, string>;
    const quota = f.quota !== undefined ? Number(f.quota) : undefined;
    return workspaceOrm(env)
      .then((ds) => verifierInstanceRebind(ds, {
        legacy_id: p.legacy_id,
        pack: p.pack,
        pack_version: p.version,
        target: p.target,
        rev: p.rev,
        params: p.params,
        owner: p.owner,
        schedule: p.schedule,
        state: p.state,
        retire: p.retire,
        retire_reason: p.retire_reason,
        buildIdentity: ({ pack, version, binding }) => ({
          ...instanceIdentity(pack, version, binding),
          binding: jcsCanonical(binding),
        }),
      }, {
        require_signed: f["allow-unsigned"] !== true,
        key_table: keyTable,
        expected_manifest_sha256: f["expect-manifest"] !== undefined ? String(f["expect-manifest"]).trim().toLowerCase() : undefined,
        expected_engine: f["expect-engine"] !== undefined ? String(f["expect-engine"]).trim() : undefined,
        expected_spec_digests: Object.keys(expectedSpecs).length ? expectedSpecs : undefined,
        owner_active_quota: quota,
      }))
      .then(async (r): Promise<number> => {
        const inst = present((await queryInstanceRow(env, r.instance.id)) ?? r.instance);
        const leg = present((await queryInstanceRow(env, r.legacy.id)) ?? r.legacy);
        const payload: Record<string, any> = {
          legacy: leg,
          instance: inst,
          pack_id: r.pack.id,
          pack_manifest_sha256: r.pack.manifest_sha256,
          retired: r.retired,
          ...(r.dup ? { duplicate: true, updated: r.updated } : {}),
        };
        if (ctx.json) emitJson(ctx, payload, 2);
        else out(ctx, `  ✓ rebound ${leg.id} → ${inst.id}  ${inst.pack}@${inst.pack_version} → ${inst.binding?.target ?? ""}  [${inst.state} · pack=${r.pack.id}${r.retired ? " · legacy retired" : " · legacy kept active"}]`);
        return 0;
      })
      .catch(fail);
  }

  if (sub === "cutover-check") {
    const f = args.flags ?? {};
    const strict = f.strict === true;
    return (async (): Promise<number> => {
      const rawInsts = await queryRows(env, `${SELECT_INSTANCE} ORDER BY i.created, i.id`, []);
      const instances: CutoverInstanceRow[] = rawInsts.map((r) => {
        const p = present(r);
        return {
          id: p.id,
          kind: p.kind,
          scope: p.scope,
          pack: p.pack,
          pack_version: p.pack_version,
          target: typeof p.binding?.target === "string" ? p.binding.target : "",
          owner: p.owner,
          state: p.state,
          created: p.created,
        };
      });
      const runs = (await queryRows(env, `SELECT id,instance_id,verdict,judged_at,target_sha,created,publish_state FROM verifier_runs`, [])) as CutoverRunRow[];
      const report = evaluateCutoverReadiness(instances, runs, {
        owner: flag(f.owner) || undefined,
        scope: flag(f.scope) || undefined,
      });
      if (ctx.json) {
        emitJson(ctx, report, 2);
        return strict && !report.ready ? 1 : 0;
      }
      head(ctx, `Verifier S5 cutover-check (${report.ready ? "READY" : "NOT READY"} · open_legacy=${report.open_legacy_count} · active_legacy=${report.active_legacy_count} · active_packs=${report.active_pack_count})`);
      if (report.items.length) {
        table(
          ctx,
          report.items.map((x) => ({
            legacy_id: x.legacy_id,
            scope: x.scope,
            owner: x.owner,
            parity: x.parity,
            pack: x.matched_pack_ref ?? "—",
            verdicts: `${x.legacy_run?.verdict ?? "—"} / ${x.pack_run?.verdict ?? "—"}`,
          })),
          ["legacy_id", "scope", "owner", "parity", "pack", "verdicts"],
          ["legacy_id", "scope", "owner", "parity", "pack", "verdicts"],
        );
      } else {
        out(ctx, "  ✓ 0 open legacy-repo instances — S5 cutover gate satisfied");
      }
      return strict && !report.ready ? 1 : 0;
    })().catch(fail);
  }

  if (sub === "fleet") {
    const f = args.flags ?? {};
    const strict = f.strict === true;
    return (async (): Promise<number> => {
      const rawInsts = await queryRows(env, `${SELECT_INSTANCE} ORDER BY i.created, i.id`, []);
      const instances: CutoverInstanceRow[] = rawInsts.map((r) => {
        const p = present(r);
        return {
          id: p.id,
          kind: p.kind,
          scope: p.scope,
          pack: p.pack,
          pack_version: p.pack_version,
          target: typeof p.binding?.target === "string" ? p.binding.target : "",
          owner: p.owner,
          state: p.state,
          created: p.created,
        };
      });
      const runs = (await queryRows(env, `SELECT id,instance_id,verdict,judged_at,target_sha,created,publish_state FROM verifier_runs`, [])) as CutoverRunRow[];
      const report = evaluateVerifierFleet(instances, runs, {
        owner: flag(f.owner) || undefined,
        scope: flag(f.scope) || undefined,
        kind: flag(f.kind) || undefined,
      });
      if (ctx.json) {
        emitJson(ctx, report, 2);
        return strict && report.verdict !== "PASS" ? 1 : 0;
      }
      head(
        ctx,
        `Verifier fleet (${report.verdict} · evaluated=${report.counts.evaluated} · pass=${report.counts.pass} fail=${report.counts.fail} missing=${report.counts.missing_run} stale=${report.counts.stale} orphaned=${report.counts.orphaned} · packs=${report.pack_active_count} legacy=${report.legacy_active_count} · registry_only=${report.registry_only})`
      );
      if (report.items.length) {
        table(
          ctx,
          report.items.map((x) => ({
            id: x.id,
            scope: x.scope,
            kind: x.kind,
            pack: `${x.pack}@${x.pack_version}`,
            status: x.fleet_status,
            verdict: x.latest_run?.verdict ?? "—",
          })),
          ["id", "scope", "kind", "pack", "status", "verdict"],
          ["id", "scope", "kind", "pack", "status", "verdict"],
        );
      } else {
        out(ctx, "  (no evaluated fleet instances)");
      }
      return strict && report.verdict !== "PASS" ? 1 : 0;
    })().catch(fail);
  }

  if (sub === "patrol") {
    const f = args.flags ?? {};
    return (async (): Promise<number> => {
      const rawInsts = await queryRows(env, `${SELECT_INSTANCE} ORDER BY i.created, i.id`, []);
      const instances: LifecycleInstanceRow[] = rawInsts.map((r) => {
        const p = present(r);
        return {
          id: p.id, kind: p.kind, scope: p.scope, pack: p.pack, pack_version: p.pack_version,
          owner: p.owner, schedule: p.schedule, state: p.state, created: p.created, updated: p.updated,
          last_run_id: p.last_run_id, last_verdict: p.last_verdict, last_judged_at: p.last_judged_at,
        };
      });
      const leases = (await queryRows(env, `SELECT instance_id,holder,expires_at,terminal_run_id FROM verifier_leases`, [])) as LifecycleLeaseRow[];
      const quota = f.quota !== undefined ? Number(f.quota) : undefined;
      const packs = (await queryRows(env, `SELECT name,version,state FROM verifier_packs`, [])) as Array<{ name: string; version: string; state: string }>;
      const plan = planVerifierLifecyclePatrol(instances, leases, {
        packs,
        now: f.now !== undefined ? strictIsoTimestamp(f.now, "--now") : undefined,
        draft_ttl_days: f["draft-ttl-days"] !== undefined ? Number(f["draft-ttl-days"]) : undefined,
        sla_multiplier: f["sla-multiplier"] !== undefined ? Number(f["sla-multiplier"]) : undefined,
        default_stale_days: f["stale-days"] !== undefined ? Number(f["stale-days"]) : undefined,
        orphan_grace_days: f["orphan-grace-days"] !== undefined ? Number(f["orphan-grace-days"]) : undefined,
        owner_active_quota: quota,
        active_owners: f["active-owner"] !== undefined ? multiStrFlag(f["active-owner"]) : undefined,
        scope: flag(f.scope) || undefined,
        owner: flag(f.owner) || undefined,
      });
      // #440: report only — never a transition, so --apply cannot act on these.
      const unregistered = plan.unregistered_active ?? [];
      const printUnregistered = (): void => {
        if (!unregistered.length) return;
        out(ctx, paint(C.yellow, `  ⚠ ${unregistered.length} active instance(s) on a pack that is not registered or is retired:`, ctx.color));
        for (const u of unregistered) out(ctx, paint(C.yellow, `    ${u.instance_id}  ${u.pack}@${u.pack_version}  owner=${u.owner || "—"}  ${u.pack_status}`, ctx.color));
      };
      if (f.apply === true) {
        const ds = await workspaceOrm(env);
        const applied = await applyVerifierLifecyclePatrol(ds, plan, { owner_active_quota: quota });
        if (ctx.json) { emitJson(ctx, { ...applied, unregistered_active: unregistered }, 2); return 0; }
        head(ctx, `Verifier lifecycle patrol applied (${applied.applied.length} transitioned · ${applied.skipped.length} skipped)`);
        for (const a of applied.applied) out(ctx, `  ✓ ${a.instance_id}  ${a.from}→${a.to}  (${a.reason})`);
        for (const s of applied.skipped) out(ctx, paint(C.yellow, `  ⚠ skipped ${s.instance_id} (${s.from}→${s.recommended}): ${s.skip_reason}`, ctx.color));
        printUnregistered();
        return 0;
      }
      if (ctx.json) { emitJson(ctx, plan, 2); return 0; }
      head(ctx, `Verifier lifecycle patrol (read-only · ${plan.summary.instances_total} instances · ${plan.summary.findings_total} findings · ${plan.summary.quota_exceeded_owners} quota exceeded)`);
      if (plan.findings.length) {
        table(ctx, plan.findings.map((x) => ({ ...x, transition: `${x.current_state}→${x.recommended_state}` })),
          ["instance_id", "scope", "owner", "transition", "reason"],
          ["instance_id", "scope", "owner", "transition", "reason"]);
      } else out(ctx, "  ✓ no lifecycle transitions recommended");
      const exceeded = plan.owner_quotas.filter((q) => q.exceeded);
      if (exceeded.length) {
        for (const q of exceeded) out(ctx, paint(C.yellow, `  ⚠ owner quota exceeded: ${q.owner} (${q.active_count}/${q.limit}; retire oldest: ${q.oldest_excess_ids.join(", ")})`, ctx.color));
      }
      printUnregistered();
      return 0;
    })().catch(fail);
  }

  if (sub === "retention") {
    const f = args.flags ?? {};
    return (async (): Promise<number> => {
      const rawInsts = await queryRows(env, `${SELECT_INSTANCE} ORDER BY i.created, i.id`, []);
      const instances: LifecycleInstanceRow[] = rawInsts.map((r) => {
        const p = present(r);
        return {
          id: p.id, kind: p.kind, scope: p.scope, pack: p.pack, pack_version: p.pack_version,
          owner: p.owner, schedule: p.schedule, state: p.state, created: p.created, updated: p.updated,
          last_run_id: p.last_run_id, last_verdict: p.last_verdict, last_judged_at: p.last_judged_at,
        };
      });
      const runs = (await queryRows(env, `SELECT id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,created,mode,publish_state,evidence_ref FROM verifier_runs`, [])) as LifecycleRunRow[];
      const leases = (await queryRows(env, `SELECT instance_id,holder,expires_at,terminal_run_id FROM verifier_leases`, [])) as LifecycleLeaseRow[];
      const plan = planVerifierRetention(instances, runs, leases, {
        keep_last: f["keep-last"] !== undefined ? Number(f["keep-last"]) : undefined,
        release_run_ids: f["release-run"] !== undefined ? multiStrFlag(f["release-run"]) : undefined,
        instance_id: flag(f.instance) || undefined,
        scope: flag(f.scope) || undefined,
      });
      const verifyRoot = join(env.home, "verify");
      if (f.persist === true) {
        const persisted = persistRetentionPlan(verifyRoot, plan);
        const payload = { ...plan, persisted_path: persisted.plan_path, persisted_bytes: persisted.bytes };
        if (ctx.json) { emitJson(ctx, payload, 2); return 0; }
        head(ctx, `Verifier retention keep-set plan persisted (${plan.plan_sha256.slice(0, 12)})`);
        out(ctx, `  file=${persisted.plan_path}  keep=${plan.summary.keep_total}  prune_to_sha=${plan.summary.prune_total}`);
        return 0;
      }
      if (f.apply === true) {
        const ds = await workspaceOrm(env);
        const res = await applyVerifierRetention(verifyRoot, ds, plan, {
          expected_plan_sha256: String(f["plan-sha"]).trim(),
        });
        if (ctx.json) { emitJson(ctx, res, 2); return 0; }
        head(ctx, `Verifier retention reclaimed (${res.plan_sha256.slice(0, 12)})`);
        out(ctx, `  pruned_runs=${res.pruned_runs.length}  deleted_reports=${res.deleted_reports.length}  deleted_blobs=${res.deleted_blobs.length}  shared_protected=${res.protected_shared_digests.length}`);
        out(ctx, `  plan=${res.plan_path}`);
        out(ctx, paint(C.dim, `  note: ${res.irreversible_note}`, ctx.color));
        return 0;
      }
      if (ctx.json) { emitJson(ctx, plan, 2); return 0; }
      head(ctx, `Verifier retention keep-set plan (read-only · plan=${plan.plan_sha256.slice(0, 12)})`);
      out(ctx, `  instances=${plan.summary.instances_planned}  runs=${plan.summary.runs_total}  keep=${plan.summary.keep_total}  prune_to_sha=${plan.summary.prune_total}  shared_protected=${plan.summary.shared_digests_protected_total}  reclaimable=${plan.summary.reclaimable_digests_total}`);
      out(ctx, paint(C.dim, `  note: ${plan.irreversible_note}`, ctx.color));
      return 0;
    })().catch(fail);
  }

  if (sub === "runs") {
    // #205 runs query face (read-only): SQLite answers history without PG; fields mirror the show runs payload.
    const f = args.flags ?? {};
    const id = rest[1];
    const where: string[] = [], params: any[] = [];
    if (id) { where.push("r.instance_id=?"); params.push(id); }
    else { where.push("i.kind=?"); params.push("pack"); }
    for (const [k, col] of [["spec", "r.spec_id"], ["verdict", "r.verdict"]] as const) {
      if (f[k] !== undefined) { where.push(`${col}=?`); params.push(String(f[k]).trim()); }
    }
    for (const [k, op] of [["since", ">="], ["until", "<"]] as const) {
      if (f[k] !== undefined) { where.push(`r.judged_at ${op} ?`); params.push(new Date(String(f[k]).trim()).toISOString()); }
    }
    const limit = f.limit !== undefined ? Number(String(f.limit).trim()) : 100;
    const join = id ? "" : " JOIN verifier_instances i ON i.id=r.instance_id";
    const extra = id ? "" : ",i.pack AS instance_pack,i.pack_version AS instance_pack_version,i.owner AS instance_owner";
    const sql = `SELECT r.id,r.instance_id,r.verdict,r.judged_at,r.target_sha,r.payload_sha256,r.archive_sha256,r.executor,r.engine_version,r.created,r.mode,CAST(r.lease_generation AS TEXT) AS lease_generation,r.attempt_id,r.op_id,r.spec_id,r.spec_version,r.spec_sha256,r.evidence_ref,r.publish_state,r.tuple_sha256${extra} FROM verifier_runs r${join} WHERE ${where.join(" AND ")} ORDER BY r.judged_at DESC, r.id DESC LIMIT ${limit}`;
    return queryRows(env, sql, params).then((rows): number => {
      if (ctx.json) { emitJson(ctx, { runs: rows, count: rows.length, limit }, 2); return 0; }
      head(ctx, `Verifier runs${id ? ` of ${id}` : " (all pack instances)"} — ${rows.length} row${rows.length === 1 ? "" : "s"} (limit ${limit})`);
      for (const r of rows as Array<Record<string, any>>) {
        const who = id ? "" : `  ${r.instance_pack}@${r.instance_pack_version} ${r.instance_owner}`;
        out(ctx, `  ${r.judged_at}  ${String(r.verdict).padEnd(14)} ${r.id}  ${String(r.target_sha).slice(0, 12)}${r.archive_sha256 ? "" : "  (no archive)"}${who}`);
      }
      return 0;
    }).catch(fail);
  }

  return 2; // unreachable: instancePreflight rejects unknown subcommands

}
