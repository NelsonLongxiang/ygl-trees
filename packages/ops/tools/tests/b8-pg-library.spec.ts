/**
 * B8 real PG: `library list` and `library show` (contract ygl-library/1) on PostgreSQL (#176 W1 S4).
 *
 * Seeds identical data in SQLite and an isolated PG database (via export -> import), then verifies
 * byte-equivalent JSON receipts across all 4 kinds (claim/note/skill/check), cursor pagination,
 * --since, --scope, --project, show by id/title, not-found rc=1, usage rc=2, no YGL_SESSION required,
 * zero PG writes, unchanged pg-binding.json, and zero ygl-trees.db creation.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";

const root = resolve(__dirname, "../../../..");
const bin = join(root, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const seedSession = "session-deadbeefcafe1764";

type CliResult = { rc: number; json: any; output: string };

describe.skipIf(!adminUrl)("B8 real PG library (W1 S4, read-only ygl-library/1 feed)", () => {
  let scratch: string, sqliteHome: string, pgHome: string, dbName: string, target: string;
  let admin: Client | undefined, client: Client | undefined;
  let ids: {
    claimA: string;
    claimB: string;
    noteA: string;
    noteB: string;
    skillId: string;
    skillName: string;
  };

  function cli(args: string[], home: string, url?: string, withSession = false): CliResult {
    const env: Record<string, string | undefined> = {
      ...process.env,
      YGL_HOME: home,
      YGL_NO_UPDATE_CHECK: "1",
      YGL_EVAL_OFFLINE: "1",
    };
    for (const key of ["YGL_PG_URL", "YGL_DB_URL", "YGL_PROJECT", "YGL_TREE", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) {
      delete env[key];
    }
    if (withSession) env.YGL_SESSION = seedSession;
    if (url) env.YGL_DB_URL = url;
    const r = spawnSync(process.execPath, [bin, ...args, "--json"], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (r.error) throw r.error;
    expect(r.stdout, r.stderr).not.toBe("");
    return { rc: r.status ?? -1, json: JSON.parse(r.stdout), output: r.stdout + r.stderr };
  }

  function ok(args: string[], home: string, url?: string, withSession = false): any {
    const r = cli(args, home, url, withSession);
    expect(r.rc, r.output).toBe(0);
    return r.json;
  }

  function seedVerifyFixture(home: string): void {
    mkdirSync(join(home, "verify", "specs", "spec_b8_lib"), { recursive: true });
    mkdirSync(join(home, "verify", "reports"), { recursive: true });
    writeFileSync(
      join(home, "verify", "specs", "spec_b8_lib", "spec.json"),
      JSON.stringify({ spec_id: "spec_b8_lib", title: "B8 Library Check Spec" }),
    );
    writeFileSync(
      join(home, "verify", "reports", "run_b8_lib_1.json"),
      JSON.stringify({
        run_id: "run_b8_lib_1",
        spec_id: "spec_b8_lib",
        spec_version: 1,
        overall: "PASS",
        started: "2026-12-16T01:00:00Z",
        finished: "2026-12-16T01:00:03Z",
        summary: { pass: 3, fail: 0, error: 0 },
        data_source: { source: "/local/secret/source.sqlite", sha256: "deadbeef" },
      }),
    );
  }

  beforeAll(async () => {
    mkdirSync(join(root, "tmp"), { recursive: true });
    scratch = mkdtempSync(join(root, "tmp", "w1-s4-library-"));
    sqliteHome = join(scratch, "sqlite-home");
    pgHome = join(scratch, "pg-home");
    dbName = "w1_s4_lib_" + randomUUID().replaceAll("-", "");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("CREATE DATABASE " + dbName);
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
    client = new Client({ connectionString: target });
    await client.connect();

    // Seed two projects, claims with scopes & evidence, notes with frontmatter, promoted skill, and verify check fixture.
    ok(["db", "init"], sqliteHome, undefined, true);
    ok(["project", "new", "alpha", "-q", "alpha question"], sqliteHome, undefined, true);
    ok(["project", "new", "beta", "-q", "beta question"], sqliteHome, undefined, true);

    const src = ok(["research", "source", "add", "--title", "Lib Source", "--url", "https://example.invalid/lib", "-p", "alpha"], sqliteHome, undefined, true);
    const ev = ok(["research", "evidence", "add", src.id, "--quote", "library verbatim quote", "--note", "first evidence note", "-p", "alpha"], sqliteHome, undefined, true);
    const ev2 = ok(["research", "evidence", "add", src.id, "--quote", "second verbatim quote", "--note", "second evidence note", "-p", "alpha"], sqliteHome, undefined, true);
    const claimA = ok(["research", "claim", "add", "alpha scoped claim", "--scope", "dept:eng", "-p", "alpha"], sqliteHome, undefined, true);
    const claimB = ok(["research", "claim", "add", "beta unattributed claim", "-p", "beta"], sqliteHome, undefined, true);
    ok(["research", "claim", "link", claimA.id, ev.id, "supports", "-p", "alpha"], sqliteHome, undefined, true);
    ok(["research", "claim", "link", claimA.id, ev2.id, "supports", "-p", "alpha"], sqliteHome, undefined, true);
    ok(["research", "claim", "resolve", claimA.id, "--as", "supported", "-p", "alpha"], sqliteHome, undefined, true);

    const noteFile = join(scratch, "note-fm.md");
    writeFileSync(noteFile, "---\ncue: market\nlesson: reuse\nevidence: backed by verified claim\n---\n\nFrontmatter body first paragraph.\n\nSecond paragraph.\n");
    const noteA = ok(["kb", "add", "--title", "Note Alpha", "-f", noteFile, "--source-url", "/decisions/42", "--scope", "dept:eng"], sqliteHome, undefined, true);
    const noteB = ok(["kb", "add", "--title", "Note Beta", "--body", "Plain note body paragraph.", "--scope", "*"], sqliteHome, undefined, true);
    const promoted = ok(["kb", "promote", noteA.id, "--name", "b8-lib-promoted"], sqliteHome, undefined, true);

    ids = {
      claimA: claimA.id,
      claimB: claimB.id,
      noteA: noteA.id,
      noteB: noteB.id,
      skillId: promoted.id ?? promoted.skill?.id ?? "b8-lib-promoted",
      skillName: "b8-lib-promoted",
    };

    // Export from SQLite and import into isolated PG database so both hold identical rows and IDs.
    const dump = join(scratch, "library-fixture.sql");
    ok(["db", "export", dump], sqliteHome, undefined, true);
    ok(["db", "import", dump], pgHome, target, true);
    ok(["db", "bind-pg"], pgHome, target, true);

    seedVerifyFixture(sqliteHome);
    seedVerifyFixture(pgHome);
  }, 240_000);

  afterAll(async () => {
    try {
      await client?.end();
      if (dbName) await admin?.query("DROP DATABASE IF EXISTS " + dbName);
    } finally {
      await admin?.end();
      if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it("matches SQLite library list & show receipts across claim, note, skill and check without YGL_SESSION or writes", async () => {
    const state = async () => (await client!.query(
      "SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT pg_catalog.json_agg(meta ORDER BY key) FROM meta) AS meta",
    )).rows[0];
    const before = await state();
    const bindingPath = join(pgHome, "pg-binding.json");
    expect(existsSync(bindingPath)).toBe(true);
    const bindingBefore = readFileSync(bindingPath);

    const expectSame = (args: string[]) => {
      const sq = ok(args, sqliteHome);
      const pg = ok(args, pgHome, target);
      expect(pg, args.join(" ")).toEqual(sq);
      return pg;
    };

    // Claim list + project + scope + pagination + since.
    const allClaims = expectSame(["library", "list", "--kind", "claim"]);
    expect(allClaims.contract).toBe("ygl-library/1");
    expect(allClaims.total).toBe(2);
    expectSame(["library", "list", "--kind", "claim", "--project", "alpha"]);
    expectSame(["library", "list", "--kind", "claim", "--scope", "dept:eng"]);
    expectSame(["library", "list", "--kind", "claim", "--scope", ""]);
    expectSame(["library", "list", "--kind", "claim", "--since", "2000-01-01T00:00:00Z"]);
    expectSame(["library", "list", "--kind", "claim", "--since", "2999-01-01T00:00:00Z"]);

    const claimPage1 = expectSame(["library", "list", "--kind", "claim", "--limit", "1"]);
    expect(claimPage1.next_cursor).toBeTruthy();
    const claimPage2 = expectSame(["library", "list", "--kind", "claim", "--limit", "1", "--cursor", claimPage1.next_cursor]);
    expect(claimPage2.next_cursor).toBeNull();
    expect([claimPage1.items[0].id, claimPage2.items[0].id].sort()).toEqual([ids.claimA, ids.claimB].sort());

    // Claim show by id and by text.
    const shownClaim = expectSame(["library", "show", "claim", ids.claimA]);
    expect(shownClaim.evidence).toHaveLength(2);
    expect(shownClaim.evidence.map((e: any) => e.quote).sort()).toEqual(["library verbatim quote", "second verbatim quote"]);
    expectSame(["library", "show", "claim", "alpha scoped claim"]);

    // Note list + scope + pagination + show by id and title.
    const notePage1 = expectSame(["library", "list", "--kind", "note", "--limit", "1"]);
    expect(notePage1.total).toBe(2);
    expect(notePage1.next_cursor).toBeTruthy();
    expectSame(["library", "list", "--kind", "note", "--limit", "1", "--cursor", notePage1.next_cursor]);
    expectSame(["library", "list", "--kind", "note", "--scope", "dept:eng"]);
    expectSame(["library", "show", "note", ids.noteA]);
    expectSame(["library", "show", "note", "Note Beta"]);

    // Skill list (promoted only, bundled excluded) + show by name & bundled refusal.
    const skills = expectSame(["library", "list", "--kind", "skill"]);
    expect(skills.total).toBe(1);
    expect(skills.items[0]).toMatchObject({ title: ids.skillName, from_note: ids.noteA });
    expectSame(["library", "show", "skill", ids.skillName]);
    const bundled = cli(["library", "show", "skill", "ygl-trees-quickstart"], pgHome, target);
    expect(bundled.rc).toBe(1);
    expect(bundled.json?.error).toContain("skill not found");

    // Check list & show (reads local verify index; strips data_source.source).
    const checks = expectSame(["library", "list", "--kind", "check"]);
    expect(checks.total).toBe(1);
    const shownCheck = expectSame(["library", "show", "check", "run_b8_lib_1"]);
    expect(shownCheck.body).not.toContain("/local/secret/source.sqlite");

    // Missing entity -> rc=1 parity; usage error -> rc=2 parity.
    for (const kind of ["claim", "note", "skill", "check"]) {
      const sqMiss = cli(["library", "show", kind, "definitely-missing"], sqliteHome);
      const pgMiss = cli(["library", "show", kind, "definitely-missing"], pgHome, target);
      expect(pgMiss.rc, kind).toBe(1);
      expect(pgMiss.json).toEqual(sqMiss.json);
    }
    expect(cli(["library", "list", "--kind", "note", "--project", "alpha"], pgHome, target).rc).toBe(2);

    // Zero PG mutations, zero binding mutations, zero ygl-trees.db created.
    expect(await state()).toEqual(before);
    expect(readFileSync(join(pgHome, "pg-binding.json"))).toEqual(bindingBefore);
    expect(existsSync(join(pgHome, "ygl-trees.db"))).toBe(false);
  }, 120_000);
});
