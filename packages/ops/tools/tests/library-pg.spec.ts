/**
 * #176 W1 S4: offline unit & CLI boot-gate regressions for `library list` and `library show` on PostgreSQL.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { libraryList, libraryShow } from "../src/library";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");
const FAKE_SECRET_URL = "postgres://libuser:libsecret-9988@127.0.0.1:1/ygl_missing";
const scratchDirs: string[] = [];

function mkHome(prefix: string): string {
  mkdirSync(join(REPO, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(REPO, "tmp", prefix));
  scratchDirs.push(dir);
  return dir;
}

function runCli(args: string[], home: string, pgUrl?: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    YGL_HOME: home,
    YGL_NO_UPDATE_CHECK: "1",
    YGL_EVAL_OFFLINE: "1",
  };
  // Intentionally omit YGL_SESSION & DSH_SESSION_ID to prove library read commands do not require a session.
  for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_SESSION", "DSH_SESSION_ID", "YGL_PROJECT", "YGL_TREE", "NODE_OPTIONS"]) {
    delete env[k];
  }
  if (pgUrl) env.YGL_DB_URL = pgUrl;
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: REPO,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  let json: any = null;
  try { json = r.stdout.trim() ? JSON.parse(r.stdout) : null; } catch { /* non-json */ }
  return { rc: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

afterAll(() => {
  for (const d of scratchDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best-effort */ }
  }
});

describe("#176 W1 library PG snapshot semantics (offline)", () => {
  it("breaks equal-timestamp claim_evidence ties by e.id and libraryShow ties deterministically regardless of insertion order", async () => {
    const db = new DB(":memory:", { managed: true });
    try {
      db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES('p1','alpha','q','active','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')");
      db.run("INSERT INTO sources(id,project_id,title,url,url_hash,retrieved_at) VALUES('s1','p1','Src A','https://example.invalid/a','uh1','2026-12-01T00:00:00Z')");
      db.run(
        "INSERT INTO claims(id,project_id,text,status,confidence,channel,scope,content_hash,created,updated) VALUES('c1','p1','claim one','supported','A','','dept:eng','h1','2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')",
      );
      // Insert in reverse e.id order with identical created timestamps to simulate arbitrary PG heap order.
      db.run(
        "INSERT INTO evidence(id,project_id,source_id,quote,note,content_hash,created) VALUES('e-z','p1','s1','quote z','note z','ehz','2026-12-01T05:00:00Z')",
      );
      db.run(
        "INSERT INTO evidence(id,project_id,source_id,quote,note,content_hash,created) VALUES('e-a','p1','s1','quote a','note a','eha','2026-12-01T05:00:00Z')",
      );
      db.run("INSERT INTO claim_evidence(claim_id,evidence_id,stance) VALUES('c1','e-z','supports')");
      db.run("INSERT INTO claim_evidence(claim_id,evidence_id,stance) VALUES('c1','e-a','supports')");

      // Duplicate titles with different updated/id inserted out of order.
      db.run(
        "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,scope,content_hash,created,updated) VALUES('n-old','shared-note','---\ncue: x\n---\n\nOld summary','/u1','manual','t1','B',0,'dept:eng','nh1','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')",
      );
      db.run(
        "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,scope,content_hash,created,updated) VALUES('n-new','shared-note','New summary','/u2','manual','t2','A',0,'dept:eng','nh2','2026-12-01T00:00:00Z','2026-12-03T00:00:00Z')",
      );
      // Promoted skill vs bundled skill.
      db.run(
        "INSERT INTO skills(id,name,version,description,body,tags,origin,enabled,hits,scope,created,updated) VALUES('sk-b','builtin-sk','1.0','desc','body','t','builtin:seed',1,0,'*','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')",
      );
      db.run(
        "INSERT INTO skills(id,name,version,description,body,tags,origin,enabled,hits,scope,created,updated) VALUES('sk-p','promoted-sk','1.0','desc p','body p','t','kb:n-new',1,0,'dept:eng','2026-12-01T00:00:00Z','2026-12-04T00:00:00Z')",
      );

      const env: any = { db, home: join(REPO, "tmp", "ygl-lib-offline-unused") };

      const claims = await libraryList(env, { kind: "claim", project: "alpha", scope: "dept:eng" });
      expect(claims.total).toBe(1);
      expect(claims.items[0]!.summary).toBe("note a");

      const shownClaim = await libraryShow(env, "claim", "c1");
      expect(shownClaim.summary).toBe("note a");
      expect((shownClaim.evidence as any[]).map(e => e.note)).toEqual(["note a", "note z"]);

      // Title lookup deterministically chooses newest (updated DESC, id DESC), while exact id chooses the exact row.
      const shownByTitle = await libraryShow(env, "note", "shared-note");
      expect(shownByTitle.id).toBe("n-new");
      const shownById = await libraryShow(env, "note", "n-old");
      expect(shownById.id).toBe("n-old");
      expect(shownById.summary).toBe("Old summary");

      // Only promoted (kb:*) skills are exposed.
      const skills = await libraryList(env, { kind: "skill" });
      expect(skills.items.map(s => s.id)).toEqual(["sk-p"]);
      expect(skills.items[0]!.from_note).toBe("n-new");
      await expect(libraryShow(env, "skill", "builtin-sk")).rejects.toMatchObject({ rc: 1 });
    } finally {
      db.closeStrict();
    }
  });
});

describe("#176 W1 library CLI PG boot gates (offline)", () => {
  it("returns rc=2 before connecting to PG for usage errors and unsupported subcommands, creating no workspace files", () => {
    const home = mkHome("lib-pg-preflight-");
    const cases: string[][] = [
      ["library", "list", "--kind", "bogus"],
      ["library", "list", "--kind", "note", "--project", "alpha"],
      ["library", "list", "--kind", "check", "--scope", "*"],
      ["library", "list", "--kind", "claim", "--since", "not-an-iso"],
      ["library", "list", "--kind", "claim", "--limit", "0"],
      ["library", "list", "--kind", "claim", "--cursor", "bad-cursor"],
      ["library", "show", "claim"],
      ["library", "show", "bogus", "id1"],
      ["library", "unknown-action"],
    ];
    for (const argv of cases) {
      const r = runCli(argv, home, FAKE_SECRET_URL);
      expect(r.rc, argv.join(" ")).toBe(2);
      expect(r.json?.error, argv.join(" ")).toBeTruthy();
      expect(r.stdout + r.stderr).not.toContain("libsecret-9988");
      expect(r.stdout + r.stderr).not.toContain("libuser");
    }
    // Unsupported subcommand refusal message advertises library list/show.
    const refused = runCli(["library", "unknown-action"], home, FAKE_SECRET_URL);
    expect(refused.json?.error).toContain("library list/show");
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    expect(existsSync(join(home, "pg-binding.json"))).toBe(false);
  });

  it("masks unreachable PG failures as rc=1 with zero secret leak and zero local SQLite files", () => {
    const home = mkHome("lib-pg-unreach-");
    for (const argv of [
      ["library", "list", "--kind", "claim"],
      ["library", "list", "--kind", "note"],
      ["library", "list", "--kind", "skill"],
      ["library", "show", "claim", "c1"],
      ["library", "show", "note", "n1"],
      ["library", "show", "skill", "s1"],
    ]) {
      const r = runCli(argv, home, FAKE_SECRET_URL);
      expect(r.rc, argv.join(" ")).toBe(1);
      expect(r.json?.error, argv.join(" ")).toBeTruthy();
      expect(r.stdout + r.stderr).not.toContain("libsecret-9988");
      expect(r.stdout + r.stderr).not.toContain("libuser");
      expect(r.stdout + r.stderr).not.toContain("127.0.0.1");
    }
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    expect(existsSync(join(home, "pg-binding.json"))).toBe(false);
  });

  it("refuses conflicting SQLite file or mismatched pg-binding.json in PG mode with rc=2", () => {
    const sqliteConflict = mkHome("lib-pg-sqlite-conflict-");
    writeFileSync(join(sqliteConflict, "ygl-trees.db"), "");
    for (const kind of ["claim", "check"]) {
      const r = runCli(["library", "list", "--kind", kind], sqliteConflict, FAKE_SECRET_URL);
      expect(r.rc, kind).toBe(2);
      expect(r.json?.error).toMatch(/conflicting targets/i);
    }

    const bindConflict = mkHome("lib-pg-bind-conflict-");
    writeFileSync(
      join(bindConflict, "pg-binding.json"),
      JSON.stringify({ mode: "pg", url_hash: "0000000000000000", bound_at: "2026-12-01T00:00:00Z" }),
    );
    const r = runCli(["library", "list", "--kind", "claim"], bindConflict, FAKE_SECRET_URL);
    expect(r.rc).toBe(2);
    expect(r.json?.error).toMatch(/binding conflicts/i);
  });

  it("serves library list/show check from local verify cache in PG mode without creating ygl-trees.db", () => {
    const home = mkHome("lib-pg-check-");
    mkdirSync(join(home, "verify", "specs", "spec_pg_lib"), { recursive: true });
    mkdirSync(join(home, "verify", "reports"), { recursive: true });
    writeFileSync(
      join(home, "verify", "specs", "spec_pg_lib", "spec.json"),
      JSON.stringify({ spec_id: "spec_pg_lib", title: "PG Library Spec" }),
    );
    writeFileSync(
      join(home, "verify", "reports", "run_pg_1.json"),
      JSON.stringify({
        run_id: "run_pg_1",
        spec_id: "spec_pg_lib",
        spec_version: 1,
        overall: "PASS",
        started: "2026-12-16T00:00:00Z",
        finished: "2026-12-16T00:00:05Z",
        summary: { pass: 2, fail: 0, error: 0 },
        data_source: { source: "/private/local/path.sqlite", sha256: "abc" },
      }),
    );

    const list = runCli(["library", "list", "--kind", "check"], home, FAKE_SECRET_URL);
    expect(list.rc, list.stdout + list.stderr).toBe(0);
    expect(list.json).toMatchObject({
      contract: "ygl-library/1",
      total: 1,
      next_cursor: null,
      items: [{ kind: "check", id: "run_pg_1", title: "PG Library Spec", status: "PASS", spec_id: "spec_pg_lib" }],
    });

    const show = runCli(["library", "show", "check", "run_pg_1"], home, FAKE_SECRET_URL);
    expect(show.rc, show.stdout + show.stderr).toBe(0);
    expect(show.json).toMatchObject({ contract: "ygl-library/1", kind: "check", id: "run_pg_1", status: "PASS" });
    expect(show.json.body).not.toContain("/private/local/path.sqlite");

    const missing = runCli(["library", "show", "check", "run_missing"], home, FAKE_SECRET_URL);
    expect(missing.rc).toBe(1);
    expect(missing.json?.error).toContain("check not found");

    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    expect(existsSync(join(home, "verify", ".list-index.sqlite"))).toBe(true);
  });
});
