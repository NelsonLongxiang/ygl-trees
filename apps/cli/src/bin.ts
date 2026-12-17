#!/usr/bin/env node
import { validateScope } from "../../../packages/core/text/src/scope";
import { LIBRARY_LIST_USAGE, LIBRARY_PROJECT_HELP, validateLibraryProject } from "../../../packages/ops/tools/src/library-usage";
import { checkPgWorkspace, checkBoundPgSchema, bindPgWorkspace, verifyPgBinding, pgFailure, PgCapabilityError, requirePgColumns, requirePgSchemaVersion } from "../../../packages/core/database/src/pg-workspace";
import { formatNativeAbiError, runDbFreeDoctor } from "../../../packages/core/database/src/native-abi";
/**
 * Command-line entry for ygl-trees (DSH bin.ts shape: shebang + self-execute;
 * root package.json bin field points at the compiled dist file — the old
 * bin/ygl-trees.js wrapper is gone, this IS the executable).
 * Composition happens in profile-boot; no domain logic here.
 */
import * as os from "node:os";
import * as path from "node:path";
import { dbPath, SCHEMA_VERSION } from "../../../packages/core/database/src/db";
import { emitJson, Ctx, bad, out, paint, C } from "../../../packages/core/text/src/fmt";
import { Args, parse, str, num, bool, Env, lastFlagOf } from "../../../packages/core/database/src/types";
import { apply as DatabasePlugin } from "../../../packages/core/database/src/plugin";
import { apply as ResearchPlugin, inject as researchInject } from "../../../packages/research/pipeline/src/plugin";
import { apply as OpsPlugin, inject as opsInject } from "../../../packages/ops/tools/src/plugin";
import TimerPlugin from "@deepseek-ai/cordis-plugin-timer";
import { bootApp, type BootedApp } from "./profile-boot";
import { StartupError, reportStartupFailure } from "./startup-diagnostics";
import { runWorkspaceInvocation } from "./workspace-invocation";
import { runPluginCommand } from "./plugin";
import { maybeNag, maybeRefresh } from "../../../packages/ops/tools/src/update-check";
import { configPg } from "../../../packages/ops/tools/src/config";
import { isPgRelWrite, relPreflight } from "../../../packages/ops/tools/src/rel-preflight";
import Schema from "@deepseek-ai/schemastery";

export const HOME = process.env.YGL_HOME || path.join(os.homedir(), ".ygl-trees");

// ── Declarative composition registry (spec R14 L2) ──
// ygl.bundle.json names plugins by id; this map is the code-side "where".
const PLUGINS: Record<string, { apply: any; inject?: readonly string[]; config?: (file: string) => any }> = {
  database: { apply: DatabasePlugin, config: (file) => ({ file }) },
  ops: { apply: OpsPlugin, inject: opsInject },
  research: { apply: ResearchPlugin, inject: researchInject },
  timer: { apply: TimerPlugin },
};

const BundleSchema = Schema.object({
  name: Schema.string().required(),
  plugins: Schema.array(Schema.string()).required(),
});

/** Read + validate ygl.bundle.json. Resolved by probing upward from the
 *  module (src run and dist run land at different depths), then cwd. */
export function loadBundle(from = __dirname): string[] {
  const file = path.join(repoRoot(from), "ygl.bundle.json");
  if (!require("node:fs").existsSync(file)) throw new Error(`ygl.bundle.json not found (probed from ${from} and cwd)`);
  const raw = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  const parsed = BundleSchema(raw);
  for (const id of parsed.plugins) {
    if (!PLUGINS[id]) throw new Error(`bundle lists unknown plugin '${id}' (known: ${Object.keys(PLUGINS).join(", ")})`);
  }
  return parsed.plugins;
}

/** Repo root by upward probe (src and dist land at different depths). */
export function repoRoot(from = __dirname): string {
  const fs = require("node:fs");
  for (let dir = from, i = 0; i < 6; i++, dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "ygl.bundle.json"))) return dir;
  }
  if (fs.existsSync(path.join(process.cwd(), "ygl.bundle.json"))) return process.cwd();
  throw new Error("repo root not found (ygl.bundle.json probe failed)");
}

/** Package version resolved at runtime (dist cannot require ../../package.json). */
export function appVersion(): string {
  try {
    return JSON.parse(require("node:fs").readFileSync(path.join(repoRoot(), "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}

// ── Usage text ──
// (kept in apps/cli because it's presentation, not domain logic)
// 0.88 单4: color is a PARAMETER (never hardcoded) — non-TTY pipes get plain
// text; the old `paint(..., true)` template leaked 16 ANSI lines into
// redirected --help output.

/**
 * 0.110.0 (可发现性): the seven checker types are easy to pick wrong — notably
 * `count` is an existence assertion while `sql` is a violation scan, and using
 * one where the other belongs produces a PASS that means the opposite of what
 * the author thinks. This table is the single source for BOTH `--help` and the
 * llms manifest (双面同源); tests pin the literals below.
 */
export const CHECKER_SELECTION: ReadonlyArray<{ type: string; use: string; pitfall: string }> = [
  { type: "count", use: "存在性断言：期望匹配行数 ≥N（等价 SQL count(*)）", pitfall: "用它表达「不得存在违规行」会反向：count>0 才是违规，PASS 含义相反" },
  { type: "sql", use: "违例扫描：fail_when=rows>0，PASS=没扫到违规行", pitfall: "空表/错表会假 PASS——scan 域或 where 缺一即触发空转守卫" },
  { type: "sql-pair", use: "两表 join 键的两侧标量对比（sum/count per key）", pitfall: "没有可对齐的 join key 时不可用；列对列只许同表（{col}）" },
  { type: "exists", use: "存在性：expect true 要求至少一行，expect false 要求零行", pitfall: "只判有无、不计数；要数量阈值用 count" },
  { type: "file", use: "附件文件：glob + size/sha256 + require 清单", pitfall: "附件未提交时 min 缺省不等于 0；--submission 未给会直接 ERROR" },
  { type: "command", use: "argv 直执行：exit code / stdout 契约", pitfall: "command 仅执行面：serve --enable-verify-jobs 注入 YGL_VERIFY_ALLOW_CMD 或 authored 封包；prepare 不收 command（--allow-command 不是 CLI 旗标）" },
  { type: "agent", use: "rubric 自审：checkpoint 覆盖 + 引用原文", pitfall: "fact 模式（M13-1）拒 agent 型；sealed.review=false 时 agent 不参与" },
];

/** Render the checker-selection block for the human --help channel. */
function checkerHelpLines(color: boolean): string {
  const rows = CHECKER_SELECTION.map(
    (c) => `  ${paint(C.bold, c.type.padEnd(8), color)} ${c.use}${color ? "" : ""}
            ${paint(C.dim, "坑: " + c.pitfall, color)}`
  );
  return "\n  " + paint(C.bold, "checker 选型（prepare candidates 的 checker.type）:", color) + "\n" + rows.join("\n");
}

function usageText(color: boolean): string {
  return `
${paint(C.bold, "ygl-trees", color)}  猿光 · 科技树
${paint(C.dim, "database-centric CLI: research → production → knowledge reuse", color)}

  ygl-trees <group> <action> [args] [options]        add --json for machine output
  ${paint(C.dim, "new here? docs/scenarios.md — six walkthroughs by use case (工程/预测/调研/知识/治理/采纳)", color)}

${paint(C.bold, "config", color)}      user-tunable settings (registry defaults + overrides)
  list                       all keys: value + default + note
  get <key>                  resolved value (config table > default)
  set <key> <value>          validated against registry (type/range); events logged
  reset <key>                drop override → back to default

${paint(C.bold, "db", color)}
  init                       create workspace + schema (SQLite, or empty PG via YGL_DB_URL)
  stats                      row counts per table
  path                       print the database file path
  snapshot [--out <file>]    capture a SQLite verification snapshot (SQLite or PG)
  export <file.sql> [--lean] dump ALL data tables (+ summary); --lean skips derived
  sync pg <url>              one-way full mirror to PostgreSQL (L1, see docs/pg-compat.md)
  migrate pg <url> [--fresh] one-time full-fidelity graduation (constraints + data, atomic)
  bind-pg [--read-only]      establish/verify PG workspace binding (YGL_DB_URL, zero business writes)
  dups                       list duplicate-content rows
  reset                      delete the database (asks nothing, be careful)
  sql "<sql>"                ad-hoc statement (can mutate — power tool, no guardrails)
                             refs are integer ids into nodes: edges.parent_id/child_id
                             join nodes and alias its text key, e.g.
                             SELECT n.key AS node_key FROM edges e JOIN nodes n ON n.id=e.parent_id

${paint(C.bold, "skill", color)}        L1 description / L2 body / L3 references
  import <file.md>           import a SKILL.md (frontmatter = L1, body = L2)
  add                        --name --description --body [-f file.md]
  list | show <name> | rm <name> | enable <name> | disable <name>
  match "<query>"            full-text match, prints L1 candidates for an agent
  refs add <skill> <path> --body ...

${paint(C.bold, "project", color)}
  new <name> -q "<question>"  create + select
  list | use <name> | show
  sync <name> --home <source-home> --to <target-home> [--dry-run|--verify|--resume]
                             explicit checkpointed SQLite copies; preserve IDs; no selection changes

${paint(C.bold, "research", color)}    collect → screen → extract → claim
  query add "<text>"          register a search query
  query attach <qid> <sid>    link source to query (recalled count)
  query list
  source add --title --url [--abstract --content --relevance --confidence --query]
             source add --file <json> | --batch <file.jsonl>   #83：单对象入参 / 整批拒批量（重复按 duplicate 计数）
  source fetch <url>          fetch page, extract title/meta/text (zero side-effect on failure)
  source list | search "<q>" | show <id> | rm <id>
  evidence add <sourceId> --quote "..." | --file <path> [--note --locator] [--unverified]
             evidence add --batch <file.jsonl>   #83 全批拒批量（行={source_id,quote,note?,locator?}）
  evidence list | show <id> | assess <id>
  evidence rm <id> [--force]           delete; refuses while claims link it (--force = cascade + recompute)
  claim add "<text>" [--confidence A|B|C] [--channel <台账通道：预测登记用>] [--scope <s>]
             claim add --file <json> | --batch <file.jsonl>   #83：单对象入参 / 整批拒批量（重复按 duplicate 计数）
  claim link <claimId> <evidenceId> [--stance supports|refutes]
                                      --by-source <claimId> <sourceId>: link ALL evidence under a source
  claim unlink <claimId> <evidenceId>  remove one link, recompute status (prediction status kept)
  claim resolve <claimId> --as supported|refuted|contested [--note]
  claim unresolve <claimId>   reset to unverified (undo auto-promote / early arbitration)
  claim evaluate <claimId>    decision-model confidence from linked evidence (persisted)
  claim calibration [--all]   model-vs-human grade gap readout (校准预测判据)
  claim rescope <id> --scope <s>     change the grant scope; empty is unattributed
  claim list | show <id>
  predict list [--all] [--due]   P / Brier / settlement; ≠ marks note drift
  predict score [--all] [--channel <c>]   channel scores; ND/open/no_p excluded

${paint(C.bold, "verify", color)}      spec validator (M13): material → spec → report
  submit --title <t> --text <file|->   freeze material (text + attachments w/ sha256)
  submit/prepare meta gate: [--meta-repo <dir> | --require-meta | --no-meta(记 meta.bypass)]  #81 可发现性
  prepare <material-id> --candidates <file> --reviews <file> --db <snapshot.sqlite> [--draft]
                                       extract → blind self-review → freeze spec (rc=0 only when ready)
  tree prepare <material-id> [--pinned <node>=<sha256>]  freeze recursive tree spec (A1: cycles/empty/depth/operator checks);材料文本必须是纯 JSON 树对象（勿 markdown 包裹）
  tree run <tree-spec-id> [--db <path>|--db <node>=<path>]  post-order run; leaves real run+archive (--no-archive skips)
  tree report <tree-run-id> | tree trace <tree-spec-id>
  run <spec-id> --db <snapshot.sqlite> [--spec-version N]  run checkers on a snapshot copy (rc=0 even on FAIL); N runs a kept old version (#242)
  graduate <spec-id> [--min-runs N] [--min-span-days D] [--db <source>] [--every MIN --schedule] [--patrol]
                                      freeze eligibility, then make the check recurring (--db retargets the job only)
  register <sealed-binary>            register a sealed build (footer chain → registrations/ + binaries/)
  signature <sealed-binary> [--expect-key <hex|file>]  verify a seal's ed25519 signature (key table, not self-signed)
  list | report <run-id> | trace <spec-id> [--spec-version N]  trace reads a kept old version with N (#242)
  export <spec-id> [--out <f>]         export a bare frozen spec (not a portable bundle)
  export <spec-id> --portable [--out <f>]  self-contained frozen bundle; content-hash checked on import
  import <file.yglverify.json>        restore spec_id/spec_version/as_of; repeat → rc0 duplicate:true, conflicting bytes → rc1
  report import <report.json>          import a sealed-run report (payload/binary/version checks)
  instance create --pack <@project/ygl-v-name>@<semver> --target <kind>:<ref> --owner <who> [--rev <r>] [--param k=v]... [--schedule manual|on-push|every:<N>m] [--draft] [--allow-unregistered | --require-registered-pack (--keys <file> | --allow-unsigned) [--expect-manifest <sha>] [--expect-engine <semver>] [--expect-spec <name=sha>]...]
                                       register a verifier instance (registry row, content-addressed id; same binding → rc0 duplicate:true);
                                       unscoped ygl-v-* only for global packs, a project pack's scope must match its git target (#213); the pack must be registered and not retired unless --allow-unregistered (unregistered only);
                                       --require-registered-pack also validates the signature against live keys, atomically (#205 S4)
  instance list [--owner] [--state] [--pack] [--scope <project|global>] [--kind <pack|legacy-repo>] | instance show <id> | instance retire <id> --reason <r>
  instance rebind <legacy-id> --pack <@project/ygl-v-name>@<semver> [--target <kind>:<ref>] [--rev <r>] [--param k=v]... [--owner <who>] [--schedule <s>] [--draft] [--keys <file> | --allow-unsigned] [--retire --reason <r>]
                                       atomically rebind a legacy-repo instance to a registered pack (optional same-tx retire, #205 S5)
  instance cutover-check [--owner <who>] [--scope <project|global>] [--strict]
                                       read-only S5 dual-run parity & cutover readiness check (--strict exits 1 while open legacy-repo > 0, #205 S5)
  instance fleet [--owner <who>] [--scope <project|global>] [--kind <pack|legacy-repo>] [--strict]
                                       read-only registry fleet M-criteria aggregation (--strict exits 1 unless verdict is PASS, #205 S5)
  instance import-latest <latest.json> --owner <who>
                                       bridge one legacy-repo run (ygl-verifier-latest/1, SQLite only, #207)
  pack lint|inspect|discover [<path>] [--dir <dir>]... [--keys <file>] [--require-signed] [--target <kind:ref>] [--scope <s>] [--tag <axis=val>]...
                                       read-only pure-data pack linter, Ed25519 signature check & discovery (DB-free, #205 S4)
  pack register <path> --keys <file> [--allow-unsigned] [--note <text>] | pack list [--scope] [--state] [--signature-status] [--tag <axis=val>]... | pack show <name@ver> | pack resolve <name@ver> --keys <file> [--manifest <path>] [--target <kind:ref>] [--expect-manifest <sha>] [--expect-engine <semver>] [--expect-spec <name=sha>]... | pack retire <name@ver> --reason <r>
                                       immutable pack registry on SQLite & central PG (Schema v19, #205 S4)
  lease claim|renew|release <id> --holder <h> --op-id <op> [--generation <n>] [--ttl <1..3600>]
                                       central PG fencing leases (#205 S2; PG only)
  lease receipt <op-id> --holder <h>   read-only historical receipt lookup (authority:true|false)
  archive <run-id|spec-id> [--snapshot <db>]         take-away archive; --snapshot feeds cross-impl runs
  archive verify <file>                              re-verify an archive's full hash chain
  self-check [--corpus <dir>] [--no-cases]           recursive gate: vectors → digest → shapes → cases → archives
  example [--checker <type>]                         corpus-derived candidate examples (seven checker types)
  meta [<repo>]                                      verifier-repo admission rules R1-R3 (charter §4.1, rc=PASS/FAIL)
  probe --matrix [--target <sealed>] [--only <name>]  16-probe union (charter §4.3; offline RFC8032 seeds)
  lint-candidates <file> [--text <material>] [--reviews <file>]  shape + clause-coverage check (no spec_version consumed)
  collect archive <file.tgz> --out <snapshot.sqlite> [--max-entries N] [--max-bytes N] [--max-path N]
                                       raw archive observations → new snapshot (1.3; failed reads are archive_errors rows)${checkerHelpLines(color)}

${paint(C.bold, "produce", color)}     outline → section → report · spec/design（工程产出）
  outline                    auto-outline from claims
  section <title> --body|-f  add a section artifact
  report                     assemble claims+evidence+sections into a report
  spec <title> --body|-f     requirements spec artifact (R12)
  design <title> --body|-f   design artifact (R12) --design-type ui-ux|arch|decision
  list | show <id> | export <id> <file>

${paint(C.bold, "task", color)}          任务清单（todo|doing|done|cancelled，R12；生命周期 #220）
  add "<title>" [--note ...] [--owner <who>]   create a task (status todo)
  list [--status todo|doing|done|cancelled] [--owner <who>]   rows carry owner/status_at/done_at
  doing|done|todo <id>       move along the state machine（勾销全程留痕；每步记 status_at）
  cancel <id> --reason <why> close without doing it（取消必须写原因）; reopen <id> → todo
  assign <id> <owner>        set the task's owner
  stale [--doing-days N] [--todo-days N] [--all]   open tasks past task.stale_doing_days (14) / task.stale_todo_days (30)

${paint(C.bold, "kb", color)}          long-term knowledge
  add --title --body|-f [--tags --confidence]
  import <dir|file.md>       batch markdown (frontmatter, idempotent, single tx)
  search "<q>" [--all] | list [--all] | show <id>   (--all also shows superseded / deprecated notes)
  link <a> <b> [--rel]
  ingest <artifactId>        import a finished artifact
  promote <noteId> [--name]  turn a note into a reusable skill
  supersede <old> <new> [--reason]   mark a duplicate / outdated note as replaced (kept, hidden from search/list; undo: unsupersede <old>)
  deprecate <id> --reason    retire a note that has no replacement (undo: undeprecate <id>)
  rm <id>                    delete a note (writes a kb.rm event; prefer supersede / deprecate)

${paint(C.bold, "library", color)}     market experience feed
  ${LIBRARY_LIST_USAGE}
                            ${LIBRARY_PROJECT_HELP}
  show <kind> <id|title>

${paint(C.bold, "job", color)}         batch + schedule (drive with cron: job tick)
  add <title> [--every <min> [--allow-frequent]|--at "YYYY-MM-DD HH:MM"|--manual] [--replaces <id|title>|--force] [--owner <who>] [--project <name>] -- <command>   options before --
                             a schedule (or --manual) is required; --every below job.min_every_minutes (60) needs --allow-frequent;
                             a new version of an existing job needs --replaces (retires the old one) or --force (keeps both)
  list | show <id|title>     rows carry command + health (ok|failing|never-ran|overdue|manual|done|retired|suspended|disabled); show names the last actor
  run <jobId|title> | tick | enable <id> | disable <id> | logs   a one-shot (--at) job is done+disabled after it runs;
                             tick suspends a job after job.failing_runs (3) consecutive failures — job enable re-arms it
  retire <id|title> --reason <why>   disable + mark retired; rows and run history are kept
  prune-runs [--keep N] [--apply]    old run rows beyond the newest N per job (default 50); dry run unless --apply

${paint(C.bold, "patrol", color)}       boundary assertions + disposition queue (S1|S2|S3)
  add <name> --sql "SELECT …" [--severity S1|S2|S3] [--desc ".."]   violating rows = findings
  list | rm <name> | run [--name <check>] | findings [--status <status>]
  ack|fp|fix <finding-id> [--note ".."]   disposition (fp = allowlist lane)

${paint(C.bold, "tree / node", color)}   tech-tree node model
  tree new <name> [--project p]      create a tree (nodes live in it)
  tree list | tree use <name> [--global]
  tree show [name]                   selection source + node/edge/unlocked stats

  node add <key> [--name --kind --tier --cost --tags --payload]
  node link <parent> <child>         [--rel prereq|unlock|excludes|enables]
                                      [--mode AND|OR|XOR|NOT] [--optional]
                                      [--min-level n] [--weight n]
  node unlink <parent> <child> [--rel prereq]
  node move <key> --to <tree>        move one node between trees (refused while it still has edges)
  node cond <key> --name <c>         [--kind flag|resource|level|quest|time|expr]
                                      [--op >=|==|<=|!=|has] [--value v] [--optional]
                                      [--op eval --value "<布尔问题>"]
                                      [--op eval-choice --value "<问题>" --options "k=desc,..." --answer k]
                                      [--op eval-score --value "<问题>" --levels "级0,..." --min-score n]
                                      [--force rewrite an existing condition in place]
                                      [--effect gate|cost_mul] [--weight n]
  node index                         rebuild closure + topo order
  node can <key> [--context ctx] [--state k=v] evaluate required vs optional gates
                                     (--eval: eval 题型经决策模型判定；
                                      boolean P / choice P(期望答案) / score ±1 灰带)
  node ready [--context ctx] [--state k=v] [--eval] currently unlockable set
                                     (--all: sweep every tree — no tree use needed)
  node cond --due [--days n] [--eval]  eval gates with YYYY-MM-DD deadlines due in n days
  node path <key> [--context ctx]    dependency-order path to target (all locked ancestors; OR branches not optimized)
  node parents|children <key>        direct relations
  node ancestors|descendants <key>   transitive, via closure index
  node list | show <key> | search "<q>" | rm <key>
  node unlock|lock <key> [--context ctx] mark state in one named context (default: default)
  node validate                      cycles, dangling edges, dirty index
  node export [--out file.json]      portable JSON
  node import --file <file.json>     [--tree name] [--merge] — strict, transactional
  node timeline [tree]               per-tree growth history (add/link/unlock events)

  Writes are idempotent (claim/evidence/query/kb/job dedupe by content
  hash); pass --force to keep a deliberate duplicate.

${paint(C.bold, "webui", color)}            React client (0.88: the only front end)
  serve [--port N] [--host H] live at http://127.0.0.1:N/ (Ctrl+C to stop)
  export [--out <file>]     service snapshot.json (same payload as /api/data)

${paint(C.bold, "rel", color)}             关联织物（spec R9：任意两类实体互相挂接）
  add <src> <dst> [--rel t]   link two refs: node:key claim:id kb:id artifact:id
                             skill:name evidence:id source:id query:id task:id
  rm <src> <dst> [--rel t]    unlink
  list [--src r] [--dst r]    browse (either side filter, resolves displays)

${paint(C.bold, "plugin", color)}          用户层插件分发（spec R14 L3，业务域扩展位）
  init                       create $YGL_HOME/plugins profile
  install <spec>             npm package / git url / local dir (auto link:)
  remove <name> | list       manage the user layer ($YGL_HOME/ygl.user.bundle.json)
  插件契约：export apply(ctx,config) + 可选 commands 贡献 CLI 命令组

${paint(C.bold, "agent", color)}       agent-facing views
  brief                      current project state + next actions (start here)
  match "<task>"             which skill should handle this task
  log                        recent events

Global: --json  --no-color  --db <file>  --home <dir>
`;
}

export function usage(color = false): string {
  return usageText(color);
}

/** 0.83 (user report ②): `--help` at any depth prints the relevant usage
 * slice — `kb add --help` used to fall into flag validation rc=2. Renders the
 * group's own block (found by its header line); unknown groups get the
 * full usage. 0.88 单4: color-aware + ANSI-independent block detection. */
const stripAnsi = (l: string): string => l.replace(/\u001b\[[0-9;]*m/g, "");
export function groupHelp(group: string, color = false): string {
  const lines = usageText(color).split("\n");
  const plain = lines.map(stripAnsi);
  // header line: starts at col-0 with the group name (body lines are all
  // indented ≥2 spaces, so a col-0 match can only be a header; "tree / node"
  // is the combined block shared by both names)
  const isHeader = (l: string) =>
    l === group || l.startsWith(group + " ") || l.startsWith(group + " / ");
  const start = plain.findIndex(isHeader);
  if (start < 0) return usageText(color);
  let end = plain.length;
  for (let i = start + 1; i < plain.length; i++) {
    // next block header: any non-indented, non-empty line (headers live at
    // col-0; body lines are indented ≥2 spaces)
    if (plain[i] !== "" && !plain[i].startsWith(" ")) { end = i; break; }
  }
  return lines.slice(0, 4).join("\n") + "\n\n" + lines.slice(start, end).join("\n").trimEnd();
}

// ── Main ──

export async function main(argv: string[]): Promise<number> {
  const args = parse(argv);
  const ctx: Ctx = {
    json: bool(args, "json"),
    // Color detection (strict): colors ONLY when we're sure the terminal
    // supports ANSI. Fixes Linux garbled output when piped/redirected.
    //   --no-color flag → always off
    //   NO_COLOR env → off (https://no-color.org convention)
    //   FORCE_COLOR env → always on (override for exotic terminals)
    //   isTTY === true → on (real terminal)
    //   isTTY === false/undefined → off (pipe, redirect, cron, etc.)
    color:
      !bool(args, "no-color") &&
      process.env.NO_COLOR === undefined &&
      (process.env.FORCE_COLOR !== undefined || process.stdout.isTTY === true),
    quiet: bool(args, "quiet"),
  };
  const group = args._[0];
  const action = args._[1];

  // F1 fix (a2a review): webui serve holds its DB connection for the process
  // lifetime — a process-level exclusive lock there would block ALL CLI
  // commands until serve exits. SQLite WAL already permits concurrent readers
  // + serialized writers, so serve skips the app-level lock. Short CLI
  // commands still lock (single-writer for the brief write window).
  if (group === "webui" && (action === "serve" || action === "export")) {
    process.env.YGL_SERVE = "1";
  }

  // 0.79.1 (R297 user report follow-up): `db unlock` must be callable WHILE
  // another process holds the lock — otherwise its live-holder refusal and
  // --force paths are unreachable (boot would collide first). It only touches
  // the lock dir on the filesystem, never the DB, so boot lock-free.
  if ((group === "db" && action === "unlock") || group === "doctor") {
    process.env.YGL_SERVE = "1";
  }

  // GitHub issue #6 ②: `job tick` / `job run` are long-lived executors — they
  // execSync each due job (up to 600s) while holding the process-level write
  // lock, which queued every other CLI invocation (including reads) behind
  // them. Same reasoning as `webui serve`: boot lock-free; the fs `tick.lock`
  // keeps two ticks from running concurrently, and SQLite WAL serializes the
  // runner's own writes. Child job commands already boot with YGL_SERVE=1.
  if (group === "job" && (action === "tick" || action === "run")) {
    process.env.YGL_SERVE = "1";
  }

  // P4 fix: --version prints the actual version number (cold-user report);
  // the parser eats --version as a flag, so check flags not positional args.
  if (args.flags.version === true || group === "version") {
    out(ctx, appVersion());
    return 0;
  }

  // 0.83 (user report ②): `--help` at ANY depth prints the group's usage
  // slice rc=0 — `kb add --help` used to fall into flag validation rc=2.
  // Fires before dispatch and before db boot: help never touches the db.
  if (args.flags.help === true && group) {
    const text = groupHelp(group, ctx.color);
    if (ctx.json) emitJson(ctx, { help: text.replace(/\u001b\[[0-9;]*m/g, "") }, 2);
    else out(ctx, text);
    return 0;
  }

  // llms: structured capability manifest for LLM consumption (Ant Design
  // "for-agents" pattern — one output gives any Agent the full command surface).
  // Onboarding: detect first run (no DB) and guide to db init
  if (!group || group === "help") {
    const dbFile = require("node:path").join(
      process.env.YGL_HOME || require("node:path").join(require("node:os").homedir(), ".ygl-trees"),
      "ygl-trees.db"
    );
    if (!require("node:fs").existsSync(dbFile)) {
      console.log("✓ Welcome to ygl-trees! 🐵");
      console.log();
      console.log("  This workspace has no database yet. Get started in 3 steps:");
      console.log();
      console.log("  1.  ygl-trees db init              # create workspace (12 skills auto-imported)");
      console.log("  2.  ygl-trees agent brief           # see current state + next actions");
      console.log('  3.  ygl-trees project new my-research -q "your question"');
      console.log();
      console.log("  More: ygl-trees llms (full capability manifest) | ygl-trees (no args, after init)");
      console.log();
      return 0;
    }
  }

  if (group === "llms") {
    // v2: llms enhancement — --json, --section <name>, dynamic skills
    const section = String(args.flags.section || "");
    if (args.flags.json === true) {
      const manifest = generateLlmsManifest();
      const sections: Record<string, string> = {};
      let current = "header";
      for (const line of manifest.split("\n")) {
        if (line.startsWith("## ")) { current = line.slice(3).toLowerCase().replace(/\s+/g, "_"); sections[current] = line + "\n"; }
        else if (sections[current] !== undefined) sections[current] += line + "\n";
      }
      emitJson(ctx, { version: appVersion(), sections }, 2);
      return 0;
    }
    if (section) {
      const manifest = generateLlmsManifest();
      const all = manifest.split("\n## ");
      const match = all.find(s2 => s2.toLowerCase().startsWith(section.toLowerCase()));
      if (match) {
        out(ctx, "## " + match);
        return 0;
      }
      bad(ctx, `section not found: ${section}`);
      out(ctx, `  available: ${all.map(s3 => s3.split("\n")[0]).join(" | ")}`);
      return 1;
    }
    // 0.91.0 (cold-run friction log): llms is flag-driven — a positional is
    // a usage error, not a silently-ignored token.
    if (action) {
      bad(ctx, `llms takes no positional arguments (got '${action}') — use --json / --section <name>`);
      return 2;
    }
    out(ctx, generateLlmsManifest());
    return 0;
  }

  // MCP: Model Context Protocol server — 11-tool surface (0.114.26 write faces).
  // Designed by the unified three-pillar theory (R8 research); each tool
  // routes to CLI --json, inheriting frozen contracts.
  // 0.114.31: --http --port <N> adds StreamableHTTP transport (taste-mcp
  // market precedent: stateless POST /mcp, GET → 405) for workbench-market
  // gateway hosting; stdio remains the default for local agents.
  if (group === "mcp") {
    if (args.flags.http !== undefined) {
      const port = Number(args.flags.port || 9800);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        bad(ctx, "--http needs --port <1-65535>");
        return 2;
      }
      const token = args.flags.token !== undefined ? String(args.flags.token) : undefined;
      const { serveMcpHttp } = await import("../../../packages/ops/tools/src/mcp");
      serveMcpHttp(appVersion(), port, { token });
      return new Promise<number>(() => { /* server runs until killed */ });
    }
    // 0.91.0 (cold-run friction log): mcp is a single-purpose group — guard
    // the usage contract instead of silently starting a server for typos.
    if (action) {
      bad(ctx, `mcp takes no subcommands (got '${action}') — use --http --port <N> or bare for stdio`);
      return 2;
    }
    const { serveMcp } = await import("../../../packages/ops/tools/src/mcp");
    serveMcp(appVersion());
    return new Promise<number>(() => { /* server runs until stdin closes */ });
  }

  if (!group || group === "help" || group === "-h" || group === "--help") {
    if (!ctx.json) out(ctx, usage(ctx.color));
    return 0;
  }

  if (group === "db" && action === "init") {
    const allowed = new Set(["home", "db", "json", "no-color", "no-colour", "quiet", "debug", "help", "version"]);
    if (Object.keys(args.flags).some(k => !allowed.has(k))) { bad(ctx, "unknown option for db init; --backend and other backend selectors are not implemented"); return 2; }
    if (args._.length !== 2) { bad(ctx, "db init takes no positional arguments"); return 2; }
    if (["home", "db"].some(k => args.flags[k] === true || (Array.isArray(args.flags[k]) && (args.flags[k] as unknown[]).some(v => v === true)))) { bad(ctx, "db init --home and --db require a path value"); return 2; }
  }
  try {
    if ((group === "kb" || (group === "skill" && action === "list") || (group === "library" && action === "list") || (group === "research" && action === "claim" && ["add", "rescope"].includes(args._[2] || ""))) && args.flags.scope !== undefined) {
      if (args.flags.scope === true) { bad(ctx, "--scope needs a value"); return 2; }
      validateScope(args.flags.scope);
    }
    if (group === "node" && action === "import") {
      if (args.flags.tree === true) { bad(ctx, "--tree needs a value"); return 2; }
      if (!args.flags.file || args.flags.file === true) { bad(ctx, "usage: node import --file <tree.json> [--tree <name>] [--merge]"); return 2; }
    }
    if (group === "library" && action === "list") validateLibraryProject(args.flags.project);
  } catch (e: any) { bad(ctx, e.message); return 2; }
  if (group === "project" && action === "sync") {
    const { runProjectSync, createWorkspaceOrm } = await import("./domain-barrel");
    return runProjectSync(ctx, args, file => createWorkspaceOrm({ dialect: "sqlite", file }));
  }
  if (group === "research" && action === "claim" && args._[2] === "search") {
    bad(ctx, "Claim full-text search is unavailable on both SQLite and PostgreSQL. Use research claim list or show.");
    return 2;
  }
  const home = str(args, "home", HOME);
  // verify 组（r15 P1-1）：`--db` 是业务库快照，不是工作区库——把它当工作区库会让
  // `verify run/prepare` 就地给业务库跑 ygl schema 迁移（实测灌入 57 张表、user_version 0→12），
  // 而且 data_source.sha256 取改写后的字节，证据与报告当场对不上。
  // #91：--db 是 MULTI_FLAGS（tree run 分叶绑库需要数组形）——单值面统一走 lastFlagOf 取末位。
  const file = group === "verify" ? dbPath(home) : lastFlagOf((args.flags as Record<string, unknown>).db) || dbPath(home);
  // ── B7（总工 direct-f7d3b5da 裁）：CLI boot PG 分支 ──
  // YGL_DB_URL selects PG without creating a SQLite workspace.
  // PG 直连面放行，其余命令组点名拒绝（rc2：环境组合用法错误）——绝不静默回落 SQLite。
  // #93-③(a)：--db 携带 postgres:// 属凭证入 argv（ps/shell history/cmd.run 台账可见）——
  // 拒绝并指路 env。#93-③(b)：env PG + 显式 --db <sqlite 路径> 冲突 fail-closed 点名双目标（plan D2）。
  const PG_URL_RE = /^postgres(ql)?:\/\//i;
  const dbFlagAll = Array.isArray((args.flags as Record<string, unknown>).db)
    ? ((args.flags as Record<string, unknown>).db as unknown[]).map(String)
    : (args.flags as Record<string, unknown>).db !== undefined && (args.flags as Record<string, unknown>).db !== ""
      ? [String((args.flags as Record<string, unknown>).db)]
      : [];
  const dbFlagRaw = dbFlagAll.length ? dbFlagAll[dbFlagAll.length - 1] : "";
  // #93-③：逐值检查**所有** --db（只查末值会被前面的 postgres:// 绕过——评审席 comment 6431183774）
  if (dbFlagAll.some((v) => PG_URL_RE.test(v))) {
    bad(ctx, "--db does not accept a postgres:// URL (credentials would land in argv history) — pass it via YGL_DB_URL instead (#93 / plan §3.5)");
    return 2;
  }
  if (process.env.YGL_DB_URL && !PG_URL_RE.test(process.env.YGL_DB_URL)) { bad(ctx, "invalid YGL_DB_URL: configure a postgres:// target or unset it explicitly (no SQLite fallback)"); return 2; }
  const pgUrl = PG_URL_RE.test(String(process.env.YGL_DB_URL || "")) ? String(process.env.YGL_DB_URL) : "";
  // #438: `verify run --instance` takes both on purpose — the registry is YGL_DB_URL, --db is the checker's
  // SQLite snapshot (the postgres:// refusal above still applies to --db).
  const PG_VERIFY_RUN = group === "verify" && action === "run" && (args.flags as Record<string, unknown>).instance !== undefined;
  if (pgUrl && dbFlagRaw && !PG_VERIFY_RUN) {
    bad(ctx, `conflicting targets: YGL_DB_URL is set (PG, ${pgUrl.length} chars) vs --db ${dbFlagRaw} (SQLite) — pick one (plan D2 fail-closed, no silent precedence)`);
    return 2;
  }
  if (group === "db" && action === "bind-pg") {
    const allowed = new Set(["home", "json", "no-color", "no-colour", "quiet", "debug", "help", "version", "read-only"]);
    if (Object.keys(args.flags).some(k => !allowed.has(k))) {
      bad(ctx, "usage: db bind-pg [--read-only] [--json]   (target from YGL_DB_URL; unknown option)");
      return 2;
    }
    if (args.flags.home === true || (Array.isArray(args.flags.home) && (args.flags.home as unknown[]).some(v => v === true))) {
      bad(ctx, "db bind-pg --home requires a path value");
      return 2;
    }
    if (args.flags["read-only"] !== undefined && args.flags["read-only"] !== true) {
      bad(ctx, "db bind-pg --read-only is a boolean flag and takes no value");
      return 2;
    }
    if (args._.length !== 2) {
      bad(ctx, "usage: db bind-pg [--read-only]   (target from YGL_DB_URL; no positional arguments)");
      return 2;
    }
    if (!pgUrl) {
      bad(ctx, "db bind-pg requires PG mode: set YGL_DB_URL to the migrated PG target (no SQLite fallback)");
      return 2;
    }
    if (require("node:fs").existsSync(dbPath(home))) {
      bad(ctx, `conflicting targets: SQLite file ${dbPath(home)} present in the selected PG workspace; use a separate YGL_HOME (no SQLite fallback)`);
      return 2;
    }
  }
  // verify self-check is corpus-driven and does not initialize a PG or SQLite business workspace.
  // #176 W2-S1: db export reads the PG mirror read-only and replays into sqlite3.
  const PG_DB_ACTIONS = new Set(["stats", "path", "upgrade", "bind-pg", "export", "import", "init", "snapshot"]);
  const PG_RESEARCH = group === "research" && ((["source", "evidence", "claim"].includes(action || "") && ["add", "list", "show"].includes(args._[2] || "")) || (action === "query" && ["add", "attach", "list", "done"].includes(args._[2] || "")) || (action === "claim" && ["link", "unlink", "resolve", "unresolve", "rescope", "calibration", "evaluate"].includes(args._[2] || "")) || (["source", "evidence"].includes(action || "") && args._[2] === "rm") || (action === "source" && ["search", "fetch"].includes(args._[2] || "")) || (action === "evidence" && args._[2] === "assess"));
  // #176 W1-T1: techtree on PG — tree new/list/show/use, node add/list/show (bare `node` = list).
  // #176 W1-T2: + structure — node link/unlink/rm/move/index/validate.
  // #176 W1-T4b: + import (transactional PG import with name/tree locks, merged cycle check, atomic session selection).
  const PG_TECHTREE_WRITES = ["add", "link", "unlink", "rm", "move", "index", "validate", "unlock", "lock", "import"];
  // #176 W1-T3: + state and queries — cond add/rm/list, unlock/lock, can/ready/path, parents/children/ancestors/descendants.
  // #176 W1-T4a: + export (one read-only snapshot of the tree definition).
  // #176 W1-T5: + timeline (read-only per-tree node event projection).
  const PG_TECHTREE_READS = ["list", "show", "search", "can", "ready", "path", "parents", "children", "ancestors", "descendants", "export", "cond", "timeline"];
  const PG_TECHTREE_COND_WRITE = group === "node" && action === "cond" && ["add", "rm", "remove"].includes(args._[2] || "");
  const PG_TECHTREE = (group === "tree" && ["new", "list", "show", "use"].includes(action || "")) || (group === "node" && (action === undefined || [...PG_TECHTREE_READS, ...PG_TECHTREE_WRITES].includes(action)));
  // #205 S2/S4: central PG verifier registry, pack registry, and lease fencing (S1 import-latest stays SQLite-only).
  const PACK_READONLY_SUBS = ["lint", "inspect", "discover"];
  const PG_VERIFY_INSTANCE = group === "verify" && action === "instance" && ["create", "list", "show", "runs", "retire", "state", "rebind", "cutover-check", "fleet", "patrol", "retention"].includes(args._[2] || "");
  const PG_VERIFY_LEASE = group === "verify" && action === "lease" && ["claim", "renew", "release", "receipt", "accept", "publish"].includes(args._[2] || "");
  const PG_VERIFY_PACK = group === "verify" && action === "pack" && ["register", "list", "show", "resolve", "retire"].includes(args._[2] || "");
  const PG_VERIFY = PG_VERIFY_INSTANCE || PG_VERIFY_LEASE || PG_VERIFY_PACK || PG_VERIFY_RUN;
  // #176 W1-K1/K2: task lifecycle + read-only stale on PG; task add --node links through rel.
  const PG_TASK_WRITES = ["add", "doing", "done", "todo", "reopen", "cancel", "assign"];
  const PG_TASK = group === "task" && ["list", "stale", ...PG_TASK_WRITES].includes(action || "");
  // #176 W1-C1: config list/get/set/reset on PG (bare `config` = list).
  const PG_CONFIG_W = group === "config" && (action === "set" || action === "reset");
  const PG_CONFIG = PG_CONFIG_W || (group === "config" && (!action || action === "list" || action === "get"));
  // #176 W1-L1: rel add/rm/list/prune on PG (bare `rel` = list; `prune --dry-run` is read-only).
  const PG_REL_WRITES = group === "rel" && isPgRelWrite(action, args.flags);
  const PG_REL = group === "rel" && (!action || ["add", "rm", "list", "prune"].includes(action));
  // #176 W1: claim evaluate on PG — reads split by backend; the claim.eval audit row goes through
  // the transactional write service (same session/binding guard as the other claim mutations).
  // #176: the artifact read and write commands also use PG.
  const PG_PRODUCE = group === "produce" && ["list", "show", "section", "spec", "design", "export", "outline", "report"].includes(action || "");
  // #176 W1-J1: read-only job projections on PG (list/show/logs).
  const PG_JOB = group === "job" && ["list", "show", "logs"].includes(action || "");
  // #176 W1: skill read/search + write paths (add/import/rm/enable/disable/link) on PG; init/refs stay refused.
  const PG_SKILL_WRITES = new Set(["add", "import", "rm", "enable", "disable"]);
  const PG_SKILL = group === "skill" && ["list", "show", "match", "add", "import", "rm", "enable", "disable", "link"].includes(action || "");
  // agent match shares the PG skill search and its workspace checks.
  const PG_AGENT_MATCH = group === "agent" && action === "match";
  // #176 W1: predict list, score, and audit are read-only workspace projections.
  const PG_PREDICT = group === "research" && args._[1] === "predict" && ["list", "score", "audit"].includes(args._[2] || "");
  // #176 W1: PG owns the queue; run evaluates checks on a SQLite snapshot.
  const PG_PATROL = group === "patrol" && ["list", "findings", "add", "rm", "run", "ack", "fp", "fix"].includes(action || "");
  const PG_PATROL_WRITE = PG_PATROL && !["list", "findings"].includes(action || "");
  const PG_BUSINESS = PG_RESEARCH || PG_TECHTREE || PG_VERIFY || PG_TASK || PG_CONFIG || PG_REL || PG_PRODUCE || PG_JOB || PG_PATROL || PG_SKILL || PG_PREDICT || (group === "kb" && ["add", "list", "show", "search", "link", "import", "ingest", "rescope", "promote", "rm", "remove", "supersede", "unsupersede", "deprecate", "undeprecate"].includes(action || "")) || (group === "project" && ["new", "use", "list", "show", "rm", "restore"].includes(action || ""));
  const VERIFY_PG_FREE = group === "verify" && (action === "self-check" || (action === "pack" && PACK_READONLY_SUBS.includes(args._[2] || "")));
  const PG_AGENT_READ = group === "agent" && ["brief", "log", "metrics"].includes(action || "");
  const PG_DIRECT = new Set(["doctor", "webui", "version", "help", "llms"]);
  if (pgUrl) {
    const refused = !(PG_BUSINESS || PG_AGENT_MATCH || PG_AGENT_READ || PG_DIRECT.has(group) || VERIFY_PG_FREE || (group === "db" && (!action || PG_DB_ACTIONS.has(action))));
    if (refused) {
      bad(ctx, `PG mode (YGL_DB_URL is set, ${pgUrl.length} chars): this command needs the SQLite workspace face; PG-direct faces: db stats | db path | db upgrade | db bind-pg | db export | db import | db init | db snapshot | doctor | verify self-check | verify pack lint/inspect/discover | webui | agent brief/log/metrics; B8: agent match | kb add/list/show/search/link/import/rescope/promote/rm/remove/supersede/unsupersede/deprecate/undeprecate/ingest | project new/use/list/show/rm/restore (rm archives; no --force) | tree new/list/show/use | node add/list/show/search/link/unlink/rm/move/index/validate/cond/unlock/lock/can/ready/path/parents/children/ancestors/descendants/export/import/timeline | task add/list/doing/done/todo/reopen/cancel/assign/stale | rel add/rm/list/prune | research query add/attach/list/done | source add/fetch/list/show/search/rm | evidence add/list/show/assess/rm | claim add/list/show/link/unlink/resolve/unresolve/rescope/calibration/evaluate | skill add/import/list/show/match/rm/enable/disable/link | predict list/score/audit | config list/get/set/reset | produce list/show/section/spec/design/export/outline/report | job list/show/logs | patrol list/findings | verify instance create/list/show/retire/state/rebind/cutover-check/fleet/patrol/retention | verify lease claim/renew/release/receipt/accept/publish | verify pack register/list/show/resolve/retire`);

      if (!ctx.json) out(ctx, paint(C.dim, "  drop YGL_DB_URL for the normal SQLite workspace, or point it at a PG mirror for read/maintenance faces (B7)", ctx.color));
      return 2;
    }
  }
  // #175 / #205 S2 & S4: I/O-free verify preflight before PG/SQLite session & DB open.
  if (group === "verify" && (action === "instance" || action === "lease" || action === "pack" || PG_VERIFY_RUN)) {
    const { preflightUsage } = await import("../../../packages/ops/tools/src/verify-cmds");
    const usageProblem = preflightUsage(action || "", args._.slice(2), args);
    if (usageProblem) { bad(ctx, usageProblem); return 2; }
    if (!pgUrl && action === "lease") {
      bad(ctx, "verify lease requires central PG (YGL_DB_URL) — SQLite does not grant S2 leases (#205 D1)");
      return 2;
    }
    if (!pgUrl && PG_VERIFY_RUN) {
      bad(ctx, "verify run --instance requires central PG (YGL_DB_URL) — SQLite does not grant S2 leases (#205 D1)");
      return 2;
    }
  }
  const rejectSqliteWorkspace = PG_BUSINESS || PG_AGENT_MATCH || PG_AGENT_READ || (group === "db" && (action === "init" || action === "snapshot"));
  if (pgUrl && rejectSqliteWorkspace && require("node:fs").existsSync(dbPath(home))) { bad(ctx, `conflicting targets: SQLite file ${dbPath(home)} present in the selected PG workspace; use a separate YGL_HOME (no SQLite fallback)`); return 2; }
  try {
    if (pgUrl || require("node:fs").existsSync(require("node:path").join(home, "pg-binding.json"))) {
      checkPgWorkspace(home, pgUrl, rejectSqliteWorkspace ? dbPath(home) : undefined);
    }
  } catch { bad(ctx, "workspace backend binding conflicts with configured target; use the bound PG target or a separate YGL_HOME (no SQLite fallback)"); return 2; }
  return runWorkspaceInvocation(ctx, pgUrl ? { dialect: "postgres", url: pgUrl } : { dialect: "sqlite", file }, async ({ ctx, invocation, orm, detachControl, stagePublication }) => {
  if (pgUrl && (PG_BUSINESS || PG_AGENT_MATCH)) {
    if (group === "project" && action === "use" && args.flags.global !== undefined) { bad(ctx, "PG project use does not support --global; selection is session-scoped"); return 2; }
    if (group === "tree" && action === "use" && args.flags.global !== undefined) { bad(ctx, "PG tree use does not support --global; selection is session-scoped"); return 2; }
    // #176 W1 (ruling A): decision-model --eval is open on PG — settings are read from the PG config table and
    // the context package from a read-only tree copy; offline/model-unavailable falls back to `pending` with no
    // write and no SQLite fallback. Cross-tree `node cond --due [--days N]` keeps its PG preflight checks.
    if (group === "node" && action === "cond" && args.flags.due !== undefined) {
      const { preflightCondDue } = await import("../../../packages/techtree/model/src/cmds");
      const usageProblem = preflightCondDue(args._.slice(2), args.flags);
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if (!(process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "").trim()) {
      bad(ctx, "PG business commands require YGL_SESSION or DSH_SESSION_ID for session isolation"); return 2;
    }
    const PG_PROJECT_STATUS = group === "project" && (action === "rm" || action === "restore");
    if (PG_PROJECT_STATUS) {
      const { pgProjectStatusPreflight } = await import("./domain-barrel");
      const usageProblem = pgProjectStatusPreflight(action!, args._.slice(2), args.flags);
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if (PG_CONFIG) {
      const usageProblem = configPg.preflight(action || "", args._.slice(2));
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if ((PG_TASK || PG_JOB) && action) {
      const { taskJobPreflight } = await import("../../../packages/research/pipeline/src/lifecycle");
      const usageProblem = taskJobPreflight(group, action, args._.slice(2), args.flags);
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if (PG_REL) {
      const usageProblem = relPreflight(action || "", args._.slice(2), args.flags);
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if (PG_PRODUCE && action === "show" && !args._[2]) {
      bad(ctx, "usage: produce show <artifactId> [--json]"); return 2;
    }
    if (PG_PATROL) {
      const { patrolPgPreflight } = await import("./domain-barrel");
      const usageProblem = patrolPgPreflight(action || "", args._.slice(2), args.flags);
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if (PG_SKILL) {
      const { skillPgPreflight } = await import("./domain-barrel");
      const usageProblem = skillPgPreflight(action || "", args._.slice(2), args.flags);
      if (usageProblem) { bad(ctx, usageProblem); return 2; }
    }
    if (group === "kb") {
      const kbMsg = action === "promote" && !args._[2] ? "usage: kb promote <noteId> [--name <skill>] [--force]"
        : (action === "rm" || action === "remove") && !args._[2] ? "usage: kb rm <id>"
        : action === "unsupersede" && !args._[2] ? "usage: kb unsupersede <old>"
        : action === "undeprecate" && !args._[2] ? "usage: kb undeprecate <id>"
        : (action === "supersede" || action === "deprecate") && args.flags.reason === true ? "--reason requires a value"
        : action === "supersede" && (!args._[2] || !args._[3]) ? "usage: kb supersede <old> <new> [--reason \"...\"]"
        : action === "deprecate" && (!args._[2] || !args.flags.reason) ? "usage: kb deprecate <id> --reason \"...\""
        : "";
      if (kbMsg) { bad(ctx, kbMsg); return 2; }
    }
    if (group === "kb" && action === "ingest") {
      if (!args._[2]) { bad(ctx, "usage: kb ingest <artifactId> [--scope <key>] [--force]"); return 2; }
      if (args.flags.scope !== undefined) {
        if (args.flags.scope === true) { bad(ctx, "--scope requires a value"); return 2; }
        try { (await import("../../../packages/research/pipeline/src/writes")).validateScope(args.flags.scope); }
        catch (e: any) { bad(ctx, e.message); return 2; }
      }
    }
    if (PG_RESEARCH && action === "source" && args._[2] === "fetch" && (!args._[3] || !/^https?:\/\//i.test(String(args._[3])))) {
      bad(ctx, "usage: research source fetch <http(s)://url> [--tags ..] [--confidence A|B|C]"); return 2;
    }
    if (PG_RESEARCH && action === "evidence" && args._[2] === "assess" && !args._[3]) {
      bad(ctx, "usage: research evidence assess <evidenceId>"); return 2;
    }
    try {
      {
        const ds = await orm.getPgOrm(pgUrl);
        await checkBoundPgSchema(ds, home, pgUrl);
        const eventColumns = ["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"];
        // #176 W5b: schema version first, before any capability probe or binding write.
        await requirePgSchemaVersion(ds, SCHEMA_VERSION);
        if (PG_RESEARCH && action === "query") {
          await requirePgColumns(ds, { queries: ["id", "project_id", "text", "engine", "status", "note", "content_hash", "created"], query_sources: ["query_id", "source_id", "note", "created"], events: eventColumns });
        }
        if (group === "kb" && ["link", "import", "ingest", "promote", "rm", "remove", "supersede", "unsupersede", "deprecate", "undeprecate", "list", "show"].includes(action || "")) {
          const kbLinkCols = ["from_id", "to_id", "rel"];
          const relCols = "id src_type src_id dst_type dst_id rel weight created".split(" ");
          const kbCols = "id title body source_url origin tags confidence reuse content_hash scope created updated ngram ngram_tsv".split(" ");
          await requirePgColumns(ds, action === "link" ? { kb_notes: ["id", "title"], kb_links: kbLinkCols }
            : action === "rm" || action === "remove" ? { kb_notes: ["id", "title"], kb_links: kbLinkCols, events: eventColumns }
            : ["supersede", "unsupersede", "deprecate", "undeprecate"].includes(action || "") ? { kb_notes: "id title scope origin".split(" "), artifacts: ["id", "project_id"], relations: relCols, events: eventColumns }
            : action === "list" || action === "show" ? { kb_notes: "id title body source_url origin tags confidence reuse content_hash scope created updated".split(" "), ...(action === "show" ? { kb_links: kbLinkCols } : {}), relations: relCols, events: eventColumns }
            : action === "promote" ? { kb_notes: "id title body tags scope".split(" "), relations: relCols, evidence: ["id"], claims: ["id"], skills: "id name version description body tags origin enabled hits scope created updated ngram ngram_tsv".split(" "), events: eventColumns }
            : action === "ingest" ? { artifacts: ["id", "title", "content", "kind"], kb_notes: kbCols, events: eventColumns }
            : { kb_notes: kbCols });
        }
        if (PG_RESEARCH && action === "claim") {
          await requirePgColumns(ds, { claims: ["id", "project_id", "text", "status", "confidence", "content_hash", "created", "updated", "channel", "scope"], ...(args._[2] === "calibration" ? { events: eventColumns } : {}) });
        }
        if (PG_RESEARCH && ["source", "evidence"].includes(action || "") && args._[2] === "rm") {
          await requirePgColumns(ds, { sources: ["id", "project_id", "title", "ngram", "ngram_tsv"], evidence: ["id", "project_id", "source_id", "quote", "ngram", "ngram_tsv"], claims: ["id", "project_id", "text", "status", "updated"], claim_evidence: ["claim_id", "evidence_id", "stance"], events: eventColumns });
        }
        if (PG_RESEARCH && action === "source" && args._[2] === "fetch") {
          await requirePgColumns(ds, { sources: ["id", "project_id", "url", "title", "url_hash", "content_hash", "abstract", "content", "engine", "relevance", "confidence", "tags", "retrieved_at", "created", "ngram", "ngram_tsv"], projects: ["id", "name", "status"], config: ["key", "value"], events: eventColumns });
        }
        if (PG_RESEARCH && action === "evidence" && args._[2] === "assess") {
          await requirePgColumns(ds, { evidence: ["id", "project_id", "source_id", "quote", "note", "locator"], sources: ["id", "title", "url"], projects: ["id", "name", "status"], events: eventColumns });
        }
        if (PG_RESEARCH && action === "claim" && ["link", "unlink", "resolve", "unresolve"].includes(args._[2] || "")) {
          await requirePgColumns(ds, { claims: ["id", "project_id", "text", "status", "updated", "channel"], evidence: ["id", "project_id", "source_id"], claim_evidence: ["claim_id", "evidence_id", "stance"], events: eventColumns });
        }
        if (PG_TECHTREE) {
          await requirePgColumns(ds, { trees: ["id", "project_id", "name", "note", "created"], nodes: ["id", "tree_id", "key", "name", "kind", "tier", "cost", "cost_unit", "payload", "tags", "created", "ngram"], node_edges: ["id", "tree_id", "parent_id", "child_id", "rel", "mode", "required", "min_level", "weight", "note", "created"], node_state: ["tree_id", "node_id", "context", "status", "updated"], node_index: ["tree_id", "built_at", "dirty", "topo_order", "tiers", "in_degree"], node_closure: ["tree_id", "ancestor", "descendant", "depth"], node_conditions: ["id", "node_id", "name", "kind", "expr", "op", "value", "required", "effect", "weight", "note", "created"], ...(group === "node" && action === "import" ? { meta: ["key", "value"], relations: ["src_type", "src_id", "dst_type", "dst_id"] } : {}), events: eventColumns });
        }
        if (PG_VERIFY) {
          await requirePgColumns(ds, {
            verifier_instances: "id identity_sha256 kind pack pack_version binding owner schedule state note created updated incarnation binding_rev".split(" "),
            verifier_leases: "instance_id generation holder attempt_id expires_at claimed_at claim_op_id terminal_run_id updated".split(" "),
            verifier_op_receipts: "op_id instance_id kind actor request_sha256 generation outcome result_json created".split(" "),
            verifier_runs: "id instance_id verdict judged_at target_sha payload_sha256 archive_sha256 created mode lease_generation attempt_id op_id evidence_ref publish_state".split(" "),
            verifier_packs: "id name version scope manifest_sha256 engine contract_version tags_json specs_json signing_key_id signature signature_status state note created updated".split(" "),
            events: eventColumns,
          });
        }
        if (PG_PREDICT) {
          await requirePgColumns(ds, { claims: ["id", "project_id", "text", "status", "confidence", "channel", "created", "updated"], claim_evidence: ["claim_id", "evidence_id", "stance"], evidence: ["id", "project_id", "source_id", "note", "created"] });
        }
        if (PG_SKILL || PG_AGENT_MATCH) {
          const skillWrite = PG_SKILL && PG_SKILL_WRITES.has(action || "");
          const searchCols = action === "add" || action === "import" ? ["ngram", "ngram_tsv"] : action === "match" ? ["ngram_tsv"] : [];
          await requirePgColumns(ds, {
            skills: ["id", "name", "version", "description", "body", "tags", "origin", "enabled", "hits", "scope", "created", "updated", ...searchCols],
            skill_refs: ["id", "skill_id", "path", "content"],
            relations: ["src_type", "src_id", "dst_type", "dst_id", "rel", ...(action === "match" ? ["id", "created"] : [])],
            ...(action === "match" || (skillWrite && (action === "add" || action === "import")) ? { events: eventColumns } : {}),
          });
        }
        if (PG_TASK) {
          await requirePgColumns(ds, { artifacts: ["id", "project_id", "kind", "title", "format", "content", "version", "created", "updated", "meta"], projects: ["id", "name", "status"], events: eventColumns, ...(action === "stale" ? { config: ["key", "value"] } : {}),
            // --node writes the task first, then the relation: check the relation side up front too.
            ...(action === "add" && args.flags.node !== undefined ? { relations: "id src_type src_id dst_type dst_id rel weight created".split(" "), trees: ["id", "name"], nodes: ["id", "tree_id", "key", "name"], meta: ["key", "value"] } : {}) });
        }
        if (PG_CONFIG) {
          await requirePgColumns(ds, { config: ["key", "value", "note", "updated"], ...(PG_CONFIG_W ? { events: eventColumns } : {}) });
        }
        if (PG_REL) {
          const cols: Record<string, string[]> = Object.fromEntries(
            "relations:id src_type src_id dst_type dst_id rel weight created|meta:key value|trees:id project_id name|nodes:id tree_id key name|claims:id project_id text|evidence:id project_id quote|sources:id project_id title|queries:id project_id text|kb_notes:id title scope origin|artifacts:id project_id kind title|skills:name description|projects:id name"
              .split("|").map((e) => { const [t, c] = e.split(":"); return [t, c.split(" ")]; })
          );
          if (PG_REL_WRITES) cols.events = eventColumns;
          await requirePgColumns(ds, cols);
        }
        if (PG_PRODUCE) {
          const report = action === "report";
          const readsResearch = report || action === "outline";
          await requirePgColumns(ds, {
            artifacts: ["id", "project_id", "kind", "title", "format", "content", "version", "created", "updated", "meta"],
            projects: ["id", "name", "status", ...(readsResearch ? ["question"] : [])],
            meta: ["key", "value"],
            ...(readsResearch ? {
              claims: ["id", "project_id", "text", "status", "created", ...(report ? ["confidence"] : [])],
              evidence: ["id", "project_id", "source_id", "quote", "created", ...(report ? ["locator"] : [])],
              sources: ["id", "project_id", "title", ...(report ? ["url", "confidence", "relevance", "retrieved_at"] : [])],
              events: eventColumns,
            } : {}),
            ...(report ? {
              relations: ["src_type", "src_id", "dst_type", "dst_id", "rel"],
              claim_evidence: ["claim_id", "evidence_id"],
            } : {}),
          });
        }
        if (PG_PROJECT_STATUS) {
          await requirePgColumns(ds, { projects: ["id", "name", "status", "updated"], meta: ["key", "value"], events: eventColumns, ...(action === "rm" ? Object.fromEntries(["queries", "sources", "evidence", "claims", "artifacts", "trees"].map((t) => [t, ["project_id"]])) : {}) });
        }
        if (PG_JOB && action) {
          await requirePgColumns(ds, {
            jobs: ["id", "title", "command", "every_minutes", "at", "enabled", "runs", "last_run", "status", "created", "project_id", "owner"],
            runs: ["id", "job_id", "started", "finished", "rc", "output"],
            ...(action === "list" ? { projects: ["id", "name"], meta: ["key", "value"], config: ["key", "value"] } : {}),
            ...(action === "show" ? { config: ["key", "value"], events: eventColumns } : {}),
          });
        }
        if (PG_PATROL) {
          await requirePgColumns(ds, {
            patrol_checks: ["id", "name", "description", "severity", "enabled"],
            patrol_findings: ["id", "check_id", "row_key", "severity", "status", "first_seen", "last_seen", "note"],
          });
        }
        const PG_VERIFY_WRITE = (PG_VERIFY_INSTANCE && (["create", "retire", "state", "rebind"].includes(args._[2] || "") || (["patrol", "retention"].includes(args._[2] || "") && args.flags?.apply === true))) || (PG_VERIFY_LEASE && ["claim", "renew", "release"].includes(args._[2] || "")) || (PG_VERIFY_PACK && ["register", "retire"].includes(args._[2] || "")) || PG_VERIFY_RUN;
        const PG_DEFERRED_BIND = PG_RESEARCH && ((action === "source" && args._[2] === "fetch") || (action === "evidence" && args._[2] === "assess"));
        if (PG_DEFERRED_BIND) {
          // Verify any existing binding read-only; defer bindPgWorkspace() until fetch/parse or model assessment actually succeeds so failures and offline fallbacks leave zero DB/file writes.
          await checkBoundPgSchema(ds, home, pgUrl);
          const existing = await ds.query("SELECT value FROM meta WHERE key=$1", ["backend_binding"]);
          if (existing[0]?.value) await verifyPgBinding(ds, pgUrl);
        } else if (PG_PATROL_WRITE || PG_VERIFY_WRITE || (PG_TASK && PG_TASK_WRITES.includes(action || "")) || PG_CONFIG_W || PG_REL_WRITES || (PG_SKILL && PG_SKILL_WRITES.has(action || "")) || (PG_TECHTREE && ((group === "tree" && ["new", "use"].includes(action || "")) || (group === "node" && (PG_TECHTREE_WRITES.includes(action || "") || PG_TECHTREE_COND_WRITE)))) || (PG_RESEARCH && ["add", "attach", "done", "link", "unlink", "resolve", "unresolve", "rescope", "rm"].includes(args._[2] || "")) || (group === "kb" && ["add", "link", "import", "rescope", "promote", "rm", "remove", "supersede", "unsupersede", "deprecate", "undeprecate"].includes(action || "")) || (group === "project" && ["new", "use", "rm", "restore"].includes(action || ""))) {
          await bindPgWorkspace(ds, home, pgUrl, appVersion());
        } else {
          // Read commands do not create/update metadata or workspace files.
          await verifyPgBinding(ds, pgUrl);
        }
      }
    } catch (e: any) { bad(ctx, e instanceof PgCapabilityError ? e.message : pgFailure()); return 1; }
  }
  // #175: 用法错误（rc=2）必须先于工作区 db 门禁与开库——缺库或库打不开时，
  // 命令体内的旗标校验根本轮不到，--as-of 这类用法错误会被降级成 rc=1 运行错误。
  // 这里只跑不碰 I/O 的旗标面校验（不读 material/candidates、不碰 db）。
  if (group === "verify" && action) {
    const { preflightUsage } = await import("../../../packages/ops/tools/src/verify-cmds");
    const usageProblem = preflightUsage(action, args._.slice(2), args);
    if (usageProblem) { bad(ctx, usageProblem); return 2; }
    // #222: prune only reads and deletes verify files — it runs before any workspace boot, so no database (the
    // workspace's or a verifier repo's) is opened, created or migrated; registry pins come from a read-only open
    if (action === "prune") {
      const { runPruneCommand } = await import("../../../packages/ops/tools/src/verify-prune");
      return runPruneCommand(ctx, home, args._.slice(2), args.flags as Record<string, unknown>);
    }
    if (action === "pack" && PACK_READONLY_SUBS.includes(args._[2] || "")) {
      const { runPackCommand } = await import("../../../packages/ops/tools/src/verify-pack");
      return runPackCommand(ctx, args._.slice(2), args.flags as Record<string, any>);
    }
  }
  // #220 (review of f509022): task/job usage errors are rc2 before the db too, not rc1 when the db is missing/broken.
  if ((group === "task" || group === "job") && action) {
    const { taskJobPreflight } = await import("../../../packages/research/pipeline/src/lifecycle");
    const usageProblem = taskJobPreflight(group, action, args._.slice(2), args.flags);
    if (usageProblem) { bad(ctx, usageProblem); return 2; }
  }
  if (group === "rel") {
    const usageProblem = relPreflight(action || "", args._.slice(2), args.flags);
    if (usageProblem) { bad(ctx, usageProblem); return 2; }
  }
  // plugin management never touches the db (DSH exemplar: launcher-owned
  // mode) — it must work on a fresh workspace before `db init`
  // #18②: DB-free verify reads — example / lint-candidates are construction-surface
  // helpers that never touch the workspace db; refusing them on an empty YGL_HOME
  // sends authors the wrong way (they need examples, not a database).
  const VERIFY_DB_FREE = group === "verify" && (action === "example" || action === "lint-candidates" || action === "probe" || action === "self-check" || action === "collect"); // #93-①: self-check 语料驱动
  if (VERIFY_DB_FREE) process.env.YGL_DB_NO_CREATE = "1"; // #18: 不静默建库（缺库→:memory:）
  // #430: `ygl-trees doctor` can diagnose native-abi / driver even when no workspace DB exists yet.
  if (!pgUrl && group === "doctor" && !action && !require("node:fs").existsSync(file)) {
    return runDbFreeDoctor(ctx, file, args);
  }
  const needInit = !pgUrl && !(group === "db" && action === "init") && group !== "plugin" && !VERIFY_DB_FREE; // B7: PG 模式不要求 SQLite 工作区
  if (needInit && !require("node:fs").existsSync(file)) {
    // #18.3: a missing workspace is a RUNTIME condition (db not initialized),
    // not a usage error — rc=1 on the verify construction surface too.
    bad(ctx, `no database at ${file}`);
    // P1-4 (REVIEW-0.84.0): with --json, stdout is the machine channel — bad()
    // already emits the single {"error":…} object; these hints must not pollute
    // it. They go to stderr for humans/CI logs instead.
    // 0.83 (user report ③): name the workspace root cause — a foreign
    // YGL_HOME (or its absence) is invisible otherwise, and the user chases
    // the db instead of the environment.
    const wsHint = `  run: ygl-trees db init\n  workspace: ${home}${process.env.YGL_HOME ? "  (from YGL_HOME)" : "  (default ~/.ygl-trees — set YGL_HOME to switch)"}`;
    if (ctx.json) console.error(wsHint); else out(ctx, wsHint);
    // #18.3（监督席裁定 a）：缺工作区在 **verify 构造面**是运行条件（rc=1）；
    // 其余命令保持 rc=2——契约 contract-audit 'usage: db missing' 钉死 rc2，不改冻结面。
    return group === "verify" ? 1 : 2;
  }

  // ── Cordis composition via bootApp (DSH profile-boot exemplar) ──
  // Base bundle from ygl.bundle.json (data), user layer from the workspace
  // profile; per-plugin issues surface through StartupError → diagnostics.
  const VERSION = appVersion();
  let booted: BootedApp;
  // #176 W2-S5: unarchive is the explicit recovery entry for an archived SQLite copy.
  // It must open that file before the ordinary workspace face is composed.
  if (!pgUrl && group === "db" && action === "unarchive") {
    const { run: runDb } = await import("../../../packages/ops/tools/src/db-cmds");
    const env = { ctx, orm, invocation, detachControl, stagePublication, db: null, store: null, asyncStore: null, cordis: null, home, dbFile: file, pgUrl: undefined, plugins: { loaded: [], commands: [] }, version: appVersion() } as unknown as Parameters<typeof runDb>[0];
    return runDb(env, action, args._.slice(2), args);
  }
  // B7：PG 模式跳过 SQLite Cordis boot——db/store 为 null，asyncStore 走 PgAsyncDb
  // （直连面已在上方 allowlist 收口；写面/事件面全部点名拒绝，不静默回落）。
  if (pgUrl) {
    booted = { ctx: null as any, db: null as any, store: null as any, pluginCommands: {}, loadedPlugins: [] } as any;
  } else
  try {
    // Batch-16: concurrent CLI workers can collide while one opens the workspace
    // ("cannot open database … database is locked" — the ORM/WAL switch). Retry
    // the whole boot a few times with jitter; the foreign writer releases the
    // lock in ms. Non-lock failures fall through immediately.
    for (let attempt = 0; ; attempt++) {
      try {
        booted = await bootApp({
          home,
          dbFile: file,
          baseBundle: loadBundle().map((id) => {
            const entry = PLUGINS[id];
            if (!entry) throw new Error(`bundle lists unknown plugin '${id}' (known: ${Object.keys(PLUGINS).join(", ")})`);
            return { id, apply: entry.apply, inject: entry.inject, config: entry.config };
          }),
          version: VERSION, invocation, orm, output: ctx,
        });
        break;
      } catch (bootErr) {
        const msg = String((bootErr as any)?.message || bootErr);
        if (attempt < 5 && (bootErr as any)?.dbOpenCleanupComplete === true && /database is locked|SQLITE_BUSY/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 60 * 2 ** attempt + Math.random() * 80));
          continue;
        }
        throw bootErr;
      }
    }
  } catch (e: any) {
    if (e instanceof StartupError) {
      // P0 fix (a2a 7aa5c871): a bad plugin entry must not brick the home —
      // plugin remove/install must work even when other plugins fail to load.
      // If the command is plugin-related, proceed with a degraded boot.
      if (group === "plugin") {
        const pluginCmds = await import("./plugin");
        const { dbPath } = await import("../../../packages/core/database/src/db");
        const dbFile2 = dbPath(home);
        // Minimal env — no plugins, direct DB access
        const env2: any = {
          home, dbFile: dbFile2, ctx,
          db: null, store: null, cordis: null,
        };
        // JSON purity: stdout is the machine channel — degraded-mode notice goes to stderr there
        if (ctx.json) console.error(paint(C.yellow, "  ! degraded mode: user plugins failed to load — plugin commands only", ctx.color));
        else out(ctx, paint(C.yellow, "  ! degraded mode: user plugins failed to load — plugin commands only", ctx.color));
        return pluginCmds.runPluginCommand(env2, action || "list", args._.slice(2), args);
      }
      reportStartupFailure(e, home, VERSION);
      bad(ctx, "startup failed; inspect the private startup report");
      return 1;
    }
    const abiHint = formatNativeAbiError(e);
    if (abiHint) {
      if (group === "doctor" && !action) return runDbFreeDoctor(ctx, file, args, e);
      bad(ctx, abiHint);
      return 1;
    }
    bad(ctx, `cannot open database ${file}: ${e?.message || e}`);
    // F2 fix (a2a review): --json mode must stay a single parseable object —
    // suppress the human-only lock hints. Also check PID liveness, not just
    // directory existence (a live serve holder is NOT stale).
    const lock = `${file}.ygllock`;
    if (!ctx.json && require("node:fs").existsSync(lock)) {
      const pidFile = require("node:path").join(lock, "pid");
      let holder = "?";
      try { holder = require("node:fs").readFileSync(pidFile, "utf8").trim(); } catch { /* */ }
      let alive = false;
      try { process.kill(Number(holder), 0); alive = true; } catch (err: any) { alive = err.code === "EPERM"; }
      if (alive) {
        // 0.79.1 (R297 user report): the old hint guessed "(serve? webui
        // dashboard)" — serve never takes the write lock, so the guess sent
        // users to kill the wrong process. Echo the holder's self-reported
        // command line from the lock dir instead.
        let holderCmd = "";
        try { holderCmd = require("node:fs").readFileSync(require("node:path").join(lock, "cmd"), "utf8").trim(); } catch { /* */ }
        out(ctx, `  lock held by live process pid ${holder}${holderCmd ? `\n  holder command: ${holderCmd}` : " (parallel CLI session — serve never takes the write lock)"}`);
        out(ctx, `  reads still work; the lock serializes CLI writers and self-heals when pid ${holder} exits`);
        out(ctx, `  force through (know what you are doing): YGL_TEST=1  ·  inspect/clear: ygl-trees db unlock`);
      } else {
        out(ctx, `  orphaned lock (pid ${holder} is dead) — removing: ${lock}`);
        try { require("node:fs").rmSync(lock, { recursive: true, force: true }); } catch { /* */ }
        out(ctx, `  retry the command — the lock has been cleaned`);
      }
    }
    return 1;
  }
  const app = booted.ctx;
  const db = booted.db;
  const store = booted.store;
  // B1 (PG plan): async read facade — research cmds switch here first; the
  // legacy sync store stays for db-cmds/webui until their own small batch.
  const { AsyncResearchStore } = await import("../../../packages/research/pipeline/src/async-store");
  const pluginCommands = booted.pluginCommands;
  const loadedPlugins = booted.loadedPlugins;
  // #53: first native-driver open of an OLD workspace converts DELETE→WAL.
  // That is durable and one-way for ≤0.114.11; surface it on stderr (stdout
  // stays the machine channel) and name the downgrade escape hatch.
  {
    const jb = (booted.db as any)?.journalBlocked as { want: string; actual: string } | null | undefined;
    if (jb) {
      console.error(
        paint(
          C.yellow,
          `  ! journal_mode ${jb.want} switch BLOCKED (another open connection; DB stays ${jb.actual}).
` +
            `    close every ygl/serve/probe process, then retry; or set YGL_LEGACY_JOURNAL=1 on a clean session.`,
          ctx.color
        )
      );
    }
    const jm = (booted.db as any)?.journalMigration as { from: string; to: string } | null | undefined;
    if (jm) {
      console.error(
        paint(
          C.yellow,
          `  ! journal_mode ${jm.from} → ${jm.to}: existing workspace ${
            jm.to === "wal" ? "converted (≤0.114.11 cannot reopen WAL)" : "set to legacy (downgrade-compatible)"
          }.
` +
            `    keep legacy: YGL_LEGACY_JOURNAL=1 (upgrade-proof) · downgrade: close all sessions, then
` +
            `    sqlite3 "<db>" "PRAGMA journal_mode=DELETE;"`,
          ctx.color
        )
      );
    }
  }
  const asyncStore = pgUrl ? new AsyncResearchStore(pgUrl) : new AsyncResearchStore(db);
  invocation.own({ name: "native-store", close: () => asyncStore.close() });
  const env: any = {
    ctx, orm, invocation, detachControl, stagePublication,
    cordis: app,     // Cordis Context (long-running services)
    db,              // DB instance (from ctx.database or fallback)
    store,           // Store (from ctx.research or fallback) — legacy sync face
    asyncStore,  // B1 facade；B7: PG 直连形态
    plugins: { loaded: loadedPlugins, commands: Object.keys(pluginCommands) },
    args, home, group, pgUrl: pgUrl || undefined,
    ...(pgUrl ? { bindPgWorkspace: async () => { const ds = await orm.getPgOrm(pgUrl); await bindPgWorkspace(ds, home, pgUrl, appVersion()); } } : {}),
    dbFile: file,   // resolved --db (or workspace default) for the brief payload
    version: appVersion(), // diagnostics surface (doctor update_hint; never gates)
  };

  /** #40 (owner 2026-10-22): best-effort update nag + detached cache refresh.
   *  Never touches stdout, never changes rc, never runs in scheduler context. */
  const afterCommand = (code: number): number => {
    try {
      maybeNag(home, appVersion(), group, action || "", !!ctx.json, db);
      maybeRefresh(home, appVersion(), group, action || "", db);
    } catch {
      /* informational only — a nag failure must never fail the command */
    }
    return code;
  };

  /** Async commands (e.g. source fetch) return a promise; main must keep the
   *  db open until it settles — hence the awaited dispatch below.
   *  Domain routing: each group maps to its owning domain module. */
  // Load the literal domain barrel only for real commands; bundlers still trace every route.
  const dispatch = async (): Promise<number> => {
    const t0 = Date.now();
    // R10.3: one run id per CLI invocation — same-process events carry it in
    // their payload so `agent log --run` can reconstruct the invocation.
    process.env.YGL_RUN_ID = process.env.YGL_RUN_ID || String(Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    // R14 L3 (DSH exemplar): plugin management is launcher-owned — a bin mode
    // dispatched BEFORE the domain routes, not a packages command.
    if (group === "plugin") {
      const rc = await runPluginCommand(env, action || "", args._.slice(2), args);
      return afterCommand(typeof rc === "number" ? rc : 0);
    }
    // R14 L3: plugin-contributed command groups win before "unknown group"
    const pluginCmd = pluginCommands[group];
    if (pluginCmd) {
      const rc = await pluginCmd.run(env, action || "", args._.slice(2), args);
      const code = typeof rc === "number" ? rc : 0;
      try {
        // 0.93 T3: cmd.run attribution — bare shells keep the historical
        // "cli" actor; session-tagged invocations (YGL_SESSION/DSH_SESSION_ID)
        // carry their seat identity so adoption telemetry can tell seats apart
        // (production ops-handbook blind spot #1, mirrored on our side).
        const actor = process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "cli";
        db.run(
          "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
          [`${process.env.YGL_RUN_ID}`, new Date().toISOString(), actor, "cmd.run", group, String(action || ""),
           JSON.stringify({ run: process.env.YGL_RUN_ID, group, action: action || "", rc: code, duration_ms: Date.now() - t0, plugin: true, session: actor === "cli" ? undefined : actor }),
           code === 0 ? "info" : code === 2 ? "warn" : "error"]
        );
      } catch { /* telemetry best-effort */ }
      return afterCommand(code);
    }
    const { DOMAIN_MODULES } = await import("./domain-barrel");
    const mod = DOMAIN_MODULES[group];
    if (!mod) {
      // Help guidance: suggest closest match for unknown commands
      const known = ["agent","research","produce","kb","skill","tree","node","task","rel","plugin","webui","db","doctor","config","job","patrol","verify","project","mcp","llms","version","help"];
      const aliases: Record<string, string> = {
        database: "db", data: "db", sqlite: "db",
        knowledge: "kb", notes: "kb", notebook: "kb",
        helth: "doctor", check: "doctor", health: "doctor",
        server: "webui", dashboard: "webui", ui: "webui",
        timeline: "db", "time-travel": "db", workspace: "db", obsidian: "db",
      };
      const input = String(group).toLowerCase();
      const suggestions: string[] = [];
      // 0. alias check (database→db, knowledge→kb, etc.)
      if (aliases[input]) suggestions.push(aliases[input]);
      // 0b. alias prefix (databse→database→db, knolge→knowledge→kb)
      for (const [alias, cmd] of Object.entries(aliases)) {
        if (alias.startsWith(input.slice(0, 4)) && !suggestions.includes(cmd)) {
          suggestions.push(cmd); break;
        }
      }
      // 1. exact prefix match (strongest)
      for (const k of known) if (k.startsWith(input.slice(0, 3)) && !suggestions.includes(k)) suggestions.push(k);
      // 2. subsequence match (input chars appear in order)
      if (suggestions.length < 2) {
        for (const k of known) {
          if (suggestions.includes(k)) continue;
          let ki = 0;
          for (const ch of input) {
            ki = k.indexOf(ch, ki);
            if (ki === -1) break;
            ki++;
          }
          if (ki !== -1) suggestions.push(k);
          if (suggestions.length >= 3) break;
        }
      }
      // 3. known command contains input
      if (suggestions.length < 2) {
        for (const k of known) if (k.includes(input) && !suggestions.includes(k)) suggestions.push(k);
      }
      if (suggestions.length === 1) {
        bad(ctx, `unknown group: ${group} — did you mean "${suggestions[0]}"?`);
      } else if (suggestions.length > 1) {
        bad(ctx, `unknown group: ${group} — did you mean: ${suggestions.slice(0, 3).join(" | ")}?`);
      } else {
        bad(ctx, `unknown group: ${group}`);
      }
      if (!ctx.json) {
        // 0.104.0 (batch nine P1): the research verbs are actions, not groups
        // — `ygl-trees claim list` reads like a command and dead-ends in the
        // suggestion list, so name the owning group instead of only guessing.
        const owner = { claim: "research", source: "research", evidence: "research", query: "research", predict: "research" }[input];
        if (owner) {
          out(ctx, paint(C.dim, `  try: ygl-trees ${owner} ${input} …  (${input} is an action of the ${owner} group)`, ctx.color));
        }
        out(ctx, paint(C.dim, "  try: ygl-trees (no args) for full usage", ctx.color));
      }
      if (!ctx.json) out(ctx, usage(ctx.color)); // usage text belongs to the human channel
      return 2;
    }
    const rc = await mod.run(env, action || "", args._.slice(2), args);
    const code = typeof rc === "number" ? rc : 0;
    // R10.3: cmd.run ledger row — rc-mapped severity (0→info, 2→warn, else→error)
    try {
      if (!db) return code; // B7: PG 模式无 SQLite 事件面（cmd.run 只记 SQLite 工作区）
      // 0.93 T3: session attribution (see the plugin-branch twin above)
      const actor = process.env.YGL_SESSION || process.env.DSH_SESSION_ID || "cli";
      db.run(
        "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
        [
          `${process.env.YGL_RUN_ID}`,
          new Date().toISOString(),
          actor,
          "cmd.run",
          group,
          String(action || ""),
          JSON.stringify({ run: process.env.YGL_RUN_ID, group, action: action || "", rc: code, duration_ms: Date.now() - t0, session: actor === "cli" ? undefined : actor }),
          code === 0 ? "info" : code === 2 ? "warn" : "error",
        ]
      );
    } catch { /* telemetry best-effort — never fail the command */ }
    return afterCommand(code);
  };

  return dispatch()
    .then((rc) => rc)
    .catch((e: any) => {
      bad(ctx, pgUrl ? pgFailure() : e?.message || String(e));
      if (process.env.YGL_DEBUG && !pgUrl) console.error(e);
      return 1;
    });
  });
}

// ── llms manifest: structured capability list for LLM consumption ──
// Ant Design "for-agents" pattern: one command gives any Agent the full
// command surface, contracts, and skill list — no need to read docs.
export function generateLlmsManifest(): string {
  const V = appVersion();
  const L: string[] = [];
  L.push(`# ygl-trees v${V} — AI Agent Research Workbench`);
  L.push("");
  L.push(`> Single SQLite source of truth. Research → Production → Knowledge Reuse + Tech Tree.`);
  L.push(`> CLI for AI agents: every command supports --json (machine-readable, including errors).`);
  L.push("");
  L.push(`## Frozen Contracts`);
  L.push("");
  L.push(`| Contract | Rule | Gate |`);
  L.push(`|---|---|---|`);
  L.push(`| Exit codes | 0 success (incl. duplicate) · 1 runtime error · 2 usage error | contract 4 |`);
  L.push(`| --json | stdout is ONE JSON object/array; failures emit {"error":"..."} + rc 1/2 | contract 5 |`);
  L.push(`| Write idempotency | same content re-run → rc=0 + duplicate:true | contract 1+2 |`);
  L.push(`| Bad references | named not-found (never raw SqliteError) | contract 3 |`);
  L.push(`| Flag validation | bare flag / bad enum → rc=2, never writes "true"/"nonsense" | contract 6 |`);
  L.push(`| Field naming | snake_case only, camelCase leak = violation | contract 5 |`);
  L.push("");
  L.push(`## Command Surface`);
  L.push("");
  const groups: Array<[string, string, Array<[string, string]>]> = [
    ["scenarios", "pick a walkthrough by use case (docs/scenarios.md)", [
      ["工程迭代/预测回测/证据调研/知识复利/协作治理/采纳追踪", "six standard flows, each: entry → commands → exit → criteria → anti-patterns"],
    ]],
    ["agent", "Agent-facing views (START HERE)", [
      ["agent brief", "current state + next actions"],
      ["agent match \"<task>\" [--limit N] [--all]", "which skill handles this task (--all: also skills whose source note is superseded / deprecated, #321)"],
      ["agent log [--level] [--run]", "recent events with filters"],
    ]],
    ["research", "Evidence-first research pipeline", [
      ["research query add \"<text>\"", "register a search query"],
      ["research source add --title --url", "add a source (also: --relevance 0-5 --confidence A|B|C); --batch <file.jsonl> = jsonl 整批拒批量（all-or-nothing）"],
      ["research source fetch <url>", "fetch page, extract title/meta/text"],
      ["research evidence add <sid> --quote \"...\"", "verbatim quote from source; --batch <file.jsonl> = 全批拒批量（行={source_id,quote,note?,locator?}）"],
      ["research evidence show <eid> [--json]", "full evidence row + linked claims + source summary"],
      ["research claim add \"<text>\"", "refutable assertion; --batch <file.jsonl> = jsonl 整批拒批量（all-or-nothing，坏行点名行号）"],
      ["research claim link <cid> <eid> --stance supports|refutes", "link claim to evidence"],
      ["research claim resolve <cid> --as supported|refuted|contested", "manual arbitration"],
      ["research claim unresolve <cid>", "reset to unverified (undo link auto-promote)"],
      ["research claim evaluate <cid>", "decision model confidence (0-5 → A/B/C/D), persisted as claim.eval"],
      ["research claim calibration [--all]", "model-vs-human grade gap (校准预测判据 ≥60%)"],
      ["research predict list [--all] [--due]", "P / Brier + settlement-note drift"],
      ["research predict score [--all] [--channel <c>]", "channel hit rate / mean Brier"],
      ["research evidence assess <eid>", "decision model quality assessment"],
      ["research evidence rm <eid> [--force]", "delete evidence (refuse if linked)"],
      ["research claim unlink <cid> <eid>", "remove one claim-evidence link"],
      ["research claim show <cid> [--json]", "full claim row + linked evidence + source summary"],
      ["research claim rescope <id> --scope <s>", "change claim grant; explicit empty scope is unattributed"],
    ]],
    ["produce", "Reports + engineering artifacts", [
      ["produce outline", "auto-outline from claims"],
      ["produce section <title> --body|-f", "add section"],
      ["produce report", "assemble claims+evidence+sections → report"],
      ["produce spec <title> --body|-f", "requirements spec artifact"],
      ["produce design <title> --body|-f --design-type ui-ux|arch|decision", "design artifact"],
      ["produce export <id> <file>", "export artifact to file"],
    ]],
    ["kb", "Long-term knowledge + reuse", [
      ["kb add --title --body|-f [--scope <k>]", "add knowledge note (#276: scope dept:<id>|bench:<id>|*|restricted)"],
      ["kb rescope <id> --scope <k>", "change a note grant scope (idempotent; #276)"],
      ["kb list [--scope <k>] [--all]", "list notes, filtered by grant scope (#276); --all includes superseded / deprecated (#321)"],
      ["kb import <dir|file.md> [--scope <k>]", "batch markdown import (>1MB skipped, --force to include)"],
      ["kb search \"<q>\" [--eval] [--scope <k>] [--all]", "FTS5 CJK search (--eval: semantic re-rank via decision model; --all: include superseded / deprecated, #321)"],
      ["kb supersede <old> <new> [--reason]", "mark a note as replaced by another (kept, hidden from search/list; #321)"],
      ["kb unsupersede <old>", "undo kb supersede"],
      ["kb deprecate <id> --reason", "retire a note with no replacement (#321)"],
      ["kb undeprecate <id>", "undo kb deprecate"],
      ["kb rm <id>", "remove note (needs delete rights; prefer supersede / deprecate)"],
      ["kb ingest <artifactId> [--scope <k>]", "sink a report into kb"],
      ["kb promote <noteId>", "promote note to reusable skill"],
    ]],
    ["library", "Market experience library (read-only feed)", [
      [LIBRARY_LIST_USAGE, "paged feed, contract ygl-library/1; " + LIBRARY_PROJECT_HELP],
      ["library show <kind> <id>", "one row + body; claim adds evidence[]"],
    ]],
    ["skill", "Skill registry (L1/L2/L3)", [
      ["skill list", "all skills with hits"],
      ["skill match \"<query>\" [--limit N] [--all]", "full-text match for agent (--all: include skills whose source note is superseded / deprecated, #321)"],
      ["skill show <name>", "full skill body"],
      ["skill link [--global]", "junction to .agents/skills/ (or ~/.agents/skills/)"],
    ]],
    ["tree / node", "Tech tree model (nodes/edges/conditions/closure)", [
      ["tree new <name>", "create tree"],
      ["node add <key>", "add node (--name --kind --tier --cost --tags)"],
      ["node link <parent> <child> [--rel prereq|unlock|excludes|enables] [--mode AND|OR|XOR|NOT] [--optional]", "link nodes"],
      ["node move <key> --to <tree>", "move one node between trees (edges inside its tree block the move)"],
      ["node cond <key> --name <c> --kind <k> [--op eval] [--value \"<question>\"]", "add condition (eval = decision model gate)"],
      ["node index", "rebuild closure + topo order"],
      ["node can <key> [--state k=v] [--eval]", "can unlock? (required vs optional + cost)"],
      ["node ready [--all]", "currently unlockable set (--all: every tree)"],
      ["node cond --due [--days n] [--eval]", "eval gates with deadlines due in n days"],
      ["node path <key>", "dependency-order path (OR branches not optimized)"],
      ["node unlock <key>", "mark unlocked"],
      ["node list", "list with state column (locked/unlocked)"],
      ["node rm <key>", "delete node (FK cascades edges/conditions/state)"],
      ["node validate", "cycles, dangling edges, dirty index"],
    ]],
    ["task", "Task state machine", [
      ["task add \"<title>\" [--owner <who>]", "create task (todo)"],
      ["task list [--status] [--owner]", "list by status / owner (owner, status_at, done_at)"],
      ["task doing <id> / task done <id> / task todo <id>", "advance or roll back"],
      ["task cancel <id> --reason <why> / task reopen <id>", "close without doing it (reason required) / back to todo (#220)"],
      ["task assign <id> <owner>", "set the owner"],
      ["task stale [--all]", "open tasks past the doing/todo thresholds (#220)"],
    ]],
    ["rel", "Relation fabric (cross-entity linking)", [
      ["rel add <src> <dst> [--rel t]", "link two refs: node:key claim:id kb:id artifact:id ..."],
      ["rel list [--src r] [--dst r]", "browse relations"],
      ["rel prune [--dry-run]", "delete relations whose endpoint row is gone (doctor flags them)"],
    ]],
    ["plugin", "User-level plugin distribution (R14 L3)", [
      ["plugin init", "create $YGL_HOME/plugins profile"],
      ["plugin install <spec>", "npm package / git url / local dir (auto link:)"],
      ["plugin config <name> '<json>'", "set plugin config"],
      ["plugin disable/enable <name>", "toggle plugin"],
      ["plugin list", "version + state + resolvable"],
    ]],
    ["webui", "Dashboard (React + embedded)", [
      ["webui serve [--port N] [--host H]", "live dashboard (default 127.0.0.1, --host 0.0.0.0 for LAN)"],
      ["webui export [--out <file>]", "single-file offline dashboard"],
    ]],
    ["db", "Database operations", [
      ["db init", "create workspace + schema (auto-imports 12 built-in skills)"],
      ["db unarchive", "reopen an archived SQLite copy: removes the archive marker and write guards"],
      ["db stats", "row counts per table"],
      ["db export <file>", "full backup"],
      ["db import <file.sql>", "restore a dump into PG (PG: YGL_DB_URL)"],
      ["db sync pg <url>", "one-way mirror to PostgreSQL"],
      ["db migrate pg <url> [--fresh]", "full-fidelity graduation (with type preflight)"],
      ["db unlock [--force]", "clear stale .ygllock (pid-liveness checked; refuses live holders)"],
      ["db reset", "delete database"],
    ]],
    ["doctor", "Health check (18 items)", [
      ["doctor [--fix]", "diagnose (+ auto-fix: dirty index, dead stale lock, phantom writes)"],
    ]],
    ["config", "User settings", [
      ["config list / get / set / reset", "registry-backed settings"],
    ]],
    ["job", "Batch scheduling", [
      ["job add <title> [--every <min>|--at \"YYYY-MM-DD HH:MM\"|--manual] [--replaces <old>] [--owner <who>] [--project <name>] -- \"<cmd>\"", "create scheduled job (a schedule or --manual is required; <60 min needs --allow-frequent; a new version needs --replaces or --force; v14 records project_id from --project or the session selection and owner from --owner or the session actor #258)"],
      ["job tick", "run due jobs (drive with cron)"],
      ["job list [--project <name>] / job show <id|title>", "command + health, consecutive failures, last error, next due (#220); --project narrows to that project's jobs, and rows carry project_id/owner (v14 #258)"],
      ["job retire <id|title> --reason <why>", "disable + mark retired; history kept"],
      ["job prune-runs [--keep N] [--apply]", "trim old run rows (dry run by default)"],
    ]],
    ["verify", "Spec validator (M13): material → spec → report", [
      ["verify submit --title <t> --text <file|-> [--attach <f>] [--clause-pattern <regex>] [--meta-repo <dir> | --require-meta | --no-meta]", "freeze material (+ its clause pattern, default ^([A-Z]+[0-9]+) ); verifier repos must pass verify meta (default hard since 0.113.0); --meta-repo names a repo outside cwd, --no-meta bypasses, recorded as meta.bypass"],
      ["verify prepare <material-id> --candidates <f> --reviews <f> --db <snap> [--meta-repo <dir> | --require-meta] [--draft] [--no-meta]", "extract → translate → blind self-review → freeze spec (--draft = dry run); meta gate default hard for verifier repos (0.113.0); --meta-repo/--require-meta make it explicit, --no-meta bypasses with a ledger event"],
      ["verify tree prepare <material-id> [--pinned <node>=<sha256>]", "freeze recursive tree spec (A1; cycles/empty/depth/operator checks);材料=纯 JSON 树对象（入口容差：kind:agg→group、op→aggregate 别名，冻结面 canonical）"],
      ["verify tree run <tree-spec-id> [--db <path>|--db <node>=<path>] [--provenance <json>]", "post-order recursive run; leaves real run+archive (--no-archive skips)"],
      ["verify tree report <tree-run-id> | trace <tree-spec-id>", "read frozen tree run report / list tree runs"],
      ["verify export <spec-id> --portable [--out <f>]", "self-contained frozen bundle: spec + prepare + material + attachments; content-hash checked on import; omit --portable for a bare spec"],
      ["verify import <file.yglverify.json>", "content-hash checked restore keeping spec_id/spec_version/as_of; repeat → rc0 duplicate:true, conflicting bytes → rc1"],
      ["verify run <spec-id> --db <snapshot.sqlite> [--provenance <json>] [--spec-version N]", "run checkers on a snapshot copy → report (rc=0 even on FAIL); N runs a kept old version from versions/v<N>/ (#242)"],
      ["verify graduate <spec-id> [--min-runs N] [--min-span-days D] [--db <source>] [--every MIN --schedule] [--patrol]", "freeze eligibility (same spec_version, N PASS runs, span ≥ D days) → recurring check (--db retargets the job only); --patrol only when the verified db IS the workspace db"],
      ["verify register <sealed-binary> [--keys <file>]", "register a sealed yglverify build (footer chain + signature → registrations/ + binaries/)"],
      ["verify signature <sealed-binary> [--expect-key <hex|file>]", "verify the seal's ed25519 footer signature against the repository key table"],
      ["verify list / report <run-id> / trace <spec-id> [--spec-version N]", "catalog, reports and construction trace; N reads a kept old trace from versions/v<N>/ (#242)"],
      ["verify report import <report.json>", "import a sealed-run report (payload/binary/spec_version checks)"],
      ["verify archive <run-id|spec-id> [--with …] [--snapshot <db>]", "archive bundle (report+spec+materials; --snapshot for cross-impl runs)"],
      ["verify archive verify <file>", "recompute the full hash chain of an archive bundle"],
      ["verify list --unarchived", "runs that exist but were never archived"],
      ["verify prune [--repo <verifier-repo>]… [--keep-last N] [--keep-flips N] [--keep-runs-in <file|dir>]… [--min-age-minutes M] [--apply]", "retention for reports/archives/snapshots: keeps recent, verdict flips, first of each version, pinned and young runs; --repo cleans verifier repos (pins from work/results + ledger, newest self-check history per case); dry run unless --apply (#222)"],
      ["verify pack lint|inspect|discover [<path>] [--dir <dir>]… [--keys <file>] [--require-signed] [--target <kind:ref>] [--scope <s>] [--tag <axis=val>]…", "read-only pure-data ygl-verifier-pack/1 linter, spec digest & Ed25519 signature verifier, and pack discovery (DB-free, #205 S4)"],
      ["verify pack register <path> --keys <file> [--allow-unsigned] [--note <text>] | list [--scope <s>] [--state active|retired] [--signature-status unsigned|verified] [--tag <axis=val>]… | show <name@ver> | resolve <name@ver> --keys <file> [--manifest <path>] [--target <kind:ref>] [--expect-manifest <sha>] [--expect-engine <semver>] [--expect-spec <name=sha>]… [--allow-unsigned] | retire <name@ver> --reason <r>", "immutable pack registry & fail-closed resolution on SQLite & central PG with Ed25519 + spec-pin verification (#205 S4)"],
      ["verify self-check", "recursive gate: canonical vectors → corpus digest → shapes → corpus cases → archives"],
      ["verify example [--checker <type>]", "corpus-derived candidates for the seven checker types (null ops included)"],
      ["verify meta [<repo>]", "verifier-repo admission rules R1-R3 (charter §4.1; rc mirrors verdict)"],
      ["verify probe --matrix [--target <sealed>] [--only <probe>]", "16-probe union as review evidence (charter §4.3; offline RFC8032 seeds)"],
      ["verify lint-candidates <file> [--text <material>] [--reviews <file>]", "shape + clause-coverage + review-pairing check without consuming spec_version"],
      ["verify collect archive <file.tgz> --out <snapshot.sqlite> [--max-entries N] [--max-bytes N] [--max-path N]", "read-only, deterministic tar/tgz observations → a new SQLite snapshot (archive_entries / archive_errors / archive_meta; contract 1.3, #80)"],
      ["verify instance create --pack <@project/ygl-v-name>@<semver> --target <kind>:<ref> --owner <who> [--allow-unregistered | --require-registered-pack (--keys <file> | --allow-unsigned) [--expect-manifest <sha>] [--expect-engine <semver>] [--expect-spec <name=sha>]…]", "register a verifier instance as a registry row; id is content-addressed, same binding → rc0 duplicate:true (#206); unscoped names only for global packs (#213); --require-registered-pack enforces registered pack, live key trust, spec pins & owner active quota atomically (#205 S4)"],
      ["verify instance list [--scope <project|global>] | show <id> | retire <id> --reason <r>", "registry reads with last run and scope; retire keeps the row readable"],
      ["verify instance state <id> --to <state> --reason <r> [--owner <who>] | patrol [--apply] | retention [--persist|--apply --plan-sha <sha>]", "S3 lifecycle transitions, owner active quota enforcement, and persisted keep-set reclamation (#205 S3)"],
      ["verify instance runs <id> | runs --all [--since <iso>] [--until <iso>] [--spec <id>] [--verdict <v>] [--limit <n>]", "read-only run history from verifier_runs; fields mirror the show runs payload; works on SQLite without PG (lease verbs stay PG-only, #205 D1) (#205 runs query face)"],
      ["verify instance rebind <legacy-id> --pack <@project/ygl-v-name>@<semver> [--keys <file> | --allow-unsigned] [--retire --reason <r>]", "atomically rebind a legacy-repo instance to a registered pack with optional quota-neutral legacy retirement (#205 S5)"],
      ["verify instance cutover-check [--owner <who>] [--scope <project|global>] [--strict]", "read-only S5 dual-run parity and cutover readiness check (--strict exits 1 while open legacy-repo > 0) (#205 S5)"],
      ["verify instance fleet [--owner <who>] [--scope <project|global>] [--kind <pack|legacy-repo>] [--strict]", "read-only S5 registry fleet M-criteria aggregation (--strict exits 1 unless verdict is PASS) (#205 S5)"],
      ["verify instance import-latest <latest.json> --owner <who>", "record a legacy verifier repo's latest run (instance kind legacy-repo; same run → duplicate:true; SQLite only) (#207)"],
      ["verify run <spec-id> --db <snapshot> --instance <id> --holder <who> [--ttl <1..3600>] [--op-id <base>]", "claim the instance lease, run on the snapshot, hand the report back atomically, publish and release (PG only, #205 S2)"],
      ["verify lease claim|renew|release|receipt|accept|publish <id> --holder <who> [--op-id <id>] [--generation <n>] [--ttl <1..3600>]", "central PG fencing leases, transactional run hand-back, publish recovery and read-only receipt lookup (PG only, #205 S2)"],
    ]],
    ["patrol", "Boundary patrol (0.93)", [
      ["patrol add <name> --sql \"SELECT …\" [--severity S1|S2|S3]", "register assertion (violating rows)"],
      ["patrol run / list / findings", "evaluate + disposition queue"],
    ]],
    ["project", "Project management", [
      ["project new <name> -q \"<question>\"", "create + select (session-scoped)"],
      ["project use <name> [--global] / list / show", "switch / browse (selection_source shown)"],
      ["project sync <name> --home <source-home> --to <target-home> [--dry-run|--verify|--resume]", "copy checkpointed SQLite project IDs and rulings; dry-run/verify are read-only; resume only the same dead sync"],
    ]],
  ];

  for (const [name, desc, cmds] of groups) {
    L.push(`### ${name}`);
    L.push("");
    L.push(desc);
    L.push("");
    L.push("```bash");
    for (const [cmd, note] of cmds) {
      L.push(`${cmd.padEnd(60)} # ${note}`);
    }
    L.push("```");
    L.push("");
  }

  L.push(`## Checker Selection (prepare candidates)`);
  L.push("");
  L.push(`| checker | use | pitfall |`);
  L.push(`|---|---|---|`);
  for (const c of CHECKER_SELECTION) L.push(`| ${c.type} | ${c.use} | ${c.pitfall} |`);
  L.push("");
  L.push(`## Decision Model (R15)`);
  L.push("");
  L.push(`- kb search --eval: semantic re-ranking (P(relevant) per candidate)`);
  L.push(`- research claim evaluate: confidence 0-5 → A/B/C/D (auto-triggered on claim link)`);
  L.push(`- research evidence assess: quality 0-5 → 高/中/低`);
  L.push(`- node can --eval: semantic unlock gates (boolean/choice/score)`);
  L.push(`- Offline safe: no AI_GATEWAY_API_KEY → shows "离线" and falls back`);
  L.push("");
  L.push(`## Quick Start`);
  L.push("");
  L.push("```bash");
  L.push("ygl-trees db init");
  L.push("ygl-trees agent brief        # START HERE — state + next actions");
  L.push("ygl-trees project new my-project -q \"research question\"");
  L.push("ygl-trees agent match \"my task\"  # which skill to use");
  L.push("```");
  L.push("");
  L.push(`## More`);
  L.push("");
  L.push(`- docs/scenarios.md: six scenario walkthroughs — pick by use case (engineering / prediction / research / knowledge / governance / adoption)`);
  L.push(`- DESIGN.md: design system tokens (colors/type/components)`);
  L.push(`- docs/spec.md: full spec R1-R15`);
  L.push(`- docs/plugin-authoring.md: write your own plugins`);
  L.push(`- docs/release.md: publish procedure + known pitfalls`);
  L.push("");
  return L.join("\n");
}

// ── self-execute (the executable; rc contract lives HERE) ──
// 0/1/2 from main(); rejection → 1. Agents rely on rc≠0 to detect failures.
if (require.main === module) {
  main(process.argv.slice(2)).then(
    (rc) => { if (typeof rc === "number") process.exitCode = rc; },
    (err) => {
      const abiHint = formatNativeAbiError(err);
      if (abiHint) console.error(abiHint);
      process.exitCode = 1;
    }
  );
}
