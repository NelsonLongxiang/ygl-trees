/** Rebuildable verifier list index. JSON reports/sidecars remain authoritative. */
// @ts-ignore — existing runtime dependency has no in-repo type declarations.
import Sqlite from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, watch, type FSWatcher } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { ReportRow, ArchiveRow } from "./verify-web";
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const unsettled = new Map<string, Set<Map<string, unknown>>>();
// #202: on macOS, libuv shares one FSEventStream per event loop and restarts it with
// kFSEventStreamEventIdSinceNow whenever any fs.watch handle opens or closes, discarding
// buffered events for sibling watchers in the same loop. Reconcile surviving watchers on
// sibling open/close without adding any periodic polling or request-time scan.
const darwinWatchers = new Set<() => void>();
const text = (v: unknown, n = 1024) => String(v ?? "").slice(0, n);
export const listIndexPath = (root: string) => join(root, ".list-index.sqlite");
const SCHEMA_OBJECTS = [
  "files", "reports", "report_spec", "report_order",
  "archives", "archive_order", "metadata", "excluded",
];
const SCHEMA_STMTS =
  "CREATE TABLE IF NOT EXISTS files(kind TEXT NOT NULL,id TEXT NOT NULL,stamp TEXT NOT NULL,PRIMARY KEY(kind,id));" +
  "CREATE TABLE IF NOT EXISTS reports(run_id TEXT PRIMARY KEY,spec_id TEXT NOT NULL,finished TEXT NOT NULL,overall TEXT NOT NULL,row_json TEXT NOT NULL);" +
  "CREATE INDEX IF NOT EXISTS report_spec ON reports(spec_id,finished DESC,run_id DESC);" +
  "CREATE INDEX IF NOT EXISTS report_order ON reports(finished DESC,run_id DESC);" +
  "CREATE TABLE IF NOT EXISTS archives(run_id TEXT NOT NULL,entry_key TEXT NOT NULL,created TEXT NOT NULL,row_json TEXT NOT NULL,PRIMARY KEY(run_id,entry_key));" +
  "CREATE INDEX IF NOT EXISTS archive_order ON archives(created DESC,entry_key DESC);" +
  "CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS excluded(kind TEXT NOT NULL,id TEXT NOT NULL,stamp TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(kind,id));";
const READY_META_STMTS =
  "INSERT OR REPLACE INTO metadata VALUES('format','2');" +
  "INSERT OR REPLACE INTO metadata VALUES('ready','1');";

function schemaObjectCount(db: any): number {
  const present = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all() as Array<{ name: string }>).map((r) => r.name),
  );
  return SCHEMA_OBJECTS.filter((name) => present.has(name)).length;
}

function hasCompleteSchema(db: any): boolean {
  return schemaObjectCount(db) === SCHEMA_OBJECTS.length;
}

function open(root: string, opts: { ensureSchema?: boolean } = {}) {
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  const db = new Sqlite(listIndexPath(root));
  try {
    db.pragma("busy_timeout = 5000");
    // #298: set synchronous=NORMAL before WAL switch so the initial WAL mode transition
    // does not pay an extra FULL fsync, and skip the WAL pragma write when already in WAL.
    db.pragma("synchronous = NORMAL");
    if (String(db.pragma("journal_mode", { simple: true })).toLowerCase() !== "wal") {
      db.pragma("journal_mode = WAL");
    }
    if (opts.ensureSchema !== false && !hasCompleteSchema(db)) {
      db.exec(`BEGIN IMMEDIATE;${SCHEMA_STMTS}COMMIT;`);
    }
    return db;
  } catch (e) { db.close(); throw e; }
}
export function reportSummary(r: any): ReportRow | null {
  if (typeof r?.run_id !== "string" || !ID.test(r.run_id)) return null;
  return { run_id:r.run_id,spec_id:text(r.spec_id,128),spec_version:Number(r.verifier?.spec_version??r.spec_version??0),overall:text(r.overall,64),reason:text(r.reason),
    summary:{pass:Number(r.summary?.pass??0),fail:Number(r.summary?.fail??0),needs_material:Number(r.summary?.needs_material??0),error:Number(r.summary?.error??0)},
    started:text(r.started,64),finished:text(r.finished,64),mode:text(r.verifier?.mode,64),binary_sha256:text(r.verifier?.binary_sha256,128),archived:0,semantic_scope:typeof r.semantic_scope==="string"?text(r.semantic_scope,64):null,
    signature:typeof r.signature==="string"?text(r.signature,64):"",signing_scheme:typeof r.signing_scheme==="string"?text(r.signing_scheme,64):"" }; // #275: 封包签名身份进索引（additive，reconcile 促活）
}
function replace(db: any, kind: string, id: string, value: any, stamp: string, exclusion = "") {
  db.prepare("DELETE FROM excluded WHERE kind=? AND id=?").run(kind,id);
  if(exclusion)db.prepare("INSERT INTO excluded VALUES(?,?,?,?)").run(kind,id,stamp,exclusion);
  if (kind === "reports") {
    db.prepare("DELETE FROM reports WHERE run_id=?").run(id);
    const r = reportSummary(value);
    if (r && r.run_id === id) db.prepare("INSERT INTO reports VALUES(?,?,?,?,?)").run(id,r.spec_id,r.finished,r.overall,JSON.stringify(r));
  } else {
    db.prepare("DELETE FROM archives WHERE run_id=?").run(id);
    const insert = db.prepare("INSERT OR REPLACE INTO archives VALUES(?,?,?,?)");
    for (const a of Array.isArray(value?.archives)?value.archives:[]) {
      const row:ArchiveRow={run_id:id,archive_id:text(a?.archive_id,128),filename:text(a?.filename,512),archive_sha256:text(a?.archive_sha256,128),zip_sha256:text(a?.zip_sha256,128),created:text(a?.created,64),with:Array.isArray(a?.with)?a.with.slice(0,32).map((v:unknown)=>text(v,128)):[]};
      const key=id+":"+row.archive_id+":"+row.filename;
      insert.run(id,key,row.created,JSON.stringify(row));
    }
  }
  db.prepare("INSERT OR REPLACE INTO files VALUES(?,?,?)").run(kind,id,stamp);
}
/** #222/#259: drop pruned runs from the index in one transaction (same "missing" rows a reconcile would write). */
export function dropFromListIndex(root: string, runIds: string[]): void {
  if (!runIds.length || !existsSync(listIndexPath(root))) return;
  let db: any;
  try {
    db=open(root);
    db.transaction(()=>{for(const id of runIds)if(ID.test(id)){replace(db,"reports",id,null,"missing");replace(db,"archives",id,null,"missing");}})();
  } catch {
    writeFileSync(join(root,".list-index-dirty"),process.pid+":"+Date.now()+":"+Math.random());
    process.stderr.write("verifier list index update failed after prune; files are gone; restart webui to reconcile\n");
  } finally { db?.close(); }
}
export function updateListIndex(file: string, value: unknown): void {
  const kind=basename(dirname(file)),id=basename(file,".json");
  if (!["reports","archives"].includes(kind)||!ID.test(id)) return;
  const root=dirname(dirname(file));
  if (!existsSync(listIndexPath(root))) return;
  let db: any;
  try {
    db=open(root);
    db.transaction(()=>replace(db,kind,id,value,"hook:"+process.pid+":"+Date.now()+":"+Math.random()))();
  } catch {
    // Source JSON is already committed. Refuse cache reads until explicit preparation repairs it.
    writeFileSync(join(root,".list-index-dirty"),process.pid+":"+Date.now()+":"+Math.random());
    process.stderr.write("verifier list index update failed; source report retained; restart webui to reconcile\n");
  } finally { db?.close(); }
}
async function fileStamp(path:string) { try {const s=await stat(path);return s.mtimeMs+":"+s.ctimeMs+":"+s.size;}catch(e:any){if(e.code==="ENOENT")return "missing";throw e;} }
async function readRecord(root:string,kind:string,name:string) {
  const path=join(root,kind,name),id=name.slice(0,-5);
  let invalid: { stamp: string; bytes: string; reason: string; observations: number } | undefined;
  for(let attempt=0;attempt<6;attempt++){
    const before=await fileStamp(path);
    if(before==="missing"){
      invalid=undefined;
      // Atomic replacement can expose a short absence; require a second observation.
      await pause(10);
      if(attempt===5&&await fileStamp(path)==="missing")return {kind,id,stamp:"missing",value:null};
    } else {
      try {
        const bytes=await readFile(path,"utf8");
        let value:any,reason="invalid json";
        try{value=JSON.parse(bytes);reason="invalid record";}catch(e){if(!(e instanceof SyntaxError))throw e;}
        const valid=kind==="reports"?reportSummary(value)?.run_id===id:Array.isArray(value?.archives)&&(value.run_id===undefined||value.run_id===id);
        const after=await fileStamp(path);
        if(before===after){
          if(valid)return {kind,id,stamp:before,value,excluded:""};
          invalid=invalid?.stamp===before&&invalid.bytes===bytes?{...invalid,observations:invalid.observations+1}:{stamp:before,bytes,reason,observations:1};
        }else invalid=undefined;
      } catch(e:any) {invalid=undefined;if(e.code!=="ENOENT"&&!(e instanceof SyntaxError))throw e;}
    }
    if(attempt<5)await pause(10*2**attempt);
  }
  if(invalid?.observations===6)return {kind,id,stamp:invalid.stamp,value:null,excluded:invalid.reason};
  throw new Error("verifier list record unsettled or incomplete: "+kind+"/"+name);
}
/** Legacy import/recovery runs before server readiness, never on a list request. */
export async function prepareListIndex(home:string):Promise<void> {
  const root=join(home,"verify"),dirtyFile=join(root,".list-index-dirty");
  // #437: read the dirty marker BEFORE listing directories. A dirty marker is always written
  // after its source JSON lands on disk, so reading dirty first guarantees any marker we later
  // clear corresponds to files already visible to readdir; otherwise a concurrent write + dirty
  // marker landing between readdir and reading dirty would be cleared without indexing the file.
  const dirty=existsSync(dirtyFile)?readFileSync(dirtyFile,"utf8"):null;
  for(const kind of ["reports","archives"]){const d=join(root,kind);if(!existsSync(d))mkdirSync(d,{recursive:true});}
  const [reportNames,archiveNames]=await Promise.all(["reports","archives"].map(async kind=>
    (await readdir(join(root,kind))).filter(f=>f.endsWith(".json")&&ID.test(f.slice(0,-5)))
  ));
  const namesByKind:Record<string,string[]>={reports:reportNames,archives:archiveNames};
  const db=open(root,{ensureSchema:false});
  try {
    const existingObjects=schemaObjectCount(db);
    const schemaComplete=existingObjects===SCHEMA_OBJECTS.length;
    // #298: empty fresh workspace fast-path (only when zero schema objects exist so partially
    // dropped databases still reconcile stale rows) — batch schema DDL and ready metadata into
    // ONE transaction instead of 12+ separate autocommit WAL flushes.
    if(existingObjects===0&&reportNames.length===0&&archiveNames.length===0&&!dirty){
      db.exec(`BEGIN IMMEDIATE;${SCHEMA_STMTS}${READY_META_STMTS}COMMIT;`);
      return;
    }
    if(!schemaComplete)db.exec(`BEGIN IMMEDIATE;${SCHEMA_STMTS}COMMIT;`);
    const metaRows=new Map<string,string>((db.prepare("SELECT key,value FROM metadata WHERE key IN ('format','ready')").all() as any[]).map(r=>[r.key,r.value]));
    const format=metaRows.get("format");
    const ready=metaRows.get("ready");
    const refreshAll=format!=="2";
    for(const kind of ["reports","archives"]){
      const names=namesByKind[kind];
      const prior=new Map<string,string>(db.prepare("SELECT id,stamp FROM files WHERE kind=?").all(kind).map((r:any)=>[r.id,r.stamp]));
      const present=new Set(names.map(n=>n.slice(0,-5)));
      const missingIds=[...prior.keys()].filter(id=>!present.has(id));
      if(missingIds.length){
        db.transaction(()=>{for(const id of missingIds){
          const current=(db.prepare("SELECT stamp FROM files WHERE kind=? AND id=?").get(kind,id) as any)?.stamp;
          if(current===prior.get(id))replace(db,kind,id,null,"missing");
        }})();
      }
      for(let i=0;i<names.length;i+=32){
        const rows=await Promise.all(names.slice(i,i+32).map(async n=>{
          const s=await fileStamp(join(root,kind,n));if(!dirty&&!refreshAll&&prior.get(n.slice(0,-5))===s)return null;
          return readRecord(root,kind,n);
        }));
        if(rows.some(Boolean)){
          db.transaction(()=>{for(const row of rows)if(row){
            const current=(db.prepare("SELECT stamp FROM files WHERE kind=? AND id=?").get(kind,row.id) as any)?.stamp;
            if(current===prior.get(row.id))replace(db,row.kind,row.id,row.value,row.stamp,row.excluded);
          }})();
        }
      }
    }
    // Publish the new format only after unchanged source files have also been re-derived.
    if(format!=="2"||ready!=="1"){
      db.exec(`BEGIN IMMEDIATE;${READY_META_STMTS}COMMIT;`);
    }
    if(dirty&&existsSync(dirtyFile)&&readFileSync(dirtyFile,"utf8")===dirty)unlinkSync(dirtyFile);
  }finally{db.close();}
}
export function readListIndex<T>(home:string,read:(db:any)=>T):T {
  const root=join(home,"verify");
  for(const faults of unsettled.get(resolve(root))||[])if(faults.size)throw new Error("verifier list record unsettled or incomplete");
  if(existsSync(join(root,".list-index-dirty")))throw new Error("verifier list index needs reconciliation");
  if(!existsSync(listIndexPath(root)))throw new Error("verifier list index not prepared");
  const db=new Sqlite(listIndexPath(root),{readonly:true});
  try {db.pragma("busy_timeout = 5000");if(!(db.prepare("SELECT value FROM metadata WHERE key='ready'").get() as any)?.value)throw new Error("verifier list index not ready");
    const fmt=(db.prepare("SELECT value FROM metadata WHERE key='format'").get() as any)?.value;
    if(fmt!=='2')throw new Error("verifier list index format mismatch — needs reconciliation");
    return db.transaction(()=>read(db)).deferred();}finally{db.close();}
}
/** External edits are reconciled by filename events, without a periodic full-directory stat loop. */
export function watchListIndex(home:string) {
  const root=join(home,"verify"),watchers:FSWatcher[]=[];
  let chain=Promise.resolve(),closed=false,fault:unknown;
  const queued=new Set<string>();
  const faults=new Map<string,unknown>(),key=resolve(root);
  let owners=unsettled.get(key);if(!owners){owners=new Set();unsettled.set(key,owners);}owners.add(faults);
  const enqueue=(kind:string,name:string|null)=>{
    if(closed)return;
    if(name&&(!name.endsWith(".json")||!ID.test(name.slice(0,-5))))return;
    const record=kind+"/"+name;
    // A link that is queued but has not started yet will read the newest bytes when it
    // runs, so further notifications for the same record need no link of their own.
    // Coalescing here keeps the queue bounded by records in flight instead of by how
    // many notifications arrived (#202: one re-read per notification, 34 s for 40).
    // A link already running is not covered: writes landing after its read still need
    // a new link, so the record leaves queued as soon as its link starts.
    if(name&&queued.has(record))return;
    if(name)queued.add(record);
    const pending=new Error("verifier list record unsettled or incomplete");
    faults.set(record,pending);
    chain=chain.then(async()=>{
      if(name)queued.delete(record);
      if(closed)return;
      if(!name)throw new Error("verifier list watcher lost filename; restart to reconcile index");
      if(!name.endsWith(".json")||!ID.test(name.slice(0,-5)))return;
      const before=open(root);let revision;try{revision=(before.prepare("SELECT stamp FROM files WHERE kind=? AND id=?").get(kind,name.slice(0,-5)) as any)?.stamp;}finally{before.close();}
      const row=await readRecord(root,kind,name);if(closed)return;
      const db=open(root);try{db.transaction(()=>{
        const current=(db.prepare("SELECT stamp FROM files WHERE kind=? AND id=?").get(kind,row.id) as any)?.stamp;
        if(current===revision)replace(db,kind,row.id,row.value,row.stamp,row.excluded);
      })();}finally{db.close();}
      if(faults.get(record)===pending)faults.delete(record);
    }).catch(e=>{if(faults.get(record)===pending)faults.set(record,e);});
  };
  let resyncQueued=false;
  const resyncOnce=()=>{
    if(closed||resyncQueued)return;
    resyncQueued=true;
    chain=chain.then(async()=>{
      resyncQueued=false;
      if(closed)return;
      const db=open(root);let indexed:Map<string,string>;
      try{indexed=new Map<string,string>((db.prepare("SELECT kind,id,stamp FROM files").all() as any[]).map((r)=>[r.kind+"/"+r.id,r.stamp]));}finally{db.close();}
      for(const kind of ["reports","archives"]){
        const names=(await readdir(join(root,kind))).filter(f=>f.endsWith(".json")&&ID.test(f.slice(0,-5)));
        if(closed)return;
        const seen=new Set<string>();
        for(const f of names){
          const id=f.slice(0,-5);seen.add(id);
          const stamp=await fileStamp(join(root,kind,f));if(closed)return;
          if(indexed.get(kind+"/"+id)!==stamp)enqueue(kind,f);
        }
        for(const [k,stamp] of indexed){
          if(k.startsWith(kind+"/")&&stamp!=="missing"&&!seen.has(k.slice(kind.length+1)))enqueue(kind,k.slice(kind.length+1)+".json");
        }
      }
    }).catch(e=>{if(!closed)fault=e;});
  };
  const notifyDarwinReset=()=>{if(process.platform!=="darwin")return;for(const fn of darwinWatchers)if(fn!==resyncOnce)fn();};
  for(const kind of ["reports","archives"]){mkdirSync(join(root,kind),{recursive:true});const w=watch(join(root,kind),(_event,file)=>enqueue(kind,file?.toString()??null));w.unref();w.on("error",e=>{fault=e;});watchers.push(w);}
  if(process.platform==="darwin"){notifyDarwinReset();darwinWatchers.add(resyncOnce);}
  return { async settled(){
    await new Promise<void>(r=>setImmediate(r));
    let pending;do{pending=chain;await pending;await new Promise<void>(r=>setImmediate(r));}while(pending!==chain);
    if(fault)throw fault;
    if(faults.size)throw faults.values().next().value;
  }, async close(){closed=true;darwinWatchers.delete(resyncOnce);for(const w of watchers)w.close();notifyDarwinReset();await chain;owners!.delete(faults);if(!owners!.size)unsettled.delete(key);} };
}
