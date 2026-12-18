/** #124: release gate cannot count env-skipped or partial PG suites as passed. */
import {describe,it,expect} from "vitest";
import {existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {resolve, join} from "node:path";
import {pathToFileURL} from "node:url";
import {spawnSync} from "node:child_process";
const loadGate=()=>import(pathToFileURL(resolve(__dirname,"../../../../scripts/dual-backend-matrix.mjs")).href);
const root=resolve(__dirname,"../../../..");
describe("#176 W6.2 drift registry", () => {
 const table = [
  "## 已登记项",
  "| # | 发现时间 | 面 | SQLite 行为 | PG 行为 | 处置口径 | 状态 |",
  "|---|---|---|---|---|---|---|",
 ];
 const settled = "| 1 | 2026-12-15 | 输入 | a \\| b | c | 保留差异 | 最终口径（#176 W4） |";
 it("accepts the real ledger, an empty table, and an escaped cell separator", async () => {
  const { checkDriftRegistry } = await loadGate();
  expect(checkDriftRegistry(readFileSync(join(root, "docs/pg-compat-drift.md"), "utf8"))).toBeGreaterThan(0);
  expect(checkDriftRegistry(table.join("\n"))).toBe(0);
  expect(checkDriftRegistry([...table, settled, "## 纪律", "后续说明"].join("\r\n"))).toBe(1);
 });
 it("fails closed on unsettled or malformed entries", async () => {
  const { checkDriftRegistry } = await loadGate();
  expect(() => checkDriftRegistry([...table, settled.replace("最终口径（#176 W4）", "待裁定")].join("\n"))).toThrow(/#1.*待裁定/);
  expect(() => checkDriftRegistry([...table, settled.replace("最终口径（#176 W4）", "已登记")].join("\n"))).toThrow(/出处/);
  expect(() => checkDriftRegistry([...table, settled.replace("保留差异", "")].join("\n"))).toThrow(/七个非空/);
  expect(() => checkDriftRegistry([...table, settled, settled].join("\n"))).toThrow(/编号无效或重复/);
  expect(() => checkDriftRegistry([table[0], table[1], settled].join("\n"))).toThrow(/分隔行/);
  expect(() => checkDriftRegistry("")).toThrow(/已登记项/);
 });
});

describe("#547 B8 summary output contract", () => {
 it("writes one JSON object to stdout, human diagnostics to stderr, and the same summary to disk", () => {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(root, "tmp/b8-summary-output-"));
  const moduleUrl = pathToFileURL(resolve(root, "scripts/dual-backend-matrix.mjs")).href;
  const summary = { b8_pg: { passed: 7, skipped: 0, offline: 3, files: 2 }, report: "tmp/b8-pg-gate-fixture/vitest.json" };
  const message = "b8_pg: 7 passed, 0 skipped";
  const script = "import { emitB8Summary } from " + JSON.stringify(moduleUrl) + "; emitB8Summary(" + JSON.stringify(dir) + ", " + JSON.stringify(summary) + ", " + JSON.stringify(message) + ");";
  try {
   const json = spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", "--json"], { cwd: root, encoding: "utf8", timeout: 10000 });
   expect(json.status, json.stderr).toBe(0);
   expect(json.stdout).toBe(JSON.stringify(summary) + "\n");
   expect(json.stderr).toContain(message + " report=");
   expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"))).toEqual(JSON.parse(json.stdout));
   const human = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8", timeout: 10000 });
   expect(human.status, human.stderr).toBe(0);
   expect(human.stdout).toContain(message + " report=");
   expect(human.stderr).toBe("");
   expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"))).toEqual(summary);
  } finally {
   rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
 });
});

describe("#124 B8 release gate wiring",()=>{
 it("G7 supplies its own container admin URL and runs B8 before the matrix",()=>{
  const s=readFileSync(resolve(root,"scripts/pg-gate.sh"),"utf8");
  expect(s).toContain("B8_TEST_PG_ADMIN_URL");expect(s).toContain("POSTGRES_DB=ygl");
  expect(s.indexOf("node scripts/dual-backend-matrix.mjs")).toBeGreaterThan(0);
  expect(s.indexOf("capture_b8_summary b8_pg --b8-pg-only")).toBeLessThan(s.indexOf("node scripts/dual-backend-matrix.mjs --strict"));
 });
 it("matrix keeps every step's full output on disk and prints the tail of a failing step",()=>{
  const m=readFileSync(resolve(root,"scripts/dual-backend-matrix.mjs"),"utf8");
  expect(m).toMatch(/const LOG_DIR = join\(ROOT, "tmp", "dual-backend-matrix-"/);
  expect(m).toMatch(/writeFileSync\(log, /);
  expect(m.match(/sh\(cmd\[0\], cmd\.slice\(1\), \{ \.\.\.opts, leg: "(sqlite|pg)", name \}\)/g)?.length).toBe(2);
  expect(m).toMatch(/full log: \$\{relative\(ROOT, s\.log\)\}/);
  expect(m).toMatch(/s\.tail\.split\("\\n"\)\.slice\(-30\)/);
 });
 it("matrix child environments isolate backend URLs from the caller",()=>{
  mkdirSync(join(root,"tmp"),{recursive:true});
  const dir=mkdtempSync(join(root,"tmp/g7-environment-")),preload=join(dir,"capture.cjs");
  const capture=[
   'const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),assert=require("node:assert/strict");',
   'const dir=process.env.G7_ENV_FIXTURE,root=process.cwd(),mkdir=fs.mkdirSync,write=fs.writeFileSync,mkdtemp=fs.mkdtempSync;let logs;',
   'fs.mkdirSync=function(p,...args){if(String(p).startsWith(path.join(root,"tmp","dual-backend-matrix-"))){logs=String(p);return mkdir.call(this,path.join(dir,"logs"),...args);}return mkdir.call(this,p,...args);};',
   'fs.writeFileSync=function(p,...args){if(logs&&path.dirname(String(p))===logs)p=path.join(dir,"logs",path.basename(String(p)));return write.call(this,p,...args);};',
   'fs.mkdtempSync=function(prefix,...args){assert.equal(path.basename(String(prefix)),"ygl-b6-");return mkdtemp.call(this,path.join(dir,"home-"),...args);};',
   'cp.spawnSync=function(cmd,argv,options){const env=options.env;fs.appendFileSync(path.join(dir,"children.jsonl"),JSON.stringify({cmd,argv,db:env.YGL_DB_URL,pg:env.YGL_PG_URL,snapshot:env.YGL_VERIFY_CORPUS_SNAPSHOT,sentinel:env.G7_ENV_SENTINEL})+"\\n");return {status:argv[1]==="db"&&argv[2]==="init"&&env.YGL_DB_URL?1:0,signal:null,stdout:"",stderr:""};};',
   'require("node:module").syncBuiltinESMExports();',
  ].join("\n");
  writeFileSync(preload,capture);
  const callerPG="postgres://pg-input@127.0.0.1:1/unused",callerDB="postgres://db-input@127.0.0.1:1/unused";
  try{
   for(const [name,pg,db,selected]of [["pg-wins",callerPG,callerDB,callerPG],["db-fallback","",callerDB,callerDB],["no-target","","",""]]){
    const fixture=join(dir,name);mkdirSync(fixture);
    const r=spawnSync(process.execPath,["--require",preload,resolve(root,"scripts/dual-backend-matrix.mjs"),"--strict","--json"],{
     cwd:root,encoding:"utf8",timeout:15000,
     env:{...process.env,YGL_PG_URL:pg,YGL_DB_URL:db,G7_ENV_FIXTURE:fixture,G7_ENV_SENTINEL:"keep-me"},
    });
    expect(r.error).toBeUndefined();expect(r.signal).toBeNull();expect(r.status,r.stdout+r.stderr).toBe(selected?0:1);
    const report=JSON.parse(r.stdout),children=readFileSync(join(fixture,"children.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
    expect(children).toHaveLength(selected?11:6);
    for(const child of children.slice(0,6))expect(child).toMatchObject({db:"",pg:"",sentinel:"keep-me"});
    expect(children[4].argv.slice(1)).toEqual(["db", "stats", "--json"]);
    expect(report.legs[0].status).toBe("pass");
    if(selected){
     for(const index of [6,8])expect(children[index]).toMatchObject({db:selected,pg:"",sentinel:"keep-me"});
     for(const index of [7,9,10])expect(children[index]).toMatchObject({db:"",pg:"",sentinel:"keep-me"});
     expect(children[6].argv.slice(1)).toEqual(["db", "stats", "--json"]);
     expect(children[8].argv.slice(1,4)).toEqual(["db", "snapshot", "--out"]);
     expect(children[9].snapshot).toBe(children[8].argv[4]);
     expect(children[10].argv).toEqual(["scripts/dual-backend-matrix.mjs", "--check-drift-registry"]);
     expect(report.legs[1].status).toBe("pass");expect(report.overall).toBe("pass");
    }else{expect(report.legs[1].status).toBe("skipped");expect(report.overall).toBe("fail");}
   }
  }finally{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it("G7 builds the checked-out head after PG is ready and before any suite runs (no stale dist)",()=>{
  const g=readFileSync(resolve(root,"scripts/pg-gate.sh"),"utf8");
  const ready=g.lastIndexOf("pg_isready"),build=g.indexOf("pnpm build >"),b8=g.indexOf("capture_b8_summary b8_pg --b8-pg-only");
  expect(ready).toBeGreaterThan(-1);expect(build).toBeGreaterThan(ready);expect(b8).toBeGreaterThan(build);
  expect(g).toMatch(/pnpm build > tmp\/pg-gate-build\.log 2>&1 \|\| \{[^}]*exit 1; \}/);
 });
 it("release documentation requires actual B8 passed/skipped counts",()=>{
  const s=readFileSync(resolve(root,"docs/release.md"),"utf8");expect(s).toContain("b8_pg");expect(s).toContain("0 skipped");
 });
 it("discovers all real PG spec files without including its own gate regression",async()=>{const {pgSpecs}=await loadGate();const specs=pgSpecs();expect(specs).toHaveLength(34);expect(specs).toContain("packages/ops/tools/tests/b8-pg-credential-audit.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-webui.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-sqlite-archive.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-db-snapshot.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-db-init.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-claim-scope.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-upgrade.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-techtree.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-node-export.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-node-import.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-task.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-config.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-rel.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-produce.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-produce-writes.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-job.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-verifier-leases.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-verifier-packs.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-verify-chain.spec.ts");expect(specs.every((s:string)=>!s.endsWith("/b8-pg-gate.spec.ts"))).toBe(true);expect(specs).toContain("packages/ops/tools/tests/b8-pg-skill.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-predict.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-claim-evaluate.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-source-search.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-w4-golden.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-library.spec.ts");});
 it("counting rejects skips, failures, missing suites and empty real-PG reports",async()=>{
  const {countPgReport}=await loadGate();const spec="packages/x/tests/b8-pg-x.spec.ts";const row=(status:string)=>({name:root+"/"+spec,assertionResults:[{status,ancestorTitles:["real PG"]}]});
  expect(countPgReport({success:true,testResults:[row("passed")]},[spec])).toMatchObject({passed:1,skipped:0});
  for(const status of ["pending","skipped","failed","todo"]){expect(()=>countPgReport({success:true,testResults:[row(status)]},[spec])).toThrow();}
  expect(()=>countPgReport({success:true,testResults:[]},[spec])).toThrow();expect(()=>countPgReport({success:false,testResults:[row("passed")]},[spec])).toThrow();
  const offline=row("passed");offline.assertionResults[0].ancestorTitles=["B8 PG primitives"];expect(()=>countPgReport({success:true,testResults:[offline]},[spec])).toThrow();
 });
  it("unconfigured and unreachable PG are errors, never successful skipped gates",()=>{
   for(const url of ["","postgres://vrfyuser:vrfypass@127.0.0.1:1/no-db"]){const r=spawnSync(process.execPath,[resolve(root,"scripts/dual-backend-matrix.mjs"),"--b8-pg-only"],{cwd:root,env:{...process.env,B8_TEST_PG_ADMIN_URL:url},encoding:"utf8",timeout:10000});expect(r.status).toBe(1);expect(r.stderr).toContain("b8_pg: FAIL");expect(r.stdout+r.stderr).not.toMatch(/vrfyuser|vrfypass/);}
  });
  it("#96 B8 child budget covers the measured suite and both children use it",async()=>{
    const {B8_CHILD_TIMEOUT_MS}=await loadGate();
    // Measured 2026-12-19 on master 7600f1da: 34 real-PG suites, 1003 s serial with --maxWorkers=1.
    // The old 15 min budget killed that healthy run at the deadline with no Vitest report.
    // The budget must clear the measured wall time with real headroom (30 min = ~1.8x measured).
    expect(B8_CHILD_TIMEOUT_MS).toBeGreaterThanOrEqual(Math.ceil(1003_000 * 1.5));
    const m=readFileSync(resolve(root,"scripts/dual-backend-matrix.mjs"),"utf8");
    // Exactly the two B8 Vitest children (real PG + SQLite golden) use the budget...
    expect(m.match(/timeout: B8_CHILD_TIMEOUT_MS/g)).toHaveLength(2);
    // ...and the old 15 min literal is gone from both of them. The only two left in the script are
    // the strict matrix's own `contract` steps (sqlite leg and pg leg), which keep their budget,
    // so pin that both remaining literals are exactly those steps.
    expect(m.match(/15 \* 60_000/g)).toHaveLength(2);
    expect([...m.matchAll(/\["contract", \["bash", "scripts\/contract-audit\.sh"\], \{ timeoutMs: 15 \* 60_000/g)]).toHaveLength(2);
  });
  it("#96 a killed or crashed B8 child is reported with its reason and elapsed time",async()=>{
    const {describeChildFailure}=await loadGate();
    const t0=Date.now()-90_000;
    expect(describeChildFailure("run",{status:null,signal:"SIGTERM",error:{code:"ETIMEDOUT"}},t0)).toMatch(/^run failed \(ETIMEDOUT, 90\.0 s\); inspect $/);
    expect(describeChildFailure("run",{status:null,signal:"SIGTERM"},t0)).toMatch(/^run failed \(signal SIGTERM, 90\.0 s\); inspect $/);
    expect(describeChildFailure("run",{status:1,signal:null},t0)).toMatch(/^run failed \(exit 1, 90\.0 s\); inspect $/);
    // The failure path reaches the real message: a timed-out child names the reason, not just "failed".
    const m=readFileSync(resolve(root,"scripts/dual-backend-matrix.mjs"),"utf8");
    expect(m).toContain('throw new Error("B8 real PG tests " + describeChildFailure("run", run, startedMs) +');
    expect(m).toContain('throw new Error("SQLite golden regression " + describeChildFailure("run", run, startedMs) +');
  });
 it("G7 cannot silently fall back when Docker is absent",()=>{
  const r=spawnSync(process.execPath,[resolve(root,"scripts/run-sh.mjs"),"docker() { return 127; }; export -f docker; bash scripts/pg-gate.sh"],{cwd:root,encoding:"utf8",timeout:10000});expect(r.status).toBe(1);expect(r.stdout+r.stderr).toContain("docker unavailable");
 });
 it("failed docker creation never removes an existing same-name container",()=>{
  mkdirSync(join(root,"tmp"),{recursive:true});const dir=mkdtempSync(join(root,"tmp/g7-ownership-")),trace=join(dir,"docker.log");
  try{
   const r=spawnSync(process.execPath,[resolve(root,"scripts/run-sh.mjs"),'docker() { printf "%s\n" "$*" >> "$G7_TEST_TRACE"; case "$1" in info) return 0;; run) return 1;; rm) return 0;; esac; }; export -f docker; bash scripts/pg-gate.sh'],{cwd:root,env:{...process.env,G7_TEST_TRACE:trace},encoding:"utf8",timeout:10000});
   expect(r.status).toBe(1);const log=readFileSync(trace,"utf8");expect(log).toContain("run -d --name");expect(log).not.toContain("rm -f");
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it("cleanup after successful create uses its immutable container ID, not a reusable name",()=>{
  mkdirSync(join(root,"tmp"),{recursive:true});const dir=mkdtempSync(join(root,"tmp/g7-ownership-")),trace=join(dir,"docker.log"),id="a".repeat(64);
  try{
   const r=spawnSync(process.execPath,[resolve(root,"scripts/run-sh.mjs"),'docker() { printf "%s\n" "$*" >> "$G7_TEST_TRACE"; case "$1" in info) return 0;; run) printf "%s\n" "$G7_TEST_ID"; return 0;; exec) return 1;; rm) return 0;; esac; }; sleep() { :; }; export -f docker sleep; bash scripts/pg-gate.sh'],{cwd:root,env:{...process.env,G7_TEST_TRACE:trace,G7_TEST_ID:id},encoding:"utf8",timeout:10000});
   expect(r.status).toBe(1);const log=readFileSync(trace,"utf8");expect(log).toContain("rm -f "+id);expect(log).not.toMatch(/rm -f ygl-pg-gate-/);
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it("B8 direct invocation rejects external targets before contacting PostgreSQL",()=>{
  const r=spawnSync(process.execPath,[resolve(root,"scripts/dual-backend-matrix.mjs"),"--b8-pg-only"],{cwd:root,env:{...process.env,B8_TEST_PG_ADMIN_URL:"postgres://vrfyuser:vrfypass@no-pg-target.invalid/postgres"},encoding:"utf8",timeout:10000});
  expect(r.status).toBe(1);expect(r.stderr).toContain("isolated loopback");expect(r.stdout+r.stderr).not.toMatch(/vrfyuser|vrfypass|no-pg-target/);
 });
 it("target parser accepts explicit numeric loopback admin endpoints",async()=>{
  const {b8TestTarget}=await loadGate();
  for(const u of ["postgres://u:p@127.0.0.1:54321/postgres","postgresql://u:p@[::1]:54321/postgres"]){expect(b8TestTarget(u)).toBe(u);}
 });
 it("target parser rejects redirects, alternate databases and ambiguous destinations",async()=>{
  const {b8TestTarget}=await loadGate();
  for(const u of ["postgres://localhost:54321/postgres","postgres://127.0.0.1/postgres","postgres://127.0.0.1:54321/live","postgres://127.0.0.1:54321/postgres?host=remote.invalid","postgres://127.0.0.1:54321/postgres?hostaddr=192.0.2.1","postgres://127.0.0.1:54321/postgres?service=live","postgres://127.0.0.1:54321/postgres#remote","not a URL"]){expect(()=>b8TestTarget(u)).toThrow(/isolated loopback/);}
 });
 it("#176 W6.1: b8ChildEnv strips host session and selection variables from B8 Vitest runs", async () => {
  const { b8ChildEnv } = await loadGate();
  const child = b8ChildEnv(
   { PATH: "/usr/bin", YGL_SESSION: "host-ygl", DSH_SESSION_ID: "host-dsh", YGL_PROJECT: "p0", YGL_TREE: "t0", YGL_DB_URL: "postgres://leak/a", YGL_PG_URL: "postgres://leak/b" },
   { B8_TEST_PG_ADMIN_URL: "postgres://postgres:pw@127.0.0.1:54321/postgres" },
  );
  expect(child.PATH).toBe("/usr/bin");
  expect(child.YGL_SESSION).toBeUndefined();
  expect(child.DSH_SESSION_ID).toBeUndefined();
  expect(child.YGL_PROJECT).toBeUndefined();
  expect(child.YGL_TREE).toBeUndefined();
  expect(child.YGL_DB_URL).toBe("");
  expect(child.YGL_PG_URL).toBe("");
  expect(child.B8_TEST_PG_ADMIN_URL).toBe("postgres://postgres:pw@127.0.0.1:54321/postgres");
 });
 it("#176 W6.1: claimEvaluateLog PG write guard refuses when both YGL_SESSION and DSH_SESSION_ID are absent, and accepts DSH_SESSION_ID", async () => {
  const { claimEvaluateLog, PgWriteError } = await import("../../../research/pipeline/src/writes");
  const { pgTargetHash } = await import("../../../core/database/src/pg-workspace");
  const url = "postgres://postgres:pw@127.0.0.1:54321/ygl_guard_unit";
  const allCols = [
   ...["id", "project_id", "text", "status", "updated", "channel"].map((column_name) => ({ table_name: "claims", column_name })),
   ...["claim_id", "evidence_id", "stance"].map((column_name) => ({ table_name: "claim_evidence", column_name })),
   ...["id", "ts", "actor", "kind", "entity", "entity_id", "payload", "level", "seq"].map((column_name) => ({ table_name: "events", column_name })),
  ];
  const makeFakeDs = () => {
   const inserts: any[] = [];
   const mgr: any = {
    connection: { options: { type: "postgres", url } },
    query: async (sql: string) => {
     if (sql.includes("information_schema.columns")) return allCols;
     if (sql.includes("FROM meta WHERE key=$1")) return [{ value: JSON.stringify({ mode: "pg", url_hash: pgTargetHash(url) }) }];
     if (sql.includes("SELECT project_id FROM claims")) return [{ project_id: "p1" }];
     if (sql.includes("SELECT name,status FROM projects")) return [{ name: "evalp", status: "active" }];
     if (sql.includes("SELECT id FROM claims")) return [{ id: "c_eval" }];
     return [];
    },
    insert: async (_entity: any, row: any) => { inserts.push(row); },
   };
   const ds: any = { transaction: async (fn: (m: any) => Promise<any>) => fn(mgr) };
   return { ds, inserts };
  };
  const prevYgl = process.env.YGL_SESSION;
  const prevDsh = process.env.DSH_SESSION_ID;
  const verdict = { modelConfidence: 4, label: "A", humanStatus: "unverified", humanConfidence: "0.7", evidenceCount: 1 };
  try {
   delete process.env.YGL_SESSION;
   delete process.env.DSH_SESSION_ID;
   const noSess = makeFakeDs();
   await expect(claimEvaluateLog(noSess.ds, "p1", "c_eval", verdict)).rejects.toThrow(PgWriteError);
   await expect(claimEvaluateLog(noSess.ds, "p1", "c_eval", verdict)).rejects.toThrow(/YGL_SESSION or DSH_SESSION_ID/);
   expect(noSess.inserts).toHaveLength(0);

   process.env.DSH_SESSION_ID = "dsh-ambient";
   const withDsh = makeFakeDs();
   await claimEvaluateLog(withDsh.ds, "p1", "c_eval", verdict);
   expect(withDsh.inserts).toHaveLength(1);
   expect(withDsh.inserts[0]).toMatchObject({ actor: "dsh-ambient", kind: "claim.eval", entityId: "c_eval" });
  } finally {
   if (prevYgl === undefined) delete process.env.YGL_SESSION; else process.env.YGL_SESSION = prevYgl;
   if (prevDsh === undefined) delete process.env.DSH_SESSION_ID; else process.env.DSH_SESSION_ID = prevDsh;
  }
 });
 it("#96 G7: rejects invalid CLI flags, directory --record, unpinned PG_IMAGE, and invalid PG_PORT with rc2 before touching docker or writing receipt", () => {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(root, "tmp/g7-cli-"));
  const trace = join(dir, "docker.log");
  const badRec = join(dir, "never-created.json");
  const recDir = join(dir, "existing-dir");
  mkdirSync(recDir);
  const runCase = (argStr: string, extraEnv: Record<string, string> = {}) => spawnSync(
   process.execPath,
   [resolve(root, "scripts/run-sh.mjs"), `docker() { printf "%s\\n" "$*" >> "$G7_TEST_TRACE"; return 0; }; export -f docker; bash scripts/pg-gate.sh ${argStr}`],
   { cwd: root, env: { ...process.env, G7_TEST_TRACE: trace, ...extraEnv }, encoding: "utf8", timeout: 10000 },
  );
  try {
   const secretToken = "SYNTH_SECRET_987654";
   const secretUrl = `postgres://fixture:${secretToken}@127.0.0.1:5432/ygl`;
   for (const argStr of [
    "--bogus",
    `--${secretToken}`,
    "unexpected-arg",
    secretUrl,
    "--json --json",
    "--record",
    '--record "   "',
    "--record --json",
    `--record "${badRec}" --record "${badRec}"`,
    `--record="${badRec}"`,
    `--record "${recDir}"`,
   ]) {
    const r = runCase(argStr);
    expect(r.status, `${argStr}\n${r.stderr}`).toBe(2);
    expect(r.stdout + r.stderr, argStr).not.toContain(secretToken);
    expect(r.stdout + r.stderr, argStr).not.toContain("postgres://");
    expect(existsSync(badRec), argStr).toBe(false);
    expect(existsSync(trace), argStr).toBe(false);
   }
   const validDigest = "a".repeat(64);
   for (const img of [
    "",
    "   ",
    "postgres",
    "postgres:",
    ":16",
    "postgres:latest",
    "postgres:LATEST",
    "postgres:16 alpine",
    "registry.invalid:5443/postgres",
    "registry.invalid:5443/postgres:",
    "postgres@sha256:short",
    `postgres:latest@sha256:${validDigest}`,
    `postgres:@sha256:${validDigest}`,
    "invalid?repo:16",
    `invalid?${secretToken}:16`,
    "UPPER/postgres:16",
    "org/bad#name:16",
    "org/-bad:16",
    "org/bad..name:16",
    "reg?evil.local:5443/postgres:16",
    "registry.invalid:99999/postgres:16",
    "registry.invalid:0/postgres:16",
    `invalid?${secretToken}@sha256:${validDigest}`,
    secretUrl,
   ]) {
    const r = runCase(`--record "${badRec}"`, { PG_IMAGE: img });
    expect(r.status, `PG_IMAGE=${img}\n${r.stderr}`).toBe(2);
    expect(r.stdout, img).toBe("");
    expect(r.stderr).toContain("PG_IMAGE");
    expect(r.stdout + r.stderr, img).not.toContain(secretToken);
    expect(r.stdout + r.stderr, img).not.toContain("postgres://");
    expect(r.stdout + r.stderr, img).not.toContain("registry.invalid");
    expect(r.stdout + r.stderr, img).not.toContain("invalid?");
    expect(existsSync(badRec)).toBe(false);
    expect(existsSync(trace)).toBe(false);
   }
   for (const port of ["", "abc", "00", "01", "65536", "70000", "99999999999999999999999999999999999999", secretUrl]) {
    const r = runCase(`--record "${badRec}"`, { PG_PORT: port });
    expect(r.status, `PG_PORT=${port}\n${r.stderr}`).toBe(2);
    expect(r.stdout, port).toBe("");
    expect(r.stderr).toContain("PG_PORT");
    expect(r.stdout + r.stderr, port).not.toContain(secretToken);
    expect(r.stdout + r.stderr, port).not.toContain("postgres://");
    expect(existsSync(badRec)).toBe(false);
    expect(existsSync(trace)).toBe(false);
   }
   // --json usage/preflight error contract (AGENTS.md): single sanitized {"error":"..."} on stdout, empty stderr, rc=2, zero docker calls/receipts.
   for (const { args, env, match } of [
    { args: "--json --bogus", env: {}, match: "unknown flag" },
    { args: `--bogus --json`, env: {}, match: "unknown flag" },
    { args: `--json --${secretToken}`, env: {}, match: "unknown flag" },
    { args: `--json ${secretUrl}`, env: {}, match: "unexpected positional" },
    { args: "--json --json", env: {}, match: "duplicate flag" },
    { args: "--json --record", env: {}, match: "--record" },
    { args: `--json --record "${recDir}"`, env: {}, match: "regular file" },
    { args: `--json --record "${badRec}"`, env: { PG_IMAGE: `invalid?${secretToken}:16` }, match: "PG_IMAGE" },
    { args: `--json --record "${badRec}"`, env: { PG_PORT: "99999" }, match: "PG_PORT" },
   ]) {
    const r = runCase(args, env);
    expect(r.status, `json-err ${args}\nstdout=${r.stdout}\nstderr=${r.stderr}`).toBe(2);
    expect(r.stderr, args).toBe("");
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["error"]);
    expect(typeof parsed.error).toBe("string");
    expect(parsed.error as string).toContain(match);
    expect(r.stdout + r.stderr, args).not.toContain(secretToken);
    expect(r.stdout + r.stderr, args).not.toContain("postgres://");
    expect(r.stdout + r.stderr, args).not.toContain("invalid?");
    expect(existsSync(badRec), args).toBe(false);
    expect(existsSync(trace), args).toBe(false);
   }
   // Positive validation: registry-ported pinned tag and @sha256 digest pass preflight and reach docker.
   for (const goodImg of [
    "registry.local:5443/org/postgres:16.4-alpine",
    `registry.local:5443/postgres@sha256:${validDigest}`,
    "localhost:5000/my-org/pg_custom.v1:16.4-alpine",
    "localhost/postgres:16",
   ]) {
    const r = spawnSync(
     process.execPath,
     [resolve(root, "scripts/run-sh.mjs"), `docker() { return 127; }; export -f docker; bash scripts/pg-gate.sh --json`],
     { cwd: root, env: { ...process.env, PG_IMAGE: goodImg, PG_PORT: "0" }, encoding: "utf8", timeout: 10000 },
    );
    expect(r.status, goodImg + "\n" + r.stderr).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ failed_stage: "docker", image: goodImg });
   }
  } finally {
   rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
 });
 it("#96 G7: --json and --record write atomic ygl-g7-pg-gate/1 receipt on docker-unavailable failure with pure JSON stdout", () => {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(root, "tmp/g7-nodocker-"));
  const recPath = join(dir, "receipts/g7.json");
  try {
   const r = spawnSync(
    process.execPath,
    [resolve(root, "scripts/run-sh.mjs"), `docker() { return 127; }; export -f docker; bash scripts/pg-gate.sh --json --record "${recPath}"`],
    { cwd: root, encoding: "utf8", timeout: 10000 },
   );
   expect(r.status, r.stdout + r.stderr).toBe(1);
   expect(r.stdout.trimStart().startsWith("{")).toBe(true);
   const stdoutObj = JSON.parse(r.stdout);
   const recObj = JSON.parse(readFileSync(recPath, "utf8"));
   expect(stdoutObj).toEqual(recObj);
   expect(recObj).toMatchObject({
    schema: "ygl-g7-pg-gate/1",
    gate: "G7",
    ok: false,
    rc: 1,
    failed_stage: "docker",
    image: "postgres:16.4-alpine",
    legs: ["sqlite", "pg"],
    stages: { build: "not-run", b8_pg: "not-run", b8_sqlite_golden: "not-run", seed_init: "not-run", seed_migrate: "not-run", matrix: "not-run" },
   });
   expect(readdirSync(join(dir, "receipts")).filter((f) => f.includes(".tmp-"))).toEqual([]);
  } finally {
   rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
 });
 it("#96 G7: captures image_digest, emits stage receipts and pure --json stdout, and cleans up container + seed dir on pass and failure", () => {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const scratch = mkdtempSync(join(root, "tmp/g7-stub-repo-"));
  try {
   mkdirSync(join(scratch, "scripts"), { recursive: true });
   mkdirSync(join(scratch, "dist/bundle"), { recursive: true });
   writeFileSync(join(scratch, "scripts/pg-gate.sh"), readFileSync(resolve(root, "scripts/pg-gate.sh")));
   const pgSummary = {
    b8_pg: { passed: 7, skipped: 0, offline: 3, files: 2 },
    report: "tmp/b8-pg-gate-fixture/vitest.json",
   };
   const goldenSummary = {
    b8_sqlite_golden: { passed: 1, skipped: 0 },
    baseline: { version: "0.117.1", tar_sha256: "a".repeat(64), bundle_sha256: "b".repeat(64) },
    report: "tmp/b8-sqlite-gate-fixture/vitest.json",
   };
   writeFileSync(
    join(scratch, "scripts/dual-backend-matrix.mjs"),
    [
     'const arg = process.argv[2] || ""; if (process.env.G7_STUB_FAIL === arg) process.exit(1);',
     'if (process.env.G7_STUB_SUMMARY_STAGE === arg) { process.stdout.write(process.env.G7_STUB_SUMMARY); process.exit(0); }',
     'if (arg === "--b8-pg-only") console.log(JSON.stringify(' + JSON.stringify(pgSummary) + '));',
     'else if (arg === "--b8-sqlite-only") console.log(JSON.stringify(' + JSON.stringify(goldenSummary) + '));',
     'else console.log("stub matrix " + arg);',
    ].join("\n"),
   );
   writeFileSync(join(scratch, "dist/bundle/bin.cjs"), 'console.log("{}");\n');

   const id = "b".repeat(64);
   const digest = "postgres@sha256:" + "c".repeat(64);
   const runStub = (recFile: string, traceFile: string, failFlag = "", override?: { flag: string; text: string }) => spawnSync(
    process.execPath,
    [
     resolve(root, "scripts/run-sh.mjs"),
     [
      'docker() { printf "%s\\n" "$*" >> "$G7_TRACE"; case "$1" in',
      '  info) return 0 ;;',
      '  image) printf "%s\\n" "$G7_DIGEST"; return 0 ;;',
      '  run) printf "%s\\n" "$G7_ID"; return 0 ;;',
      '  exec) return 0 ;;',
      '  port) printf "127.0.0.1:54321\\n::1:54321\\n"; return 0 ;;',
      '  rm) return 0 ;;',
      'esac; return 0; }',
      'pnpm() { echo "stub pnpm build ok"; return 0; }',
      'export -f docker pnpm',
      `bash scripts/pg-gate.sh --json --record "${recFile}"`,
     ].join("\n"),
    ],
    {
     cwd: scratch,
     env: { ...process.env, G7_TRACE: traceFile, G7_ID: id, G7_DIGEST: digest, G7_STUB_FAIL: failFlag,
      G7_STUB_SUMMARY_STAGE: override?.flag ?? "", G7_STUB_SUMMARY: override?.text ?? "" },
     encoding: "utf8",
     timeout: 15000,
    },
   );

   const passRec = join(scratch, "out/pass.json");
   const passTrace = join(scratch, "pass-docker.log");
   const passRun = runStub(passRec, passTrace);
   expect(passRun.status, passRun.stdout + passRun.stderr).toBe(0);
   expect(passRun.stdout.trimStart().startsWith("{")).toBe(true);
   const passObj = JSON.parse(passRun.stdout);
   expect(passObj).toEqual(JSON.parse(readFileSync(passRec, "utf8")));
   expect(passObj).toMatchObject({
    schema: "ygl-g7-pg-gate/1",
    gate: "G7",
    ok: true,
    rc: 0,
    failed_stage: null,
    image: "postgres:16.4-alpine",
    image_digest: digest,
    legs: ["sqlite", "pg"],
    stages: { build: "pass", b8_pg: "pass", b8_sqlite_golden: "pass", seed_init: "pass", seed_migrate: "pass", matrix: "pass" },
   });
   expect(passObj.b8_pg_summary).toEqual(pgSummary);
   expect(passObj.b8_sqlite_golden_summary).toEqual(goldenSummary);
   expect(readFileSync(passTrace, "utf8")).toContain("rm -f " + id);
   expect(readdirSync(join(scratch, "tmp")).filter((f) => f.startsWith("g7-seed."))).toEqual([]);

   const failRec = join(scratch, "out/fail.json");
   const failTrace = join(scratch, "fail-docker.log");
   const failRun = runStub(failRec, failTrace, "--b8-pg-only");
   expect(failRun.status, failRun.stdout + failRun.stderr).toBe(1);
   expect(failRun.stdout.trimStart().startsWith("{")).toBe(true);
   const failObj = JSON.parse(failRun.stdout);
   expect(failObj).toEqual(JSON.parse(readFileSync(failRec, "utf8")));
   expect(failObj).toMatchObject({
    schema: "ygl-g7-pg-gate/1",
    gate: "G7",
    ok: false,
    rc: 1,
    failed_stage: "b8_pg",
    image_digest: digest,
    stages: { build: "pass", b8_pg: "fail", b8_sqlite_golden: "not-run", seed_init: "not-run", seed_migrate: "not-run", matrix: "not-run" },
   });
   expect(failObj.b8_pg_summary).toBeNull();
   expect(failObj.b8_sqlite_golden_summary).toBeNull();
   expect(readFileSync(failTrace, "utf8")).toContain("rm -f " + id);

   // Keep every other field valid so each rejection depends on its own clause.
   const pgCases = [
    { name: "missing-summary", text: "" },
    { name: "malformed-json", text: "{" },
    { name: "missing-counts", text: JSON.stringify({ report: pgSummary.report }) },
    { name: "pg-noninteger-passed", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, passed: 1.5 } }) },
    { name: "pg-zero-passed", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, passed: 0 } }) },
    { name: "pg-skipped", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, skipped: 1 } }) },
    { name: "pg-bad-report-type", text: JSON.stringify({ ...pgSummary, report: 42 }) },
    { name: "pg-bad-report-path", text: JSON.stringify({ ...pgSummary, report: "../outside/vitest.json" }) },
    { name: "pg-noninteger-files", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, files: 1.5 } }) },
    { name: "pg-zero-files", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, files: 0 } }) },
    { name: "pg-noninteger-offline", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, offline: 1.5 } }) },
    { name: "pg-negative-offline", text: JSON.stringify({ ...pgSummary, b8_pg: { ...pgSummary.b8_pg, offline: -1 } }) },
   ];
   const goldenCases = [
    { name: "golden-extra-passed", text: JSON.stringify({ ...goldenSummary, b8_sqlite_golden: { ...goldenSummary.b8_sqlite_golden, passed: 2 } }) },
    { name: "golden-skipped", text: JSON.stringify({ ...goldenSummary, b8_sqlite_golden: { ...goldenSummary.b8_sqlite_golden, skipped: 1 } }) },
    { name: "golden-missing-version", text: JSON.stringify({ ...goldenSummary, baseline: { ...goldenSummary.baseline, version: "" } }) },
    { name: "golden-bad-bundle-sha", text: JSON.stringify({ ...goldenSummary, baseline: { ...goldenSummary.baseline, bundle_sha256: "a".repeat(63) } }) },
    { name: "golden-bad-tar-sha", text: JSON.stringify({ ...goldenSummary, baseline: { ...goldenSummary.baseline, tar_sha256: "g".repeat(64) } }) },
   ];
   for (const [cases, stage, flag] of [
    [pgCases, "b8_pg", "--b8-pg-only"],
    [goldenCases, "b8_sqlite_golden", "--b8-sqlite-only"],
   ] as const) {
    for (const { name, text } of cases) {
     const record = join(scratch, "out", name + ".json");
     const trace = join(scratch, name + ".log");
     const run = runStub(record, trace, "", { flag, text });
     expect(run.status, name + ": " + run.stdout + run.stderr).toBe(1);
     expect(run.stderr, name).toContain("invalid or missing " + stage + " summary");
     const receipt = JSON.parse(run.stdout);
     expect(receipt, name).toEqual(JSON.parse(readFileSync(record, "utf8")));
     expect(receipt, name).toMatchObject({ ok: false, rc: 1, failed_stage: stage, stages: { [stage]: "fail", matrix: "not-run" } });
     expect(receipt[stage + "_summary"], name).toBeNull();
     if (stage === "b8_sqlite_golden") expect(receipt.b8_pg_summary, name).toEqual(pgSummary);
     else expect(receipt.b8_sqlite_golden_summary, name).toBeNull();
     expect(readFileSync(trace, "utf8"), name).toContain("rm -f " + id);
    }
   }

   // Receipt write failure propagation on an all-pass run:
   // (a) parent path is a regular file -> rc=1, empty JSON stdout
   const blockerFile = join(scratch, "not-a-dir");
   writeFileSync(blockerFile, "blocker");
   const blockedRun = runStub(join(blockerFile, "receipt.json"), join(scratch, "blocked-docker.log"));
   expect(blockedRun.status, blockedRun.stdout + blockedRun.stderr).toBe(1);
   expect(blockedRun.stdout).toBe("");
   expect(blockedRun.stderr).toContain("failed to write receipt");

   // (b) renameSync throws EIO -> rc=1, prior receipt bytes preserved, temp files cleaned, empty stdout
   const eioRec = join(scratch, "out/eio.json");
   const priorBytes = JSON.stringify({ sentinel: "prior-receipt" }) + "\n";
   writeFileSync(eioRec, priorBytes, "utf8");
   const eioPreload = join(scratch, "inject-eio.cjs");
   writeFileSync(
    eioPreload,
    `const fs = require("node:fs");
const orig = fs.renameSync;
fs.renameSync = function(src, dst) {
  if (String(dst) === process.env.G7_EIO_TARGET) {
    const e = new Error("injected EIO");
    e.code = "EIO";
    throw e;
  }
  return orig.call(this, src, dst);
};
`,
    "utf8",
   );
   const eioRun = spawnSync(
    process.execPath,
    [
     resolve(root, "scripts/run-sh.mjs"),
     [
      'docker() { printf "%s\\n" "$*" >> "$G7_TRACE"; case "$1" in',
      '  info) return 0 ;;',
      '  image) printf "%s\\n" "$G7_DIGEST"; return 0 ;;',
      '  run) printf "%s\\n" "$G7_ID"; return 0 ;;',
      '  exec) return 0 ;;',
      '  port) printf "127.0.0.1:54321\\n"; return 0 ;;',
      '  rm) return 0 ;;',
      'esac; return 0; }',
      'pnpm() { echo "stub pnpm build ok"; return 0; }',
      'export -f docker pnpm',
      `bash scripts/pg-gate.sh --json --record "${eioRec}"`,
     ].join("\n"),
    ],
    {
     cwd: scratch,
     env: {
      ...process.env,
      G7_TRACE: join(scratch, "eio-docker.log"),
      G7_ID: id,
      G7_DIGEST: digest,
      G7_EIO_TARGET: eioRec,
      NODE_OPTIONS: `--require ${eioPreload}`,
     },
     encoding: "utf8",
     timeout: 15000,
    },
   );
   expect(eioRun.status, eioRun.stdout + eioRun.stderr).toBe(1);
   expect(eioRun.stdout).toBe("");
   expect(eioRun.stderr).toContain("failed to write receipt (EIO)");
   expect(readFileSync(eioRec, "utf8")).toBe(priorBytes);
   expect(readdirSync(join(scratch, "out")).filter((f) => f.includes(".tmp-"))).toEqual([]);
  } finally {
   rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
 });
});
