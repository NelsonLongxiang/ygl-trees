/**
 * 树验证契约 v1.2 / v1.3 纯 TS 实现（#518 S6，按 #94 第 3 项裁定，只改 TS）。
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { jcsCanonical } from "./jcs";

export const TREE_CONTRACT_VERSIONS = ["1.2", "1.3"] as const;
export type TreeContractVersion = (typeof TREE_CONTRACT_VERSIONS)[number];
export type TreeNodeSeverity = "block" | "warn";

export interface TreeStrategySpec {
  node_id: string;
  precondition: string;
  success_when: string;
  switch_on: string;
}

export interface TreeSpecNode {
  id: string;
  kind: "leaf" | "group";
  spec_id?: string;
  spec_version?: number;
  db?: string;
  aggregate?: string;
  children?: string[];
  severity?: TreeNodeSeverity;
  strategies?: TreeStrategySpec[];
}

export interface TreeSpec {
  tree_spec_id: string;
  tree_spec_version: 1;
  tree_contract_version?: TreeContractVersion;
  tree_spec_sha256: string;
  source_material_id: string;
  title: string;
  created: string;
  root: string;
  nodes: TreeSpecNode[];
  pinned: Record<string, string>;
  target?: { kind: string; id: string; sha256?: string };
  subject?: { repo: string; commit: string };
  engine_version?: string;
  corpus_version?: string;
  contract_version?: string;
}

export interface TreeBlockingProjection {
  blocked: boolean;
  root_severity: TreeNodeSeverity;
  blocking_nodes: string[];
  warning_nodes: string[];
}

const sha256 = (buf: Buffer | string): string => createHash("sha256").update(buf).digest("hex");
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const STRATEGY_FIELDS = ["precondition", "success_when", "switch_on"] as const;
const FIVE_VALUES = new Set(["PASS", "FAIL", "STALE", "NEUTRALIZED", "INFRA_BLOCKED"]);

export function treeContractVersionOf(spec: Pick<TreeSpec, "tree_contract_version">): TreeContractVersion {
  return spec.tree_contract_version === "1.3" ? "1.3" : "1.2";
}

function unknownAggError(id: string, named: string, ver: TreeContractVersion, needs13 = false): string {
  const hint = needs13
    ? 'want all_pass|count_fail|quorum(N) in 1.2; set tree_contract_version: "1.3" for count_fail(k)|seq|first_decisive'
    : ver === "1.3"
      ? "want all_pass|count_fail|count_fail(k)|quorum(N)|seq|first_decisive"
      : "want all_pass|count_fail|quorum(N)";
  return `group ${id}: unknown ${named} (${hint} — 'op' aliases 'aggregate')`;
}

export function validateTreeSpec(
  raw: any,
  materialId: string,
  title: string,
  specExists: (id: string) => boolean,
): { spec?: TreeSpec; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "tree spec must be a JSON object" };
  if (raw.tree_spec_version !== 1) return { error: "tree_spec_version must be 1" };

  let explicitVer: TreeContractVersion | undefined;
  if (raw.tree_contract_version !== undefined) {
    if (raw.tree_contract_version !== "1.2" && raw.tree_contract_version !== "1.3") {
      return { error: `unsupported tree_contract_version: ${JSON.stringify(raw.tree_contract_version)} (supported: 1.2, 1.3)` };
    }
    explicitVer = raw.tree_contract_version;
  }
  const ver: TreeContractVersion = explicitVer ?? "1.2";
  if (typeof raw.root !== "string" || !raw.root) return { error: "root must be a node id" };

  let target: { kind: string; id: string; sha256?: string } | undefined;
  if (raw.target !== undefined) {
    if (!raw.target || typeof raw.target !== "object") return { error: "target must be {kind,id[,sha256]}" };
    if (typeof raw.target.kind !== "string" || !raw.target.kind) return { error: "target.kind required" };
    if (typeof raw.target.id !== "string" || !raw.target.id) return { error: "target.id required" };
    if (raw.target.sha256 !== undefined && (typeof raw.target.sha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(raw.target.sha256))) {
      return { error: "target.sha256 must be sha256:<64hex>" };
    }
    target = { kind: raw.target.kind, id: raw.target.id, ...(raw.target.sha256 ? { sha256: raw.target.sha256 } : {}) };
  }
  if (!Array.isArray(raw.nodes) || !raw.nodes.length) return { error: "nodes must be a non-empty array" };

  const nodes: TreeSpecNode[] = [];
  const byId = new Map<string, TreeSpecNode>();
  for (const n of raw.nodes) {
    if (!n || typeof n !== "object") return { error: "node must be an object" };
    if (typeof n.id !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(n.id)) return { error: "bad node id: " + String(n.id) };
    if (byId.has(n.id)) return { error: "duplicate node id: " + n.id };
    const rawKind = String(n.kind ?? "");
    const kind = rawKind === "agg" ? "group" : rawKind;
    if (kind !== "leaf" && kind !== "group") return { error: `node ${n.id}: kind must be leaf|group (got: ${JSON.stringify(n.kind)})` };
    const node: TreeSpecNode = { id: n.id, kind };

    if (n.severity !== undefined) {
      if (ver !== "1.3") return { error: `node ${n.id}: severity requires tree_contract_version "1.3"` };
      if (n.severity !== "block" && n.severity !== "warn") return { error: `node ${n.id}: severity must be block|warn (got: ${JSON.stringify(n.severity)})` };
      node.severity = n.severity;
    }

    if (kind === "leaf") {
      if (typeof n.spec_id !== "string" || !n.spec_id) return { error: `leaf ${n.id}: spec_id required` };
      if (!specExists(n.spec_id)) return { error: `leaf ${n.id}: spec not found: ${n.spec_id} (prepare it first)` };
      node.spec_id = n.spec_id;
      if (Number.isInteger(n.spec_version)) node.spec_version = n.spec_version;
      if (n.db !== undefined) {
        if (typeof n.db !== "string" || !n.db) return { error: `leaf ${n.id}: db must be a snapshot path` };
        node.db = n.db;
      }
      if (n.children !== undefined) return { error: `leaf ${n.id}: children not allowed` };
      if (n.strategies !== undefined) return { error: `leaf ${n.id}: strategies not allowed` };
    } else {
      if (!Array.isArray(n.children) || (n.children as any[]).some((c) => typeof c !== "string")) {
        return { error: `group ${n.id}: children must be an array of node ids` };
      }
      if (!n.children.length) return { error: `group ${n.id}: empty group rejected (Q6)` };
      if (n.aggregate !== undefined && n.op !== undefined) {
        return { error: `group ${n.id}: both aggregate and op given — pick one (op is an alias of aggregate)` };
      }
      const aggRaw = n.aggregate !== undefined ? n.aggregate : n.op;
      const agg = String(aggRaw ?? "");
      const named = aggRaw === undefined ? "aggregate" : `${n.aggregate !== undefined ? "aggregate" : "op"} '${agg}'`;
      const qm = /^quorum\(([0-9]+)\)$/.exec(agg);
      const cfm = /^count_fail\(([0-9]+)\)$/.exec(agg);

      if (agg === "all_pass" || agg === "count_fail") {
        node.aggregate = agg;
      } else if (agg === "seq" || agg === "first_decisive") {
        if (ver !== "1.3") return { error: unknownAggError(n.id, named, ver, true) };
        node.aggregate = agg;
      } else if (qm) {
        const q = Number(qm[1]);
        if (!Number.isInteger(q) || q < 1 || q > n.children.length) return { error: `group ${n.id}: quorum(N) needs 1 <= N <= ${n.children.length}` };
        node.aggregate = `quorum(${q})`;
      } else if (cfm) {
        if (ver !== "1.3") return { error: unknownAggError(n.id, named, ver, true) };
        const k = Number(cfm[1]);
        if (!Number.isInteger(k) || k < 0 || k >= n.children.length) return { error: `group ${n.id}: count_fail(k) needs 0 <= k < ${n.children.length}` };
        node.aggregate = `count_fail(${k})`;
      } else {
        return { error: unknownAggError(n.id, named, ver) };
      }
      node.children = [...n.children];

      if (node.aggregate === "first_decisive") {
        if (!Array.isArray(n.strategies) || n.strategies.length !== node.children.length) {
          return { error: `group ${n.id}: first_decisive requires strategies[] matching children 1:1` };
        }
        const strategies: TreeStrategySpec[] = [];
        for (let i = 0; i < node.children.length; i++) {
          const s = n.strategies[i];
          const cid = node.children[i];
          if (!s || typeof s !== "object" || Array.isArray(s)) return { error: `group ${n.id}: strategies[${i}] must be an object` };
          if (s.node_id !== cid) return { error: `group ${n.id}: strategies[${i}].node_id must match children[${i}] (${cid})` };
          const entry: any = { node_id: cid };
          for (const f of STRATEGY_FIELDS) {
            const v = typeof s[f] === "string" ? s[f].trim() : "";
            if (!v || v.length > 512 || CTRL_RE.test(v)) return { error: `group ${n.id}: strategies[${i}].${f} must be a non-empty string (<=512 chars)` };
            entry[f] = v;
          }
          strategies.push(entry);
        }
        node.strategies = strategies;
      } else if (n.strategies !== undefined) {
        return { error: ver !== "1.3" ? `group ${n.id}: strategies requires tree_contract_version "1.3"` : `group ${n.id}: strategies is only allowed on first_decisive groups` };
      }
    }
    nodes.push(node);
    byId.set(node.id, node);
  }

  const seen = new Set<string>();
  const stack = new Set<string>();
  const walk = (id: string, depth: number): string | null => {
    if (depth > 16) return `tree depth exceeds 16 at node ${id} (Q7)`;
    if (stack.has(id)) return `cycle detected at node ${id}`;
    if (seen.has(id)) return `node reached twice: ${id}`;
    const n = byId.get(id);
    if (!n) return `dangling child reference: ${id}`;
    stack.add(id);
    seen.add(id);
    for (const c of n.children ?? []) {
      const err = walk(c, depth + 1);
      if (err) return err;
    }
    stack.delete(id);
    return null;
  };
  const walkErr = walk(raw.root, 0);
  if (walkErr) return { error: walkErr };
  if (seen.size !== nodes.length) {
    return { error: "unreachable node(s) from root: " + nodes.map((n) => n.id).filter((id) => !seen.has(id)).join(", ") };
  }

  const pinned: Record<string, string> = {};
  if (raw.pinned !== undefined) {
    if (!raw.pinned || typeof raw.pinned !== "object" || Array.isArray(raw.pinned)) return { error: "pinned must be an object {nodeId: sha256}" };
    for (const [nid, sha] of Object.entries(raw.pinned as Record<string, unknown>)) {
      const node = byId.get(nid);
      if (!node) return { error: `pinned target not found: ${nid}` };
      if (node.kind !== "leaf") return { error: `pinned target must be a leaf: ${nid}` };
      if (typeof sha !== "string" || !/^(?:sha256:)?[0-9a-f]{64}$/.test(sha)) {
        return { error: `pinned ${nid}: sha256 must be 64 lowercase hex chars (optionally sha256: prefix)` };
      }
      pinned[nid] = sha.startsWith("sha256:") ? sha : "sha256:" + sha;
    }
  }

  const subject = raw.subject && typeof raw.subject === "object"
    ? { repo: String(raw.subject.repo ?? ""), commit: String(raw.subject.commit ?? "") }
    : undefined;
  const digest = sha256(jcsCanonical({
    root: raw.root,
    nodes: nodes.slice().sort((a, b) => a.id.localeCompare(b.id)),
    pinned,
    target: target ?? null,
    subject: subject ?? null,
    engine_version: raw.engine_version !== undefined ? String(raw.engine_version) : null,
    corpus_version: raw.corpus_version !== undefined ? String(raw.corpus_version) : null,
    contract_version: raw.contract_version !== undefined ? String(raw.contract_version) : null,
    ...(explicitVer !== undefined ? { tree_contract_version: explicitVer } : {}),
  }));
  return {
    spec: {
      tree_spec_id: "ts_" + digest.slice(0, 12),
      tree_spec_version: 1,
      ...(explicitVer !== undefined ? { tree_contract_version: explicitVer } : {}),
      tree_spec_sha256: digest,
      source_material_id: materialId,
      title,
      created: new Date().toISOString(),
      root: raw.root,
      nodes,
      pinned,
      ...(target ? { target } : {}),
      ...(subject ? { subject } : {}),
      ...(raw.engine_version !== undefined ? { engine_version: String(raw.engine_version) } : {}),
      ...(raw.corpus_version !== undefined ? { corpus_version: String(raw.corpus_version) } : {}),
      ...(raw.contract_version !== undefined ? { contract_version: String(raw.contract_version) } : {}),
    },
  };
}

export function toTreeVerdict(reportOverall: string): string {
  const v = String(reportOverall).toUpperCase();
  return v === "PASS" || v === "FAIL" ? v : "INFRA_BLOCKED";
}

export function aggregateTreeVerdict(op: string, verdicts: string[], ver: TreeContractVersion = "1.2"): string {
  const vs = verdicts.map((v) => String(v).toUpperCase());
  const norm = (v: string) => (FIVE_VALUES.has(v) ? v : "INFRA_BLOCKED");

  if (op === "seq") {
    if (!vs.length) return "INFRA_BLOCKED";
    for (const v of vs) {
      const nv = norm(v);
      if (nv !== "PASS") return nv;
    }
    return "PASS";
  }
  if (op === "first_decisive") {
    for (const v of vs) {
      const nv = norm(v);
      if (nv !== "INFRA_BLOCKED") return nv;
    }
    return "INFRA_BLOCKED";
  }

  if (vs.includes("NEUTRALIZED")) return "NEUTRALIZED";
  if (vs.includes("STALE")) return "STALE";

  const pass = vs.filter((v) => v === "PASS").length;
  const fail = vs.filter((v) => v === "FAIL").length;
  const blocked = vs.length - pass - fail;

  const cf = /^count_fail\(([0-9]+)\)$/.exec(op);
  if (cf) {
    if (fail > Number(cf[1])) return "FAIL";
    return blocked > 0 || !vs.length ? "INFRA_BLOCKED" : "PASS";
  }

  if (op.startsWith("quorum(")) {
    const n = Number(op.slice(7, -1));
    if (ver === "1.3") {
      if (pass >= n) return blocked > 0 ? "INFRA_BLOCKED" : "PASS";
      return pass + blocked < n ? "FAIL" : "INFRA_BLOCKED";
    }
    const base = pass >= n ? "PASS" : fail > 0 || pass > 0 ? "FAIL" : "INFRA_BLOCKED";
    return base === "PASS" && blocked > 0 ? "INFRA_BLOCKED" : base;
  }

  if (fail > 0) return "FAIL";
  if (blocked > 0 || !vs.length) return "INFRA_BLOCKED";
  return "PASS";
}

export function computeBlockingProjection(
  spec: Pick<TreeSpec, "root" | "nodes">,
  reportNodes: Array<Record<string, any>>,
): TreeBlockingProjection {
  const specById = new Map(spec.nodes.map((n) => [n.id, n]));
  const repById = new Map(reportNodes.map((n) => [String(n.node_id), n]));
  const warningNodes: string[] = [];

  const evalBlocking = (id: string, inheritedWarn: boolean): boolean => {
    const sn = specById.get(id);
    const rn = repById.get(id);
    const sev: TreeNodeSeverity = inheritedWarn ? "warn" : (sn?.severity ?? "block");
    if (!rn) return false;
    rn.severity = sev;
    if (rn.skipped === true) return (rn.blocking = false);

    const kids = sn?.children ?? [];
    const kidBlocked = new Map(kids.map((cid) => [cid, evalBlocking(cid, sev === "warn")]));
    if (rn.verdict === "PASS") return (rn.blocking = false);
    if (sev === "warn") {
      warningNodes.push(id);
      return (rn.blocking = false);
    }
    if (sn?.kind === "leaf") return (rn.blocking = true);
    const blocked = sn?.aggregate === "first_decisive" && rn.selected_child
      ? kidBlocked.get(rn.selected_child) === true
      : kids.some((cid) => kidBlocked.get(cid) === true);
    return (rn.blocking = blocked);
  };

  const blocked = evalBlocking(spec.root, false);
  const blockingNodes: string[] = [];
  if (blocked) {
    const collect = (id: string): void => {
      const rn = repById.get(id);
      if (!rn?.blocking) return;
      blockingNodes.push(id);
      const sn = specById.get(id);
      if (sn?.aggregate === "first_decisive" && rn.selected_child) collect(rn.selected_child);
      else for (const cid of sn?.children ?? []) collect(cid);
    };
    collect(spec.root);
  }
  blockingNodes.sort();
  warningNodes.sort();
  return {
    blocked,
    root_severity: repById.get(spec.root)?.severity ?? "block",
    blocking_nodes: blockingNodes,
    warning_nodes: warningNodes,
  };
}

export function verifyPolicyCorpus(policiesDir: string): { ok: boolean; detail: string } {
  const files = readdirSync(policiesDir).filter((f) => f.endsWith(".json")).sort();
  const bad: string[] = [];
  let nSc = 0;
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const f of files) {
    const doc = JSON.parse(readFileSync(join(policiesDir, f), "utf8"));
    const v = validateTreeSpec(doc.tree_spec, doc.policy_id ?? f, doc.title ?? f, () => true);
    if (!v.spec) { bad.push(`${f}: ${v.error}`); continue; }
    const spec = v.spec, byId = new Map(spec.nodes.map((n) => [n.id, n])), ver = treeContractVersionOf(spec);
    for (const sc of doc.scenarios ?? []) {
      nSc++;
      const tag = `${doc.policy_id}/${sc.name}`;
      const leaves = spec.nodes.filter((node) => node.kind === "leaf");
      const input = sc.leaf_verdicts ?? {};
      const missing = leaves.filter((node) => !Object.hasOwn(input, node.id) || !FIVE_VALUES.has(input[node.id]));
      const extra = Object.keys(input).filter((id) => byId.get(id)?.kind !== "leaf");
      if (missing.length || extra.length) {
        bad.push(`${tag}: missing or invalid leaf verdicts [${missing.map((node) => node.id).join(", ")}]; unknown leaves [${extra.join(", ")}]`);
        continue;
      }
      // A negative scenario records its intended failure class independently of the aggregation expectation.
      if (sc.polarity === "negative") {
        const witness = sc.negative_witness;
        if (!witness || byId.get(witness.leaf)?.kind !== "leaf" ||
            !["FAIL", "INFRA_BLOCKED"].includes(witness.verdict) || input[witness.leaf] !== witness.verdict) {
          bad.push(`${tag}: negative witness mismatch (${witness?.leaf ?? "missing"})`);
          continue;
        }
      }
      const rows: any[] = [], selMap: Record<string, string> = {};
      const skip = (id: string) => { const n = byId.get(id); if (!n) return; rows.push({ node_id: id, kind: n.kind, verdict: "SKIPPED", skipped: true }); for (const c of n.children ?? []) skip(c); };
      const run = (id: string): string => {
        const n = byId.get(id)!;
        if (n.kind === "leaf") { const lv = String(input[id]); rows.push({ node_id: id, kind: "leaf", verdict: lv }); return lv; }
        const op = n.aggregate ?? "all_pass", kids = n.children ?? [], kvs: string[] = [];
        let sel: string | undefined;
        for (let i = 0; i < kids.length; i++) {
          const kv = run(kids[i]!); kvs.push(kv);
          if ((op === "seq" && kv !== "PASS") || (op === "first_decisive" && kv !== "INFRA_BLOCKED")) {
            if (op === "first_decisive") sel = kids[i]!;
            for (let j = i + 1; j < kids.length; j++) skip(kids[j]!);
            break;
          }
        }
        const gv = aggregateTreeVerdict(op, kvs, ver);
        if (sel) selMap[id] = sel;
        rows.push({ node_id: id, kind: "group", verdict: gv, ...(sel ? { selected_child: sel } : {}) });
        return gv;
      };
      const rv = run(spec.root), proj = computeBlockingProjection(spec, rows), exp = sc.expect ?? {};
      const skipped = rows.filter((r) => r.skipped).map((r) => r.node_id).sort();
      if (sc.polarity === "negative" && !rows.some((r) => r.node_id === sc.negative_witness.leaf && r.verdict === sc.negative_witness.verdict)) {
        bad.push(`${tag}: negative witness was not evaluated`);
      }
      if (rv !== exp.verdict) bad.push(`${tag}: verdict ${rv}!=${exp.verdict}`);
      if (proj.blocked !== exp.blocked) bad.push(`${tag}: blocked ${proj.blocked}!=${exp.blocked}`);
      if (exp.skipped && !eq(skipped, [...exp.skipped].sort())) bad.push(`${tag}: skipped mismatch`);
      if (exp.selected && !eq(selMap, exp.selected)) bad.push(`${tag}: selected mismatch`);
      if (exp.blocking_nodes && !eq(proj.blocking_nodes, [...exp.blocking_nodes].sort())) bad.push(`${tag}: blocking mismatch`);
      if (exp.warning_nodes && !eq(proj.warning_nodes, [...exp.warning_nodes].sort())) bad.push(`${tag}: warning mismatch`);
    }
  }
  return bad.length ? { ok: false, detail: bad.join(" | ") } : { ok: true, detail: `${files.length} policy group(s), ${nSc} scenario(s)` };
}
