/**
 * #205 S2 / #438: `verify run --instance` — claim → run on a snapshot → atomic hand-back → publish → release.
 * The central registry is the in-memory PG emulator; the checker target is a real SQLite snapshot.
 */
import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import { openDatabaseSync } from "../../../verify/core/src/sqlite-bindings";
import { run as runVerifyCommand, preflightUsage } from "../src/verify-cmds";
import { runWithLease } from "../src/verify-run-instance";
import { createMockPg } from "./fixtures/mock-s2-pg";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const SPEC_ID = "spec_s3";
const INST = "vi_s2_2"; // active, never leased

function workspace(minRows = 1, checks = 1) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const home = mkdtempSync(join(ROOT, "tmp/s3-run-"));
  const snap = join(home, "target.sqlite");
  const db = openDatabaseSync(snap);
  db.exec("CREATE TABLE s3_rows (id INTEGER PRIMARY KEY); INSERT INTO s3_rows (id) VALUES (1)");
  db.close();
  const specDir = join(home, "verify", "specs", SPEC_ID);
  mkdirSync(specDir, { recursive: true });
  mkdirSync(join(home, "verify", "materials", "mat_s3"), { recursive: true });
  writeFileSync(join(home, "verify", "materials", "mat_s3", "material.txt"), "fixture");
  writeFileSync(join(home, "verify", "materials", "mat_s3", "material.json"),
    JSON.stringify({ material_id: "mat_s3", title: "s3", created: "2026-12-08T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
  writeFileSync(join(specDir, "prepare.json"), JSON.stringify({ material_id: "mat_s3" }));
  const specBytes = JSON.stringify({
    contract_version: "1.2", spec_id: SPEC_ID, spec_version: 1, title: "s3", domain: "general",
    created: "2026-12-08T00:00:00.000Z", runtime_min: "",
    verifier: { engine_version: "0.115.0", corpus_version: "1.2" },
    as_of: { kind: "snapshot", value: "2026-12-08T00:00:00.000Z" },
    attachments: [], sealed: { review: false },
    vu: Array.from({ length: checks }, (_, i) => ({ id: `V${i + 1}`, role: "assert", title: "rows", severity: "S3", source_clause: "x",
      expected_from: { quote: "x", locator: "m:1" },
      checker: { type: "count", sql: "SELECT COUNT(*) AS n FROM s3_rows", op: ">=", value: minRows } })),
  });
  writeFileSync(join(specDir, "spec.json"), specBytes);
  return { home, snap, specSha: createHash("sha256").update(specBytes).digest("hex") };
}

async function cli(home: string, mock: ReturnType<typeof createMockPg>, flags: Record<string, unknown>) {
  let json: any = null;
  const env: any = {
    home, db: null, version: "0.0.0-test", pgUrl: "postgres://mock",
    orm: { getOrm: async () => { throw new Error("sqlite workspace must not be opened"); }, getPgOrm: async () => mock.ds },
    ctx: { json: true, color: false, quiet: true, emitJson: (v: unknown) => { json = v; }, failJson: (m: string) => { json = { error: m }; } },
  };
  const rc = await runVerifyCommand(env, "run", [SPEC_ID], { flags: { instance: INST, holder: "worker-a", "op-id": "op1", ...flags } });
  return { rc, json };
}

const reportsOf = (home: string) => (existsSync(join(home, "verify", "reports")) ? readdirSync(join(home, "verify", "reports")).filter((f) => f.endsWith(".json")) : []);
const keptOf = (home: string) => (existsSync(join(home, "verify", "handback")) ? readdirSync(join(home, "verify", "handback")) : []);
const cleanup = (home: string) => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
/** Run `change` once, right after the claim commits — i.e. between acquiring the lease and handing back. */
const afterClaim = (change: (state: any) => void) => {
  let done = false;
  return createMockPg(undefined, (state) => {
    if (done || !state.receipts.has("op1.claim")) return;
    done = true;
    change(state);
  });
};

describe("#438 verify run --instance: hand-back path", () => {
  it("claims, runs, hands back the report with the claim fence, publishes, archives and releases", async () => {
    const { home, snap, specSha } = workspace();
    const mock = createMockPg();
    try {
      const { rc, json } = await cli(home, mock, { db: snap });
      expect(rc, JSON.stringify(json)).toBe(0);
      expect(json).toMatchObject({ accepted: true, overall: "PASS", instance_id: INST, generation: "1", publish_state: "ready", released: true });
      expect(json.archive?.archive_id).toBeTruthy();
      const row = mock.state.runs.get(json.run_id)!;
      expect(row).toMatchObject({ instance_id: INST, executor: "worker-a", verdict: "PASS", spec_sha256: specSha, lease_generation: "1", publish_state: "ready" });
      expect(row.target_sha).toMatch(/^sha256:[0-9a-f]{64}$/);
      const published = JSON.parse(readFileSync(join(home, "verify", "reports", `${json.run_id}.json`), "utf8")) as VerifyReport;
      expect(published.payload_sha256).toBe(`sha256:${row.payload_sha256}`);
      expect(keptOf(home)).toEqual([]);
      expect(mock.state.leases.get(INST)).toMatchObject({ holder: null, generation: "2" });
      expect([...mock.state.receipts.keys()].sort()).toEqual(["op1.accept", "op1.claim", "op1.release"]);
    } finally { cleanup(home); }
  });

  it("a FAIL verdict is a valid result: accepted, rc 0", async () => {
    const { home, snap } = workspace(100000);
    const mock = createMockPg();
    try {
      const { rc, json } = await cli(home, mock, { db: snap, "no-archive": true });
      expect(rc, JSON.stringify(json)).toBe(0);
      expect(json).toMatchObject({ accepted: true, overall: "FAIL", archive: null });
      expect(mock.state.runs.get(json.run_id)!.verdict).toBe("FAIL");
    } finally { cleanup(home); }
  });

  it("does not execute anything when the lease is busy", async () => {
    const { home, snap } = workspace();
    const mock = createMockPg();
    mock.state.leases.set(INST, { instance_id: INST, generation: "4", holder: "worker-b", attempt_id: "att_b", terminal_run_id: null, is_live: true, updated: "x" });
    try {
      const { rc, json } = await cli(home, mock, { db: snap });
      expect(rc).toBe(2);
      expect(json).toMatchObject({ reason: "busy", accepted: false });
      expect(reportsOf(home)).toEqual([]);
      expect(keptOf(home)).toEqual([]);
      expect(existsSync(join(home, "verify", "snapshots")) ? readdirSync(join(home, "verify", "snapshots")) : []).toEqual([]);
      expect(mock.state.leases.get(INST)).toMatchObject({ holder: "worker-b", generation: "4" });
    } finally { cleanup(home); }
  });

  it.each([
    // a binding change leaves the claim's authority intact: release. A rebuilt instance or a restored
    // registry does not: the old fence must not mutate it, the lease expires by itself.
    ["binding_rev", (s: any) => { s.instances.get(INST).binding_rev = 2; }, "inactive", true],
    ["instance incarnation", (s: any) => { s.instances.get(INST).incarnation = "inc_rebuilt"; }, "stale_acquisition", false],
    ["registry incarnation", (s: any) => { s.meta.set("verifier.registry_incarnation", "rinc_restored0000001"); }, "stale_acquisition", false],
  ])("refuses the hand-back when %s changed after the claim, keeps the report and publishes nothing", async (_what, change, reason, released) => {
    const { home, snap } = workspace();
    const mock = afterClaim(change);
    try {
      const { rc, json } = await cli(home, mock, { db: snap });
      expect(rc, JSON.stringify(json)).toBe(2);
      expect(json).toMatchObject({ accepted: false, reason, lease_released: released });
      expect(reportsOf(home)).toEqual([]);
      expect(keptOf(home)).toHaveLength(1);
      expect(existsSync(json.report_kept)).toBe(true);
      expect(mock.state.runs.size).toBe(0);
      expect(mock.state.leases.get(INST)).toMatchObject({ holder: released ? null : "worker-a" });
      if (!released) expect(json.next).toMatch(/expires by itself within 60s/);
    } finally { cleanup(home); }
  });

  it("leaves a successor's lease alone when the acquisition was taken over during the run", async () => {
    const { home, snap } = workspace();
    const mock = afterClaim((s) => { Object.assign(s.leases.get(INST), { holder: "worker-b", generation: "2", attempt_id: "att_b" }); });
    try {
      const { rc, json } = await cli(home, mock, { db: snap });
      expect(rc).toBe(2);
      expect(json).toMatchObject({ accepted: false, reason: "stale_acquisition", lease_released: false });
      expect(mock.state.leases.get(INST)).toMatchObject({ holder: "worker-b", generation: "2" });
      expect(reportsOf(home)).toEqual([]);
    } finally { cleanup(home); }
  });

  it("releases the lease when the checks cannot run", async () => {
    const { home } = workspace();
    const mock = createMockPg();
    try {
      const { rc, json } = await cli(home, mock, { db: join(home, "no-such.sqlite") });
      expect(rc).toBe(1);
      expect(json).toMatchObject({ accepted: false, lease_released: true });
      expect(json.error).toMatch(/snapshot/);
      expect(mock.state.leases.get(INST)).toMatchObject({ holder: null });
      expect(mock.state.runs.size).toBe(0);
    } finally { cleanup(home); }
  });

  it("keeps the lease and the report when the commit outcome is unknown (process error)", async () => {
    const { home, snap } = workspace();
    const mock = createMockPg((sql) => { if (sql.startsWith("INSERT INTO verifier_runs")) throw new Error("connection reset"); });
    try {
      const { rc, json } = await cli(home, mock, { db: snap });
      expect(rc, JSON.stringify(json)).toBe(1);
      expect(json).toMatchObject({ accepted: false, reason: "process_error", lease_released: false, generation: "1" });
      expect(json.next).toMatch(/verify lease receipt op1\.accept/);
      expect(existsSync(json.report_kept)).toBe(true);
      expect(mock.state.leases.get(INST)).toMatchObject({ holder: "worker-a", generation: "1" });
    } finally { cleanup(home); }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("accepted but not published is rc 1 and says how to recover", async () => {
    const { home, snap } = workspace();
    const reports = join(home, "verify", "reports");
    const mock = afterClaim(() => { mkdirSync(reports, { recursive: true }); chmodSync(reports, 0o500); });
    try {
      const { rc, json } = await cli(home, mock, { db: snap });
      expect(rc, JSON.stringify(json)).toBe(1);
      expect(json).toMatchObject({ accepted: true, publish_state: "pending", archive: null });
      expect(json.publish_error).toBeTruthy();
      expect(json.next).toMatch(new RegExp(`verify lease publish ${INST} ${json.run_id}`));
      expect(existsSync(json.report_kept)).toBe(true);
    } finally { if (existsSync(reports)) chmodSync(reports, 0o700); cleanup(home); }
  });

  it("passes registered-pack enforcement through to the hand-back", async () => {
    const { home, snap } = workspace();
    const mock = createMockPg();
    try {
      const { rc, json } = await cli(home, mock, { db: snap, "require-registered-pack": true, "allow-unsigned": true });
      expect(rc, JSON.stringify(json)).toBe(2);
      expect(json).toMatchObject({ accepted: false, reason: "invalid_evidence" });
      expect(json.error).toMatch(/pack/);
      expect(mock.state.runs.size).toBe(0);
    } finally { cleanup(home); }
  });

  // Checkers are synchronous (SQLite queries, spawnSync): the event loop is not free while they run,
  // so a timer would never fire. Renewal has to happen between checks.
  const block = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  it("renews between checks even though the checks never yield the event loop", async () => {
    const { home } = workspace();
    const mock = createMockPg();
    const renewals = () => [...mock.state.receipts.keys()].filter((k) => k.startsWith("hb.renew-")).length;
    try {
      const base: VerifyReport = {
        contract_version: "1.1", run_id: "run_hb_1", spec_id: SPEC_ID,
        data_source: { kind: "sqlite-snapshot", sha256: "b".repeat(64), source: "s.db", captured_at: "2026-12-08T00:00:00Z" },
        started: "2026-12-08T00:00:00Z", finished: "2026-12-08T00:00:02Z",
        verifier: { mode: "open", engine_version: "0.0.0", spec_version: 1, corpus_version: "1.2", sealed_review: false },
        as_of: { kind: "commit", ref: "abc1234" }, summary: { pass: 1, fail: 0, needs_material: 0, error: 0 },
        overall: "PASS", reason: "ok", vu: [], exceptions: [],
      };
      const file = join(home, "slow.json");
      writeFileSync(file, JSON.stringify({ ...base, payload_sha256: payloadHash({ ...base, payload_sha256: undefined } as VerifyReport) }));
      const verifyRoot = join(home, "verify");
      const out = await runWithLease(mock.ds, {
        verifyRoot, instance_id: INST, holder: "worker-a", op_base: "hb", ttl_seconds: 1, spec_sha256: "a".repeat(64),
        validation: { registrationsDir: join(verifyRoot, "registrations"), binariesDir: join(verifyRoot, "binaries"), resolveKeyTable: () => null },
      }, async (keepAlive) => {
        await keepAlive(); // right after the claim: not due yet
        expect(renewals()).toBe(0);
        block(400); // past ttl/3
        await keepAlive();
        expect(renewals()).toBe(1);
        await keepAlive(); // just renewed: not due again
        expect(renewals()).toBe(1);
        block(400);
        await keepAlive();
        return file;
      });
      expect(out.accepted).toBe(true);
      expect(renewals()).toBe(2);
      expect(out.renewals).toBe(2);
    } finally { cleanup(home); }
  });

  it("the CLI run renews between the spec's checks", async () => {
    const { home, snap } = workspace(1, 3);
    const mock = createMockPg();
    let t = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (t += 30_000)); // every look: past ttl/3
    try {
      const { rc, json } = await cli(home, mock, { db: snap, "no-archive": true });
      expect(rc, JSON.stringify(json)).toBe(0);
      expect(json.renewals).toBe(3);
      expect([...mock.state.receipts.keys()].filter((k) => k.startsWith("op1.renew-")).sort()).toEqual(["op1.renew-1", "op1.renew-2", "op1.renew-3"]);
    } finally { clock.mockRestore(); cleanup(home); }
  });
});

describe("#438 verify run --instance: usage and D1", () => {
  const usage = (flags: Record<string, unknown>) => preflightUsage("run", [SPEC_ID], { flags: { db: "s.sqlite", ...flags } });

  it("checks the new flags before any I/O", () => {
    expect(usage({})).toBeNull();
    expect(usage({ instance: INST, holder: "w" })).toBeNull();
    expect(usage({ instance: INST, holder: "w", ttl: "600", "op-id": "job-7", "require-registered-pack": true, "pack-keys": "k.json" })).toBeNull();
    expect(usage({ instance: INST })).toMatch(/--holder/);
    expect(usage({ instance: true, holder: "w" })).toMatch(/--instance/);
    expect(usage({ holder: "w" })).toMatch(/only applies with --instance/);
    expect(usage({ ttl: "60" })).toMatch(/only applies with --instance/);
    expect(usage({ instance: INST, holder: "w", ttl: "0" })).toMatch(/--ttl/);
    expect(usage({ instance: INST, holder: "w", "op-id": "x".repeat(101) })).toMatch(/--op-id/);
    expect(usage({ instance: INST, holder: "w", "allow-unsigned": true })).toMatch(/--require-registered-pack/);
    expect(usage({ instance: INST, holder: "w", "require-registered-pack": true })).toMatch(/--pack-keys|--allow-unsigned/);
    expect(preflightUsage("run", [], { flags: { instance: INST, holder: "w", db: "s.sqlite" } })).toMatch(/<spec-id>/);
    expect(preflightUsage("run", [SPEC_ID], { flags: { instance: INST, holder: "w" } })).toMatch(/--db/);
  });

  const run = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, [BIN, ...args, "--json"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, YGL_NO_UPDATE_CHECK: "1", YGL_PG_URL: "", ...env } });
  const NEW = ["verify", "run", SPEC_ID, "--db", "snap.sqlite", "--instance", INST, "--holder", "w"];

  it.skipIf(!existsSync(BIN))("bundled CLI refuses --instance on SQLite with rc 2 and creates nothing", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s3-cli-sqlite-"));
    try {
      const r = run(NEW, { YGL_HOME: empty, YGL_DB_URL: "" });
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(JSON.parse(r.stdout).error).toMatch(/central PG/);
      expect(readdirSync(empty)).toEqual([]);
    } finally { cleanup(empty); }
  });

  it.skipIf(!existsSync(BIN))("in PG mode --db is the checker snapshot for --instance only; other verify run stays refused", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(join(ROOT, "tmp/s3-cli-pg-"));
    const env = { YGL_HOME: home, YGL_DB_URL: "postgres://nobody@127.0.0.1:1/none", YGL_SESSION: "s3-test" };
    try {
      const ok = run(NEW, env);
      expect(ok.status, ok.stdout + ok.stderr).toBe(1); // reaches the (unreachable) registry, not a usage refusal
      expect(ok.stdout).not.toMatch(/conflicting targets|needs the SQLite workspace/);
      const plain = run(["verify", "run", SPEC_ID, "--db", "snap.sqlite"], env);
      expect(plain.status).toBe(2);
      expect(plain.stdout).toMatch(/conflicting targets/);
      const asRegistry = run(["verify", "run", SPEC_ID, "--db", "postgres://nobody@127.0.0.1:1/x", "--instance", INST, "--holder", "w"], env);
      expect(asRegistry.status).toBe(2);
      expect(asRegistry.stdout).toMatch(/does not accept a postgres/);
      expect(readdirSync(home)).toEqual([]);
    } finally { cleanup(home); }
  });
});
