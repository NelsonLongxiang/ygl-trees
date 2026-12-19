/**
 * `ygl-public/1.0` typed read client (#289 slice B / #296; ADR D3/D4, V03–V08).
 *
 * Layers kept apart, as the ADR requires:
 *   ProcessObservation  what the process did (rc, signal, limits, decode, parse);
 *   payload             the CLI's own snake_case object, schema-checked;
 *   DomainOutcome       what the action means — rc 0 is "returned", nothing more;
 *   identity            the expected installation and the lease that vouched for it.
 *
 * The client needs a trusted frozen-installation lease. Tests supply a test
 * provider; it stands in for a host guarantee that the package does not have,
 * so these tests do not claim that a real frozen installation was exercised.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createReadClient } from "../src/sdk/client";
import { snapshotInstallation, type ExpectedInstallation, type FrozenInstallationLease, type FrozenInstallationProvider, type InstallationLaunch } from "../src/sdk/installation";
import { observeProcess } from "../src/sdk/process";
import { describeContract, READ_ACTIONS } from "../src/sdk/contract";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** A frozen installation tree assembled from the real bundle: node, entry, chunks, schemas. */
function makeInstallation(dir: string): ExpectedInstallation {
  const root = join(dir, "install");
  mkdirSync(root, { recursive: true });
  const executable = join(root, process.platform === "win32" ? "node.exe" : "node");
  copyFileSync(process.execPath, executable);
  chmodSync(executable, 0o755);
  const files: ExpectedInstallation["files"][number][] = [];
  for (const f of readdirSync(join(ROOT, "dist/bundle")).filter((n) => n.endsWith(".cjs"))) {
    copyFileSync(join(ROOT, "dist/bundle", f), join(root, f));
    files.push({ path: join(root, f), sha256: sha256(readFileSync(join(root, f))), role: "chunk" });
  }
  for (const f of readdirSync(join(ROOT, "dist/packages/ops/tools/src/sdk/schemas"))) {
    copyFileSync(join(ROOT, "dist/packages/ops/tools/src/sdk/schemas", f), join(root, f));
    files.push({ path: join(root, f), sha256: sha256(readFileSync(join(root, f))), role: "schema" });
  }
  writeFileSync(join(root, "loader.json"), "{}");
  files.push({ path: join(root, "loader.json"), sha256: sha256("{}"), role: "loader" });
  writeFileSync(join(root, "dep.txt"), "dep");
  files.push({ path: join(root, "dep.txt"), sha256: sha256("dep"), role: "dependency" });
  const entry = files.find((f) => f.path.endsWith("bin.cjs"))!;
  entry.role = "entry";
  files.push({ path: executable, sha256: sha256(readFileSync(executable)), role: "node" });
  return {
    reference: "test-approved-install",
    packageVersion: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version,
    executable,
    entry: entry.path,
    files,
    loadingConfigSha256: sha256("{}"),
  };
}

/** Test lease: vouches while the tree matches; can be told it was lost, swapped or denied. */
function makeProvider(expected: ExpectedInstallation) {
  const state = { held: true, swap: null as ExpectedInstallation | null, acquisitions: 0, releases: 0, failRelease: false, denied: false, observations: 0, loseAt: Infinity, launch: undefined as InstallationLaunch | undefined };
  const observe = async () => ({
    installation: state.swap ?? expected,
    leaseReference: "lease-" + (state.swap ? "swapped" : "original"),
    state: state.held && ++state.observations < state.loseAt ? ("held" as const) : ("lost" as const),
  });
  const provider: FrozenInstallationProvider = {
    async acquire(want, launch) {
      state.acquisitions++;
      state.launch = launch;
      if (state.denied || want.reference !== expected.reference) return null;
      const lease: FrozenInstallationLease = {
        observe,
        async release() { state.releases++; if (state.failRelease) { state.held = false; throw new Error("release failed"); } },
      };
      return lease;
    },
  };
  return { provider, state };
}

describe.skipIf(!HAS_BIN)("ygl-trees/sdk typed read client", () => {
  let dir: string, homeA: string, homeB: string, expected: ExpectedInstallation;
  let harness: ReturnType<typeof makeProvider>;
  const clients: Array<ReturnType<typeof createReadClient>> = [];
  const make = (o: Partial<Parameters<typeof createReadClient>[0]> = {}) => {
    const client = createReadClient({ installation: expected, provider: harness.provider, cwd: dir, workspace: homeA,
      backend: "sqlite", session_id: "session-a", ...o } as Parameters<typeof createReadClient>[0]);
    clients.push(client);
    return client;
  };
  const seedEnv = { YGL_SESSION: "seed", YGL_PROJECT: "intruder", YGL_TREE: "intruder-tree", NO_COLOR: "1", YGL_NO_UPDATE_CHECK: "1" };
  /** Seed through the real CLI; the client itself is what is under test. */
  const cli = (home: string, ...args: string[]) => spawnSync(process.execPath, [BIN, "--json", "--no-color", ...args], {
    encoding: "utf8", env: { ...process.env, ...seedEnv, YGL_HOME: home, YGL_DB_URL: "" } });
  const seedOk = (home: string, ...args: string[]) => {
    const r = cli(home, ...args);
    expect(r.status, `${args.join(" ")}\n${r.stdout}${r.stderr}`).toBe(0);
    return JSON.parse(r.stdout);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ygl-sdk-client-"));
    homeA = join(dir, "home-a"); homeB = join(dir, "home-b");
    expected = makeInstallation(dir);
    harness = makeProvider(expected);
    for (const home of [homeA, homeB]) {
      seedOk(home, "db", "init");
      seedOk(home, "project", "new", "alpha", "-q", "project alpha");
    }
    // The same project name exists in both homes with different rows inside.
    seedOk(homeA, "research", "claim", "add", "--project", "alpha", "--text", "claim in A", "--confidence", "B");
    seedOk(homeB, "research", "claim", "add", "--project", "alpha", "--text", "claim in B", "--confidence", "B");
  });
  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("V03: two homes with the same project name answer concurrently and never mix rows", async () => {
    const a = make(), b = make({ workspace: homeB, session_id: "session-b" });
    const [ra, rb, ra2, rb2] = await Promise.all([
      a.read("project.show", { project: "alpha" }), b.read("project.show", { project: "alpha" }),
      a.read("project.show", { project: "alpha" }), b.read("project.show", { project: "alpha" }),
    ]);
    for (const r of [ra, rb, ra2, rb2]) expect(r.outcome).toBe("returned");
    // Same name, different content: each home returns only its own claim.
    const textOf = (r: { payload?: { claims: Array<{ text: string }> } }) => r.payload!.claims.map((c) => c.text);
    expect(textOf(ra)).toEqual(["claim in A"]);
    expect(textOf(ra2)).toEqual(["claim in A"]);
    expect(textOf(rb)).toEqual(["claim in B"]);
    expect(textOf(rb2)).toEqual(["claim in B"]);
    // An object that exists only in A is absent from B, and vice versa.
    const idA = ra.payload!.claims[0].id, idB = rb.payload!.claims[0].id;
    expect(idA).not.toBe(idB);
    const [leak, otherLeak] = await Promise.all([
      b.read("research.claim.show", { project: "alpha", claim_id: idA }),
      a.read("research.claim.show", { project: "alpha", claim_id: idB }),
    ]);
    for (const r of [leak, otherLeak]) {
      expect(r.outcome).toBe("runtime_error");
      expect(r.process?.rc).toBe(1);
      expect(r.payload).toBeUndefined();
    }
    expect(harness.state.releases).toBe(6);
    expect(harness.state.acquisitions).toBe(6);
    // No cross-home lock or journal artefact is left behind by the failed reads.
    for (const home of [homeA, homeB]) expect(readdirSync(home).filter((f) => /lock/i.test(f))).toEqual([]);
  });

  it("V03: the caller's selection environment cannot move the target", async () => {
    const before = { YGL_PROJECT: process.env.YGL_PROJECT, YGL_TREE: process.env.YGL_TREE, YGL_SESSION: process.env.YGL_SESSION, YGL_HOME: process.env.YGL_HOME, YGL_DB_URL: process.env.YGL_DB_URL };
    process.env.YGL_PROJECT = "nonexistent-from-env";
    process.env.YGL_TREE = "intruder-tree";
    process.env.YGL_SESSION = "intruder-session";
    process.env.YGL_HOME = homeB;
    // A non-routable test connection on loopback must not select PG for this SQLite call.
    process.env.YGL_DB_URL = "postgresql://127.0.0.1:1/sdk_test";
    try {
      const r = await make().read("project.show", { project: "alpha" });
      expect(r.outcome).toBe("returned");
      expect(r.payload!.selection_source).toBe("flag");
      expect(r.payload!.project.name).toBe("alpha");
      expect(r.payload!.claims.map(claim => claim.text)).toEqual(["claim in A"]);
      // The caller's process environment is not modified by the client.
      expect(process.env.YGL_PROJECT).toBe("nonexistent-from-env");
      expect(process.env.YGL_HOME).toBe(homeB);
      expect(process.env.YGL_DB_URL).toBe("postgresql://127.0.0.1:1/sdk_test");
    } finally {
      for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it("V03: a scope the CLI cannot express is refused before any process starts", async () => {
    // PG backend without a connection: never answered by the SQLite workspace.
    const pg = await make({ backend: "postgres" } as Partial<Parameters<typeof createReadClient>[0]>).read("project.show", { project: "alpha" });
    expect(pg.outcome).toBe("unsupported");
    expect(pg.process).toBeNull();
    expect(pg.negotiation).toBeNull();
    const contradictory = await make({ backend: "sqlite", postgres: { connectionUrl: "postgresql://127.0.0.1:1/sdk_test" } }).read("project.show", { project: "alpha" });
    expect(contradictory.outcome).toBe("unsupported");
    expect(contradictory.process).toBeNull();
    expect(contradictory.negotiation).toBeNull();
    // No trusted lease provider: no call, and the refusal says so.
    const bare = createReadClient({ installation: expected, cwd: dir, workspace: homeA, backend: "sqlite", session_id: "s" });
    clients.push(bare);
    const r = await bare.read("project.show", { project: "alpha" });
    expect(r.outcome).toBe("unsupported");
    expect(r.process).toBeNull();
    expect(bare.status()).toBe("available");
    expect(harness.state.acquisitions).toBe(0);
  });

  it("V04: values travel as argv data, never through a shell, and narrow requests stay narrow", async () => {
    const c = make();
    const hostile = 'p; echo pwned "$(id)" `x` | & > < \n\t中文 空格 --dash -x $HOME';
    seedOk(homeA, "project", "new", hostile, "-q", "hostile");
    const r = await c.read("project.show", { project: hostile });
    expect(r.outcome).toBe("returned");
    expect(r.payload!.project.name).toBe(hostile);
    // The new project did not become the caller's selection, and no shell ran.
    expect(readdirSync(homeA).some((f) => f === "pwned")).toBe(false);
    // An id that starts with -- stays one positional value after the end-of-options marker.
    const bogus = await c.read("research.claim.show", { project: "alpha", claim_id: "--json" });
    expect(bogus.process?.rc).toBe(1); // treated as an id that does not exist, not as a flag
    expect(bogus.outcome).toBe("runtime_error");
    // Requests outside the contract are refused locally: no process, no lease.
    const acquisitions = harness.state.acquisitions;
    for (const bad of [
      ["project.show", { project: "alpha", extra: true }],
      ["project.show", { project: "" }],
      ["task.list", { project: "alpha", status: "paused" }],
      ["rel.list", { src: "node:tree/key" }],
      ["rel.list", { src: "claim:" }],
      ["rel.list", {}],
      ["rel.list", { rel: "supports" }],
      ["rel.list", { src: "claim:abc", extra: true }],
      ["rel.list", { src: "claim:abc", dst: "node:n1" }],
      ["produce.show", { project: "alpha" }],
    ] as Array<[Parameters<typeof c.read>[0], unknown]>) {
      const t = await c.read(bad[0], bad[1] as never);
      expect(t.outcome, JSON.stringify(bad)).toBe("usage");
      expect(t.process).toBeNull();
    }
    expect(harness.state.acquisitions).toBe(acquisitions);
  });

  it("V05: the seven actions return the CLI's own payload, unmodified", async () => {
    const c = make();
    seedOk(homeA, "research", "query", "add", "query one", "--project", "alpha");
    seedOk(homeA, "research", "source", "add", "--project", "alpha", "--url", "https://example.invalid/x", "--title", "source one");
    const s = seedOk(homeA, "research", "source", "list", "--project", "alpha").find((row: any) => row.title === "source one");
    seedOk(homeA, "research", "evidence", "add", "--project", "alpha", s.id, "--quote", "quote one");
    const e = seedOk(homeA, "research", "evidence", "list", "--project", "alpha")[0];
    seedOk(homeA, "research", "claim", "add", "--project", "alpha", "second claim", "--confidence", "B");
    const claim = seedOk(homeA, "research", "claim", "list", "--project", "alpha").find((row: any) => row.text === "second claim");
    seedOk(homeA, "rel", "add", `claim:${claim.id}`, `evidence:${e.id}`, "--rel", "supports");
    seedOk(homeA, "task", "add", "a task", "--project", "alpha");
    const artifactId = seedOk(homeA, "produce", "list", "--project", "alpha").find((row: any) => row.kind === "task").id;
    seedOk(homeA, "rel", "add", `claim:${claim.id}`, `task:${artifactId}`, "--rel", "tracked-by");
    const skill = cli(homeA, "skill", "init", "my skill");
    expect(skill.status, skill.stdout + skill.stderr).toBe(0);
    seedOk(homeA, "rel", "add", "skill:my skill", `claim:${claim.id}`, "--rel", "related");
    const requests = [
      ["project.show", { project: "alpha" }, ["project", "show", "--project", "alpha"]],
      ["research.source.show", { project: "alpha", source_id: s.id }, ["research", "source", "show", "--project", "alpha", "--", s.id]],
      ["research.evidence.show", { project: "alpha", evidence_id: e.id }, ["research", "evidence", "show", "--project", "alpha", "--", e.id]],
      ["research.claim.show", { project: "alpha", claim_id: claim.id }, ["research", "claim", "show", "--project", "alpha", "--", claim.id]],
      ["produce.show", { project: "alpha", artifact_id: artifactId }, ["produce", "show", "--project", "alpha", "--", String(artifactId)]],
      ["task.list", { project: "alpha" }, ["task", "list", "--project", "alpha"]],
      ["rel.list", { src: `claim:${claim.id}` }, ["rel", "list", `--src=claim:${claim.id}`]],
    ] as const;
    expect(requests.map((r) => r[0])).toEqual(READ_ACTIONS.map((a) => a.id));
    for (const [action, request, argv] of requests) {
      const r = await c.read(action as Parameters<typeof c.read>[0], request as never);
      expect(r.outcome, action).toBe("returned");
      expect(r.identity.state).toBe("verified");
      // Equal to what the CLI prints for the same command — no envelope, no renaming.
      expect(r.payload).toEqual(JSON.parse(cli(homeA, ...argv).stdout));
    }
    // A's response contract preserves all native endpoint names, including spaces.
    const reverse = await c.read("rel.list", { dst: `claim:${claim.id}` });
    expect(reverse.outcome).toBe("returned");
    expect(reverse.payload).toEqual(JSON.parse(cli(homeA, "rel", "list", `--dst=claim:${claim.id}`).stdout));
    expect(reverse.payload).toEqual(expect.arrayContaining([expect.objectContaining({ src: "skill:my skill" })]));
    // An empty list is a real answer, not an error.
    const empty = await c.read("task.list", { project: "alpha", owner: "nobody" });
    expect(empty.outcome).toBe("returned");
    expect(empty.payload).toEqual([]);
    // The public schema allows an empty owner; the CLI treats it as no filter.
    const unfiltered = await c.read("task.list", { project: "alpha", owner: "" });
    expect(unfiltered.outcome).toBe("returned");
    expect(unfiltered.payload).toEqual(JSON.parse(cli(homeA, "task", "list", "--project", "alpha", "--owner=", "--json").stdout));
    // This integration test launches several dozen CLI processes and checks their real payloads.
  }, 120_000);

  it("V06: process facts, payload and domain meaning are reported separately", async () => {
    const c = make();
    const missing = await c.read("research.claim.show", { project: "alpha", claim_id: "no-such-claim" });
    // rc 1 with a well-formed error body: the process is fine, the object is absent.
    expect(missing.process?.rc).toBe(1);
    expect(missing.process?.parse).toBe("ok");
    expect(missing.outcome).toBe("runtime_error");
    expect(missing.payload).toBeUndefined();
    const ok = await c.read("project.show", { project: "alpha" });
    // rc 0 is "returned": a payload that matches the schema. It is not a PASS verdict.
    expect(ok.outcome).toBe("returned");
    expect(ok.cleanup).toBe("released");
    expect(ok.negotiation?.rc).toBe(0);
    expect(ok.negotiation).not.toBe(ok.process);
  });

  it("V07: a timeout is unknown — a process ran and its result is not known", async () => {
    const slow = make({ limits: { timeoutMs: 1 } });
    const r = await slow.read("project.show", { project: "alpha" });
    expect(r.outcome).toBe("unknown");
    expect(r.negotiation?.timed_out).toBe(true);
    expect(r.negotiation?.rc).not.toBe(0);
    expect(r.payload).toBeUndefined();
    expect(r.cleanup).toBe("released");
    // No automatic retry: exactly one lease for exactly one call.
    expect(harness.state.acquisitions).toBe(1);
    expect(harness.state.releases).toBe(1);
  });

  it("V07: a timeout kills a descendant group and releases the pipe-bound call", async () => {
    const descriptor = describeContract(expected.packageVersion);
    const body = `const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit" }).unref();
      setTimeout(() => {}, 10000);`;
    const { client: slow, state: lease } = fixtureClient(descriptor, body, { limits: { timeoutMs: 200 } });
    const before = Date.now();
    const r = await slow.read("project.show", { project: "alpha" }, { signal: AbortSignal.timeout(2500) });
    expect(Date.now() - before).toBeLessThan(1800);
    expect(r.outcome).toBe("unknown");
    expect(r.negotiation?.timed_out).toBe(false);
    expect(r.process?.launched).toBe(true);
    expect(r.process?.timed_out).toBe(true);
    expect(r.process?.cancelled).toBe(false);
    expect(r.process?.signal).toBe("SIGTERM");
    // Whether the pipes reached EOF first is a race; what must hold is that no
    // interrupted output is ever decoded or returned as a payload.
    expect(r.process?.parse).toBe("not_attempted");
    expect(r.payload).toBeUndefined();
    expect(r.cleanup).toBe("released");
    expect(lease.releases).toBe(1);
  });

  it("V07: a timeout SIGKILLs a grandchild that ignores SIGTERM before returning", async () => {
    const marker = join(dir, "sigterm-ignore-marker");
    const grand = join(dir, "sigterm-ignore-grand.cjs");
    writeFileSync(grand, [
      'const { writeFileSync, appendFileSync } = require("node:fs");',
      'const marker = process.argv[2];',
      'writeFileSync(marker, String(process.pid) + " READY");',
      'process.stdout.write("grandchild-ready\\n");',
      'process.on("SIGTERM", () => appendFileSync(marker, "TERM"));',
      'setInterval(() => {}, 60000);',
      '',
    ].join("\n"));
    const body = [
      'const { spawn } = require("node:child_process");',
      "const child = spawn(process.execPath, [" + JSON.stringify(grand) + ", " + JSON.stringify(marker) + "], { stdio: \"inherit\", detached: false });",
      "child.unref();",
      "setInterval(() => {}, 60000);",
    ].join("\n");
    const { client: slow, state: lease } = fixtureClient(describeContract(expected.packageVersion), body, { limits: { timeoutMs: 400 } });
    const before = Date.now();
    const r = await slow.read("project.show", { project: "alpha" });
    const elapsed = Date.now() - before;
    expect(elapsed).toBeLessThan(4000);
    expect(r.outcome).toBe("unknown");
    expect(r.process?.timed_out).toBe(true);
    expect(r.process?.signal).toBe("SIGTERM");
    expect(r.process?.parse).toBe("not_attempted");
    expect(r.process?.group_residue).toBeUndefined();
    expect(r.payload).toBeUndefined();
    expect(r.cleanup).toBe("released");
    expect(lease.releases).toBe(1);
    const text = readFileSync(marker, "utf8");
    expect(text).toContain("READY");
    const pid = Number(text.slice(0, text.indexOf(" ")));
    expect(pid).toBeGreaterThan(0);
    // The grandchild keeps itself alive with setInterval, far past the SDK's
    // grace. Check liveness the moment the call returns, not after the fixture
    // would have exited on its own. This is the invariant on every platform:
    // a descendant that outlives the timeout is reaped before the call returns.
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    if (alive) {
      try {
        const stat = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
        alive = state !== "Z" && state !== "X";
      } catch { alive = false; }
    }
    expect(alive).toBe(false);
    if (process.platform === "win32") {
      // Windows has no deliverable signals: child.kill() force-terminates the
      // direct child and the grandchild never runs its SIGTERM handler. It is
      // torn down with the inherited pipe handles, so the group is gone when
      // the call returns — the invariant checked just above. No lower bound:
      // there is no grace wait to sit through. No tighter upper bound either:
      // the teardown cost moves with machine load (measured 416–1285 ms), and
      // the 4000 ms guard above already catches a call that never settles.
      expect(text).not.toContain("TERM");
      return;
    }
    // POSIX: the group gets SIGTERM, a grace period, then SIGKILL.
    expect(text).toContain("TERM");
    expect(elapsed).toBeGreaterThanOrEqual(1200);
  });

  it("V07: an aborted call is unknown and starts nothing", async () => {
    const c = make();
    const ac = new AbortController();
    ac.abort();
    const r = await c.read("project.show", { project: "alpha" }, { signal: ac.signal });
    expect(r.outcome).toBe("unknown");
    expect(r.process).toBeNull();
    expect(r.cleanup).toBe("not_acquired");
    expect(harness.state.acquisitions).toBe(0);
  });

  it("V07: a stream cap stops capture, keeps the truncation fact and reports unknown", async () => {
    const big = make({ limits: { stdoutBytes: 256 } });
    const r = await big.read("project.show", { project: "alpha" });
    // The negotiation's own output exceeds the cap: observed, truncated, unknown.
    expect(r.negotiation?.stdout.truncated).toBe(true);
    expect(r.negotiation?.stdout.complete).toBe(false);
    expect(r.outcome).toBe("unknown");
    expect(r.payload).toBeUndefined();
  });

  it("V08: an installation with a different approved identity is not trusted", async () => {
    const c = make();
    harness.state.swap = { ...expected, reference: "other-install" };
    const r = await c.read("project.show", { project: "alpha" });
    expect(r.outcome).toBe("unsupported");
    expect(r.process).toBeNull();
    expect(r.negotiation).toBeNull(); // refused before any process starts
    expect(r.identity.lease).toBeNull();
    expect(c.status()).toBe("binding_lost");
  });

  it("V08: loss of the reservation after describe stops the business action", async () => {
    const c = make();
    harness.state.loseAt = 3; // two observations before describe, one after
    const r = await c.read("project.show", { project: "alpha" });
    expect(r.negotiation?.rc).toBe(0);
    expect(r.process).toBeNull();
    expect(r.identity.state).toBe("unknown");
    expect(c.status()).toBe("binding_lost");
    expect(harness.state.releases).toBe(1);
  });

  it("V08: binding loss during the business action withholds an otherwise valid payload", async () => {
    const c = make();
    harness.state.loseAt = 5; // both describe checks pass; the next observation is after the business action
    const r = await c.read("project.show", { project: "alpha" });
    expect(r.negotiation?.rc).toBe(0);
    expect(r.process?.rc).toBe(0);
    expect(r.process?.parse).toBe("ok");
    expect(r.outcome).toBe("unknown");
    expect(r.identity.state).toBe("unknown");
    expect(r.payload).toBeUndefined();
    expect(r.cleanup).toBe("released");
    expect(c.status()).toBe("binding_lost");
    const again = await c.read("project.show", { project: "alpha" });
    expect(again.negotiation).toBeNull();
    expect(again.process).toBeNull();
    expect(harness.state.acquisitions).toBe(1);
  });

  // A separate, synthetic CLI permits deterministic descriptor/output errors.
  // It exercises client handling only and does not attest an installed CLI.
  function fixtureClient(descriptor: unknown, body: string, options: Partial<Parameters<typeof createReadClient>[0]> = {}) {
    const entry = join(dir, "mock-cli.cjs");
    const code = `if (process.argv[2] === 'sdk') process.stdout.write(${JSON.stringify(JSON.stringify(descriptor))});\nelse { ${body} }\n`;
    writeFileSync(entry, code);
    const mock: ExpectedInstallation = { ...expected, entry,
      files: [...expected.files.filter((file) => file.role !== "entry"), { path: entry, role: "entry", sha256: sha256(code) }] };
    const mockProvider = makeProvider(mock);
    return { client: make({ ...options, installation: mock, provider: mockProvider.provider }), state: mockProvider.state };
  }

  it("V08: version, action, backend and digest mismatches stop before business spawn", async () => {
    const fresh = () => describeContract(expected.packageVersion) as any;
    const mutations = [
      (d: any) => { d.contract_id = "ygl-public/2.0"; },
      (d: any) => { d.package_version = "0.0.0-other-installation"; },
      (d: any) => { d.actions = d.actions.filter((a: any) => a.id !== "project.show"); },
      (d: any) => { d.actions[0] = { ...d.actions[0], entries: [] }; },
      (d: any) => { d.actions[0] = { ...d.actions[0], backends: ["postgres"] }; },
      (d: any) => { d.schemas[0].sha256 = "0".repeat(64); },
    ];
    for (const change of mutations) {
      const descriptor = fresh();
      change(descriptor);
      const { client: c } = fixtureClient(descriptor, "process.stdout.write('{}');");
      const r = await c.read("project.show", { project: "alpha" });
      expect(r.negotiation?.rc).toBe(0);
      expect(r.outcome).toBe("unsupported");
      expect(r.process).toBeNull();
    }
  });

  it("V06/V07: invalid action JSON or schema and interrupted action are observed separately", async () => {
    const descriptor = describeContract(expected.packageVersion);
    const cases = [
      ["process.stdout.write('not json');", "protocol_invalid"],
      ["process.stdout.write('{}');", "protocol_invalid"],
      ["process.stdout.write('['); process.exitCode = 1;", "protocol_invalid"],
    ] as const;
    for (const [body, want] of cases) {
      const r = await fixtureClient(descriptor, body).client.read("project.show", { project: "alpha" });
      expect(r.negotiation?.rc).toBe(0);
      expect(r.process?.launched).toBe(true);
      expect(r.outcome).toBe(want);
      expect(r.payload).toBeUndefined();
    }
  });

  it("V06: a complete action rc2 maps to usage", async () => {
    const { client } = fixtureClient(describeContract(expected.packageVersion), "process.stdout.write('{\"error\":\"invalid argument\"}'); process.exitCode = 2;");
    const r = await client.read("project.show", { project: "alpha" });
    expect(r.process?.rc).toBe(2);
    expect(r.process?.parse).toBe("ok");
    expect(r.outcome).toBe("usage");
    expect(r.payload).toBeUndefined();
  });

  it("V03: a PG connection URL reaches the child but stays out of the lease launch context", async () => {
    const connectionUrl = "postgresql://fixture:synthetic-secret@127.0.0.1:1/sdk_test";
    const body = `process.stdout.write('{"error":"fixture"}'); process.exitCode = process.env.YGL_DB_URL === ${JSON.stringify(connectionUrl)} ? 2 : 1;`;
    const { client, state } = fixtureClient(describeContract(expected.packageVersion), body, { backend: "postgres", postgres: { connectionUrl } });
    const r = await client.read("project.show", { project: "alpha" });
    expect(r.process?.rc).toBe(2);
    expect(state.launch?.backend).toBe("postgres");
    expect(state.launch?.environment).not.toHaveProperty("YGL_DB_URL");
    expect(JSON.stringify(state.launch)).not.toContain(connectionUrl);
  });

  it("V08: one changed byte voids the binding; the client never re-trusts on its own", async () => {
    const c = make();
    expect((await c.read("project.show", { project: "alpha" })).outcome).toBe("returned");
    // Rewrite a chunk in place. The lease still says "held"; the bytes no longer match.
    const chunk = expected.files.find((f) => f.role === "chunk" && !f.path.endsWith("bin.cjs"))!;
    writeFileSync(chunk.path, readFileSync(chunk.path, "utf8") + "\n// replaced");
    const after = await c.read("project.show", { project: "alpha" });
    expect(after.outcome).toBe("unsupported");
    expect(after.process).toBeNull();
    expect(after.identity.lease).toBeNull();
    expect(c.status()).toBe("binding_lost");
    // Restoring the bytes does not restore trust: the next call is refused without a process.
    writeFileSync(chunk.path, readFileSync(chunk.path, "utf8").replace("\n// replaced", ""));
    const again = await c.read("project.show", { project: "alpha" });
    expect(again.outcome).toBe("unsupported");
    expect(again.process).toBeNull();
    expect(c.status()).toBe("binding_lost");
  });

  it("V08: a lease that is lost, denied or fails to release is reported, not papered over", async () => {
    const c = make();
    harness.state.held = false;
    const lost = await c.read("project.show", { project: "alpha" });
    expect(lost.outcome).toBe("unsupported");
    expect(lost.process).toBeNull();
    expect(lost.cleanup).toBe("released");
    expect(c.status()).toBe("binding_lost");

    const d = make();
    harness.state.denied = true;
    const denied = await d.read("project.show", { project: "alpha" });
    expect(denied.outcome).toBe("unsupported");
    expect(denied.cleanup).toBe("not_acquired");
    // Not being granted a lease is not a broken binding: a later call may ask again.
    expect(d.status()).toBe("available");

    harness.state.held = true; harness.state.denied = false; harness.state.failRelease = true;
    const failedRelease = await d.read("project.show", { project: "alpha" });
    expect(failedRelease.outcome).toBe("returned");
    expect(failedRelease.process?.rc).toBe(0);
    expect(failedRelease.cleanup).toBe("failed");
    expect(d.status()).toBe("binding_lost");
    // Recovering the provider itself must not let this client acquire another lease.
    harness.state.held = true; harness.state.failRelease = false;
    const acquisitions = harness.state.acquisitions;
    const again = await d.read("project.show", { project: "alpha" });
    expect(again.outcome).toBe("unsupported");
    expect(again.negotiation).toBeNull();
    expect(again.process).toBeNull();
    expect(harness.state.acquisitions).toBe(acquisitions);
  });

  it("close waits for accepted calls to release their leases and refuses new calls", async () => {
    let enterRelease!: () => void, allowRelease!: () => void;
    const releasing = new Promise<void>(resolve => { enterRelease = resolve; });
    const releaseGate = new Promise<void>(resolve => { allowRelease = resolve; });
    const provider: FrozenInstallationProvider = { async acquire(want, launch) {
      const lease = await harness.provider.acquire(want, launch);
      if (!lease) return null;
      return { observe: () => lease.observe(), async release() { enterRelease(); await releaseGate; await lease.release(); } };
    } };
    const c = make({ provider });
    const call = c.read("project.show", { project: "alpha" });
    await releasing;
    let closed = false;
    const closing = c.close().then(() => { closed = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(c.status()).toBe("closed");
      const refused = await c.read("project.show", { project: "alpha" });
      expect(refused.negotiation).toBeNull();
      expect(refused.process).toBeNull();
      expect(harness.state.acquisitions).toBe(1);
    } finally { allowRelease(); }
    expect((await call).cleanup).toBe("released");
    await closing;
    expect(harness.state.releases).toBe(1);
  });

  it("the installation snapshot rejects incomplete and non-independent manifests", () => {
    expect(() => snapshotInstallation({ ...expected, loadingConfigSha256: "" })).toThrow();
    expect(() => snapshotInstallation({ ...expected, files: expected.files.filter((f) => f.role !== "node") })).toThrow();
    expect(() => snapshotInstallation({ ...expected, files: expected.files.filter((f) => f.role !== "schema") })).toThrow();
    expect(() => snapshotInstallation({ ...expected, files: expected.files.filter((f) => f.role !== "loader") })).toThrow();
    expect(() => snapshotInstallation({ ...expected, files: expected.files.filter((f) => f.role !== "entry") })).toThrow();
    expect(() => snapshotInstallation({ ...expected, executable: "relative/node" })).toThrow();
    const frozen = snapshotInstallation(expected);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.files)).toBe(true);
    expect(Object.isFrozen(frozen.files[0])).toBe(true);
  });

  it("observeProcess reports decode and parse facts without inventing a payload", async () => {
    const limits = { timeoutMs: 5000, stdoutBytes: 4096, stderrBytes: 4096 };
    const good = await observeProcess(process.execPath, ["-e", "process.stdout.write('{\"ok\":1}')"], dir, {}, limits);
    expect(good.observation.parse).toBe("ok");
    expect(good.json).toEqual({ ok: 1 });
    const bad = await observeProcess(process.execPath, ["-e", "process.stdout.write('not json')"], dir, {}, limits);
    expect(bad.observation.parse).toBe("invalid");
    expect(bad.json).toBeUndefined();
    const invalidUtf8 = await observeProcess(process.execPath, ["-e", "process.stdout.write(Buffer.from([0xff,0xfe,0xfd]))"], dir, {}, limits);
    expect(invalidUtf8.observation.stdout.decode).toBe("invalid");
    expect(invalidUtf8.observation.parse).toBe("not_attempted");
    expect(invalidUtf8.json).toBeUndefined();
    const killed = await observeProcess(process.execPath, ["-e", "process.stdout.write('[');setTimeout(()=>{},5000)"], dir, {},
      { timeoutMs: 200, stdoutBytes: 4096, stderrBytes: 4096 });
    expect(killed.observation.timed_out).toBe(true);
    expect(killed.observation.launched).toBe(true);
    expect(killed.json).toBeUndefined();
  });

  it("close() stops new calls and lets the call in flight finish", async () => {
    const c = make();
    expect(c.status()).toBe("available");
    const running = c.read("project.show", { project: "alpha" });
    const closing = c.close();
    expect((await running).outcome).toBe("returned");
    await closing;
    expect(c.status()).toBe("closed");
    const late = await c.read("project.show", { project: "alpha" });
    expect(late.outcome).toBe("unsupported");
    expect(late.process).toBeNull();
  });
});
