/** #124: release gate cannot count env-skipped or partial PG suites as passed. */
import {describe,it,expect} from "vitest";
import {readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync} from "node:fs";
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

describe("#124 B8 release gate wiring",()=>{
 it("G7 supplies its own container admin URL and runs B8 before the matrix",()=>{
  const s=readFileSync(resolve(root,"scripts/pg-gate.sh"),"utf8");
  expect(s).toContain("B8_TEST_PG_ADMIN_URL");expect(s).toContain("POSTGRES_DB=ygl");
  expect(s.indexOf("node scripts/dual-backend-matrix.mjs")).toBeGreaterThan(0);
  expect(s.indexOf("node scripts/dual-backend-matrix.mjs --b8-pg-only")).toBeLessThan(s.indexOf("node scripts/dual-backend-matrix.mjs --strict"));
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
  const ready=g.lastIndexOf("pg_isready"),build=g.indexOf("pnpm build >"),b8=g.indexOf("dual-backend-matrix.mjs --b8-pg-only");
  expect(ready).toBeGreaterThan(-1);expect(build).toBeGreaterThan(ready);expect(b8).toBeGreaterThan(build);
  expect(g).toMatch(/pnpm build > tmp\/pg-gate-build\.log 2>&1 \|\| \{[^}]*exit 1; \}/);
 });
 it("release documentation requires actual B8 passed/skipped counts",()=>{
  const s=readFileSync(resolve(root,"docs/release.md"),"utf8");expect(s).toContain("b8_pg");expect(s).toContain("0 skipped");
 });
 it("discovers all real PG spec files without including its own gate regression",async()=>{const {pgSpecs}=await loadGate();const specs=pgSpecs();expect(specs).toHaveLength(32);expect(specs).toContain("packages/ops/tools/tests/b8-pg-credential-audit.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-webui.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-sqlite-archive.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-db-snapshot.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-db-init.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-claim-scope.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-upgrade.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-techtree.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-node-export.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-node-import.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-task.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-config.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-rel.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-produce.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-produce-writes.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-job.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-verifier-leases.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-verifier-packs.spec.ts");expect(specs.every((s:string)=>!s.endsWith("/b8-pg-gate.spec.ts"))).toBe(true);expect(specs).toContain("packages/ops/tools/tests/b8-pg-skill.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-predict.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-claim-evaluate.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-source-search.spec.ts");expect(specs).toContain("packages/ops/tools/tests/b8-pg-w4-golden.spec.ts");});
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
});
