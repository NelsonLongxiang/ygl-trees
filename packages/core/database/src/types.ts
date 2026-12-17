/** Shared types + arg parsing — used by both apps/cli and src/ domain modules.
 *  This is the ONLY file domain cmds import that isn't domain-local;
 *  it defines the contract between the CLI layer and domain handlers. */

export interface Args {
  _: string[];
  flags: Record<string, string | boolean | string[]>;
}

export interface Ctx {
  json: boolean;
  color: boolean;
  quiet: boolean;
  emitJson?: (payload: unknown, space?: string | number) => void;
  failJson?: (message: string) => void;
}

export interface Env {
  /** Explicit application composition; DB-free helper paths may omit it. */
  orm?: import("./scoped-orm").OrmAccess;
  invocation?: import("./invocation").InvocationAccess;
  detachControl?: () => void;
  stagePublication?: (publication: { publish(): void; discard?(): void }) => void;
  ctx: Ctx;
  db: any; // DB instance (import from core/db for the real type)
  store: any; // Store instance (legacy sync face — db-cmds/webui until B4)
  /** B1 async read facade (PG plan): research cmds switch here first.
   *  #77-7: typed as the async research store surface (structural subset of
   *  AsyncResearchStore) — no `any` escape hatch. */
  asyncStore: {
    projectByName(name: string): Promise<any>;
    pgProjectSelection(flag?: string): Promise<{ name: string; source: "flag" | "env" | "session" | "only" | "none" }>;
    projectResolve(name?: string): Promise<any>;
    projectList(): Promise<any[]>;
    sourceList(projectId: string, minRelevance?: number): Promise<any[]>;
    sourceSearch(projectId: string, q: string): Promise<any[]>;
    sourceGet(id: string): Promise<any | null>;
    evidenceList(projectId: string): Promise<any[]>;
    claimList(projectId: string): Promise<any[]>;
    artifactList(projectId: string): Promise<any[]>;
    artifactGet(id: string): Promise<any | null>;
    skillList(scope?: string): Promise<any[]>;
    skillGet(name: string): Promise<any | null>;
    skillMatch(q: string, limit?: number, includeRetired?: boolean): Promise<any[]>;
    skillRefs(skillId: string): Promise<any[]>;
    tail(limit?: number): Promise<any[]>;
    queryDone(id: string): Promise<void>;
    stats(): Promise<Record<string, number>>;
    kbGet(id: string): Promise<any | null>;
    kbList(scope?: string, includeRetired?: boolean): Promise<any[]>;
    kbRetired(): Promise<Map<string, { by: string; reason?: string }>>;
    kbSupersedes(id: string): Promise<string[]>;
    kbLinks(id: string): Promise<any[]>;
    /** #176 W4: PG tsvector search over kb_notes.ngram_tsv (SQLite delegates to the sync FTS5 face). */
    kbSearch(q: string, limit?: number, scope?: string, includeRetired?: boolean): Promise<any[]>;
    configValue(key: string, fallback: string): Promise<string>;
    metaGet(key: string): Promise<string>;
    query(sql: string, params?: unknown[]): Promise<any[]>;
    queryOne(sql: string, params?: unknown[]): Promise<any | null>;
  };
  args: Args;
  home: string;
  group: string;
  /** Resolved workspace database file for this invocation (--db or default). */
  dbFile?: string;
  /** Validated PG target, never a credential source from argv. */
  pgUrl?: string;
  /** Deferred PG workspace binding for commands that must not bind before network/model success. */
  bindPgWorkspace?: () => Promise<void>;
  /** Running application version for diagnostics and verifier provenance. */
  version?: string;
}

// ── Arg parsing (pure function, no CLI awareness) ──

const BOOLEAN_FLAGS = new Set(["json", "no-color", "no-colour", "quiet", "debug", "help", "version"]);

/** Repeatable value flags: each occurrence APPENDS to an array instead of
 * overwriting (`--attach a --attach b` → ["a","b"]) — multi-file checker
 * specs need multiple staged attachments (0.114.12 engine gap: the last
 * flag silently won). Every other flag keeps last-wins. */
// 缺陷①（总工席 direct-085b7275，业务实盘）：--db 必须多值——tree run 分叶绑库
// （--db <node>=<path> ...）依赖数组形；单值消费方自行取末位（旧覆盖语义的显式化）。
// #206: `verify instance create --param k=v --param k2=v2` — binding params are an ordered list.
// #222: `verify prune --repo a --repo b --keep-runs-in x --keep-runs-in y` — last-wins would silently drop a pin
// (and so delete the runs it names) or skip a repository.
const MULTI_FLAGS = new Set(["attach", "db", "param", "keep-runs-in", "repo", "dir", "tag", "expect-spec"]);

/** #91：MULTI_FLAGS 的重复旗标收集为数组；单值消费方一律经本取值器取**末位**
 *  （= 数组化之前的「后者覆盖前者」语义显式化）。全仓 --db 消费方共用这一个入口。 */
export function lastFlagOf(v: unknown): string {
  return Array.isArray(v) ? String(v[v.length - 1] ?? "") : String(v ?? "");
}

export function parse(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let rest = false;
  const takesValue = (name: string) => !BOOLEAN_FLAGS.has(name);
  /** A token is a flag boundary only if this parser could itself consume it as
   *  a flag: `--`, a long `--name`, or a single-letter `-x`. Any other token
   *  starting with `-` (e.g. `- 双平台…`, `-1`, `-abc`) can never be parsed as
   *  a flag, so a value-taking flag safely claims it — `--quote "- text"`
   *  keeps its value instead of collapsing to `true` and leaking the text
   *  into positionals. */
  const looksLikeFlag = (s: string) => s === "--" || s.startsWith("--") || /^-[A-Za-z]$/.test(s);
  const isValue = (s: string) => !looksLikeFlag(s);
  const assign = (k: string, v: string): void => {
    if (!MULTI_FLAGS.has(k)) { flags[k] = v; return }
    const prior = flags[k];
    flags[k] = Array.isArray(prior) ? [...prior, v] : prior === undefined ? [v] : [String(prior), v]
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (rest) { _.push(a); continue; }
    if (a === "--") { rest = true; continue; }
    if (a.startsWith("--")) {
      const [k, inlineVal] = a.slice(2).split(/=(.*)/s);
      const next = argv[i + 1];
      if (inlineVal !== undefined) { assign(k, inlineVal); }
      else if (takesValue(k) && next !== undefined && isValue(next)) { assign(k, next); i++; }
      else { flags[k] = true; }
    } else if (/^-[A-Za-z]$/.test(a)) {
      const k = a.slice(1);
      const next = argv[i + 1];
      if (takesValue(k) && next !== undefined && isValue(next)) { assign(k, next); i++; }
      else flags[k] = true;
    } else _.push(a);
  }
  return { _, flags };
}

export function str(args: Args, key: string, fallback = ""): string {
  const v = args.flags[key];
  return v === undefined || v === true ? fallback : String(v);
}
export function num(args: Args, key: string, fallback = 0): number {
  const v = Number(str(args, key, String(fallback)));
  return Number.isFinite(v) ? v : fallback;
}
export function bool(args: Args, key: string): boolean {
  const v = args.flags[key];
  return v === true || v === "true" || v === "1";
}
