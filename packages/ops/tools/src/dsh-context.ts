/** B1 context preparation. No host registration, storage, or network access at import time. */
import { MCP_INSTRUCTIONS_HEADER } from "./mcp-instructions-header.js";
export const B1_DEFAULTS = Object.freeze({ enabled: false, theta: -3, topK: 1, cooldown: 10, budgetMs: 500 });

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

const CREDENTIAL = /password|passwd|secret|credential|private[\s_-]*key|api[\s_-]*key|token|密码|口令|凭证|密钥/i;
const STRUCTURE = /^(?:\[\s*(?:A2A|系统)|##(?:\s|$)|你必须)/iu;
const GREETING = /^(?:hi|hello|hey|你好|您好|早上好|谢谢)[!！.。\s]*$/iu;
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
const SEARCH_LIMIT = 20;
const MAX_QUERY_LENGTH = 4096;
const MAX_METADATA_LENGTH = 4096;
const MAX_TAGS = 32;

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

/** One instance per session. Prepares a candidate, not a DSH message or persistence event.
 * Defaults are provisional, pending measured pilot calibration; it is never auto-enabled.
 */
export function createB1Context(port: B1ReadPort, config?: { enabled?: boolean; theta?: number; topK?: number }) {
  const workspace = port.workspace;
  const theta = config?.theta ?? B1_DEFAULTS.theta;
  const topK = config?.topK ?? B1_DEFAULTS.topK;
  const enabled = config?.enabled === true && Number.isSafeInteger(theta) && theta < 0 &&
    Number.isSafeInteger(topK) && topK >= 1 && topK <= SEARCH_LIMIT;
  let lastTurn = -1;
  let active: AbortController | undefined;
  const recent = new Map<string, number>();
  return async (step: B1Step): Promise<{ source: { kind: "ygl-context" }; text: string } | undefined> => {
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
      for (const hit of hits.slice(0, SEARCH_LIMIT)) {
        const text = line(hit, theta);
        if (!text) continue;
        const key = hit.source + ":" + hit.id;
        if (recent.has(key) || selected.has(key)) continue;
        selected.add(key);
        lines.push(text);
        if (lines.length === topK) break;
      }
      if (!lines.length || cancel.signal.aborted || step.signal?.aborted ||
          lastTurn !== step.turn || performance.now() - start >= B1_DEFAULTS.budgetMs) return;
      for (const key of selected) recent.set(key, step.turn);
      return { source: { kind: "ygl-context" }, text: [MCP_INSTRUCTIONS_HEADER, ...lines].join("\n") };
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
