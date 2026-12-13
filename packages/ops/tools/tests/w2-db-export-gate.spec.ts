/** #176 W2-S1: the PG-direct entry gate no longer refuses `db export`.
 *  Gate-only: no real PG is needed — before the slice the gate refused with
 *  rc2 and the "needs the SQLite workspace face" line; after it, the command
 *  proceeds to the PG export path (which fails on the missing PG here, but
 *  with a *different*, named error — never the gate refusal). */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

function run(args: string[], extra: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_SESSION", "DSH_SESSION_ID"]) delete env[k];
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: ROOT, encoding: "utf8", timeout: 60000,
    env: { ...env, YGL_HOME: join(ROOT, "tmp/w2-gate-home"), YGL_SESSION: "w2g", YGL_NO_UPDATE_CHECK: "1", ...extra },
  });
  return { rc: r.status, text: (r.stdout || "") + (r.stderr || "") };
}
const GATE = "needs the SQLite workspace face";

describe("W2-S1: db export passes the PG-direct entry gate", () => {
  it("a PG-mode db export no longer answers the gate refusal (it goes to the PG export path instead)", () => {
    const r = run(["db", "export", join(ROOT, "tmp", "w2-gate-out.sql")], { YGL_DB_URL: "postgresql://gate:test@127.0.0.1:1/none" });
    expect(r.text).not.toContain(GATE);
    // The failure here is the PG connection refused (no PG at :1) — named, not the gate line, and not the old rc2-refusal shape.
    expect(r.text).toMatch(/connect|ECONNREFUSED|export/i);
  });
  it("enters the PG snapshot path and reports an unavailable target", () => {
    const r = run(["db", "snapshot"], { YGL_DB_URL: "postgresql://gate:test@127.0.0.1:1/none" });
    expect(r.rc).toBe(1);
    expect(r.text).toContain("PG snapshot failed");
    expect(r.text).not.toContain(GATE);
  });

  it("still refuses SQLite-only db dups in PG mode", () => {
    const r = run(["db", "dups"], { YGL_DB_URL: "postgresql://gate:test@127.0.0.1:1/none" });
    expect(r.text).toContain(GATE);
    expect(r.rc).toBe(2);
  });
});
