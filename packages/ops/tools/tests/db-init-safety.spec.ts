/** #115: init validation must run before opening or creating any workspace file. */
import {describe,it,expect,beforeAll,afterAll} from "vitest";
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,rmSync,existsSync,readdirSync,writeFileSync,readFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {subprocessDiagnostic} from "../../../../tests/support/subprocess-diagnostics";
const ROOT=resolve(__dirname,"../../../.."),BIN=join(ROOT,"dist/bundle/bin.cjs");
let dir="",serial=0;
const pg="postgres://init-user:init-secret@127.0.0.1:1/not-a-database?password=query-secret";
// Each call cold-starts the whole CLI bundle and opens SQLite. Idle the child takes ~0.7-1.5 s, but the
// distribution has a long tail (observed 3-12 s on an otherwise idle host); under the full 2-worker suite
// the tail crossed the former 20 s budget and spawnSync killed the child. 60 s matches the other
// bundle-spawning specs (b7-cli-pg-boot, db-init) and only decides how long a real failure waits.
const CLI_TIMEOUT_MS=60_000;
function run(args:string[],home:string,pgUrl=""){
 const env:NodeJS.ProcessEnv={...process.env,YGL_HOME:home,YGL_SESSION:"init-safety",YGL_DB_URL:pgUrl,YGL_NO_UPDATE_CHECK:"1"};
 delete env.YGL_PG_URL;delete env.DSH_SESSION_ID;
 const t0=performance.now();
 const r=spawnSync(process.execPath,[BIN,...args],{cwd:ROOT,env,encoding:"utf8",timeout:CLI_TIMEOUT_MS});
 // A killed child has no stdout/stderr at all, so `text` alone would leave a bare "expected null to be +0".
 // Keep the signal/timeout facts and surface them first: the shape of the argv, never its values.
 const diagnostic=subprocessDiagnostic("db init safety",["<bin>",...args.map(a=>a.startsWith("-")?a:"<arg>")],{status:r.status,signal:r.signal,error:r.error,stdout:r.stdout,stderr:r.stderr},performance.now()-t0);
 return {rc:r.status??-1,signal:r.signal,error:r.error?{name:r.error.name,code:r.error.code??null}:null,diagnostic,out:r.stdout||"",err:r.stderr||"",text:diagnostic+"\n"+(r.stdout||"")+(r.stderr||"")};
}
const home=()=>join(dir,"home-"+(++serial));
/** A child killed by the timeout never ran the command to completion: report that, never an rc mismatch. */
function expectCompleted(r:ReturnType<typeof run>){expect(r.signal,r.text).toBeNull();expect(r.error,r.text).toBeNull();}
function refusal(r:ReturnType<typeof run>){expectCompleted(r);expect(r.rc,r.text).toBe(2);expect(JSON.parse(r.out)).toEqual({error:expect.any(String)});for(const s of ["init-secret","query-secret","init-user"])expect(r.text).not.toContain(s);}
describe("#115 db init fail-closed",()=>{
 beforeAll(()=>{mkdirSync(join(ROOT,"tmp"),{recursive:true});dir=mkdtempSync(join(ROOT,"tmp/init-safety-"));});
 afterAll(()=>rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
 it("unreachable PG init fails masked, creates no SQLite file, and still creates no binding",()=>{const h=home();const r=run(["db","init","--json"],h,pg);expectCompleted(r);expect(r.rc,r.text).toBe(1);expect(JSON.parse(r.out).error).toContain("PG operation failed");for(const s of ["init-secret","query-secret","init-user","not-a-database"])expect(r.text).not.toContain(s);expect(existsSync(join(h,"ygl-trees.db"))).toBe(false);expect(existsSync(join(h,"pg-binding.json"))).toBe(false);});
 it("PG init keeps an existing empty home empty on failure",()=>{const h=home();mkdirSync(h);run(["db","init","--json"],h,pg);expect(readdirSync(h)).toEqual([]);});
 for(const target of ["",pg])for(const flag of [["--backend","pg"],["--backend=sqlite"],["--bogus-flag"],["--backend","sqlite","--bogus-flag"]]){
  it((target?"PG":"SQLite")+" rejects unknown init option "+flag.join(" ")+" without files",()=>{const h=home();const r=run(["db","init",...flag,"--json"],h,target);refusal(r);expect(r.text).toContain("unknown");expect(existsSync(h)).toBe(false);});
 }
 it("extra positional init arguments refuse without echoing URL credentials",()=>{const h=home();const r=run(["db","init",pg,"--json"],h);refusal(r);expect(existsSync(h)).toBe(false);});
 it("bare --home and --db refuse before side effects",()=>{for(const flag of ["--home","--db"]){const h=home();refusal(run(["db","init",flag,"--json"],h));expect(existsSync(h)).toBe(false);}});
 it("SQLite init is still supported with explicit home and DB path",()=>{const h=home(),file=join(dir,"explicit.sqlite");const r=run(["db","init","--home",h,"--db",file,"--json"] ,home());expectCompleted(r);expect(r.rc,r.text).toBe(0);expect(JSON.parse(r.out).db).toBe(file);expect(existsSync(file)).toBe(true);});
 it("PG init never alters an existing workspace or explicit DB sentinel",()=>{const h=home(),file=join(dir,"sentinel.sqlite");mkdirSync(h);writeFileSync(join(h,"ygl-trees.db"),"original-home-bytes");writeFileSync(file,"explicit-db-bytes");refusal(run(["db","init","--db",file,"--json"],h,pg));expect(readFileSync(file,"utf8")).toBe("explicit-db-bytes");expect(readFileSync(join(h,"ygl-trees.db"),"utf8")).toBe("original-home-bytes");expect(readdirSync(h)).toEqual(["ygl-trees.db"]);});
 it("PG/SQLite conflict identifies the SQLite artifact but never its PG credentials",()=>{const h=home();mkdirSync(h);const file=join(h,"ygl-trees.db");writeFileSync(file,"sentinel");const r=run(["kb","add","--title","refuse","--body","x","--json"],h,pg);refusal(r);expect(r.text).toContain("SQLite file");expect(JSON.parse(r.out).error).toContain(file);expect(readFileSync(file,"utf8")).toBe("sentinel");});
 it("PG refusal advertises db init among the PG-direct faces",()=>{const r=run(["plugin","list","--json"],home(),pg);refusal(r);expect(r.text).toContain("PG-direct faces");expect(r.text).toContain("db import | db init |");});
 it("matrix probes both backends without attempting PostgreSQL initialization", () => {
   const source = readFileSync(join(ROOT, "scripts/dual-backend-matrix.mjs"), "utf8");
   expect(source).not.toContain('"init-pg-refused"');
   expect(source).toContain('["sqlite-stats", ["node", "dist/bundle/bin.cjs", "db", "stats", "--json"]');
   expect(source.split("\n").find(line => line.includes('["pg-stats"'))).toContain("YGL_DB_URL: pgUrl");
   expect(source).toContain('name !== "pg-stats" || !existsSync(pgHome)');
 });
 it("help remains DB-free even under a PG environment",()=>{const h=home();const r=run(["db","init","--help","--json"],h,pg);expectCompleted(r);expect(r.rc,r.text).toBe(0);expect(JSON.parse(r.out).help).toBeTypeOf("string");expect(existsSync(h)).toBe(false);});
 // Guards are checked with synthetic results, so the proof does not depend on reproducing a real host stall.
 it("a child killed by the timeout is reported as killed, never as an rc mismatch",()=>{
  // What spawnSync returned under the 2-worker suite once the former 20 s budget elapsed.
  const killed={rc:-1,signal:"SIGTERM",error:{name:"Error",code:"ETIMEDOUT"},out:"",err:"",text:subprocessDiagnostic("db init safety",["<bin>","db","init"],{status:null,signal:"SIGTERM",error:{name:"Error",code:"ETIMEDOUT"}},20003)};
  const message=(r:ReturnType<typeof run>)=>{try{expectCompleted(r);return ""}catch(e){return String((e as Error).message)}};
  expect(message(killed)).toContain("ETIMEDOUT");
  expect(message(killed)).toContain("SIGTERM");
  expect(message(killed)).toContain('"elapsed_ms":20003');
  // A spawn failure carries an error and no signal: only the error check can report it.
  const notSpawned={...killed,signal:null,error:{name:"Error",code:"ENOENT"},text:subprocessDiagnostic("db init safety",[],{status:null,error:{name:"Error",code:"ENOENT"}},4)};
  expect(message(notSpawned)).toContain("ENOENT");
  expect(message(notSpawned)).not.toContain("ETIMEDOUT");
  // An ordinary refusal and an ordinary success still pass the guard: only a kill is a kill.
  expectCompleted({rc:2,signal:null,error:null,out:"",err:"",text:""});
  expectCompleted({rc:0,signal:null,error:null,out:"",err:"",text:""});
  // A signal without ETIMEDOUT is reported as that signal, and is not mislabelled as a timeout.
  expect(message({...killed,signal:"SIGKILL",error:null,text:subprocessDiagnostic("db init safety",[],{status:null,signal:"SIGKILL"},5)})).toContain("SIGKILL");
 });
});
