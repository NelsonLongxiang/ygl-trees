/**
 * `verify chain` 链式调用（#518 S7，按 #94 第 4 项四个设计点，只改 TS）：
 * ① 每步完成回执以只插入不改写（`ON CONFLICT DO NOTHING` + canonical 意图核对）写入
 *    `command_receipts` 表（SQLite / PG 通用，无 schema 变更，并绑定实际产出的冻结件版本与摘要）；
 * ② 计划文件兼容 D11 `ygl-workflow/1` 的 §4.5 图格式（`nodes`/`sources`/`links`）与线性 `steps[]`
 *    格式（`.ygl-trees/workflows/<名>.json`，`ui` 不进哈希/执行）；
 * ③ PG 上统一拒绝所有构造动作（`submit`/`prepare`/`tree-prepare`），通过 `export-portable`/`import-portable` 搬运冻结件；
 * ④ 复查出 FAIL 时在单事务内原子写回 `verifier_runs` 登记表并降级对应 `verifier_instances`。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { DataSource } from "typeorm";

import { ormDialect } from "../../../core/database/src/orm";
import { workspaceOrm } from "../../../core/database/src/orm-access";
import type { Env } from "../../../core/database/src/types";
import { bad, C, emitJson, out, paint } from "../../../core/text/src/fmt";
import { runTx } from "../../../research/pipeline/src/writes";
import { verifierInstanceTransitionInTx } from "../../../research/pipeline/src/verifier-lifecycle-apply";
import { jcsCanonical } from "./jcs";
import { aggregateTreeVerdict, toTreeVerdict, type TreeContractVersion } from "./verify-tree";

export const WORKFLOW_FORMAT = "ygl-workflow/1";
export const CHAIN_FLAGS = ["resume", "until", "draft"];
export const USAGE_CHAIN = "usage: verify chain <plan.json|workflow-name> [--resume] [--until <step-id>] [--draft] [--json]";

export const STEP_CMDS = ["submit", "prepare", "export-portable", "import-portable", "run", "tree-prepare", "tree-run", "graduate"] as const;
export type ChainStepCmd = (typeof STEP_CMDS)[number];
export type StepBoundary = "construction" | "bridge" | "execution";

/** Single source of truth for execution boundary classification (#94 item 4③). */
export const STEP_BOUNDARY: Readonly<Record<ChainStepCmd, StepBoundary>> = Object.freeze({
  submit: "construction",
  prepare: "construction",
  "tree-prepare": "construction",
  "export-portable": "bridge",
  "import-portable": "bridge",
  run: "execution",
  "tree-run": "execution",
  graduate: "execution",
});

export function isConstructionStepCmd(cmd: ChainStepCmd): boolean {
  return STEP_BOUNDARY[cmd] === "construction";
}

const STEP_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const REF_RE = /^@([A-Za-z0-9_.-]{1,64})\.([A-Za-z0-9_.-]{1,64})$/;
const PATH_KEYS = new Set(["text", "candidates", "reviews", "db", "out", "file", "submission", "provenance", "attach", "chain"]);

export interface ChainStep {
  id: string;
  cmd: ChainStepCmd;
  args: Record<string, unknown>;
}

export interface WorkflowGraphNode {
  id: string;
  pack?: string;
  spec?: string;
  tree_spec?: string;
  cmd?: ChainStepCmd;
  args?: Record<string, unknown>;
}

export interface WorkflowGraphSource {
  id: string;
  kind: string;
  path?: string;
}

export interface WorkflowGraphLink {
  from: string;
  to: string;
}

export interface ChainFailPolicy {
  instance_id: string;
  degrade_to: "stale" | "active";
  reason: string;
}

export interface WorkflowPlan {
  format: typeof WORKFLOW_FORMAT;
  plan_kind: "steps" | "graph";
  name: string;
  mode?: string;
  engine?: string;
  packs?: Record<string, string>;
  nodes?: WorkflowGraphNode[];
  sources?: WorkflowGraphSource[];
  links?: WorkflowGraphLink[];
  steps: ChainStep[];
  on_fail?: ChainFailPolicy;
}

export interface ParsedWorkflow {
  plan: WorkflowPlan;
  planPath: string;
  planDir: string;
  chainId: string;
}

export interface ReceiptScope {
  workspace_id: string;
  database_incarnation: string;
  backend: "sqlite" | "postgres";
}

export interface FrozenArtifactBinding {
  kind: "material" | "spec" | "portable" | "tree-spec";
  id: string;
  path: string;
  sha256: string;
  version?: number;
}

export class ChainReceiptConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainReceiptConflictError";
  }
}

const sha256 = (v: Buffer | string): string => createHash("sha256").update(v).digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const q = (ds: DataSource | { query: (sql: string, p?: any[]) => Promise<any> }, isPg: boolean, sql: string, params: unknown[]) => {
  if (!isPg) return ds.query(sql, params);
  let i = 0;
  return ds.query(sql.replace(/\?/g, () => `$${++i}`), params);
};

export function chainPreflight(rest: string[], flags: Record<string, any>): string | null {
  if (!rest[0] || !String(rest[0]).trim()) return USAGE_CHAIN;
  for (const b of ["resume", "draft"] as const) {
    if (flags[b] !== undefined && flags[b] !== true && flags[b] !== false) return `--${b} takes no value`;
  }
  if (flags.until !== undefined && (typeof flags.until !== "string" || !flags.until.trim())) {
    return "--until needs a step id";
  }
  return null;
}

/** D11 workflow path: explicit path or `<cwd>/.ygl-trees/workflows/<name>.json`. */
export function resolveWorkflowPath(raw: string, cwd = process.cwd()): string {
  if (raw.includes("/") || raw.includes("\\") || raw.endsWith(".json")) return resolve(cwd, raw);
  return resolve(cwd, ".ygl-trees", "workflows", `${raw}.json`);
}

function parseLinearSteps(rawSteps: unknown[]): { steps?: ChainStep[]; error?: string } {
  if (!rawSteps.length) return { error: "workflow plan requires a non-empty steps[] array" };
  const seen = new Set<string>();
  const steps: ChainStep[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    if (!isObj(s)) return { error: `steps[${i}] must be an object` };
    const id = typeof s.id === "string" ? s.id.trim() : "";
    if (!STEP_ID_RE.test(id)) return { error: `steps[${i}].id invalid: ${String(s.id)}` };
    if (seen.has(id)) return { error: `duplicate step id: ${id}` };
    const cmd = String(s.cmd ?? "");
    if (!(STEP_CMDS as readonly string[]).includes(cmd)) {
      return { error: `step ${id}: unknown cmd "${cmd}" (allowed: ${STEP_CMDS.join("|")})` };
    }
    const args = s.args === undefined ? {} : s.args;
    if (!isObj(args)) return { error: `step ${id}: args must be an object` };
    const checkVal = (v: unknown): string | null => {
      if (typeof v === "string" && v.startsWith("@")) {
        const m = REF_RE.exec(v);
        if (!m) return `step ${id}: malformed step reference "${v}" (want @<step-id>.<field>)`;
        if (!seen.has(m[1])) return `step ${id}: reference "${v}" points to unknown or later step "${m[1]}"`;
      } else if (Array.isArray(v)) {
        for (const x of v) { const e = checkVal(x); if (e) return e; }
      }
      return null;
    };
    for (const v of Object.values(args)) { const e = checkVal(v); if (e) return { error: e }; }
    seen.add(id);
    steps.push({ id, cmd: cmd as ChainStepCmd, args });
  }
  return { steps };
}

/**
 * Lower a D11 §4.5 graph workflow (`nodes`/`sources`/`links`) into deterministic topologically
 * ordered executable `ChainStep[]`, preserving declaration order as tie-breaker.
 */
function parseWorkflowGraph(doc: Record<string, unknown>): {
  steps?: ChainStep[];
  nodes?: WorkflowGraphNode[];
  sources?: WorkflowGraphSource[];
  links?: WorkflowGraphLink[];
  packs?: Record<string, string>;
  engine?: string;
  error?: string;
} {
  const rawNodes = doc.nodes;
  if (!Array.isArray(rawNodes) || !rawNodes.length) return { error: "workflow graph requires a non-empty nodes[] array" };

  let packs: Record<string, string> | undefined;
  if (doc.packs !== undefined) {
    if (!isObj(doc.packs)) return { error: "workflow graph packs must be an object mapping pack name to version" };
    packs = {};
    for (const [k, v] of Object.entries(doc.packs)) {
      if (!k.trim() || typeof v !== "string" || !v.trim()) {
        return { error: `workflow graph packs.${k} must be a non-empty version string` };
      }
      packs[k.trim()] = v.trim();
    }
  }
  const engine = typeof doc.engine === "string" && doc.engine.trim() ? doc.engine.trim() : undefined;

  const nodes: WorkflowGraphNode[] = [];
  const nodeIndex = new Map<string, number>();
  for (let i = 0; i < rawNodes.length; i++) {
    const n = rawNodes[i];
    if (!isObj(n)) return { error: `nodes[${i}] must be an object` };
    const id = typeof n.id === "string" ? n.id.trim() : "";
    if (!STEP_ID_RE.test(id)) return { error: `nodes[${i}].id invalid: ${String(n.id)}` };
    if (nodeIndex.has(id)) return { error: `duplicate node id: ${id}` };
    const pack = typeof n.pack === "string" && n.pack.trim() ? n.pack.trim() : undefined;
    if (pack && packs && !(pack in packs)) {
      return { error: `node ${id}: references undeclared pack "${pack}"` };
    }
    const spec = typeof n.spec === "string" && n.spec.trim() ? n.spec.trim() : undefined;
    const treeSpec = typeof n.tree_spec === "string" && n.tree_spec.trim() ? n.tree_spec.trim() : undefined;
    let cmd: ChainStepCmd | undefined;
    if (n.cmd !== undefined) {
      const c = String(n.cmd);
      if (!(STEP_CMDS as readonly string[]).includes(c)) {
        return { error: `node ${id}: unknown cmd "${c}" (allowed: ${STEP_CMDS.join("|")})` };
      }
      cmd = c as ChainStepCmd;
    }
    if (!cmd && !spec && !treeSpec) {
      return { error: `node ${id}: requires spec, tree_spec, or cmd` };
    }
    if (n.args !== undefined && !isObj(n.args)) return { error: `node ${id}: args must be an object` };
    nodeIndex.set(id, i);
    nodes.push({
      id,
      ...(pack ? { pack } : {}),
      ...(spec ? { spec } : {}),
      ...(treeSpec ? { tree_spec: treeSpec } : {}),
      ...(cmd ? { cmd } : {}),
      ...(isObj(n.args) ? { args: { ...n.args } } : {}),
    });
  }

  const sources: WorkflowGraphSource[] = [];
  const sourceMap = new Map<string, WorkflowGraphSource>();
  if (doc.sources !== undefined) {
    if (!Array.isArray(doc.sources)) return { error: "workflow graph sources must be an array" };
    for (let i = 0; i < doc.sources.length; i++) {
      const s = doc.sources[i];
      if (!isObj(s)) return { error: `sources[${i}] must be an object` };
      const id = typeof s.id === "string" ? s.id.trim() : "";
      if (!STEP_ID_RE.test(id)) return { error: `sources[${i}].id invalid: ${String(s.id)}` };
      if (sourceMap.has(id) || nodeIndex.has(id)) return { error: `duplicate source/node id: ${id}` };
      const kind = typeof s.kind === "string" ? s.kind.trim() : "";
      if (!kind) return { error: `source ${id}: kind is required` };
      const p = typeof s.path === "string" && s.path.trim() ? s.path.trim() : undefined;
      const src: WorkflowGraphSource = { id, kind, ...(p ? { path: p } : {}) };
      sourceMap.set(id, src);
      sources.push(src);
    }
  }

  const links: WorkflowGraphLink[] = [];
  const inDegree = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  const outgoing = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set()]));
  const incomingLinks = new Map<string, Array<{ fromSource?: WorkflowGraphSource; fromNode?: string; fromPort?: string; targetPort: string }>>(
    nodes.map((n) => [n.id, []]),
  );

  if (doc.links !== undefined) {
    if (!Array.isArray(doc.links)) return { error: "workflow graph links must be an array" };
    for (let i = 0; i < doc.links.length; i++) {
      const l = doc.links[i];
      if (!isObj(l) || typeof l.from !== "string" || typeof l.to !== "string") {
        return { error: `links[${i}] requires string "from" and "to"` };
      }
      const fromRaw = l.from.trim();
      const toRaw = l.to.trim();
      if (!fromRaw || !toRaw) return { error: `links[${i}] requires non-empty "from" and "to"` };

      // Parse target: <nodeId>.in.<port> or <nodeId>.<port>
      const toDot = toRaw.indexOf(".");
      if (toDot <= 0) return { error: `links[${i}].to "${toRaw}" must be <node>.in.<port> or <node>.<port>` };
      const toNodeId = toRaw.slice(0, toDot);
      if (!nodeIndex.has(toNodeId)) return { error: `links[${i}].to references unknown node "${toNodeId}"` };
      let targetPort = toRaw.slice(toDot + 1);
      if (targetPort.startsWith("in.")) targetPort = targetPort.slice(3);
      if (!targetPort) return { error: `links[${i}].to "${toRaw}" is missing a target port name` };

      // Parse source: <sourceId> OR <nodeId>.<port>
      if (sourceMap.has(fromRaw)) {
        incomingLinks.get(toNodeId)!.push({ fromSource: sourceMap.get(fromRaw)!, targetPort });
      } else {
        const fromDot = fromRaw.indexOf(".");
        const fromNodeId = fromDot > 0 ? fromRaw.slice(0, fromDot) : fromRaw;
        const fromPort = fromDot > 0 ? fromRaw.slice(fromDot + 1) : "output";
        if (!nodeIndex.has(fromNodeId)) {
          return { error: `links[${i}].from references unknown source or node "${fromRaw}"` };
        }
        if (fromNodeId === toNodeId) {
          return { error: `workflow graph contains a self-loop on node "${toNodeId}"` };
        }
        incomingLinks.get(toNodeId)!.push({ fromNode: fromNodeId, fromPort, targetPort });
        if (!outgoing.get(fromNodeId)!.has(toNodeId)) {
          outgoing.get(fromNodeId)!.add(toNodeId);
          inDegree.set(toNodeId, (inDegree.get(toNodeId) ?? 0) + 1);
        }
      }
      links.push({ from: fromRaw, to: toRaw });
    }
  }

  // Deterministic Kahn's topological sort (lowest declaration index first)
  const ready = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  const orderedIds: string[] = [];
  while (ready.length) {
    ready.sort((a, b) => nodeIndex.get(a)! - nodeIndex.get(b)!);
    const cur = ready.shift()!;
    orderedIds.push(cur);
    for (const nxt of outgoing.get(cur)!) {
      const d = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, d);
      if (d === 0) ready.push(nxt);
    }
  }
  if (orderedIds.length !== nodes.length) {
    return { error: "workflow graph contains a cycle in links[]" };
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const steps: ChainStep[] = [];
  for (const id of orderedIds) {
    const n = nodeById.get(id)!;
    const args: Record<string, unknown> = { ...(n.args ?? {}) };
    const snapLinks: Array<{ port: string; path: string }> = [];
    const childRefs: string[] = [];
    for (const inc of incomingLinks.get(id)!) {
      if (inc.fromSource) {
        const src = inc.fromSource;
        if ((src.kind === "snapshot" || src.kind === "sqlite" || src.kind === "db") && src.path) {
          snapLinks.push({ port: inc.targetPort, path: src.path });
        } else if (src.path) {
          args[inc.targetPort] = src.path;
        }
      } else if (inc.fromNode) {
        const mappedPort = inc.fromPort === "report" ? "run_id" : inc.fromPort!;
        const ref = `@${inc.fromNode}.${mappedPort}`;
        if (inc.targetPort === "children") childRefs.push(ref);
        else args[inc.targetPort] = ref;
      }
    }
    if (snapLinks.length === 1 && args.db === undefined) {
      args.db = snapLinks[0].path;
    } else if (snapLinks.length > 1 && args.db === undefined) {
      args.db = snapLinks.map((s) => `${s.port}=${s.path}`);
    }
    if (childRefs.length) args.children = childRefs;

    const cmd: ChainStepCmd = n.cmd ?? (n.tree_spec ? "tree-run" : "run");
    if (cmd === "tree-run" && n.tree_spec && args.tree_spec === undefined) args.tree_spec = n.tree_spec;
    if (cmd === "run" && n.spec && args.spec === undefined) args.spec = n.spec;
    if (n.pack && args.pack === undefined) args.pack = n.pack;
    steps.push({ id, cmd, args });
  }

  return { steps, nodes, sources, links, ...(packs ? { packs } : {}), ...(engine ? { engine } : {}) };
}

export function parseWorkflowDocument(
  doc: unknown,
  planPath: string,
): { parsed?: ParsedWorkflow; error?: string; code?: 1 | 2 } {
  if (!isObj(doc)) return { error: "workflow plan must be a JSON object", code: 2 };
  if (doc.format !== WORKFLOW_FORMAT) {
    return { error: `workflow format must be "${WORKFLOW_FORMAT}" (got ${JSON.stringify(doc.format ?? null)})`, code: 2 };
  }
  const name = typeof doc.name === "string" ? doc.name.trim() : "";
  if (!name) return { error: "workflow plan requires a non-empty name", code: 2 };

  const hasSteps = doc.steps !== undefined;
  const hasNodes = doc.nodes !== undefined;
  if (hasSteps && hasNodes) {
    return { error: "workflow plan cannot mix steps[] and nodes[]; use either linear steps[] or D11 graph nodes[]", code: 2 };
  }
  if (!hasSteps && !hasNodes) {
    return { error: "workflow plan requires either a non-empty steps[] array or a non-empty nodes[] graph", code: 2 };
  }

  let planKind: "steps" | "graph";
  let steps: ChainStep[];
  let graphExtras: Partial<Pick<WorkflowPlan, "engine" | "packs" | "nodes" | "sources" | "links">> = {};
  if (hasSteps) {
    if (!Array.isArray(doc.steps)) return { error: "workflow plan requires a non-empty steps[] array", code: 2 };
    const r = parseLinearSteps(doc.steps);
    if (r.error || !r.steps) return { error: r.error || "invalid steps[]", code: 2 };
    planKind = "steps";
    steps = r.steps;
  } else {
    const r = parseWorkflowGraph(doc);
    if (r.error || !r.steps) return { error: r.error || "invalid nodes[] graph", code: 2 };
    planKind = "graph";
    steps = r.steps;
    graphExtras = {
      ...(r.engine ? { engine: r.engine } : {}),
      ...(r.packs ? { packs: r.packs } : {}),
      nodes: r.nodes,
      sources: r.sources,
      links: r.links,
    };
  }

  let onFail: ChainFailPolicy | undefined;
  if (doc.on_fail !== undefined) {
    if (!isObj(doc.on_fail) || typeof doc.on_fail.instance_id !== "string" || !doc.on_fail.instance_id.trim()) {
      return { error: "on_fail requires a non-empty instance_id", code: 2 };
    }
    const degradeTo = doc.on_fail.degrade_to === undefined ? "stale" : String(doc.on_fail.degrade_to);
    if (degradeTo !== "stale" && degradeTo !== "active") {
      return { error: `on_fail.degrade_to must be stale|active (got ${JSON.stringify(degradeTo)})`, code: 2 };
    }
    onFail = {
      instance_id: doc.on_fail.instance_id.trim(),
      degrade_to: degradeTo,
      reason: typeof doc.on_fail.reason === "string" && doc.on_fail.reason.trim() ? doc.on_fail.reason.trim() : `verify chain ${name} reported FAIL`,
    };
  }

  const plan: WorkflowPlan = {
    format: WORKFLOW_FORMAT,
    plan_kind: planKind,
    name,
    ...(typeof doc.mode === "string" && doc.mode.trim() ? { mode: doc.mode.trim() } : {}),
    ...graphExtras,
    steps,
    ...(onFail ? { on_fail: onFail } : {}),
  };
  // D12: `ui` is excluded from semantic hash & execution.
  const semantic = { ...doc };
  delete semantic.ui;
  const chainId = sha256(jcsCanonical(semantic));
  return { parsed: { plan, planPath, planDir: dirname(planPath), chainId } };
}

export function parseWorkflowPlan(rawPath: string, cwd = process.cwd()): { parsed?: ParsedWorkflow; error?: string; code?: 1 | 2 } {
  const planPath = resolveWorkflowPath(rawPath, cwd);
  if (!existsSync(planPath)) return { error: `workflow plan not found: ${planPath}`, code: 1 };
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(planPath, "utf8")); }
  catch (e: any) { return { error: `workflow plan is not valid JSON: ${e?.message || e}`, code: 2 }; }
  return parseWorkflowDocument(doc, planPath);
}

/**
 * Resolve the receipt scope for `command_receipts`. Fail-closed: never silently collapses
 * distinct workspaces onto a shared `"default"` scope.
 * - SQLite: requires the C1/C2 `workspace_identity` row (`id='default'`).
 * - PostgreSQL: uses `workspace_identity` when populated, or the per-database
 *   `meta.backend_binding` (`url_hash` + `current_database()`) because PG migration creates
 *   `workspace_identity` structure-only (#289 C1). Fails closed if neither is bound.
 */
export async function workspaceReceiptScope(ds: DataSource): Promise<ReceiptScope> {
  const isPg = ormDialect(ds) === "postgres";
  const backend: "sqlite" | "postgres" = isPg ? "postgres" : "sqlite";
  try {
    const rows = await q(ds, isPg, "SELECT workspace_id, database_incarnation FROM workspace_identity WHERE id='default' LIMIT 1", []);
    if (rows?.[0]?.workspace_id && rows?.[0]?.database_incarnation) {
      return {
        workspace_id: String(rows[0].workspace_id),
        database_incarnation: String(rows[0].database_incarnation),
        backend,
      };
    }
  } catch {
    // Table missing -> handled fail-closed below
  }

  if (isPg) {
    try {
      const rows = await q(
        ds,
        true,
        "SELECT current_database() AS db_name, (SELECT value FROM meta WHERE key='backend_binding') AS binding",
        [],
      );
      const dbName = String(rows?.[0]?.db_name ?? "").trim();
      const rawBinding = rows?.[0]?.binding;
      if (dbName && typeof rawBinding === "string" && rawBinding.trim()) {
        const parsed = JSON.parse(rawBinding);
        const urlHash = typeof parsed?.url_hash === "string" ? parsed.url_hash.trim() : "";
        if (urlHash) {
          return {
            workspace_id: `pg:${urlHash}`,
            database_incarnation: `pg:${dbName}:${urlHash.slice(0, 16)}`,
            backend: "postgres",
          };
        }
      }
    } catch {
      // Fall through to fail-closed error
    }
    throw new Error("PostgreSQL workspace scope is unbound (missing workspace_identity and meta.backend_binding); initialize or migrate the PG workspace first");
  }

  throw new Error("workspace_identity row is missing; cannot record chain receipts without a bound workspace scope");
}

export function stepRequestKey(chainId: string, stepId: string, intentSha: string, recoveryTag?: string): string {
  const base = `${chainId}:${stepId}:${intentSha}`;
  return recoveryTag ? `${base}:a:${recoveryTag}` : base;
}

export interface StoredStepReceipt {
  receipt_id: string;
  request_key: string;
  intent_sha256: string;
  canonical_intent: string;
  result: Record<string, unknown>;
  committed_at: string;
}

/**
 * Look up an immutable receipt for `(chainId, step, intentSha)`.
 * Returns all committed receipts matching this exact `(chainId, step, intentSha)` (base + any
 * artifact-drift recovery receipts), newest first, verifying canonical intent integrity.
 */
export async function readStepReceipts(
  ds: DataSource,
  scope: ReceiptScope,
  chainId: string,
  step: ChainStep,
  intentSha: string,
): Promise<StoredStepReceipt[]> {
  const isPg = ormDialect(ds) === "postgres";
  const baseKey = stepRequestKey(chainId, step.id, intentSha);
  const rows = await q(
    ds,
    isPg,
    "SELECT receipt_id, request_key, intent_sha256, canonical_intent, result_json, committed_at FROM command_receipts WHERE workspace_id=? AND database_incarnation=? AND backend=? AND project_id=? AND namespace=? AND operation=? AND (request_key=? OR request_key LIKE ?) ORDER BY committed_at DESC, receipt_id DESC",
    [scope.workspace_id, scope.database_incarnation, scope.backend, "_verify", "verify.chain", `step.${step.cmd}`, baseKey, `${baseKey}:a:%`],
  );
  const outList: StoredStepReceipt[] = [];
  for (const r of rows ?? []) {
    try {
      const result = JSON.parse(String(r.result_json));
      if (!isObj(result)) continue;
      outList.push({
        receipt_id: String(r.receipt_id),
        request_key: String(r.request_key),
        intent_sha256: String(r.intent_sha256),
        canonical_intent: String(r.canonical_intent),
        result,
        committed_at: String(r.committed_at),
      });
    } catch { /* ignore corrupt row */ }
  }
  return outList;
}

async function readLatestReceiptForStepPrefix(
  ds: DataSource,
  scope: ReceiptScope,
  chainId: string,
  step: ChainStep,
): Promise<StoredStepReceipt | null> {
  const isPg = ormDialect(ds) === "postgres";
  const prefix = `${chainId}:${step.id}:`;
  const rows = await q(
    ds,
    isPg,
    "SELECT receipt_id, request_key, intent_sha256, canonical_intent, result_json, committed_at FROM command_receipts WHERE workspace_id=? AND database_incarnation=? AND backend=? AND project_id=? AND namespace=? AND operation=? AND request_key LIKE ? ORDER BY committed_at DESC, receipt_id DESC LIMIT 1",
    [scope.workspace_id, scope.database_incarnation, scope.backend, "_verify", "verify.chain", `step.${step.cmd}`, `${prefix}%`],
  );
  if (!rows?.length) return null;
  try {
    const r = rows[0];
    const result = JSON.parse(String(r.result_json));
    if (!isObj(result)) return null;
    return {
      receipt_id: String(r.receipt_id),
      request_key: String(r.request_key),
      intent_sha256: String(r.intent_sha256),
      canonical_intent: String(r.canonical_intent),
      result,
      committed_at: String(r.committed_at),
    };
  } catch { return null; }
}

/**
 * Permanently insert a step completion receipt into `command_receipts` using `ON CONFLICT DO NOTHING`.
 * Never mutates an existing receipt row (ADR D2A design A). If the same `request_key` already exists
 * with a different `canonical_intent` or `intent_sha256`, throws `ChainReceiptConflictError`.
 */
export async function writeStepReceipt(
  ds: DataSource,
  scope: ReceiptScope,
  chainId: string,
  step: ChainStep,
  requestKey: string,
  canonical: string,
  intentSha: string,
  result: Record<string, unknown>,
): Promise<{ receipt_id: string; duplicate: boolean }> {
  const isPg = ormDialect(ds) === "postgres";
  const candidateId = `rcp_ch_${randomBytes(12).toString("hex")}`;
  const now = new Date().toISOString();
  return runTx(ds, async (mgr) => {
    await q(
      mgr,
      isPg,
      `INSERT INTO command_receipts(workspace_id,database_incarnation,backend,project_id,namespace,operation,request_key,intent_schema_id,intent_sha256,canonical_intent,result_json,committed_at,contract_id,receipt_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(workspace_id,database_incarnation,backend,project_id,namespace,operation,request_key) DO NOTHING`,
      [scope.workspace_id, scope.database_incarnation, scope.backend, "_verify", "verify.chain", `step.${step.cmd}`, requestKey, "verify.chain.step/1", intentSha, canonical, JSON.stringify(result), now, WORKFLOW_FORMAT, candidateId],
    );
    const rows = await q(
      mgr,
      isPg,
      "SELECT receipt_id, intent_sha256, canonical_intent FROM command_receipts WHERE workspace_id=? AND database_incarnation=? AND backend=? AND project_id=? AND namespace=? AND operation=? AND request_key=?",
      [scope.workspace_id, scope.database_incarnation, scope.backend, "_verify", "verify.chain", `step.${step.cmd}`, requestKey],
    );
    const stored = rows?.[0];
    if (!stored) throw new Error(`failed to read back committed chain receipt for ${requestKey}`);
    if (String(stored.intent_sha256) !== intentSha || String(stored.canonical_intent) !== canonical) {
      throw new ChainReceiptConflictError(
        `receipt conflict on request_key "${requestKey}": existing committed canonical intent differs (stored sha=${String(stored.intent_sha256).slice(0, 12)}, attempted sha=${intentSha.slice(0, 12)})`,
      );
    }
    const storedId = String(stored.receipt_id);
    return { receipt_id: storedId, duplicate: storedId !== candidateId };
  });
}

/**
 * Capture the on-disk frozen artifact produced by a step (material / spec / portable / tree-spec)
 * so `--resume` and unchanged `prepare` verify exact content sha256 and version before reuse.
 */
export function captureFrozenArtifact(
  home: string,
  cmd: ChainStepCmd,
  subOut: Record<string, unknown>,
  resolved: Record<string, unknown>,
): FrozenArtifactBinding | null {
  if (cmd === "submit" && typeof subOut.material_id === "string" && subOut.material_id) {
    const p = join(home, "verify", "materials", subOut.material_id, "material.json");
    if (existsSync(p)) {
      return { kind: "material", id: subOut.material_id, path: p, sha256: sha256(readFileSync(p)) };
    }
  }
  if ((cmd === "prepare" || cmd === "import-portable") && typeof subOut.spec_id === "string" && subOut.spec_id) {
    const p = join(home, "verify", "specs", subOut.spec_id, "spec.json");
    if (existsSync(p)) {
      const bytes = readFileSync(p);
      let version = typeof subOut.spec_version === "number" ? subOut.spec_version : undefined;
      if (version === undefined) {
        try {
          const parsed = JSON.parse(bytes.toString("utf8"));
          if (typeof parsed?.spec_version === "number") version = parsed.spec_version;
        } catch { /* ignore */ }
      }
      return {
        kind: "spec",
        id: subOut.spec_id,
        path: p,
        sha256: sha256(bytes),
        ...(version !== undefined ? { version } : {}),
      };
    }
  }
  if (cmd === "export-portable") {
    const p = typeof subOut.out === "string" && subOut.out ? subOut.out : typeof resolved.out === "string" ? resolved.out : "";
    if (p && existsSync(p)) {
      return {
        kind: "portable",
        id: String(subOut.spec_id ?? resolved.spec ?? ""),
        path: p,
        sha256: sha256(readFileSync(p)),
        ...(typeof subOut.spec_version === "number" ? { version: subOut.spec_version } : {}),
      };
    }
  }
  if (cmd === "tree-prepare" && typeof subOut.tree_spec_id === "string" && subOut.tree_spec_id) {
    const p = join(home, "verify", "trees", `${subOut.tree_spec_id}.json`);
    if (existsSync(p)) {
      const bytes = readFileSync(p);
      let version = typeof subOut.tree_spec_version === "number" ? subOut.tree_spec_version : undefined;
      if (version === undefined) {
        try {
          const parsed = JSON.parse(bytes.toString("utf8"));
          if (typeof parsed?.tree_spec_version === "number") version = parsed.tree_spec_version;
        } catch { /* ignore */ }
      }
      return {
        kind: "tree-spec",
        id: subOut.tree_spec_id,
        path: p,
        sha256: sha256(bytes),
        ...(version !== undefined ? { version } : {}),
      };
    }
  }
  return null;
}

/** Verify that a receipt's bound frozen artifact still exists with exact matching sha256 and version. */
export function verifyFrozenArtifact(binding: unknown): { ok: boolean; reason?: string } {
  if (!isObj(binding)) return { ok: true };
  const path = typeof binding.path === "string" ? binding.path : "";
  const expectedSha = typeof binding.sha256 === "string" ? binding.sha256 : "";
  const kind = typeof binding.kind === "string" ? binding.kind : "";
  if (!path || !expectedSha) return { ok: false, reason: "incomplete frozen artifact binding" };
  if (!existsSync(path)) return { ok: false, reason: `frozen artifact missing: ${path}` };
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch { return { ok: false, reason: `frozen artifact unreadable: ${path}` }; }
  const actualSha = sha256(bytes);
  if (actualSha !== expectedSha) {
    return { ok: false, reason: `frozen artifact digest mismatch (${actualSha.slice(0, 12)} !== ${expectedSha.slice(0, 12)})` };
  }
  if (typeof binding.version === "number" && (kind === "spec" || kind === "tree-spec")) {
    try {
      const parsed = JSON.parse(bytes.toString("utf8"));
      const actualVer = kind === "spec" ? parsed?.spec_version : parsed?.tree_spec_version;
      if (actualVer !== binding.version) {
        return { ok: false, reason: `frozen artifact version mismatch (${String(actualVer)} !== ${binding.version})` };
      }
    } catch {
      return { ok: false, reason: `frozen artifact JSON invalid: ${path}` };
    }
  }
  return { ok: true };
}

/**
 * Record a run (or tree run) into `verifier_runs` and optionally degrade the instance on FAIL
 * (#94 item 4④) atomically inside ONE `runTx` transaction so partial failure never leaves a
 * half-written `verifier_runs` row without its corresponding state transition.
 */
export async function recordRunAndMaybeDegrade(
  ds: DataSource,
  opts: {
    instanceId: string;
    runId: string;
    specId: string;
    specVersion: number;
    verdict: string;
    payloadSha256?: string;
    archiveSha256?: string;
    engineVersion: string;
    degradeOnFail?: { to: "stale" | "active"; reason: string };
  },
): Promise<{
  instance_id: string;
  run_id: string;
  run_recorded: boolean;
  verdict: string;
  degraded: boolean;
  previous_state?: string;
  state?: string;
}> {
  const normVerdict = opts.verdict.toLowerCase();
  const now = new Date().toISOString();

  return runTx(ds, async (mgr) => {
    const isPg = mgr.connection.options.type === "postgres";
    const inst = await q(mgr, isPg, `SELECT id, state FROM verifier_instances WHERE id=?${isPg ? " FOR UPDATE" : ""}`, [opts.instanceId]);
    if (!inst?.length) throw new Error(`verifier instance not found: ${opts.instanceId}`);

    let runRecorded = false;
    const dup = await q(mgr, isPg, "SELECT id, instance_id FROM verifier_runs WHERE id=?", [opts.runId]);
    if (dup?.length) {
      if (String(dup[0].instance_id) !== opts.instanceId) {
        throw new Error(`run ${opts.runId} is already recorded under instance ${dup[0].instance_id}`);
      }
    } else {
      await q(
        mgr,
        isPg,
        "INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,payload_sha256,archive_sha256,executor,engine_version,created,spec_id,spec_version) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        [opts.runId, opts.instanceId, normVerdict, now, opts.payloadSha256 ?? "", opts.archiveSha256 ?? "", "verify-chain", opts.engineVersion, now, opts.specId, opts.specVersion],
      );
      runRecorded = true;
    }

    if (normVerdict === "fail" && opts.degradeOnFail) {
      const tr = await verifierInstanceTransitionInTx(mgr, {
        id: opts.instanceId,
        to: opts.degradeOnFail.to,
        reason: opts.degradeOnFail.reason,
        now,
      });
      return {
        instance_id: opts.instanceId,
        run_id: opts.runId,
        run_recorded: runRecorded,
        verdict: normVerdict,
        degraded: tr.changed,
        previous_state: tr.previous_state,
        state: tr.state,
      };
    }

    return {
      instance_id: opts.instanceId,
      run_id: opts.runId,
      run_recorded: runRecorded,
      verdict: normVerdict,
      degraded: false,
    };
  });
}

/** Generate a D11 `ygl-workflow/1` review chain file for a graduated spec. */
export function writeGraduatedWorkflowPlan(
  filePath: string,
  opts: { specId: string; dbPath: string; instanceId?: string; noArchive?: boolean },
): string {
  mkdirSync(dirname(filePath), { recursive: true });
  const plan = {
    format: WORKFLOW_FORMAT,
    name: `graduated-${opts.specId}`,
    mode: "patrol",
    steps: [
      {
        id: "review",
        cmd: "run" as const,
        args: { spec: opts.specId, db: opts.dbPath, ...(opts.noArchive !== false ? { no_archive: true } : {}) },
      },
    ],
    ...(opts.instanceId ? { on_fail: { instance_id: opts.instanceId, degrade_to: "stale" as const, reason: `graduated review failed for ${opts.specId}` } } : {}),
  };
  writeFileSync(filePath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  return filePath;
}

function resolveArgValue(
  key: string,
  val: unknown,
  planDir: string,
  outputs: Map<string, Record<string, unknown>>,
): unknown {
  if (typeof val === "string") {
    if (val.startsWith("@")) {
      const m = REF_RE.exec(val);
      if (m) {
        const prev = outputs.get(m[1]);
        const resolved = prev?.[m[2]];
        if (resolved === undefined || resolved === null) {
          throw new Error(`unresolved step reference ${val}: step "${m[1]}" did not emit "${m[2]}"`);
        }
        return resolved;
      }
    }
    if (PATH_KEYS.has(key) && val && !isAbsolute(val) && !val.includes("=")) {
      return resolve(planDir, val);
    }
    if (key === "db" && val.includes("=")) {
      const eq = val.indexOf("=");
      const p = val.slice(eq + 1);
      return `${val.slice(0, eq)}=${isAbsolute(p) ? p : resolve(planDir, p)}`;
    }
    return val;
  }
  if (Array.isArray(val)) return val.map((x) => resolveArgValue(key, x, planDir, outputs));
  return val;
}

/**
 * Hash a step's resolved arguments, referenced input files, AND any referenced frozen artifacts
 * under `$YGL_HOME/verify/{materials,specs,trees}` so downstream steps automatically invalidate
 * and re-execute whenever an upstream frozen spec/material/tree changes on disk.
 */
function stepInputHash(home: string, cmd: ChainStepCmd, resolved: Record<string, unknown>): string {
  const fileHashes: Record<string, string> = {};
  for (const [k, v] of Object.entries(resolved)) {
    if (!PATH_KEYS.has(k) || k === "out") continue;
    const list = Array.isArray(v) ? v : [v];
    for (const item of list) {
      if (typeof item !== "string") continue;
      const p = k === "db" && item.includes("=") ? item.slice(item.indexOf("=") + 1) : item;
      if (p && existsSync(p)) {
        try { fileHashes[`${k}:${p}`] = sha256(readFileSync(p)); } catch { /* dir or unreadable */ }
      }
    }
  }
  // Bind referenced frozen artifact bytes into downstream step intent hashes
  // (for material.json, exclude wall-clock `created` so unchanged re-submit keeps unchanged prepare stable)
  const frozenRefs: Record<string, string> = {};
  if (typeof resolved.material === "string" && resolved.material) {
    const mp = join(home, "verify", "materials", resolved.material, "material.json");
    if (existsSync(mp)) {
      try {
        const raw = readFileSync(mp);
        let digest = sha256(raw);
        try {
          const parsed = JSON.parse(raw.toString("utf8"));
          if (isObj(parsed)) {
            const sem = { ...parsed };
            delete sem.created;
            digest = sha256(jcsCanonical(sem));
          }
        } catch { /* fall back to raw bytes */ }
        frozenRefs[`material:${resolved.material}`] = digest;
      } catch { /* ignore */ }
    }
  }
  if (typeof resolved.spec === "string" && resolved.spec) {
    const sp = join(home, "verify", "specs", resolved.spec, "spec.json");
    if (existsSync(sp)) try { frozenRefs[`spec:${resolved.spec}`] = sha256(readFileSync(sp)); } catch { /* ignore */ }
  }
  if (typeof resolved.tree_spec === "string" && resolved.tree_spec) {
    const tp = join(home, "verify", "trees", `${resolved.tree_spec}.json`);
    if (existsSync(tp)) try { frozenRefs[`tree_spec:${resolved.tree_spec}`] = sha256(readFileSync(tp)); } catch { /* ignore */ }
  }
  return sha256(jcsCanonical({ cmd, args: resolved, files: fileHashes, frozen: frozenRefs }));
}

function isGraphGroupStep(plan: WorkflowPlan, step: ChainStep, resolved: Record<string, unknown>): boolean {
  return plan.plan_kind === "graph"
    && step.cmd === "run"
    && Array.isArray(step.args.children)
    && step.args.children.length > 0
    && resolved.db === undefined;
}

const VALID_AGGREGATE_OPS = new Set(["all_pass", "seq", "first_decisive"]);
const QUORUM_RE = /^quorum\(\s*(\d+)\s*\)$/;
const COUNT_FAIL_RE = /^count_fail\(\s*(\d+)\s*\)$/;

function normalizeAggregateOp(raw: unknown): { op?: string; contractVersion?: TreeContractVersion; error?: string } {
  const op = raw === undefined || raw === null || raw === "" ? "all_pass" : String(raw).trim();
  if (VALID_AGGREGATE_OPS.has(op)) {
    const contractVersion: TreeContractVersion = op === "seq" || op === "first_decisive" ? "1.3" : "1.2";
    return { op, contractVersion };
  }
  const qm = QUORUM_RE.exec(op);
  if (qm && Number(qm[1]) >= 1) {
    return { op: `quorum(${Number(qm[1])})`, contractVersion: "1.3" };
  }
  const cfm = COUNT_FAIL_RE.exec(op);
  if (cfm) {
    return { op: `count_fail(${Number(cfm[1])})`, contractVersion: "1.3" };
  }
  return { error: `unsupported aggregate operator "${op}" (allowed: all_pass|quorum(k)|count_fail(n)|seq|first_decisive)` };
}

function collectGraphChildReports(
  step: ChainStep,
  outputs: Map<string, Record<string, unknown>>,
): Array<{ node_id: string; run_id: string; spec_id: string; verdict: string; payload_sha256: string }> {
  const rawRefs = Array.isArray(step.args.children) ? step.args.children : [];
  const list: Array<{ node_id: string; run_id: string; spec_id: string; verdict: string; payload_sha256: string }> = [];
  for (const r of rawRefs) {
    if (typeof r !== "string") continue;
    const m = REF_RE.exec(r);
    if (!m) continue;
    const childId = m[1];
    const co = outputs.get(childId);
    if (!co) throw new Error(`missing upstream child report for "${childId}"`);
    list.push({
      node_id: childId,
      run_id: String(co.run_id ?? co.tree_run_id ?? ""),
      spec_id: String(co.spec_id ?? co.tree_spec_id ?? ""),
      verdict: toTreeVerdict(String(co.overall ?? co.verdict ?? "")),
      payload_sha256: String(co.payload_sha256 ?? co.verdict_digest ?? ""),
    });
  }
  return list;
}

function buildStepInvocation(step: ChainStep, a: Record<string, unknown>): { action: string; rest: string[]; flags: Record<string, unknown> } {
  const str = (k: string) => (a[k] === undefined || a[k] === null ? undefined : String(a[k]));
  switch (step.cmd) {
    case "submit":
      return { action: "submit", rest: [], flags: { title: str("title"), text: str("text"), ...(a.attach ? { attach: a.attach } : {}), ...(a.meta_repo ? { "meta-repo": str("meta_repo") } : {}), ...(a.no_meta ? { "no-meta": true } : {}), ...(a.clause_pattern ? { "clause-pattern": str("clause_pattern") } : {}) } };
    case "prepare":
      return { action: "prepare", rest: str("material") ? [str("material")!] : [], flags: { candidates: str("candidates"), reviews: str("reviews"), db: str("db"), "as-of": str("as_of"), ...(a.spec_version !== undefined ? { "spec-version": a.spec_version } : {}), ...(a.title ? { title: str("title") } : {}), ...(a.domain ? { domain: str("domain") } : {}), ...(a.meta_repo ? { "meta-repo": str("meta_repo") } : {}), ...(a.no_meta ? { "no-meta": true } : {}), ...(a.candidates_author ? { "candidates-author": str("candidates_author") } : {}), ...(a.reviews_author ? { "reviews-author": str("reviews_author") } : {}) } };
    case "export-portable":
      return { action: "export", rest: str("spec") ? [str("spec")!] : [], flags: { portable: true, ...(a.out ? { out: str("out") } : {}) } };
    case "import-portable":
      return { action: "import", rest: str("file") ? [str("file")!] : [], flags: {} };
    case "run":
      return { action: "run", rest: str("spec") ? [str("spec")!] : [], flags: { db: a.db, ...(a.submission ? { submission: str("submission") } : {}), ...(a.provenance ? { provenance: str("provenance") } : {}), ...(a.no_archive === true ? { "no-archive": true } : {}), ...(a.spec_version !== undefined ? { "spec-version": a.spec_version } : {}), ...(a.instance ? { instance: str("instance") } : {}), ...(a.holder ? { holder: str("holder") } : {}), ...(a.op_id ? { "op-id": str("op_id") } : {}) } };
    case "tree-prepare":
      return { action: "tree", rest: ["prepare", ...(str("material") ? [str("material")!] : [])], flags: { ...(a.pinned ? { pinned: a.pinned } : {}) } };
    case "tree-run":
      return { action: "tree", rest: ["run", ...(str("tree_spec") ? [str("tree_spec")!] : [])], flags: { db: a.db, ...(a.target ? { target: str("target") } : {}), ...(a.provenance ? { provenance: str("provenance") } : {}), ...(a.no_archive === true ? { "no-archive": true } : {}), ...(a.instance ? { instance: str("instance") } : {}) } };
    case "graduate":
      return { action: "graduate", rest: str("spec") ? [str("spec")!] : [], flags: { ...(a.min_runs !== undefined ? { "min-runs": a.min_runs } : {}), ...(a.min_span_days !== undefined ? { "min-span-days": a.min_span_days } : {}), ...(a.every !== undefined ? { every: a.every } : {}), ...(a.schedule === true ? { schedule: true } : {}), ...(a.db ? { db: str("db") } : {}), ...(a.chain ? { chain: str("chain") } : {}), ...(a.instance ? { instance: str("instance") } : {}) } };
  }
}

export type VerifySubcommandRunner = (env: Env, action: string, rest: string[], args: any) => number | Promise<number>;

export async function runVerifyChain(
  env: Env,
  rest: string[],
  args: any,
  runVerifySub: VerifySubcommandRunner,
): Promise<number> {
  const { ctx } = env;
  const f = args.flags ?? {};
  const pre = chainPreflight(rest, f);
  if (pre) { bad(ctx, pre); return 2; }

  const loaded = parseWorkflowPlan(String(rest[0]));
  if (loaded.error || !loaded.parsed) { bad(ctx, loaded.error || "invalid workflow plan"); return loaded.code ?? 2; }
  const { plan, planPath, planDir, chainId } = loaded.parsed;
  const resume = f.resume === true;
  const draft = f.draft === true;
  const until = typeof f.until === "string" ? f.until.trim() : "";

  let stopIdx = plan.steps.length - 1;
  if (until) {
    stopIdx = plan.steps.findIndex((s) => s.id === until);
    if (stopIdx < 0) { bad(ctx, `unknown --until step: ${until} (available: ${plan.steps.map((s) => s.id).join(", ")})`); return 2; }
  }
  const activeSteps = plan.steps.slice(0, stopIdx + 1);

  // #94 item 4③: unified execution-boundary guard refuses all construction steps in PG mode.
  if (env.pgUrl) {
    const forbidden = activeSteps.find((s) => isConstructionStepCmd(s.cmd));
    if (forbidden) {
      bad(ctx, `PG mode does not permit construction step "${forbidden.id}" (${forbidden.cmd}, boundary=${STEP_BOUNDARY[forbidden.cmd]}); run construction on SQLite and carry frozen specs via export-portable / import-portable (#94 item 4)`);
      return 2;
    }
  }

  const ds = await workspaceOrm(env);
  let scope: ReceiptScope;
  try {
    scope = await workspaceReceiptScope(ds);
  } catch (e: any) {
    bad(ctx, e?.message || String(e));
    return 1;
  }

  if (draft) {
    const preview: Array<Record<string, unknown>> = [];
    for (const step of activeSteps) {
      const existing = await readLatestReceiptForStepPrefix(ds, scope, chainId, step);
      const artifactOk = existing ? verifyFrozenArtifact(existing.result?.frozen_artifact).ok : false;
      preview.push({
        id: step.id,
        cmd: step.cmd,
        boundary: STEP_BOUNDARY[step.cmd],
        has_receipt: !!existing,
        receipt_id: existing?.receipt_id ?? null,
        artifact_consistent: existing ? artifactOk : null,
        action: resume && existing && artifactOk ? "would_resume" : "would_run",
      });
    }
    const payload = { draft: true, format: plan.format, plan_kind: plan.plan_kind, name: plan.name, chain_id: chainId, plan_path: planPath, until: until || null, steps: preview };
    if (ctx.json) emitJson(ctx, payload, 2);
    else {
      out(ctx, `  draft chain ${plan.name} (${chainId.slice(0, 12)})`);
      for (const s of preview) out(ctx, paint(C.dim, `    ${s.id} [${s.cmd}] ${s.action}`, ctx.color));
    }
    return 0;
  }

  const outputs = new Map<string, Record<string, unknown>>();
  const stepResults: Array<Record<string, unknown>> = [];
  const degradedInstances: Array<Record<string, unknown>> = [];
  let lastVerdict: string | null = null;

  for (const step of activeSteps) {
    let resolved: Record<string, unknown>;
    try {
      resolved = Object.fromEntries(Object.entries(step.args).map(([k, v]) => [k, resolveArgValue(k, v, planDir, outputs)]));
    } catch (e: any) {
      bad(ctx, `chain step ${step.id}: ${e?.message || e}`);
      return 1;
    }

    const isGroup = isGraphGroupStep(plan, step, resolved);
    let groupChildReports: Array<{ node_id: string; run_id: string; spec_id: string; verdict: string; payload_sha256: string }> | undefined;
    if (isGroup) {
      try {
        groupChildReports = collectGraphChildReports(step, outputs);
      } catch (e: any) {
        bad(ctx, `chain step ${step.id}: ${e?.message || e}`);
        return 1;
      }
    }

    const inputSha = isGroup
      ? sha256(jcsCanonical({ cmd: "aggregate", args: resolved, child_reports: groupChildReports }))
      : stepInputHash(env.home, step.cmd, resolved);
    const baseCanonical = jcsCanonical({ chain_id: chainId, step_id: step.id, cmd: step.cmd, input_sha256: inputSha });
    const baseIntentSha = sha256(baseCanonical);
    const priorReceipts = await readStepReceipts(ds, scope, chainId, step, baseIntentSha);

    let reusable: StoredStepReceipt | null = null;
    let driftReceipt: StoredStepReceipt | null = null;
    for (const prev of priorReceipts) {
      const sameInput = prev.result?.input_sha256 === inputSha && prev.result?.rc === 0;
      const primaryOk = prev.request_key !== stepRequestKey(chainId, step.id, baseIntentSha)
        || (prev.intent_sha256 === baseIntentSha && prev.canonical_intent === baseCanonical);
      if (!sameInput || !primaryOk) continue;

      // Require frozen-artifact binding integrity (existence + sha256 + version) before any reuse!
      const hasBinding = isObj(prev.result?.frozen_artifact);
      const artifactCheck = verifyFrozenArtifact(prev.result?.frozen_artifact);
      if (!artifactCheck.ok) {
        if (!driftReceipt) driftReceipt = prev;
        continue;
      }
      if (resume) {
        reusable = prev;
        break;
      }
      if (step.cmd === "prepare" && hasBinding && artifactCheck.ok) {
        reusable = prev;
        break;
      }
    }

    if (reusable) {
      const reusedOut = isObj(reusable.result?.output) ? (reusable.result.output as Record<string, unknown>) : {};
      outputs.set(step.id, reusedOut);
      const status = resume ? "resumed" : "unchanged";
      stepResults.push({
        id: step.id,
        cmd: step.cmd,
        status,
        rc: 0,
        receipt_id: reusable.receipt_id,
        output: reusedOut,
        ...(isObj(reusable.result?.frozen_artifact) ? { frozen_artifact: reusable.result.frozen_artifact } : {}),
      });
      if (typeof reusedOut.overall === "string") lastVerdict = reusedOut.overall;
      else if (typeof reusedOut.verdict === "string" && step.cmd === "tree-run") lastVerdict = reusedOut.verdict;
      continue;
    }

    let rc = 0;
    let subOut: Record<string, unknown> = {};
    let errMsg = "";
    if (isGroup && groupChildReports) {
      // D11 §4.5 group node: aggregate upstream child reports via canonical `aggregateTreeVerdict` (no duplicate verdict logic).
      const agg = normalizeAggregateOp(resolved.aggregate);
      if (agg.error || !agg.op || !agg.contractVersion) {
        rc = 2;
        errMsg = agg.error || "invalid aggregate operator";
      } else {
        const overall = aggregateTreeVerdict(agg.op, groupChildReports.map((c) => c.verdict), agg.contractVersion);
        const verdictDigest = sha256(jcsCanonical({
          node_id: step.id,
          spec_id: String(resolved.spec ?? "aggregate"),
          aggregate: agg.op,
          overall,
          children: groupChildReports,
        }));
        const aggRunId = `agg_${sha256(`${verdictDigest}|${Date.now()}|${randomBytes(6).toString("hex")}`).slice(0, 12)}`;
        subOut = {
          node_id: step.id,
          spec_id: String(resolved.spec ?? "aggregate"),
          spec_version: 1,
          ...(resolved.pack ? { pack: String(resolved.pack) } : {}),
          aggregate: agg.op,
          overall,
          verdict: overall,
          run_id: aggRunId,
          verdict_digest: verdictDigest,
          payload_sha256: verdictDigest,
          children: groupChildReports,
        };
      }
    } else {
      // Invoke existing verify subcommand (chain performs zero verdict logic itself)
      const inv = buildStepInvocation(step, resolved);
      const captured: unknown[] = [];
      const capErrors: string[] = [];
      const subEnv = {
        ...env,
        ctx: { json: true, color: false, quiet: true, emitJson: (p: unknown) => captured.push(p), failJson: (m: string) => capErrors.push(m) },
      } as Env;
      rc = await runVerifySub(subEnv, inv.action, inv.rest, { flags: inv.flags });
      subOut = isObj(captured[0]) ? (captured[0] as Record<string, unknown>) : {};
      if (rc !== 0) {
        const diag = Array.isArray(subOut.diagnostics) ? subOut.diagnostics.map((d: any) => d?.message || String(d)).join("; ") : "";
        errMsg = capErrors[0] || String(subOut.error ?? (diag ? `${String(subOut.verdict ?? "failed")}: ${diag}` : `step exited rc=${rc}`));
      }
    }

    if (rc !== 0) {
      const failPayload = { ok: false, format: plan.format, plan_kind: plan.plan_kind, name: plan.name, chain_id: chainId, failed_step: step.id, rc, error: errMsg, steps: [...stepResults, { id: step.id, cmd: step.cmd, status: "error", rc, error: errMsg, output: subOut }] };
      if (ctx.json) emitJson(ctx, failPayload, 2);
      else bad(ctx, `chain step ${step.id} (${step.cmd}) failed (rc=${rc}): ${errMsg}`);
      return rc;
    }

    outputs.set(step.id, subOut);
    const frozenArtifact = captureFrozenArtifact(env.home, step.cmd, subOut, resolved);
    const stepVerdict = step.cmd === "run" ? String(subOut.overall ?? "") : step.cmd === "tree-run" ? String(subOut.verdict ?? "") : "";
    if (stepVerdict) lastVerdict = stepVerdict;

    let failAction: Record<string, unknown> | undefined;
    // #94 item 4④: on FAIL review, atomically write back to verifier_runs and degrade the bound instance.
    const targetInstance = typeof resolved.record_instance === "string" ? resolved.record_instance : plan.on_fail?.instance_id;
    if ((step.cmd === "run" || step.cmd === "tree-run") && stepVerdict === "FAIL" && targetInstance) {
      const degradeTo = plan.on_fail?.degrade_to ?? "stale";
      const reason = plan.on_fail?.reason ?? `verify chain ${plan.name} step ${step.id} reported FAIL`;
      try {
        failAction = await recordRunAndMaybeDegrade(ds, {
          instanceId: targetInstance,
          runId: String(subOut.run_id ?? subOut.tree_run_id ?? `${chainId.slice(0, 12)}_${step.id}`),
          specId: String(subOut.spec_id ?? subOut.tree_spec_id ?? ""),
          specVersion: Number(subOut.spec_version ?? 1),
          verdict: "FAIL",
          payloadSha256: String(subOut.payload_sha256 ?? subOut.verdict_digest ?? ""),
          archiveSha256: String((subOut.archive as any)?.archive_sha256 ?? ""),
          engineVersion: String(env.version ?? "unknown"),
          degradeOnFail: { to: degradeTo, reason },
        });
        degradedInstances.push(failAction);
      } catch (e: any) {
        bad(ctx, `chain step ${step.id} fail writeback/degradation failed: ${e?.message || e}`);
        return 1;
      }
    }

    // Preserve prior immutable receipts forever: if an existing receipt already occupies the base
    // request_key (e.g., re-run without --resume or recovery after frozen artifact drift), mint a
    // distinct append-only recovery/reexec key with its own canonical intent instead of overwriting.
    const baseOccupied = priorReceipts.some((r) => r.request_key === stepRequestKey(chainId, step.id, baseIntentSha));
    let writeKey = stepRequestKey(chainId, step.id, baseIntentSha);
    let writeCanonical = baseCanonical;
    let writeIntentSha = baseIntentSha;
    if (baseOccupied) {
      const artifactTag = frozenArtifact ? frozenArtifact.sha256.slice(0, 12) : sha256(JSON.stringify(subOut)).slice(0, 12);
      const genTag = `${artifactTag}_${priorReceipts.length + 1}`;
      writeKey = stepRequestKey(chainId, step.id, baseIntentSha, genTag);
      writeCanonical = jcsCanonical({
        chain_id: chainId,
        step_id: step.id,
        cmd: step.cmd,
        input_sha256: inputSha,
        reexec_seq: priorReceipts.length + 1,
        ...(driftReceipt ? { recovered_from: driftReceipt.receipt_id } : {}),
        ...(frozenArtifact ? { frozen_sha256: frozenArtifact.sha256, ...(frozenArtifact.version !== undefined ? { frozen_version: frozenArtifact.version } : {}) } : {}),
      });
      writeIntentSha = sha256(writeCanonical);
    }

    const written = await writeStepReceipt(ds, scope, chainId, step, writeKey, writeCanonical, writeIntentSha, {
      chain_id: chainId,
      step_id: step.id,
      cmd: step.cmd,
      rc: 0,
      verdict: stepVerdict || null,
      input_sha256: inputSha,
      output: subOut,
      ...(frozenArtifact ? { frozen_artifact: frozenArtifact } : {}),
      ...(failAction ? { on_fail: failAction } : {}),
    });
    stepResults.push({
      id: step.id,
      cmd: step.cmd,
      status: "executed",
      rc: 0,
      receipt_id: written.receipt_id,
      output: subOut,
      ...(frozenArtifact ? { frozen_artifact: frozenArtifact } : {}),
      ...(failAction ? { on_fail: failAction } : {}),
    });
  }

  const payload = {
    ok: true,
    format: plan.format,
    plan_kind: plan.plan_kind,
    name: plan.name,
    chain_id: chainId,
    plan_path: planPath,
    until: until || null,
    verdict: lastVerdict,
    steps: stepResults,
    ...(degradedInstances.length ? { degraded_instances: degradedInstances } : {}),
  };
  if (ctx.json) emitJson(ctx, payload, 2);
  else {
    out(ctx, `  ✓ chain ${plan.name} (${chainId.slice(0, 12)})${lastVerdict ? `  verdict=${lastVerdict}` : ""}`);
    for (const s of stepResults) out(ctx, paint(C.dim, `    ${s.id} [${s.cmd}] ${s.status}  receipt=${s.receipt_id}`, ctx.color));
    for (const d of degradedInstances) out(ctx, paint(C.yellow, `    ! instance ${d.instance_id} degraded: ${d.previous_state} → ${d.state}`, ctx.color));
  }
  return 0;
}
