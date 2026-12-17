/**
 * #176 W1: offline unit & boot-gate regressions for `agent log` and `agent metrics` on PostgreSQL.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { Store } from "../../../research/pipeline/src/reads";
import { CONFIG_REGISTRY, redactSecretEvents } from "../src/config";
import { runAgentOnSnapshot } from "../src/agent-cmds";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");

function captureRun(db: DB, action: string, flags: Record<string, unknown>, pgUrl?: string) {
  let emitted: any = null;
  const stderr: string[] = [];
  const ctx: any = {
    json: true,
    color: false,
    quiet: false,
    emitJson: (payload: unknown) => { emitted = payload; },
    out: () => {},
    err: (s: string) => stderr.push(s),
  };
  const env: any = {
    ctx,
    db,
    store: new Store(db),
    home: join(REPO, "tmp", "ygl-pg-agent-unit"),
    dbFile: pgUrl ? undefined : join(REPO, "tmp", "ygl-pg-agent-unit", "ygl-trees.db"),
    pgUrl,
  };
  const rc = runAgentOnSnapshot(env, action, [], { _: ["agent", action], flags });
  return { rc, json: emitted, stderr: stderr.join("\n") };
}

describe("#176 W1 agent log & agent metrics PG snapshot semantics", () => {
  it("orders PG agent log deterministically by ts DESC, seq DESC NULLS LAST, id DESC regardless of snapshot rowid and redacts secrets", () => {
    const db = new DB(":memory:", { managed: true });
    try {
      const secretKey = CONFIG_REGISTRY.find((c) => c.secret)!.key;
      // Insert intentionally out-of-chronological order to simulate unordered PG heap copy into :memory:.
      const rows: Array<[string, string, string, string, string, string, string, string, number | null]> = [
        ["e-mid-seq10", "2026-12-17T10:00:00.000Z", "s1", "task.add", "task", "t1", '{"run":"r42"}', "info", 10],
        ["e-newest", "2026-12-17T11:00:00.000Z", "s1", "kb.add", "kb", "k1", '{"run":"r99"}', "warn", 1],
        ["e-mid-null", "2026-12-17T10:00:00.000Z", "s1", "task.done", "task", "t1", '{"run":"r42"}', "info", null],
        ["e-mid-seq20", "2026-12-17T10:00:00.000Z", "s1", "config.set", "config", secretKey, "sk-secret-value-123", "info", 20],
        ["e-eval-1", "2026-12-17T09:00:00.000Z", "s1", "eval.gate", "node", "n1", '{"usage":{"inputTokens":100,"outputTokens":40}}', "info", 2],
        ["e-eval-2", "2026-12-17T08:00:00.000Z", "s1", "eval.ready", "node", "n2", '{"usage":{"inputTokens":50,"outputTokens":20}}', "info", 1],
      ];
      for (const r of rows) {
        db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)", r);
      }
      redactSecretEvents(db);

      const pgAll = captureRun(db, "log", { limit: 10 }, "postgres://u:p@127.0.0.1:5432/ygl");
      expect(pgAll.rc).toBe(0);
      expect(pgAll.json.map((r: any) => r.id)).toEqual([
        "e-newest",
        "e-mid-seq20",
        "e-mid-seq10",
        "e-mid-null",
        "e-eval-1",
        "e-eval-2",
      ]);
      // Redacted secret event must never expose raw credential.
      expect(JSON.stringify(pgAll.json)).not.toContain("sk-secret-value-123");

      // Filters (--level, --run, --limit, --usage) work identically on PG snapshot.
      const warnOnly = captureRun(db, "log", { level: "warn" }, "postgres://u:p@127.0.0.1:5432/ygl");
      expect(warnOnly.rc).toBe(0);
      expect(warnOnly.json.map((r: any) => r.id)).toEqual(["e-newest"]);

      const byRun = captureRun(db, "log", { run: "r42" }, "postgres://u:p@127.0.0.1:5432/ygl");
      expect(byRun.rc).toBe(0);
      expect(byRun.json.map((r: any) => r.id)).toEqual(["e-mid-seq10", "e-mid-null"]);

      const limited = captureRun(db, "log", { limit: 2 }, "postgres://u:p@127.0.0.1:5432/ygl");
      expect(limited.rc).toBe(0);
      expect(limited.json.map((r: any) => r.id)).toEqual(["e-newest", "e-mid-seq20"]);

      const usage = captureRun(db, "log", { usage: true }, "postgres://u:p@127.0.0.1:5432/ygl");
      expect(usage.rc).toBe(0);
      expect(usage.json).toEqual({ calls: 2, inputTokens: 150, outputTokens: 60 });

      // agent metrics runs cleanly on the same PG snapshot.
      const metrics = captureRun(db, "metrics", {}, "postgres://u:p@127.0.0.1:5432/ygl");
      expect(metrics.rc).toBe(0);
      expect(metrics.json).toMatchObject({
        knowledge: { total_notes: 0 },
        research: { sources: 0, evidence: 0, claims: 0 },
        trees: { total_trees: 0, nodes: 0, unlocked: 0 },
      });
    } finally {
      db.closeStrict();
    }
  });

  it("refuses agent ask on PG and rejects conflicting SQLite workspace or invalid YGL_DB_URL for agent log/metrics (rc=2)", () => {
    if (!existsSync(BIN)) return;
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const home = mkdtempSync(join(REPO, "tmp/agent-pg-boot-"));
    try {
      const pgUrl = "postgres://u:p@127.0.0.1:1/ygl";
      const runBin = (args: string[], envOverrides: Record<string, string>) => spawnSync(
        process.execPath,
        [BIN, ...args, "--json"],
        { cwd: REPO, env: { ...process.env, YGL_HOME: home, ...envOverrides }, encoding: "utf8", timeout: 15_000 },
      );

      // agent ask stays refused on PG without creating any SQLite file.
      const ask = runBin(["agent", "ask", "what projects"], { YGL_DB_URL: pgUrl });
      expect(ask.status).toBe(2);
      expect(ask.stdout + ask.stderr).toContain("agent brief/log/metrics");
      expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);

      // Invalid YGL_DB_URL fails closed with rc2 for both agent log and agent metrics.
      for (const action of ["log", "metrics"]) {
        const badUrl = runBin(["agent", action], { YGL_DB_URL: "not-a-pg-url" });
        expect(badUrl.status, action).toBe(2);
        expect(badUrl.stdout + badUrl.stderr).toContain("invalid YGL_DB_URL");
      }

      // Existing local SQLite file conflicts with PG mode for both agent log and agent metrics (no SQLite fallback).
      writeFileSync(join(home, "ygl-trees.db"), "");
      for (const action of ["log", "metrics"]) {
        const conflict = runBin(["agent", action], { YGL_DB_URL: pgUrl });
        expect(conflict.status, action).toBe(2);
        expect(conflict.stdout + conflict.stderr).toContain("conflicting targets");
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
