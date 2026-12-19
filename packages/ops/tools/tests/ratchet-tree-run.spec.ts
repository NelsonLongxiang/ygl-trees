/**
 * #518 S15 / Q4: the ratchet's fourth axis measures a fixed 4-layer x 64-leaf tree run.
 *
 * The contract (verify-tree-run-contract.md:176) says the V9 scale baseline enters the ratchet as
 * tree-run duration, accounted by an explicit --write, measured per machine, with no bare 180s cap,
 * following the cold-start discipline. This test drives the real gate and checks the observable
 * contract: the axis exists, its value is a positive duration, and the three existing axes are
 * still reported unchanged in shape.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../../../..");

describe("Q4 ratchet fourth axis", () => {
  it("reports tree_run_ms as a positive duration without disturbing the existing axes", () => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/ratchet.mjs"), "--json"], {
      cwd: ROOT, encoding: "utf8", timeout: 300_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(r.stdout).report as Array<{ metric: string; value: number; status: string }>;
    const keys = report.map((row) => row.metric);
    expect(keys).toEqual(["bundle_bytes", "web_dist_bytes", "cold_start_ms", "tree_run_ms"]);
    const tree = report.find((row) => row.metric === "tree_run_ms")!;
    expect(tree.value).toBeGreaterThan(0);
    expect(["seeded", "held", "tightened"]).toContain(tree.status);
    for (const key of ["bundle_bytes", "web_dist_bytes", "cold_start_ms"]) {
      const row = report.find((x) => x.metric === key)!;
      expect(row.value).toBeGreaterThan(0);
      expect(["held", "tightened", "seeded"]).toContain(row.status);
    }
  }, 300_000);
});
