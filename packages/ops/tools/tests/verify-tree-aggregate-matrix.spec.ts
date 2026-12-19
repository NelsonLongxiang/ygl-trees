/**
 * #518 S11 — V15 five-value aggregation, exhaustive.
 *
 * Contract v1.2 §3 (docs/reviews/verify-tree-run-contract-v1.2.md) requires V15 to be derived
 * cell by cell from the total order plus cap-on-PASS:
 *
 *   - total order  NEUTRALIZED > STALE > FAIL > INFRA_BLOCKED > PASS          (§2, §3)
 *   - Q10-B        any ERROR -> parent is at most INFRA_BLOCKED, never PASS/FAIL
 *   - cap-on-PASS  ERROR only caps a result that would be PASS; FAIL is not downgraded
 *   - quorum(N)    denominator counts PASS + FAIL only
 *
 * #94 ruling item 3-1 changes only `quorum` and only under tree contract 1.3: infra blockage is
 * never counted as a business FAIL. It is defined by decidability — treat each blocked child as
 * still able to become PASS or FAIL — so FAIL is returned only when even the best case cannot
 * reach N (packages/ops/tools/README.md, "Tree contract 1.3 strategy groups").
 *
 * The expected values below are derived from those rules by a reference `decide()` written from
 * the contract text, then enumerated over every multiset of size 0..3 of the five contract values
 * plus the legacy ERROR token. The implementation under test is aggregateTreeVerdict().
 *
 * This file pins what is already delivered; it changes no behaviour. V1 (three-level nesting) is a
 * CLI-level gap and is deliberately left to its own slice.
 */
import { describe, expect, it } from "vitest";
import { aggregateTreeVerdict } from "../src/verify-tree";

const FIVE = ["PASS", "FAIL", "STALE", "NEUTRALIZED", "INFRA_BLOCKED"] as const;
/** The contract's five values plus the legacy token the runtime still feeds in. */
const TOKENS = [...FIVE, "ERROR"] as const;

type Op = "all_pass" | "count_fail(0)" | "count_fail(1)" | "quorum(1)" | "quorum(2)" | "quorum(3)";
type Ver = "1.2" | "1.3";

/** Reference decision derived from the contract rules (not from the implementation). */
function decide(op: Op, vs: readonly string[], ver: Ver): string {
  const count = (v: string) => vs.filter((x) => x === v).length;
  const pass = count("PASS");
  const fail = count("FAIL");
  const size = vs.length;
  // Neither PASS nor FAIL: ERROR, INFRA_BLOCKED, STALE or NEUTRALIZED.
  const blocked = size - pass - fail;
  /** Q10-B: ERROR caps a PASS; it never downgrades a FAIL. */
  const cap = (base: string) => (base === "PASS" && (blocked > 0 || size === 0) ? "INFRA_BLOCKED" : base);

  // Total order: STALE and NEUTRALIZED shadow everything and are never capped.
  if (count("NEUTRALIZED") > 0) return "NEUTRALIZED";
  if (count("STALE") > 0) return "STALE";

  if (op === "all_pass") return cap(fail > 0 ? "FAIL" : "PASS");

  const cf = /^count_fail\((\d+)\)$/.exec(op);
  if (cf) return fail > Number(cf[1]) ? "FAIL" : cap("PASS");

  const q = /^quorum\((\d+)\)$/.exec(op);
  if (q) {
    const n = Number(q[1]);
    if (ver === "1.3") {
      // Decidability: FAIL when even the best case (every blocked child -> PASS) cannot reach N.
      // An empty list is such a case: maxPossiblePass is 0, so N is out of reach.
      const maxPossiblePass = pass + blocked;
      if (pass >= n) return cap("PASS");
      // Decidable FAIL: even if every blocked child became PASS, N is out of reach.
      if (maxPossiblePass < n) return "FAIL";
      return "INFRA_BLOCKED"; // undecidable: the blocked children decide the outcome
    }
    // 1.2 legacy, contract §3 lines 80 and 93-94.
    const base = pass >= n ? "PASS" : fail > 0 || pass > 0 ? "FAIL" : "INFRA_BLOCKED";
    return cap(base);
  }
  throw new Error("unknown op " + op);
}

/** Every multiset of `size` drawn from TOKENS, in a canonical (sorted) order. */
function multisets(size: number, from = 0, prefix: readonly string[] = []): string[][] {
  if (prefix.length === size) return [prefix as string[]];
  let out: string[][] = [];
  for (let i = from; i < TOKENS.length; i++) out = out.concat(multisets(size, i, [...prefix, TOKENS[i]]));
  return out;
}

const OPS: Op[] = ["all_pass", "count_fail(0)", "count_fail(1)", "quorum(1)", "quorum(2)", "quorum(3)"];
const VERSIONS: Ver[] = ["1.2", "1.3"];

interface Row { op: Op; vs: string[]; ver: Ver; want: string }
const rows: Row[] = [];
for (const size of [0, 1, 2, 3]) {
  for (const vs of multisets(size)) {
    for (const op of OPS) {
      for (const ver of VERSIONS) {
        // 1.3 changed only quorum decidability; other ops are version-independent and are
        // asserted once (under 1.2) rather than duplicated.
        if (ver === "1.3" && !op.startsWith("quorum")) continue;
        rows.push({ op, vs, ver, want: decide(op, vs, ver) });
      }
    }
  }
}

/** Why a row has its expected value, so a failure names the rule and not just the cell. */
function reason({ op, vs, ver, want }: Row): string {
  const has = (v: string) => vs.includes(v);
  if (want === "NEUTRALIZED") return "total order: NEUTRALIZED shadows all";
  if (want === "STALE") return "total order: STALE shadows all";
  if (!vs.length) return ver === "1.3" && op.startsWith("quorum") ? "1.3 decidability: no child can reach N" : "empty input is never PASS";
  if (op.startsWith("quorum") && ver === "1.3" && want === "FAIL") return "1.3 decidability: proven FAIL, best case below N";
  if (op.startsWith("quorum") && ver === "1.3" && want === "INFRA_BLOCKED" && has("PASS")) return "1.3 decidability: undecidable";
  if (want === "INFRA_BLOCKED" && (has("ERROR") || has("INFRA_BLOCKED"))) return "Q10-B cap-on-PASS or blocked";
  if (want === "FAIL") return "a FAIL child is not downgraded";
  return "no FAIL and nothing blocked";
}

describe("#518 S11 V15 five-value aggregation, exhaustive (contract v1.2 §3 + #94 item 3-1)", () => {
  it("enumerates the intended space: sizes 0..3 over six tokens, three operator families, two versions", () => {
    // 84 multisets x (6 ops under 1.2 + 3 quorum ops under 1.3) = 84 x 9.
    expect(multisets(0).length + multisets(1).length + multisets(2).length + multisets(3).length).toBe(84);
    expect(rows).toHaveLength(756);
    // Both versions and every outcome are actually exercised.
    expect(new Set(rows.map((r) => r.ver))).toEqual(new Set(VERSIONS));
    expect(new Set(rows.map((r) => r.want))).toEqual(new Set([...FIVE]));
  });

  for (const row of rows) {
    it(`aggregate ${row.op} [${row.vs.join(", ")}] @${row.ver} => ${row.want}  (${reason(row)})`, () => {
      expect(aggregateTreeVerdict(row.op, row.vs, row.ver)).toBe(row.want);
    });
  }
});

describe("#518 S11 aggregation boundaries that no earlier test pinned", () => {
  it("case is normalised for every operator: the five values are matched case-insensitively", () => {
    // Done once at the top of aggregateTreeVerdict(), so it applies to every operator, and it
    // happens before the outcome is decided: a lower-case token behaves exactly like its
    // upper-case form, for every operator and version.
    const tokens: Array<[string, string]> = [
      ["pass", "PASS"], ["fail", "FAIL"], ["stale", "STALE"], ["neutralized", "NEUTRALIZED"], ["infra_blocked", "INFRA_BLOCKED"],
    ];
    for (const [lower] of tokens) {
      for (const op of OPS) for (const ver of VERSIONS) {
        // Same children, only the case differs: the verdict must not change.
        const mixed = [lower, "FAIL", "PASS"];
        const upper = [lower.toUpperCase(), "FAIL", "PASS"];
        expect(aggregateTreeVerdict(op, mixed, ver), op + " [" + mixed.join(",") + "] @" + ver)
          .toBe(aggregateTreeVerdict(op, upper, ver));
      }
    }
    // And directly, for the simplest reading:
    expect(aggregateTreeVerdict("all_pass", ["pass", "Pass"])).toBe("PASS");
    expect(aggregateTreeVerdict("all_pass", ["PASS", "fail"])).toBe("FAIL");
    expect(aggregateTreeVerdict("all_pass", ["stale", "FAIL"])).toBe("STALE");
    expect(aggregateTreeVerdict("seq", ["pass", "Pass"], "1.3")).toBe("PASS");
    expect(aggregateTreeVerdict("first_decisive", ["fail"], "1.3")).toBe("FAIL");
  });

  it("an unknown token is never counted as PASS or FAIL; only seq and first_decisive map it to INFRA_BLOCKED", () => {
    // Two different mechanisms give the same answer here, so they are pinned separately.
    //  - the counting operators compare literally after upper-casing: an unknown token is simply
    //    neither PASS nor FAIL, so it counts as "blocked" (the legacy ERROR token included);
    //  - seq / first_decisive additionally map any value outside the five to INFRA_BLOCKED.
    // Note "pass"/"Pass" are NOT unknown: case is normalised first (previous test).
    const strays = ["ERROR", "SKIPPED", "TODO", "", "NOT_A_VALUE", "SUCCESS", "OK", "PASS;DROP", "PASS "];
    for (const stray of strays) {
      // If it were counted as PASS, all_pass would pass.
      expect(aggregateTreeVerdict("all_pass", [stray]), "all_pass [" + stray + "]").toBe("INFRA_BLOCKED");
      // If it were counted as FAIL, all_pass would report FAIL (a FAIL is never downgraded).
      expect(aggregateTreeVerdict("all_pass", ["PASS", stray]), "all_pass [PASS," + stray + "]").toBe("INFRA_BLOCKED");
      // If it were counted as FAIL, count_fail(0) would report FAIL.
      expect(aggregateTreeVerdict("count_fail(0)", ["PASS", stray]), "count_fail(0) [PASS," + stray + "]").toBe("INFRA_BLOCKED");
      // If it were counted as PASS, count_fail(1) with one FAIL would pass; blocked wins.
      expect(aggregateTreeVerdict("count_fail(1)", [stray, "FAIL"]), "count_fail(1) [" + stray + ",FAIL]").toBe("INFRA_BLOCKED");
      // seq stops at the first non-PASS and names it INFRA_BLOCKED; first_decisive skips it.
      expect(aggregateTreeVerdict("seq", [stray], "1.3"), "seq [" + stray + "]").toBe("INFRA_BLOCKED");
      expect(aggregateTreeVerdict("first_decisive", [stray, "FAIL"], "1.3"), "first_decisive [" + stray + "]").toBe("FAIL");
    }
  });

  it("an empty child list is never PASS under any operator or version", () => {
    for (const op of OPS) for (const ver of VERSIONS) {
      // 1.3 quorum is decidable here: with no child at all, N cannot be reached, so it is a proven FAIL.
      // Everything else reports INFRA_BLOCKED for an empty list.
      const want = ver === "1.3" && op.startsWith("quorum") ? "FAIL" : "INFRA_BLOCKED";
      expect(aggregateTreeVerdict(op, [], ver), `${op} @${ver}`).toBe(want);
      expect(aggregateTreeVerdict(op, [], ver), `${op} @${ver}`).not.toBe("PASS");
    }
    expect(aggregateTreeVerdict("seq", [], "1.3")).toBe("INFRA_BLOCKED");
    expect(aggregateTreeVerdict("first_decisive", [], "1.3")).toBe("INFRA_BLOCKED");
  });

  it("count_fail(k) is strict: k FAILs pass, k+1 FAILs fail", () => {
    for (let k = 0; k <= 3; k++) {
      const op = `count_fail(${k})`;
      expect(aggregateTreeVerdict(op, [...Array<string>(k + 1).fill("PASS"), ...Array<string>(k).fill("FAIL")])).toBe("PASS");
      expect(aggregateTreeVerdict(op, [...Array<string>(k + 1).fill("PASS"), ...Array<string>(k + 1).fill("FAIL")])).toBe("FAIL");
    }
  });

  it("the pure aggregator is lenient about operator names: prepare is the gate that rejects malformed ones", () => {
    // aggregateTreeVerdict() is not the validator. It recognises an operator by prefix and falls
    // through to all_pass for anything it does not recognise, so several malformed names are
    // accepted as though valid. This is recorded, not endorsed: malformed aggregates are rejected
    // earlier, at prepare (verify-tree.spec "V16 malformed aggregates rejected" and
    // verify-tree-1_3.spec "rejects malformed inputs"), so they never reach this function from a
    // frozen tree. If that ever changes, this test is the tripwire.
    const accepted = ["quorum(2", "quorum()", "quorum(x)", "QUORUM(2)"];
    for (const bad of accepted) {
      // "quorum(2" and "QUORUM(2)" parse as quorum(2); "quorum()" / "quorum(x)" yield NaN and fall through.
      expect(["PASS", "FAIL", "INFRA_BLOCKED"], bad).toContain(aggregateTreeVerdict(bad, ["PASS", "FAIL"]));
    }
    // Names that do not start with a recognised prefix behave as all_pass.
    for (const bad of ["count_fail(-1)", "count_fail( 1)", "all-pas", ""]) {
      expect(aggregateTreeVerdict(bad, ["PASS", "PASS", "FAIL"]), bad).toBe("FAIL");
      expect(aggregateTreeVerdict(bad, ["PASS", "PASS"]), bad).toBe("PASS");
    }
  });

  it("1.3 changes only quorum: every non-quorum op is identical under 1.2 and 1.3", () => {
    for (const size of [0, 1, 2, 3]) for (const vs of multisets(size)) {
      for (const op of ["all_pass", "count_fail(0)", "count_fail(1)"] as Op[]) {
        expect(aggregateTreeVerdict(op, vs, "1.3"), `${op} ${vs.join(",")}`).toBe(aggregateTreeVerdict(op, vs, "1.2"));
      }
    }
  });

  it("quorum 1.3 never turns infra blockage into FAIL where 1.2 did (the #518 regression), and keeps proven FAILs", () => {
    // The case named in #518: 1 PASS + 2 blocked under quorum(2).
    expect(aggregateTreeVerdict("quorum(2)", ["PASS", "INFRA_BLOCKED", "INFRA_BLOCKED"], "1.2")).toBe("FAIL");
    expect(aggregateTreeVerdict("quorum(2)", ["PASS", "INFRA_BLOCKED", "INFRA_BLOCKED"], "1.3")).toBe("INFRA_BLOCKED");
    // But a FAIL that is proven by the FAIL children alone stays FAIL in 1.3.
    expect(aggregateTreeVerdict("quorum(2)", ["FAIL", "FAIL", "INFRA_BLOCKED"], "1.3")).toBe("FAIL");
    expect(aggregateTreeVerdict("quorum(3)", ["PASS", "FAIL", "INFRA_BLOCKED"], "1.3")).toBe("FAIL");
    // How 1.3 differs from 1.2 for quorum. Only two properties are asserted, both provable from
    // the rules and then confirmed on every cell (no rule of thumb about which cells they are):
    //   (a) 1.3 is never more permissive about PASS: its PASS condition (pass >= N, blocked = 0)
    //       is a subset of the 1.2 one.
    //   (b) The two versions only ever disagree across the FAIL <-> INFRA_BLOCKED boundary; STALE,
    //       NEUTRALIZED and PASS verdicts are identical.
    // Both directions across that boundary occur. FAIL -> INFRA_BLOCKED is the #518 defect being
    // withdrawn (1.2 counted blockage as business FAIL); INFRA_BLOCKED -> FAIL is 1.3 proving FAIL
    // outright where not even the best case reaches N, e.g. an empty list under quorum(1).
    let toUndecidable = 0, toProvenFail = 0;
    for (const size of [0, 1, 2, 3]) for (const vs of multisets(size)) for (const n of [1, 2, 3]) {
      const op = `quorum(${n})` as Op;
      const v12 = aggregateTreeVerdict(op, vs, "1.2"), v13 = aggregateTreeVerdict(op, vs, "1.3");
      const label = `quorum(${n}) ${vs.join(",")}`;
      if (v12 !== "PASS") expect(v13, label).not.toBe("PASS"); // (a)
      if (v12 !== v13) {
        expect([v12, v13].sort(), label).toEqual(["FAIL", "INFRA_BLOCKED"]); // (b)
        if (v12 === "FAIL") toUndecidable++; else toProvenFail++;
      }
    }
    expect(toUndecidable).toBeGreaterThan(0);
    expect(toProvenFail).toBeGreaterThan(0);
  });
});
