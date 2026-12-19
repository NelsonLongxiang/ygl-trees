import { isAbsolute } from "node:path";
import { SCHEMAS, READ_ACTIONS, CONTRACT_ID, schemaFor, type Backend } from "./contract";
import { checkInstallation, snapshotInstallation, type ExpectedInstallation, type FrozenInstallationProvider } from "./installation";
import { observeProcess, type ProcessObservation, type ProcessLimits, type ProcessResult } from "./process";
import { matchesSchema } from "./validate";
import type { ReadActionId, ReadRequests, ReadResponses } from "./types.generated";

export interface ReadClientOptions {
  /** Independently approved installation identity; never derived from the describe output. */
  installation: ExpectedInstallation;
  /** Trusted host integration that holds the installation for the life of each call. */
  provider?: FrozenInstallationProvider;
  cwd: string;
  /** Absolute workspace root; becomes YGL_HOME for the child. */
  workspace: string;
  backend: Backend;
  session_id: string;
  /** Explicit host-approved connection reference; inherited PG configuration is ignored. */
  postgres?: { connectionUrl: string };
  /** Upper bounds for one child process. Defaults: 30 s, 64 MiB per stream. */
  limits?: Partial<ProcessLimits>;
}
/**
 * What the action means. `returned` says the CLI printed a payload that
 * matches the action's response schema — nothing about business truth.
 * `unknown` means a process was started and its result is not known; it never
 * means "nothing happened".
 */
export type DomainOutcome = "returned" | "usage" | "unsupported" | "runtime_error" | "protocol_invalid" | "unknown";
export type ClientStatus = "available" | "closed" | "binding_lost";
export interface ReadResult<A extends ReadActionId> {
  action: A;
  outcome: DomainOutcome;
  /** expected: the caller's installation reference. lease: what vouched for it. */
  identity: { expected: string; lease: string | null; state: "verified" | "unknown" };
  /** The capability negotiation (`sdk describe`), kept separate from the action. */
  negotiation: ProcessObservation | null;
  /** The action's own process. */
  process: ProcessObservation | null;
  /** The CLI's own snake_case payload, unmodified. Present only for `returned`. */
  payload?: ReadResponses[A];
  /** Releasing the lease is reported apart from the read itself. */
  cleanup: "released" | "failed" | "not_acquired";
}
export interface ReadClient {
  read<A extends ReadActionId>(action: A, request: ReadRequests[A], options?: { signal?: AbortSignal }): Promise<ReadResult<A>>;
  /** Why the client refuses calls without starting a process, when it does. */
  status(): ClientStatus;
  /** Stop admitting new calls and wait until the calls in flight have released their leases. */
  close(): Promise<void>;
}

const defaultLimits: ProcessLimits = { timeoutMs: 30_000, stdoutBytes: 64 * 1024 * 1024, stderrBytes: 64 * 1024 * 1024 };
/** OS start-up variables only. Nothing that moves the ygl target, selection or backend is inherited. */
const osEnvironment = ["SystemRoot", "WINDIR", "SystemDrive", "PATH", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "HOME", "USERPROFILE"];
const idFieldOf: Partial<Record<ReadActionId, string>> = {
  "research.source.show": "source_id", "research.evidence.show": "evidence_id",
  "research.claim.show": "claim_id", "produce.show": "artifact_id",
};

function environment(options: ReadClientOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of osEnvironment) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.YGL_HOME = options.workspace;
  env.YGL_SESSION = options.session_id;
  env.YGL_NO_UPDATE_CHECK = "1";
  env.NO_COLOR = "1";
  if (options.backend === "postgres" && options.postgres) env.YGL_DB_URL = options.postgres.connectionUrl;
  return env;
}

/**
 * argv for the mapped CLI command, or undefined when the request is not one
 * this contract accepts. Values are passed as single argv entries; the
 * end-of-options marker keeps a leading `--` in an id from becoming a flag.
 */
function buildArgv(action: ReadActionId, request: Record<string, unknown>): string[] | undefined {
  const definition = READ_ACTIONS.find((row) => row.id === action);
  if (!definition || !matchesSchema(schemaFor(action, "request"), request)) return undefined;
  const argv = [...definition.cli, "--json", "--no-color"];
  const idField = idFieldOf[action];
  for (const [key, value] of Object.entries(request)) {
    // task.list follows the CLI: an empty owner is an unset filter, not an invalid id.
    if (typeof value !== "string" || value.includes("\0") || (!value.trim() && !(action === "task.list" && key === "owner" && value === ""))) return undefined;
    const endpointId = (key === "src" || key === "dst") ? value.slice(value.indexOf(":") + 1) : "";
    if ((key === "src" || key === "dst") && (!value.includes(":") || !endpointId.trim() || value.includes("\n"))) return undefined;
    if (key !== idField) argv.push(`--${key}=${value}`);
  }
  if (idField) argv.push("--", String(request[idField]));
  return argv;
}

const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

/** D4: check the contract major, the action, its entry, backend and schema digests — not a version number. */
function offersAction(describe: unknown, expected: ExpectedInstallation, backend: Backend, action: ReadActionId): boolean {
  if (!isRecord(describe) || describe.contract_id !== CONTRACT_ID || describe.contract_version !== "1.0"
    || describe.package_version !== expected.packageVersion || !Array.isArray(describe.actions) || !Array.isArray(describe.schemas)) return false;
  const definition = READ_ACTIONS.find((a) => a.id === action)!;
  const matches = describe.actions.filter((a: unknown) => isRecord(a) && a.id === action);
  if (matches.length !== 1) return false;
  const row = matches[0];
  if (row.stability !== "experimental" || row.version !== definition.version
    || !Array.isArray(row.entries) || !row.entries.includes("cli")
    || !Array.isArray(row.backends) || !row.backends.includes(backend)
    || JSON.stringify(row.cli) !== JSON.stringify(definition.cli) || !isRecord(row.schemas)) return false;
  return SCHEMAS.filter((s) => s.action === action).every((schema) => {
    const found = describe.schemas.filter((item: unknown) => isRecord(item) && item.id === schema.id);
    return row.schemas[schema.kind] === schema.id && found.length === 1 && found[0].sha256 === schema.sha256
      && found[0].kind === schema.kind && found[0].action === action;
  });
}

/** The process ended normally and both streams were read completely and decoded. */
function complete(result: ProcessResult): boolean {
  const p = result.observation;
  return p.launched && !p.spawn_error && !p.timed_out && !p.cancelled && p.signal === null && p.rc !== null
    && p.stdout.complete && p.stderr.complete && p.stdout.decode === "ok" && p.stderr.decode === "ok";
}

/** Classify a finished process by facts only; an unparseable body is protocol_invalid, never a payload. */
function outcomeOf(result: ProcessResult): DomainOutcome {
  const { observation: p } = result;
  if (p.timed_out || p.cancelled || p.signal || p.stdout.truncated || p.stderr.truncated || p.spawn_error || p.rc === null) return "unknown";
  if (!complete(result) || p.parse !== "ok") return "protocol_invalid";
  if (p.rc === 0) return "returned";
  // The old CLI reports several distinct runtime failures as rc 1; its text is not a reliable discriminator.
  if (p.rc === 2) return "usage";
  return "runtime_error";
}

/** Read-only public client (ADR D3/D4). Every call needs a trusted installation lease. */
export function createReadClient(input: ReadClientOptions): ReadClient {
  if (!isAbsolute(input.cwd) || !isAbsolute(input.workspace) || !input.session_id?.trim()
    || (input.backend !== "sqlite" && input.backend !== "postgres")) throw new TypeError("Invalid explicit call scope");
  const expected = snapshotInstallation(input.installation);
  const provider = input.provider;
  const cwd = input.cwd;
  const backend = input.backend;
  const limits: ProcessLimits = { ...defaultLimits, ...input.limits };
  if (!Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647)) {
    throw new TypeError("Invalid process limits");
  }
  const scopeIsExpressible = (input.backend === "postgres" && /^postgres(?:ql)?:\/\//.test(input.postgres?.connectionUrl ?? ""))
    || (input.backend === "sqlite" && input.postgres === undefined);
  const env = environment(input);
  const { YGL_DB_URL: _connection, ...loadingEnvironment } = env;
  const launch = Object.freeze({ cwd, workspace: input.workspace, backend, environment: Object.freeze(loadingEnvironment) });
  const active = new Set<Promise<unknown>>();
  let unavailable: ClientStatus = "available";
  /** Once this client could not vouch for its binding it stops; it never re-trusts on its own. */
  const loseBinding = () => { unavailable = "binding_lost"; };
  const bindingLost = () => unavailable === "binding_lost";

  const call = async <A extends ReadActionId>(action: A, request: ReadRequests[A], signal?: AbortSignal): Promise<ReadResult<A>> => {
    const result: ReadResult<A> = { action, outcome: "unsupported", identity: { expected: expected.reference, lease: null, state: "unknown" },
      negotiation: null, process: null, cleanup: "not_acquired" };
    let argv: string[] | undefined;
    try { argv = buildArgv(action, request as Record<string, unknown>); } catch { /* not a request of this contract */ }
    if (!argv) { result.outcome = "usage"; return result; }
    // Admission is decided here, once. Past this point the call runs to its own
    // observation even when close() is requested meanwhile.
    if (unavailable !== "available" || !scopeIsExpressible || !provider) return result;
    if (signal?.aborted) { result.outcome = "unknown"; return result; }
    const run = (args: string[]) => observeProcess(expected.executable, [expected.entry, ...args], cwd, env, limits, signal);

    let lease;
    try { lease = await provider.acquire(expected, launch); } catch { return result; }
    if (!lease) return result;
    try {
      const leaseRef = await checkInstallation(expected, lease);
      if (!leaseRef) { loseBinding(); return result; }
      result.identity.lease = leaseRef;

      const negotiation = await run(["sdk", "describe", "--json"]);
      result.negotiation = negotiation.observation;
      // The binding is re-checked after the child has run: a swap underneath is
      // an unknown outcome, reported as such and never silently re-trusted.
      if (!await checkInstallation(expected, lease, leaseRef)) {
        loseBinding(); result.outcome = "unknown";
        return result;
      }
      if (!complete(negotiation) || negotiation.observation.rc !== 0) {
        result.outcome = negotiation.observation.rc === 2 ? "unsupported" : outcomeOf(negotiation);
        return result;
      }
      if (negotiation.observation.parse !== "ok") { result.outcome = "protocol_invalid"; return result; }
      if (!offersAction(negotiation.json, expected, backend, action)) return result;
      if (bindingLost()) return result;
      if (signal?.aborted) { result.outcome = "unknown"; return result; }
      result.identity.state = "verified";

      const observed = await run(argv);
      result.process = observed.observation;
      if (!await checkInstallation(expected, lease, leaseRef) || bindingLost()) {
        loseBinding(); result.identity.state = "unknown"; result.outcome = "unknown";
        return result;
      }
      result.outcome = outcomeOf(observed);
      if (result.outcome === "returned") {
        if (!matchesSchema(schemaFor(action, "response"), observed.json)) result.outcome = "protocol_invalid";
        else result.payload = observed.json as ReadResponses[A];
      }
      return result;
    } finally {
      try { await lease.release(); result.cleanup = "released"; }
      catch { result.cleanup = "failed"; loseBinding(); }
    }
  };

  return {
    read<A extends ReadActionId>(action: A, request: ReadRequests[A], options?: { signal?: AbortSignal }) {
      const running = call(action, request, options?.signal);
      active.add(running);
      void running.then(() => active.delete(running), () => active.delete(running));
      return running;
    },
    status: () => unavailable,
    async close() { if (unavailable === "available") unavailable = "closed"; await Promise.allSettled([...active]); },
  };
}
