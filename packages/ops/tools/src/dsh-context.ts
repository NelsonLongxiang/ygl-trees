/** B1 context preparation and opt-in DSH host wiring (#237). No host registration, storage, or network access at import time. */
import { createHash } from "node:crypto";
import { ngram } from "../../../core/text/src/text.js";
import { MCP_INSTRUCTIONS_HEADER } from "./mcp-instructions-header.js";

/** Cordis / DSH plugin name used by loader diagnostics and source attribution. */
export const name = "ygl-context" as const;

export const B1_DEFAULTS = Object.freeze({ enabled: false, theta: -3, topK: 1, cooldown: 10, budgetMs: 500 });

/** Strict query caps to keep read-only SQLite FTS O(|tokens|) well within the 500 ms pre-step budget (#351 §2.2). */
export const B1_READ_LIMITS = Object.freeze({ maxQueryChars: 512, maxQueryTokens: 24 });

/** Verified DSH version compatibility matrix (#237 / #334 §6 / #351 §4.2). Out-of-matrix versions are refused explicitly. */
export const DSH_VERSION_MATRIX = Object.freeze([
  Object.freeze({ dshVersion: null, behavior: "main-unaffected" as const, note: "DSH optional peer absent; main ygl-trees package unaffected; plugin entry not loaded" }),
  Object.freeze({ dshVersion: "0.2.2-rc.5", behavior: "inject" as const, note: "Verified against @deepseek-ai/dsh-agent & @deepseek-ai/dsh-llm 0.2.2-rc.5 agent/pre-step + ContextFormed snapshot contract" }),
] as const);

export const DSH_SUPPORTED_VERSIONS = Object.freeze(["0.2.2-rc.5"] as const);
export type SupportedDshVersion = (typeof DSH_SUPPORTED_VERSIONS)[number];

/** Refuse missing or unverified DSH versions instead of guessing rc internal interfaces. */
export function assertSupportedDshVersion(version: string | undefined): SupportedDshVersion {
  if (typeof version === "string" && (DSH_SUPPORTED_VERSIONS as readonly string[]).includes(version)) {
    return version as SupportedDshVersion;
  }
  throw new Error(
    `ygl-context: unsupported DSH host version ${JSON.stringify(version ?? null)} — supported: ${DSH_SUPPORTED_VERSIONS.join(", ")}`
  );
}

export interface B1Hit {
  readonly id: string;
  readonly source: "skill" | "kb";
  readonly title: string;
  readonly tags: readonly string[];
  readonly description: string;
  /** Shared search score: negative distinct-token count, lower is better. */
  readonly score: number;
}

/** Trusted host supplies this capability only for its already authorized workspace.
 * It must enforce authorization and not update hits/reuse counters or open other workspaces.
 */
export interface B1ReadPort {
  readonly workspace: object;
  lookup(query: string, options: { signal: AbortSignal; limit: number }): Promise<readonly B1Hit[]>;
}

export interface B1Step {
  readonly workspace: object;
  readonly turn: number;
  readonly firstStep: boolean;
  readonly source: string;
  readonly template: boolean;
  readonly text: string;
  readonly signal?: AbortSignal;
}

/** DSH ContextFormed snapshot source shape for `@deepseek-ai/dsh-llm` MessageSourceMap['ygl-context']. */
export interface YglContextSource {
  readonly kind: "ygl-context";
  readonly form: "snapshot";
  readonly sections: readonly [{ readonly name: "ygl-context"; readonly text: string }];
}

export interface DshTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface DshUserMessage {
  readonly role?: "user";
  readonly content: string | readonly ({ readonly type: string; readonly text?: string })[];
  readonly source?: { readonly kind: string; readonly template?: boolean };
  readonly template?: boolean;
}

export interface DshPreStepPayload {
  readonly agent: { readonly session?: object };
  readonly messages: readonly DshUserMessage[];
  readonly turn: number;
  readonly step: number;
  readonly signal?: AbortSignal;
}

export type DshPreStepDecision =
  | { readonly kind: "reject"; readonly reason?: unknown }
  | { readonly kind: "enter"; readonly messages: readonly DshUserMessage[]; readonly [k: string]: unknown };

/** Minimal structural Cordis/DSH host surface (`agent/pre-step` waterfall, matching dsh-agent 0.2.2-rc.5). */
export interface DshPreStepHost {
  on(
    event: "agent/pre-step",
    listener: (payload: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>,
    options?: { prepend?: boolean }
  ): () => void;
}

/** Strictly sanitized audit record: contains only ids, scores, and salted query hash — never raw query, title, or body. */
export interface B1AuditRecord {
  readonly turn: number;
  readonly query_hash: string;
  readonly injected: boolean;
  readonly hits: readonly { readonly source: "skill" | "kb"; readonly id: string; readonly score: number }[];
  readonly elapsed_ms: number;
}

export interface YglContextPluginConfig {
  /** Opt-in switch; defaults to false (zero hook registration, zero DB access, zero injection). */
  readonly enabled?: boolean;
  /** Caller-reported DSH host version; must match DSH_SUPPORTED_VERSIONS when enabled. */
  readonly dshVersion?: string;
  /** Pre-bound single-workspace read-only port (takes precedence over dbPath). */
  readonly port?: B1ReadPort;
  /** Path to single-workspace SQLite database, opened strictly read-only on lookup when enabled. */
  readonly dbPath?: string;
  /** Optional KB scope filter when using dbPath. */
  readonly scope?: string;
  readonly theta?: number;
  readonly topK?: number;
  /** Per-deployment salt for query_hash in sanitized audit logs. */
  readonly auditSalt?: string;
  readonly onAudit?: (record: B1AuditRecord) => void;
  /** Optional DSH `createUserMessage` constructor from `@deepseek-ai/dsh-llm`. */
  readonly createUserMessage?: (input: {
    content: readonly [DshTextPart];
    source: YglContextSource;
  }) => DshUserMessage;
}

const CREDENTIAL = /password|passwd|secret|credential|private[\s_-]*key|api[\s_-]*key|token|密码|口令|凭证|密钥/i;
const STRUCTURE = /^(?:\[\s*(?:A2A|系统)|##(?:\s|$)|你必须)/iu;
const GREETING = /^(?:hi|hello|hey|你好|您好|早上好|谢谢)[!！.。\s]*$/iu;
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
const SEARCH_LIMIT = 20;
const MAX_QUERY_LENGTH = 4096;
const MAX_METADATA_LENGTH = 4096;
const MAX_TAGS = 32;

/** Salted SHA-256 hash of a normalized query for privacy-preserving audit telemetry. */
export function hashB1Query(query: string, salt: string): string {
  return createHash("sha256").update(salt + "\0" + clean(query)).digest("hex");
}

function splitTags(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean).slice(0, MAX_TAGS);
}

/**
 * Single-workspace strictly read-only SQLite B1ReadPort (#351 §2.3).
 * Opens SQLite with `{ readonly: true, fileMustExist: true }` per lookup and closes in `finally`:
 * - physically cannot update `skills.hits` or `kb_notes.reuse`
 * - bounds query length & distinct tokens to `B1_READ_LIMITS`
 * - excludes retired KB notes and skills whose origin note is retired
 * - fail-closed: no LIKE fallback without negative integer FTS score
 */
export function createB1ReadOnlyPort(options: { dbPath: string; workspace?: object; scope?: string }): B1ReadPort {
  const workspace = options.workspace ?? Object.freeze({ dbPath: options.dbPath });
  const dbPath = options.dbPath;
  const scope = options.scope;

  return {
    workspace,
    async lookup(query: string, { signal, limit }: { signal: AbortSignal; limit: number }): Promise<readonly B1Hit[]> {
      if (signal.aborted || !dbPath || limit <= 0) return [];
      const cappedQuery = clean(query).slice(0, B1_READ_LIMITS.maxQueryChars);
      if (!cappedQuery) return [];
      const tokens = [...new Set(ngram(cappedQuery).split(/\s+/).filter(Boolean))].slice(0, B1_READ_LIMITS.maxQueryTokens);
      if (!tokens.length) return [];

      // Lazy load so importing `ygl-trees/dsh-context` touches neither native modules nor the filesystem.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const BetterSqlite3 = require("better-sqlite3") as new (p: string, opts: { readonly: boolean; fileMustExist: boolean }) => any;
      const raw = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
      try {
        if (signal.aborted) return [];

        const retiredKb = new Set<string>();
        try {
          const retRows = raw
            .prepare(
              "SELECT src_id FROM relations WHERE src_type='kb' AND dst_type='kb' AND (rel='superseded-by' OR (rel='deprecated' AND src_id=dst_id))"
            )
            .all() as Array<{ src_id: unknown }>;
          for (const r of retRows) retiredKb.add(String(r.src_id));
        } catch {
          // Table absent in minimal fixtures; fail closed on retired set.
        }

        const retiredSkills = new Set<string>();
        if (retiredKb.size) {
          try {
            const skRows = raw.prepare("SELECT name, origin FROM skills WHERE origin LIKE 'kb:%'").all() as Array<{ name: unknown; origin: unknown }>;
            for (const r of skRows) {
              if (retiredKb.has(String(r.origin).slice(3))) retiredSkills.add(String(r.name));
            }
          } catch {
            // ignore
          }
        }

        const hits: B1Hit[] = [];

        // 1) Read-only FTS over skills_fts JOIN skills (no UPDATE skills SET hits=hits+1)
        try {
          const skillAgg = new Map<string, { row: any; count: number }>();
          const whereSkillScope = scope === undefined ? "" : "s.scope=? AND ";
          const stSkill = raw.prepare(
            `SELECT s.id, s.name, s.description, s.tags FROM skills_fts f JOIN skills s ON s.id=f.id WHERE s.enabled=1 AND ${whereSkillScope}f.skills_fts MATCH ? LIMIT ?`
          );
          for (const t of tokens) {
            if (signal.aborted) return [];
            const phrase = `"${t.replace(/"/g, "")}"`;
            const params = scope === undefined ? [phrase, Math.max(limit * 2, SEARCH_LIMIT)] : [scope, phrase, Math.max(limit * 2, SEARCH_LIMIT)];
            for (const r of stSkill.all(...params) as any[]) {
              const id = String(r.id);
              const prev = skillAgg.get(id);
              if (prev) prev.count += 1;
              else skillAgg.set(id, { row: r, count: 1 });
            }
          }
          for (const { row, count } of skillAgg.values()) {
            const nameVal = String(row.name ?? "");
            if (retiredSkills.has(nameVal)) continue;
            hits.push({
              source: "skill",
              id: String(row.id),
              title: nameVal,
              tags: splitTags(row.tags),
              description: String(row.description ?? ""),
              score: -count,
            });
          }
        } catch {
          // FTS table absent or query syntax rejected: fail closed (no LIKE fallback).
        }

        // 2) Read-only FTS over kb_fts JOIN kb_notes (no UPDATE kb_notes SET reuse=reuse+1)
        try {
          const kbAgg = new Map<string, { row: any; count: number }>();
          const whereScope = scope === undefined ? "" : "k.scope=? AND ";
          const stKb = raw.prepare(
            `SELECT k.id, k.title, k.tags, k.body FROM kb_fts f JOIN kb_notes k ON k.id=f.id WHERE ${whereScope}f.kb_fts MATCH ? LIMIT ?`
          );
          for (const t of tokens) {
            if (signal.aborted) return [];
            const phrase = `"${t.replace(/"/g, "")}"`;
            const params = scope === undefined ? [phrase, Math.max(limit * 2, SEARCH_LIMIT)] : [scope, phrase, Math.max(limit * 2, SEARCH_LIMIT)];
            for (const r of stKb.all(...params) as any[]) {
              const id = String(r.id);
              const prev = kbAgg.get(id);
              if (prev) prev.count += 1;
              else kbAgg.set(id, { row: r, count: 1 });
            }
          }
          for (const { row, count } of kbAgg.values()) {
            const id = String(row.id);
            if (retiredKb.has(id)) continue;
            hits.push({
              source: "kb",
              id,
              title: String(row.title ?? ""),
              tags: splitTags(row.tags),
              description: String(row.body ?? "").slice(0, MAX_METADATA_LENGTH),
              score: -count,
            });
          }
        } catch {
          // FTS table absent or query syntax rejected: fail closed (no LIKE fallback).
        }

        hits.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
        return hits.slice(0, limit);
      } finally {
        raw.close();
      }
    },
  };
}

function line(hit: B1Hit, theta: number): string | undefined {
  if (!hit || (hit.source !== "skill" && hit.source !== "kb") || typeof hit.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(hit.id) || !Number.isSafeInteger(hit.score) || hit.score > theta ||
      typeof hit.title !== "string" || hit.title.length > MAX_METADATA_LENGTH ||
      typeof hit.description !== "string" || hit.description.length > MAX_METADATA_LENGTH ||
      !Array.isArray(hit.tags) || hit.tags.length > MAX_TAGS ||
      hit.tags.some(tag => typeof tag !== "string" || tag.length > MAX_METADATA_LENGTH)) return;
  if ([hit.title, hit.description, ...hit.tags].some(text => CREDENTIAL.test(clean(text)))) return;
  const title = clean(hit.title);
  if (!title || STRUCTURE.test(title)) return;
  return "- [" + hit.source + ":" + hit.id + "] " + Array.from(title).slice(0, 40).join("") + " (" + hit.score + ")";
}

interface B1CandidateResult {
  readonly source: { readonly kind: "ygl-context" };
  readonly text: string;
  readonly hits: readonly { readonly source: "skill" | "kb"; readonly id: string; readonly score: number }[];
}

function createB1Runner(port: B1ReadPort, config?: { enabled?: boolean; theta?: number; topK?: number }) {
  const workspace = port.workspace;
  const theta = config?.theta ?? B1_DEFAULTS.theta;
  const topK = config?.topK ?? B1_DEFAULTS.topK;
  const enabled = config?.enabled === true && Number.isSafeInteger(theta) && theta < 0 &&
    Number.isSafeInteger(topK) && topK >= 1 && topK <= SEARCH_LIMIT;
  let lastTurn = -1;
  let active: AbortController | undefined;
  const recent = new Map<string, number>();
  return async (step: B1Step): Promise<B1CandidateResult | undefined> => {
    if (!enabled || !workspace || step.workspace !== workspace || step.firstStep !== true ||
        step.source !== "user" || step.template !== false || step.signal?.aborted ||
        !Number.isSafeInteger(step.turn) || step.turn <= lastTurn || typeof step.text !== "string" ||
        step.text.length > MAX_QUERY_LENGTH) return;
    lastTurn = step.turn;
    active?.abort();
    const query = step.text.trim();
    if (!query || GREETING.test(query)) return;
    for (const [id, turn] of recent) if (step.turn - turn > B1_DEFAULTS.cooldown) recent.delete(id);
    const cancel = new AbortController();
    active = cancel;
    const start = performance.now();
    const onAbort = () => cancel.abort();
    step.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCancel: () => void = () => {};
    try {
      const end = new Promise<undefined>(resolve => {
        onCancel = () => resolve(undefined);
        cancel.signal.addEventListener("abort", onCancel, { once: true });
        timer = setTimeout(onAbort, B1_DEFAULTS.budgetMs);
      });
      const hits = await Promise.race([Promise.resolve().then(() => cancel.signal.aborted ? undefined :
        port.lookup(query, { signal: cancel.signal, limit: SEARCH_LIMIT })), end]);
      if (!Array.isArray(hits) || cancel.signal.aborted || lastTurn !== step.turn ||
          performance.now() - start >= B1_DEFAULTS.budgetMs) return;
      const lines: string[] = [];
      const selected = new Set<string>();
      const chosenHits: { source: "skill" | "kb"; id: string; score: number }[] = [];
      for (const hit of hits.slice(0, SEARCH_LIMIT)) {
        const text = line(hit, theta);
        if (!text) continue;
        const key = hit.source + ":" + hit.id;
        if (recent.has(key) || selected.has(key)) continue;
        selected.add(key);
        lines.push(text);
        chosenHits.push({ source: hit.source, id: hit.id, score: hit.score });
        if (lines.length === topK) break;
      }
      if (!lines.length || cancel.signal.aborted || step.signal?.aborted ||
          lastTurn !== step.turn || performance.now() - start >= B1_DEFAULTS.budgetMs) return;
      for (const key of selected) recent.set(key, step.turn);
      return { source: { kind: "ygl-context" }, text: [MCP_INSTRUCTIONS_HEADER, ...lines].join("\n"), hits: chosenHits };
    } catch {
      return;
    } finally {
      if (active === cancel) active = undefined;
      if (timer !== undefined) clearTimeout(timer);
      cancel.signal.removeEventListener("abort", onCancel);
      step.signal?.removeEventListener("abort", onAbort);
    }
  };
}

/** One instance per session. Prepares a candidate, not a DSH message or persistence event.
 * Defaults are provisional, pending measured pilot calibration; it is never auto-enabled.
 */
export function createB1Context(port: B1ReadPort, config?: { enabled?: boolean; theta?: number; topK?: number }) {
  const run = createB1Runner(port, config);
  return async (step: B1Step): Promise<{ source: { kind: "ygl-context" }; text: string } | undefined> => {
    const res = await run(step);
    return res ? { source: res.source, text: res.text } : undefined;
  };
}

function extractUserText(messages: readonly DshUserMessage[]): { text: string; template: boolean } | undefined {
  const parts: string[] = [];
  let sawUser = false;
  let template = false;
  for (const m of messages) {
    if (!m || m.source?.kind !== "user") continue;
    sawUser = true;
    if (m.template === true || m.source?.template === true) template = true;
    if (typeof m.content === "string") {
      if (m.content.trim()) parts.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p && p.type === "text" && typeof p.text === "string" && p.text.trim()) parts.push(p.text);
      }
    }
  }
  if (!sawUser) return undefined;
  return { text: parts.join("\n").trim(), template };
}

/**
 * Opt-in, default-disabled DSH / Cordis `agent/pre-step` host plugin (#237 / #374).
 * - When `config?.enabled !== true`, registers no hook, opens no DB, and returns a no-op disposer.
 * - When `config.enabled === true`, enforces the DSH version matrix (`assertSupportedDshVersion`)
 *   and single-workspace capability (`port` or `dbPath`), attaches a prepended `agent/pre-step`
 *   waterfall listener, isolates cooldown/turn state per session, and silently skips on error/timeout.
 */
export function apply(ctx: DshPreStepHost, config?: YglContextPluginConfig): () => void {
  if (config?.enabled !== true) return () => {};
  assertSupportedDshVersion(config.dshVersion);
  const port = config.port ?? (config.dbPath ? createB1ReadOnlyPort({ dbPath: config.dbPath, scope: config.scope }) : undefined);
  if (!port) {
    throw new Error("ygl-context: enabled plugin requires an explicit single-workspace read capability (port or dbPath)");
  }
  const salt = config.auditSalt ?? "ygl-context-default-salt";
  const sessions = new WeakMap<object, ReturnType<typeof createB1Runner>>();
  const runnerFor = (sessionKey: object) => {
    let r = sessions.get(sessionKey);
    if (!r) {
      r = createB1Runner(port, { enabled: true, theta: config.theta, topK: config.topK });
      sessions.set(sessionKey, r);
    }
    return r;
  };

  return ctx.on(
    "agent/pre-step",
    async ({ agent, messages, turn, step, signal }, next): Promise<DshPreStepDecision> => {
      const decision = await next();
      if (decision.kind === "reject" || signal?.aborted || step !== 1) return decision;
      const incoming = decision.messages.length ? decision.messages : messages;
      const extracted = extractUserText(incoming);
      if (!extracted || !extracted.text) return decision;
      const t0 = performance.now();
      let res: B1CandidateResult | undefined;
      try {
        const sessionKey = (agent?.session ?? agent) as object;
        res = await runnerFor(sessionKey)({
          workspace: port.workspace,
          turn,
          firstStep: step === 1,
          source: "user",
          template: extracted.template,
          text: extracted.text,
          signal,
        });
      } catch {
        return decision;
      }
      const elapsedMs = Math.round(performance.now() - t0);
      if (config.onAudit) {
        try {
          config.onAudit({
            turn,
            query_hash: hashB1Query(extracted.text, salt),
            injected: Boolean(res),
            hits: res ? res.hits : [],
            elapsed_ms: elapsedMs,
          });
        } catch {
          // Audit telemetry must never block or throw in pre-step.
        }
      }
      if (!res || signal?.aborted) return decision;
      const source: YglContextSource = {
        kind: name,
        form: "snapshot",
        sections: [{ name, text: res.text }],
      };
      const injectedMsg: DshUserMessage = config.createUserMessage
        ? config.createUserMessage({ content: [{ type: "text", text: res.text }], source })
        : { role: "user", content: [{ type: "text", text: res.text }], source };
      return {
        ...decision,
        messages: [...decision.messages, injectedMsg],
      };
    },
    { prepend: true }
  );
}

// Minimal module augmentation for DSH hosts that install optional peer `@deepseek-ai/dsh-llm` (#237 / #334 §6).
declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "ygl-context": YglContextSource;
  }
}
