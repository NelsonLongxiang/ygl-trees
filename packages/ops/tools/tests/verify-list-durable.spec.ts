import {describe,it,expect,vi} from 'vitest';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import * as nativeFs from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import Sqlite from 'better-sqlite3';
import {handleVerifyApi} from '../src/verify-web';
import {prepareListIndex,updateListIndex,watchListIndex,listIndexPath} from '../src/verify-list-index';
import {writeJson} from '../src/verify-cmds';
import {appendRegistry} from '../src/archive';
import {createDashboardServer} from '../src/webui';
import {once} from 'node:events';
import * as fsp from 'node:fs/promises';
import {promisify} from 'node:util';
vi.mock('node:fs/promises',{spy:true});
vi.mock('node:fs',{spy:true});
// Test-only constructor interception: the production watcher, queue and SQL are unchanged.
const watcherDbProbe=vi.hoisted(()=>({open:undefined as undefined|((path:unknown,create:()=>any,options?:{readonly?:boolean})=>any)}));
vi.mock('better-sqlite3',async(importOriginal)=>{
 const original=await importOriginal<any>();
 return {...original,default:new Proxy(original.default,{construct(target,args,newTarget){
  const create=()=>Reflect.construct(target,args,newTarget);
  return watcherDbProbe.open?watcherDbProbe.open(args[0],create,args[1]):create();
 }})};
});
type WatchTrace = { elapsed_ms: number; phase: string; event: string; [key: string]: unknown };
function watcherTrace(phase:()=>string,now:()=>number=()=>performance.now()) {
 const started=now(),trace:WatchTrace[]=[],ioTrace:WatchTrace[]=[],chainTrace:WatchTrace[]=[];let dropped=0,ioDropped=0,chainDropped=0;
 return {
  mark(event:string,facts:Record<string,unknown>={}) {
   if(trace.length===256){trace.shift();dropped++;}
   const row={elapsed_ms:Math.round(now()-started),phase:phase(),event,...facts};
   trace.push(row);
   if(/^(chain-|db-|transaction-|revision-)/.test(event)){
    if(chainTrace.length===256){chainTrace.shift();chainDropped++;}chainTrace.push(row);
   }else if(!event.startsWith('settled-')&&event!=='projection'){
    if(ioTrace.length===256){ioTrace.shift();ioDropped++;}
    ioTrace.push(row);
   }
  },
  snapshot:()=>({trace:trace.slice(),dropped,io_trace:ioTrace.slice(),io_dropped:ioDropped,chain_trace:chainTrace.slice(),chain_dropped:chainDropped}),
 };
}
// Observes real chain work without replacing watchListIndex() or its promise chain.
// event_seq links each native notification to the deferred read/commit work it enqueues.
function watcherChainProbe(indexPath:string,mark:(event:string,facts?:Record<string,unknown>)=>void){
 let eventSeq=0,linkSeq=0,settleSeq=0,dbSeq=0,untracked=0,abandoned=0,correlationLost=false;
 const links=new Map<number,{event_seq:number;event_kind:string;filename:string|null;stage:string}>();
 // Attribution is a claim and is only made from evidence. A link ends reliably two ways:
 // commit-close, or one of the explicit abandonment signals below. Anything else is UNKNOWN,
 // never a confident guess: abandoned links are removed and counted, never left in the FIFO.
 const abandon=(id:number,row:{event_seq:number;filename:string|null;stage:string},reason:string)=>{
  links.delete(id);abandoned++;
  mark('chain-link-abandoned',{link_id:id,event_seq:row.event_seq,filename:row.filename,last_stage:row.stage,reason});};
 // After the product chain has fully drained nothing can still be in flight, so any link not
 // in a transaction ended without commit-close (stat/read rejection, closed watcher, ...).
 const drain=()=>{for(const [id,row] of [...links])if(row.stage!=='transaction')abandon(id,row,'chain-drained');};
 const dbRows=new Map<number,{path:string;link_id?:number;stage:string}>();
 let activeSettle:number|undefined;
 const immediate=globalThis.setImmediate;
 return {
  filename(kind:string,name:string|null,notify:()=>void){
   const event_seq=++eventSeq;mark('chain-notification',{event_seq,kind,filename:name,pending_links:links.size});
   // Identical filter to the existing production enqueue; this only labels observation.
   if(name&&(!name.endsWith('.json')||!/^[A-Za-z0-9_-]{1,128}$/.test(name.slice(0,-5)))){notify();return;}
   const id=++linkSeq;
   if(links.size===256||correlationLost){correlationLost=true;untracked++;mark('chain-correlation-overflow',{link_id:id,event_seq,untracked});notify();return;}
   // The product throws on a null filename before any DB open: no DB work will ever belong to it.
   if(name===null){abandon(id,{event_seq,filename:null,stage:'queued'},'null-filename');notify();return;}
   links.set(id,{event_seq,event_kind:kind,filename:name,stage:'queued'});
   mark('chain-enqueued',{link_id:id,event_seq,pending_links:links.size});
   notify();
  },
  open(path:unknown,create:()=>any,options?:{readonly?:boolean}){
   if(String(path)!==indexPath||options?.readonly||correlationLost)return create();
   const oldest=(stage:string)=>[...links].find(([,row])=>row.stage===stage);
   if(!oldest('queued')&&!oldest('read'))return create(); // API/snapshot connections are not watcher chain links.
   const db_id=++dbSeq,ctx:{link_id?:number;role:string}={role:'pending'};
   dbRows.set(db_id,{path:String(path),link_id:undefined,stage:'open'});
   const ids=()=>({db_id,link_id:ctx.link_id,role:ctx.role});
   // A revision open is followed by prepare(SELECT stamp...); a commit open by transaction().
   // The serial product chain makes a finished-revision link older than every queued link, so
   // a revision open proves any such link ended without commit; a commit open consumes it.
   const resolve=(role:'revision'|'commit')=>{
    if(ctx.role!=='pending')return;
    if(role==='revision'){
     for(const [id,row] of [...links])if(row.stage==='read')abandon(id,row,'superseded-by-later-revision-open');
     const entry=oldest('queued');
     if(entry){ctx.role='revision';ctx.link_id=entry[0];entry[1].stage='start';
      mark('chain-link-start',{link_id:entry[0],event_seq:entry[1].event_seq,filename:entry[1].filename,pending_links:links.size});}
     else ctx.role='unattributed';
    }else{
     const entry=oldest('read');
     if(entry){ctx.role='commit';ctx.link_id=entry[0];}else ctx.role='unattributed';
    }
    dbRows.get(db_id)!.link_id=ctx.link_id;mark('db-attributed',ids());
   };
   // One candidate => attribute now. Both a finished-revision link and a queued link => the open
   // may be either, so stay 'pending' (reported as such) until the first call decides it.
   if(!oldest('read'))resolve('revision');else if(!oldest('queued'))resolve('commit');
   mark('db-open-start',ids());
   let db:any;
   try{db=create();mark('db-open-end',ids());}
   catch(e:any){mark('db-open-error',{...ids(),error_code:e.code??null});dbRows.delete(db_id);
    if(ctx.link_id!==undefined){const row=links.get(ctx.link_id);if(row)abandon(ctx.link_id,row,'db-open-error');}throw e;}
   const prepare=db.prepare,transaction=db.transaction,close=db.close;
   for(const method of ['pragma','exec']){const original=db[method];db[method]=function(...args:any[]){
    mark('db-setup-start',{...ids(),method});
    try{const value=Reflect.apply(original,this,args);mark('db-setup-end',{...ids(),method});return value;}
    catch(e:any){mark('db-setup-error',{...ids(),method,error_code:e.code??null});throw e;}
   };}
   db.prepare=function(sql:string,...args:any[]){
    if(sql.startsWith('SELECT stamp FROM files'))resolve('revision');
    mark('db-prepare-start',ids());
    const statement=Reflect.apply(prepare,this,[sql,...args]);mark('db-prepare-end',ids());
    if(sql.startsWith('SELECT stamp FROM files')){const get=statement.get;statement.get=function(...values:any[]){
     mark('revision-read-start',ids());
     const value=Reflect.apply(get,this,values);mark('revision-read-end',{...ids(),stamp:value?.stamp??null});return value;
    };}
    return statement;
   };
   db.transaction=function(fn:Function){
    resolve('commit');
    const wrapped=Reflect.apply(transaction,this,[function(this:unknown,...args:any[]){
     mark('transaction-body-start',ids());
     try{return Reflect.apply(fn,this,args);}finally{mark('transaction-body-end',ids());}
    }]);
    const invoke=(target:Function,receiver:unknown,args:any[])=>{
     const link=ctx.link_id===undefined?undefined:links.get(ctx.link_id);if(link)link.stage='transaction';
     dbRows.get(db_id)!.stage='transaction';mark('transaction-start',ids());
     try{const value=Reflect.apply(target,receiver,args);mark('transaction-commit',ids());return value;}
     catch(e:any){mark('transaction-error',{...ids(),error_code:e.code??null});throw e;}
    };
    // Native transaction variants are non-configurable properties: use a forwarding
    // function, not a Proxy get trap that violates their descriptor invariants.
    const forward=(target:Function)=>function(this:unknown,...args:any[]){return invoke(target,this,args);};
    const observed=forward(wrapped);
    for(const mode of ['deferred','immediate','exclusive'])Object.defineProperty(observed,mode,{value:forward(wrapped[mode])});
    Object.defineProperty(observed,'default',{value:observed});
    return observed;
   };
   db.close=function(){
    mark('db-close-start',ids());
    try{return Reflect.apply(close,this,[]);}finally{
     if(ctx.role==='pending'){ctx.role='unattributed';mark('db-attributed',ids());} // neither call decided it: UNKNOWN
     mark('db-close-end',ids());dbRows.delete(db_id);
     const link=ctx.link_id===undefined?undefined:links.get(ctx.link_id);
     if(link&&ctx.role==='revision')link.stage='read';
     else if(link&&ctx.role==='commit'){mark('chain-link-end',{link_id:ctx.link_id,event_seq:link.event_seq,pending_links:links.size-1});links.delete(ctx.link_id!);}
    }
   };
   return db;
  },
  async settled(run:()=>Promise<void>){
   const settle_id=++settleSeq;let turns=0;activeSettle=settle_id;
   const probe=vi.spyOn(globalThis,'setImmediate').mockImplementation(((callback:Function,...args:any[])=>{
    if(activeSettle!==settle_id)return (immediate as any)(callback,...args);
    const turn=++turns;mark('settled-turn-scheduled',{settle_id,turn,pending_links:links.size});
    return (immediate as any)((...values:any[])=>{mark('settled-turn-fired',{settle_id,turn,pending_links:links.size});callback(...values);},...args);
   })as any);
   mark('settled-start',{settle_id,queued_links:linkSeq,pending_links:links.size});
   try{await run();drain();mark('settled-end',{settle_id,turns,queued_links:linkSeq,pending_links:links.size});}
   catch(e:any){drain();mark('settled-error',{settle_id,turns,error_name:e.name});throw e;}
   finally{activeSettle=undefined;probe.mockRestore();}
  },
  snapshot:()=>({queued_links:linkSeq,notifications:eventSeq,active_settle:activeSettle??null,correlation_lost:correlationLost,untracked,
   association:'test-observed filename FIFO; not production promise identity',
   abandoned,
   pending_links:[...links].map(([link_id,row])=>({link_id,...row})),open_databases:[...dbRows].map(([db_id,row])=>({db_id,...row}))}),
 };
}
function watcherSnapshot(home: string, phase: string, history: ReturnType<ReturnType<typeof watcherTrace>["snapshot"]>) {
 const root=join(home,'verify'),file=join(root,'reports/external.json');
 let source: Record<string,unknown>={exists:false};
 try {const s=nativeFs.statSync(file);let overall:unknown='invalid json';try{overall=JSON.parse(nativeFs.readFileSync(file,'utf8')).overall;}catch{}source={exists:true,bytes:s.size,mtime_ms:s.mtimeMs,ctime_ms:s.ctimeMs,overall};}
 catch(e:any){if(e.code!=='ENOENT')source={error_name:e.name,error_code:e.code??null};}
 let index:Record<string,unknown>={};let db:any;
 try{db=new Sqlite(listIndexPath(root),{readonly:true});index={revision:db.prepare("SELECT stamp FROM files WHERE kind='reports' AND id='external'").get()??null,projection:db.prepare("SELECT run_id,overall FROM reports WHERE run_id='external'").get()??null,excluded:db.prepare("SELECT reason,stamp FROM excluded WHERE kind='reports' AND id='external'").get()??null,metadata:db.prepare("SELECT key,value FROM metadata WHERE key IN ('format','ready') ORDER BY key").all()};}
 catch(e:any){index={error_name:e.name,error_code:e.code??null};}finally{db?.close();}
 return {phase,...history,source,index,dirty_marker:nativeFs.existsSync(join(root,'.list-index-dirty'))};
}

describe('#125 durable index requirements',()=>{
 it('idle requests never reparse every report after five seconds',async()=>{mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-red-'));try{for(const d of ['reports','archives'])mkdirSync(join(home,'verify',d),{recursive:true});for(let i=0;i<100;i++)writeFileSync(join(home,'verify/reports','r'+i+'.json'),JSON.stringify({run_id:'r'+i,spec_id:'s'+(i%2)}));await prepareListIndex(home);const env={home}as any;const call=()=>handleVerifyApi(env,'GET',new URL('http://local/api/verify/reports?spec=s0'));await call();vi.mocked(fsp.stat).mockClear();let parsed=0;const parse=JSON.parse,spy=vi.spyOn(JSON,'parse').mockImplementation(((s:string)=>{if(s.includes('spec_id')&&!s.includes('archived'))parsed++;return parse(s);})as any),clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+10000);try{await call();expect(parsed).toBe(0);expect(vi.mocked(fsp.stat).mock.calls.filter(c=>String(c[0]).endsWith('.json'))).toHaveLength(0);}finally{spy.mockRestore();clock.mockRestore();}}finally{rmSync(home,{recursive:true,force:true});}});
 it('fresh environments and changed specs read durable summaries without raw report IO',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-restart-'));
  try{
   for(const d of ['reports','archives'])mkdirSync(join(home,'verify',d),{recursive:true});
   for(let n=0;n<100;n++)writeFileSync(join(home,'verify/reports','r'+n+'.json'),JSON.stringify({run_id:'r'+n,spec_id:'s'+n%2,vu:[{large:'raw-marker'}]}));
   await prepareListIndex(home);await prepareListIndex(home);
   vi.mocked(fsp.readFile).mockClear();vi.mocked(fsp.stat).mockClear();
   const row=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s1&limit=10'));
   expect((row.body as any).total).toBe(50);expect((row.body as any).items).toHaveLength(10);
   expect(vi.mocked(fsp.readFile).mock.calls.filter(c=>String(c[0]).includes('reports'))).toHaveLength(0);
   expect(vi.mocked(fsp.stat).mock.calls.filter(c=>String(c[0]).includes('reports'))).toHaveLength(0);
   writeJson(join(home,'verify/reports/new.json'),{run_id:'new',spec_id:'s0',finished:'2099'});
   appendRegistry(join(home,'verify'),'new',{id:'s0',version:1},{archive_id:'a',filename:'a.zip',created:'2099',path:'a.zip',archive_sha256:'x',zip_sha256:'y',with:[]}as any);
   vi.mocked(fsp.readFile).mockClear();
   const changed=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s0&limit=10'));
   expect((changed.body as any).total).toBe(51);expect((changed.body as any).items[0]).toMatchObject({run_id:'new',archived:1});
   expect(vi.mocked(fsp.readFile).mock.calls.filter(c=>String(c[0]).includes('reports'))).toHaveLength(0);
  }finally{rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('filename watcher maintains external edits and deletions and closes without handles',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-watch-'));let watcher:ReturnType<typeof watchListIndex>|undefined;
  let phase='prepare';const history=watcherTrace(()=>phase),{mark}=history;
  const chainProbe=watcherChainProbe(listIndexPath(join(home,'verify')),mark);
  const file=join(home,'verify/reports/external.json');
  const actual=await vi.importActual<typeof import('node:fs')>('node:fs');
  const readOriginal=promisify(actual.readFile),statOriginal=promisify(actual.stat);
  const reads=vi.mocked(fsp.readFile).mockImplementation((async(...args:any[])=>{
   const observed=String(args[0])===file;if(observed)mark('read-start');
   try{const bytes=await (readOriginal as any)(...args);if(observed){let overall:unknown='invalid json';try{overall=JSON.parse(String(bytes)).overall;}catch{}mark('read-end',{bytes:Buffer.byteLength(bytes),overall});}return bytes;}
   catch(e:any){if(observed)mark('read-error',{error_name:e.name,error_code:e.code??null});throw e;}
  })as any);
  const stats=vi.mocked(fsp.stat).mockImplementation((async(...args:any[])=>{try{const s=await (statOriginal as any)(...args);if(String(args[0])===file)mark('stat',{bytes:s.size,mtime_ms:s.mtimeMs,ctime_ms:s.ctimeMs});return s;}catch(e:any){if(String(args[0])===file)mark('stat-error',{error_code:e.code??null});throw e;}})as any);
  const settled=()=>chainProbe.settled(()=>watcher!.settled());
  try{
   await prepareListIndex(home);
   let ready=false;const {watch}=await vi.importActual<typeof import('node:fs')>('node:fs');
   const probe=vi.mocked(nativeFs.watch).mockImplementation(((dir:any,callback:any)=>watch(dir,(event:any,name:any)=>{mark('filename-event',{kind:String(dir).endsWith('reports')?'reports':'archives',notification:event,filename:name?.toString()??null});if(name?.toString()==='watch-ready')ready=true;chainProbe.filename(String(dir).endsWith('reports')?'reports':'archives',name?.toString()??null,()=>callback(event,name));}))as any);
   watcherDbProbe.open=(path,create,options)=>chainProbe.open(path,create,options);
   try{watcher=watchListIndex(home);}finally{probe.mockRestore();}
   phase='ready';const sentinel=join(home,'verify/reports/watch-ready');
   await vi.waitFor(()=>{writeFileSync(sentinel,'ready');expect(ready).toBe(true);},{timeout:3000,interval:20});
   rmSync(sentinel);await settled();
   phase='create';mark('source-write',{overall:'FAIL'});writeFileSync(file,JSON.stringify({run_id:'external',spec_id:'watched',overall:'FAIL'}));
   await vi.waitFor(async()=>{await settled();const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));mark('projection',{total:r.body.total,overall:r.body.items[0]?.overall??null});expect(r.body.total).toBe(1);},{timeout:3000,interval:20});
   phase='rewrite';mark('source-write',{overall:'PASS'});writeFileSync(file,JSON.stringify({run_id:'external',spec_id:'watched',overall:'PASS'}));
   await vi.waitFor(async()=>{await settled();const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));mark('projection',{total:r.body.total,overall:r.body.items[0]?.overall??null});expect(r.body.items[0].overall).toBe('PASS');},{timeout:3000,interval:20});
   phase='delete';mark('source-delete');rmSync(file);
   await vi.waitFor(async()=>{await settled();const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));mark('projection',{total:r.body.total});expect(r.body.total).toBe(0);},{timeout:3000,interval:20});
   const observed=history.snapshot().chain_trace;
   for(const event of ['chain-link-start','db-open-start','db-open-end','transaction-start','transaction-body-start','transaction-body-end','transaction-commit','chain-link-end'])expect(observed.some(row=>row.event===event),event).toBe(true);
   expect(chainProbe.snapshot()).toMatchObject({pending_links:[],open_databases:[],correlation_lost:false});
  }catch(error){
   const snapshot={...watcherSnapshot(home,phase,history.snapshot()),chain:chainProbe.snapshot()};
   const root=join(process.cwd(),'tmp/windows-test-diagnostics-202-203-209');mkdirSync(root,{recursive:true});
   const retained=join(mkdtempSync(join(root,'watcher-failure-')),'state.json');writeFileSync(retained,JSON.stringify(snapshot,null,2)+'\n');
   throw new Error('watcher lifecycle failed at '+phase+'; diagnostics='+retained+'; state='+JSON.stringify(snapshot),{cause:error});
  }finally{try{await watcher?.close();}finally{watcherDbProbe.open=undefined;reads.mockRestore();stats.mockRestore();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}}
 });
 it('failure snapshot retains causal I/O through polling without repairing source or index',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-watch-diagnostic-'));
  try{
   await prepareListIndex(home);const file=join(home,'verify/reports/external.json');
   writeJson(file,{run_id:'external',spec_id:'watched',overall:'FAIL'});
   writeFileSync(file,JSON.stringify({run_id:'external',spec_id:'watched',overall:'PASS'}));
   let phase='create',tick=0;const history=watcherTrace(()=>phase,()=>tick++);
   history.mark('source-write',{overall:'FAIL'});
   history.mark('filename-event',{kind:'reports',notification:'rename',filename:'external.json'});
   history.mark('read-start');history.mark('stat',{bytes:58,mtime_ms:1,ctime_ms:1});history.mark('read-end',{bytes:58,overall:'FAIL'});
   phase='rewrite';history.mark('source-write',{overall:'PASS'});
   history.mark('filename-event',{kind:'reports',notification:'change',filename:'external.json'});
   history.mark('read-start');history.mark('stat',{bytes:58,mtime_ms:2,ctime_ms:2});history.mark('read-end',{bytes:58,overall:'PASS'});
   history.mark('read-error',{error_name:'Error',error_code:'ENOENT'});history.mark('stat-error',{error_code:'ENOENT'});
   const causal=history.snapshot().trace;
   for(let n=0;n<1000;n++)for(const event of ['settled-start','settled-end','projection'])history.mark(event,{poll:n});
   const snapshot=watcherSnapshot(home,phase,history.snapshot())as any;
   expect(snapshot.trace).toHaveLength(256);expect(snapshot.dropped).toBe(causal.length+3000-256);
   expect(snapshot.trace.every((row:WatchTrace)=>['settled-start','settled-end','projection'].includes(row.event))).toBe(true);
   expect(snapshot.io_trace).toEqual(causal);expect(snapshot.io_dropped).toBe(0);
   expect(JSON.parse(JSON.stringify(snapshot)).io_trace).toEqual(causal);
   for(let n=0;n<300;n++)history.mark('stat',{sample:n});
   const saturated=history.snapshot();
   expect(saturated.io_trace).toHaveLength(256);expect(saturated.io_dropped).toBe(causal.length+300-256);
   expect(saturated.io_trace[0]).toMatchObject({phase:'rewrite',event:'stat',sample:44});
   expect(saturated.io_trace.at(-1)).toMatchObject({sample:299});
   expect(snapshot.io_trace).toEqual(causal);
   expect(snapshot.source).toMatchObject({exists:true,overall:'PASS'});
   expect(snapshot.index.projection).toEqual({run_id:'external',overall:'FAIL'});
   expect(snapshot.index.revision.stamp).toMatch(/^hook:/);
   expect(watcherSnapshot(home,phase,history.snapshot()).index).toEqual(snapshot.index);
   // Distinguish a slow synchronous commit from repeated event/chain growth using
   // a deterministic test double. This is diagnostic coverage, not a product fix.
   let time=0;const timing=watcherTrace(()=>phase,()=>time),probe=watcherChainProbe('index',timing.mark);
   const fake=()=>({pragma(){time+=3;},exec(){time+=2;},prepare(){return {get(){return {stamp:'r1'};}};},
    transaction(fn:Function){const tx=()=>{const value=fn();time+=50;return value;};return Object.assign(tx,{deferred:tx,immediate:tx,exclusive:tx});},close(){time++;}});
   probe.filename('reports','external.json',()=>{});
   const before=probe.open('index',fake);before.pragma('x');before.exec('x');before.prepare('SELECT stamp FROM files').get();before.close();
   const commit=probe.open('index',fake);commit.transaction(()=>{time+=7;})();commit.close();
   const first=timing.snapshot().chain_trace;
   expect(first.find(r=>r.event==='transaction-body-end')!.elapsed_ms-first.find(r=>r.event==='transaction-body-start')!.elapsed_ms).toBe(7);
   expect(first.find(r=>r.event==='transaction-commit')!.elapsed_ms-first.find(r=>r.event==='transaction-body-end')!.elapsed_ms).toBe(50);
   expect(probe.snapshot()).toMatchObject({queued_links:1,pending_links:[],open_databases:[]});
   probe.filename('reports','external.json',()=>{});probe.filename('reports','external.json',()=>{});
   expect(probe.snapshot()).toMatchObject({queued_links:3,notifications:3});
   expect(probe.snapshot().pending_links.map(r=>r.event_seq)).toEqual([2,3]);
   const beforePolling=timing.snapshot().chain_trace;
   for(let n=0;n<1000;n++)timing.mark('settled-turn-fired',{turn:n});
   expect(timing.snapshot().chain_trace).toEqual(beforePolling);
   expect(timing.snapshot().io_trace).toEqual([]);expect(timing.snapshot().chain_dropped).toBe(0);
   expect(timing.snapshot().chain_trace.filter(r=>r.event==='chain-enqueued')).toHaveLength(3);
   for(let n=0;n<300;n++)timing.mark('chain-notification',{sample:n});
   expect(timing.snapshot().chain_trace).toHaveLength(256);expect(timing.snapshot().chain_dropped).toBeGreaterThan(0);
   for(let n=0;n<300;n++)probe.filename('reports','external.json',()=>{});
   expect(probe.snapshot().pending_links).toHaveLength(256);expect(probe.snapshot().correlation_lost).toBe(true);
   expect(probe.snapshot().untracked).toBeGreaterThan(0);
   // Reviewer F1: a link whose product callback ended WITHOUT commit-close must not stay in the
   // FIFO and absorb a later link's DB work; unprovable attribution must read UNKNOWN.
   const cx=()=>{const h=watcherTrace(()=>phase,()=>0),pr=watcherChainProbe('index',h.mark);
    const dbl=()=>({pragma(){},exec(){},prepare(){return {get(){return {stamp:'r1'};}};},
     transaction(fn:Function){const tx=()=>fn();return Object.assign(tx,{deferred:tx,immediate:tx,exclusive:tx});},close(){}});
    const revision=()=>{const d=pr.open('index',dbl);d.pragma('x');d.prepare('SELECT stamp FROM files').get();d.close();};
    const commit=()=>{const d=pr.open('index',dbl);d.transaction(()=>{})();d.close();};
    const ev=(name:string)=>(h.snapshot().chain_trace as any[]).filter(r=>r.event===name);
    return {pr,dbl,revision,commit,ev,open:()=>pr.open('index',dbl)};};
   {const {pr,revision,commit,ev}=cx(); // null filename: product throws before any DB open
    pr.filename('reports',null,()=>{});pr.filename('reports','second.json',()=>{});revision();commit();
    expect(pr.snapshot()).toMatchObject({abandoned:1,pending_links:[],correlation_lost:false});
    expect(ev('chain-link-abandoned').map(r=>[r.link_id,r.reason])).toEqual([[1,'null-filename']]);
    expect(ev('chain-link-start').map(r=>[r.link_id,r.filename])).toEqual([[2,'second.json']]);
    expect(ev('transaction-commit').map(r=>r.link_id)).toEqual([2]);}
   {const {pr,revision,commit,ev}=cx(); // revision-close, then stat/read rejects: no commit open for link 1
    pr.filename('reports','first.json',()=>{});revision();pr.filename('reports','second.json',()=>{});
    revision();commit();
    expect(pr.snapshot()).toMatchObject({abandoned:1,pending_links:[],correlation_lost:false});
    expect(ev('chain-link-abandoned').map(r=>[r.link_id,r.reason])).toEqual([[1,'superseded-by-later-revision-open']]);
    expect(ev('chain-link-start').map(r=>[r.link_id,r.filename])).toEqual([[1,'first.json'],[2,'second.json']]);
    expect(ev('transaction-commit').map(r=>r.link_id)).toEqual([2]);}
   {const {pr,revision,commit,ev}=cx(); // ambiguous open that really is link 1's commit stays attributed to link 1
    pr.filename('reports','first.json',()=>{});revision();pr.filename('reports','second.json',()=>{});
    commit();revision();commit();
    expect(pr.snapshot()).toMatchObject({abandoned:0,pending_links:[],correlation_lost:false});
    expect(ev('transaction-commit').map(r=>r.link_id)).toEqual([1,2]);}
   {const {pr,open,ev}=cx(); // ambiguous open that never decides stays UNKNOWN and touches no link
    pr.filename('reports','first.json',()=>{});const d=open();d.pragma('x');d.prepare('SELECT stamp FROM files').get();d.close();pr.filename('reports','second.json',()=>{});
    const u=open();u.close();
    expect(ev('db-attributed').filter(r=>r.role==='unattributed')).toHaveLength(1);
    expect(pr.snapshot()).toMatchObject({abandoned:0,correlation_lost:false});
    expect(pr.snapshot().pending_links.map(r=>[r.link_id,r.stage])).toEqual([[1,'read'],[2,'queued']]);}

  }finally{rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('legacy preparation is explicit; missing index never silently scans in a list request',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-missing-'));
  try{await expect(handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'))).rejects.toThrow('not prepared');}finally{rmSync(home,{recursive:true,force:true});}
 });
 it('a new process can filter an already prepared index with source file IO disabled',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-process-'));
  try{
   await prepareListIndex(home);writeJson(join(home,'verify/reports/restart.json'),{run_id:'restart',spec_id:'s_restart',finished:'2099'});
   const code="const fsp=require('node:fs/promises');for(const key of ['readFile','stat','readdir']){const old=fsp[key];fsp[key]=function(p,...args){if(String(p).includes('reports')||String(p).includes('archives'))throw new Error('source report IO forbidden');return old.call(this,p,...args);};}const {reportPage}=require('./dist/packages/ops/tools/src/verify-list.js');reportPage({home:process.env.VERIFY_INDEX_TEST_HOME},new URLSearchParams({spec:'s_restart'})).then(r=>{if(r.total!==1||r.items[0].run_id!=='restart')throw new Error('wrong index projection');console.log(JSON.stringify({total:r.total,source_io:0}));}).catch(e=>{console.error(e.message);process.exitCode=1;});";
   const r=spawnSync(process.execPath,['-e',code],{cwd:process.cwd(),env:{...process.env,VERIFY_INDEX_TEST_HOME:home},encoding:'utf8',timeout:20000});expect(r.status,r.stdout+r.stderr).toBe(0);expect(JSON.parse(r.stdout)).toEqual({total:1,source_io:0});
  }finally{rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('derived index update failure preserves the committed source and refuses stale cache reads until reconciliation',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-failure-'));let lock:any;
  try{
   await prepareListIndex(home);lock=new Sqlite(listIndexPath(join(home,'verify')));lock.exec('DROP TABLE reports');lock.close();lock=null;
   const file=join(home,'verify/reports/retained.json');
   // A corrupt derived schema is detected by its impossible insert, not by changing source success semantics.
   lock=new Sqlite(listIndexPath(join(home,'verify')));lock.exec('CREATE TABLE reports(run_id TEXT PRIMARY KEY)');lock.close();lock=null;
   const warning=vi.spyOn(process.stderr,'write').mockImplementation(()=>true);
   try{expect(()=>writeJson(file,{run_id:'retained',spec_id:'s'})).not.toThrow();expect(warning).toHaveBeenCalled();}finally{warning.mockRestore();}
   expect(JSON.parse(require('node:fs').readFileSync(file,'utf8')).run_id).toBe('retained');
   await expect(handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'))).rejects.toThrow('reconciliation');
   lock=new Sqlite(listIndexPath(join(home,'verify')));lock.exec('DROP TABLE reports');lock.close();lock=null;
   await prepareListIndex(home);const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'));expect(r.body.total).toBe(1);
  }finally{lock?.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('preparation failure does not expose an apparently ready server list',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-corrupt-'));
  try{mkdirSync(join(home,'verify'),{recursive:true});writeFileSync(listIndexPath(join(home,'verify')),'not sqlite');await expect(prepareListIndex(home)).rejects.toThrow();await expect(handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'))).rejects.toThrow();}finally{rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('startup reconciliation cannot overwrite a newer official write while reading an old report',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-race-'));
  try{
   await prepareListIndex(home);const file=join(home,'verify/reports/racing.json');writeFileSync(file,JSON.stringify({run_id:'racing',spec_id:'s',overall:'FAIL'}));
   const original=fsp.readFile;let release!:(v:void)=>void,read!:(v:void)=>void;
   const paused=new Promise<void>(r=>read=r),resume=new Promise<void>(r=>release=r);
   vi.mocked(fsp.readFile).mockImplementationOnce((async(...args:any[])=>{const bytes=await (original as any)(...args);read();await resume;return bytes;})as any);
   const preparation=prepareListIndex(home);await paused;
   writeJson(file,{run_id:'racing',spec_id:'s',overall:'PASS'});release();await preparation;
   const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'));expect(r.body.items[0].overall).toBe('PASS');
  }finally{vi.mocked(fsp.readFile).mockRestore();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('one create event plus a partial read never settles an absent report when no second event arrives',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-partial-'));let watcher:ReturnType<typeof watchListIndex>|undefined;
  const callbacks:((event:string,file:string)=>void)[]=[];
  try{
   await prepareListIndex(home);
   const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((_dir:any,callback:any)=>{callbacks.push(callback);return {unref(){},on(){return this;},close(){}};})as any);
   watcher=watchListIndex(home);watchSpy.mockRestore();
   const file=join(home,'verify/reports/partial.json');writeFileSync(file,JSON.stringify({run_id:'partial',spec_id:'s',overall:'PASS'}));
   vi.mocked(fsp.readFile).mockResolvedValueOnce('' as any);
   callbacks[0]('rename','partial.json');await watcher.settled();
   const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'));expect(r.body.items[0]).toMatchObject({run_id:'partial',overall:'PASS'});
  }finally{vi.mocked(fsp.readFile).mockRestore();await watcher?.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('changing invalid JSON is visible and cannot erase the last valid projection or become a settled file revision',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-unsettled-'));let watcher:ReturnType<typeof watchListIndex>|undefined;
  const callbacks:((event:string,file:string)=>void)[]=[];
  try{
   await prepareListIndex(home);const file=join(home,'verify/reports/partial.json');writeJson(file,{run_id:'partial',spec_id:'s',overall:'PASS'});
   const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((_dir:any,callback:any)=>{callbacks.push(callback);return {unref(){},on(){return this;},close(){}};})as any);
   watcher=watchListIndex(home);watchSpy.mockRestore();writeFileSync(file,'{"run_id":');callbacks[0]('change','partial.json');
   let reading=0;
   vi.mocked(fsp.readFile).mockImplementation((async(...args:any[])=>{const bytes=nativeFs.readFileSync(args[0],args[1]);if(String(args[0])===file)writeFileSync(file,'{'+String(++reading));return bytes;})as any);
   await expect(watcher.settled()).rejects.toThrow(/unsettled|incomplete/);
   vi.mocked(fsp.readFile).mockRestore();
   const db=new Sqlite(listIndexPath(join(home,'verify')),{readonly:true});try{expect(JSON.parse((db.prepare('SELECT row_json FROM reports WHERE run_id=?').get('partial')as any).row_json).overall).toBe('PASS');expect((db.prepare('SELECT stamp FROM files WHERE kind=? AND id=?').get('reports','partial')as any).stamp).toMatch(/^hook:/);}finally{db.close();}
   await expect(handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'))).rejects.toThrow(/unsettled|incomplete/);
   writeFileSync(file,JSON.stringify({run_id:'partial',spec_id:'s',overall:'FAIL'}));callbacks[0]('change','partial.json');await watcher.settled();
   const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'));expect(r.body.items[0].overall).toBe('FAIL');
  }finally{vi.mocked(fsp.readFile).mockRestore();await watcher?.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('a valid JSON read from a file replaced during the read is retried, never committed with the new stamp',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-replaced-'));let watcher:ReturnType<typeof watchListIndex>|undefined;
  const callbacks:((event:string,file:string)=>void)[]=[];
  try{
   await prepareListIndex(home);const file=join(home,'verify/reports/replaced.json');writeJson(file,{run_id:'replaced',spec_id:'s',overall:'PASS'});
   const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((_dir:any,callback:any)=>{callbacks.push(callback);return {unref(){},on(){return this;},close(){}};})as any);
   watcher=watchListIndex(home);watchSpy.mockRestore();
   const read=fsp.readFile;vi.mocked(fsp.readFile).mockImplementationOnce((async(...args:any[])=>{const old=await (read as any)(...args);writeFileSync(file,JSON.stringify({run_id:'replaced',spec_id:'s',overall:'FAIL',reason:'newer data has different length'}));return old;})as any);
   callbacks[0]('change','replaced.json');await watcher.settled();
   const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'));expect(r.body.items[0].overall).toBe('FAIL');
  }finally{vi.mocked(fsp.readFile).mockRestore();await watcher?.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('a partially written archive sidecar is retried without dropping committed archive rows',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-side-partial-'));let watcher:ReturnType<typeof watchListIndex>|undefined;
  const callbacks:((event:string,file:string)=>void)[]=[];
  try{
   await prepareListIndex(home);const file=join(home,'verify/archives/r.json');writeFileSync(file,JSON.stringify({archives:[{archive_id:'a',filename:'a.zip',created:'2099'}]}));
   const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((_dir:any,callback:any)=>{callbacks.push(callback);return {unref(){},on(){return this;},close(){}};})as any);
   watcher=watchListIndex(home);watchSpy.mockRestore();vi.mocked(fsp.readFile).mockResolvedValueOnce('{"archives":' as any);
   callbacks[1]('rename','r.json');await watcher.settled();
   const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/archives'));expect(r.body.total).toBe(1);expect(r.body.items[0].archive_id).toBe('a');
  }finally{vi.mocked(fsp.readFile).mockRestore();await watcher?.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('startup preparation records stable malformed JSON as excluded, not a valid report',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-start-partial-'));
  try{
   mkdirSync(join(home,'verify/reports'),{recursive:true});writeFileSync(join(home,'verify/reports/r.json'),'{not json');
   await expect(prepareListIndex(home)).resolves.toBeUndefined();
   const db=new Sqlite(listIndexPath(join(home,'verify')),{readonly:true});try{expect((db.prepare('SELECT reason FROM excluded WHERE kind=? AND id=?').get('reports','r')as any).reason).toBe('invalid json');expect(db.prepare('SELECT * FROM reports WHERE run_id=?').get('r')).toBeUndefined();}finally{db.close();}
  }finally{rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('prepare excludes stable invalid reports and sidecars without stopping the server or good lists',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-bad-prepare-'));let server:ReturnType<typeof createDashboardServer>|undefined;
  try{
   for(const kind of ['reports','archives'])mkdirSync(join(home,'verify',kind),{recursive:true});
   writeFileSync(join(home,'verify/reports/good.json'),JSON.stringify({run_id:'good',spec_id:'s'}));
   writeFileSync(join(home,'verify/reports/bad.json'),'{not json');
   writeFileSync(join(home,'verify/reports/mismatch.json'),JSON.stringify({run_id:'other',spec_id:'s'}));
   writeFileSync(join(home,'verify/archives/bad.json'),'{not json');
   writeFileSync(join(home,'verify/archives/mismatch.json'),JSON.stringify({archives:'not an array'}));
   await expect(prepareListIndex(home)).resolves.toBeUndefined();
   const db=new Sqlite(listIndexPath(join(home,'verify')),{readonly:true});try{expect(db.prepare('SELECT COUNT(*) n FROM excluded').get()).toEqual({n:4});}finally{db.close();}
   server=createDashboardServer({home,db:{get:()=>({n:0})},ctx:{json:true,color:false,quiet:true}}as any);await (server as any).verifyListReady;
   server.listen(0,'127.0.0.1');await once(server,'listening');const base='http://127.0.0.1:'+(server.address()as any).port;
   const r=await fetch(base+'/api/verify/reports?spec=s');expect(r.status).toBe(200);expect((await r.json()as any).items.map((x:any)=>x.run_id)).toEqual(['good']);
   expect((await fetch(base+'/api/node?tree=test')).status).toBe(400);
  }finally{if(server)await new Promise<void>(r=>{server!.close(()=>r());server!.closeAllConnections();});rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
 it('watcher excludes stable invalid and mismatched records, then replaces exclusions on valid rewrites',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-bad-watch-'));let watcher:ReturnType<typeof watchListIndex>|undefined;
  const callbacks:((event:string,file:string)=>void)[]=[];
  try{
   await prepareListIndex(home);
   const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((_dir:any,callback:any)=>{callbacks.push(callback);return {unref(){},on(){return this;},close(){}};})as any);
   watcher=watchListIndex(home);watchSpy.mockRestore();
   for(const [kind,body]of [['reports','{not json'],['reports',JSON.stringify({run_id:'other'})],['archives','{not json'],['archives',JSON.stringify({archives:'bad'})],['archives',JSON.stringify({run_id:'other',archives:[]})]]){
    const file=join(home,'verify',kind,'bad.json');writeFileSync(file,body);callbacks[kind==='reports'?0:1]('change','bad.json');
    await expect(watcher.settled()).resolves.toBeUndefined();
    const db=new Sqlite(listIndexPath(join(home,'verify')),{readonly:true});try{expect((db.prepare('SELECT reason FROM excluded WHERE kind=? AND id=?').get(kind,'bad')as any).reason).toMatch(/json|record/);}finally{db.close();}
    const page:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/'+kind));expect(page.status).toBe(200);expect(page.body.total).toBe(0);
   }
   writeFileSync(join(home,'verify/reports/bad.json'),JSON.stringify({run_id:'bad',spec_id:'s'}));callbacks[0]('change','bad.json');
   writeFileSync(join(home,'verify/archives/bad.json'),JSON.stringify({archives:[{archive_id:'a'}]}));callbacks[1]('change','bad.json');await watcher.settled();
   const r:any=await handleVerifyApi({home}as any,'GET',new URL('http://local/api/verify/reports?spec=s'));expect(r.body.total).toBe(1);expect(r.body.items[0].archived).toBe(1);
   const db=new Sqlite(listIndexPath(join(home,'verify')),{readonly:true});try{expect(db.prepare('SELECT COUNT(*) n FROM excluded').get()).toEqual({n:0});}finally{db.close();}
  }finally{await watcher?.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
});

// #202: every filename notification for one record used to append its own chain link,
// so N notifications cost N re-reads and a single settled() never drained while writes
// kept arriving. On the production watcher (real fs events) 40 same-size rewrites at
// 10 ms took 34 s to settle; 80 at 5 ms took 76 s.
// The regression asserts the shape of the work, not wall-clock time: coalescing must
// make the number of re-reads independent of how many notifications arrived.
describe('#202 settled() work is bounded by records, not by notifications',()=>{
 it('a burst of notifications for one record does not re-read it once per notification',async()=>{
  mkdirSync('tmp',{recursive:true});const home=mkdtempSync(join(process.cwd(),'tmp/durable-burst-'));
  const callbacks:((event:string,file:string)=>void)[]=[];
  const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((_dir:any,callback:any)=>{callbacks.push(callback);return {unref(){},on(){return this;},close(){}};})as any);
  const watcher=watchListIndex(home);
  watchSpy.mockRestore();
  try{
   await prepareListIndex(home);
   const file=join(home,'verify/reports/external.json');
   writeFileSync(file,JSON.stringify({run_id:'external',spec_id:'watched',overall:'FAIL',pad:'x'.repeat(30)}));
   callbacks[0]('rename','external.json');
   await watcher.settled();
   // 40 notifications for the same record, all queued before the drain starts: the shape
   // a busy full-suite run produces, and the shape that timed out in #202.
   const writes:number[]=[];
   for(let n=0;n<40;n++){writeFileSync(file,JSON.stringify({run_id:'external',spec_id:'watched',overall:n%2?'PASS':'FAIL',pad:'x'.repeat(30)}));callbacks[0]('change','external.json');writes.push(n);}
   const reads=vi.mocked(fsp.readFile);reads.mockClear();
   await watcher.settled();
   const rereads=reads.mock.calls.filter((c)=>String(c[0]).includes('reports')).length;
   expect(rereads,'one re-read per notification means the burst is not coalesced').toBeLessThan(40);
   // Coalescing must not drop the newest bytes: the final projection is the last write.
   const db=new Sqlite(listIndexPath(join(home,'verify')),{readonly:true});
   try{const row:any=db.prepare("SELECT overall FROM reports WHERE run_id='external'").get();
    expect(row.overall).toBe('PASS');}finally{db.close();}
  }finally{await watcher.close();rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });

 it('sibling watcher open/close does not lose external FAIL-to-PASS rewrites or deletions (#202 darwin FSEvents reschedule)',async()=>{
  mkdirSync('tmp',{recursive:true});
  // Part 1 (darwin deterministic): verify that when libuv reschedules the event-loop FSEventStream
  // on sibling watcher open or close and drops a buffered rewrite/delete, surviving watchers reconcile
  // the changed/missing record without periodic polling or request-time scans.
  if(process.platform==='darwin'){
   const homeA=mkdtempSync(join(process.cwd(),'tmp/durable-sibling-a-'));
   const homeB=mkdtempSync(join(process.cwd(),'tmp/durable-sibling-b-'));
   let wA:ReturnType<typeof watchListIndex>|undefined,wB:ReturnType<typeof watchListIndex>|undefined;
   const cbsA:((event:string,file:string)=>void)[]=[];
   const watchSpy=vi.mocked(nativeFs.watch).mockImplementation(((dir:any,callback:any)=>{
    if(String(dir).startsWith(homeA))cbsA.push(callback);
    return {unref(){},on(){return this;},close(){}};
   })as any);
   try{
    await Promise.all([prepareListIndex(homeA),prepareListIndex(homeB)]);
    wA=watchListIndex(homeA);
    const fileA=join(homeA,'verify/reports/external.json');
    writeFileSync(fileA,JSON.stringify({run_id:'external',spec_id:'watched',overall:'FAIL'}));
    cbsA[0]('rename','external.json');
    await wA.settled();
    let r:any=await handleVerifyApi({home:homeA}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));
    expect(r.body.items[0].overall).toBe('FAIL');
    // Rewrite without delivering an fs.watch event to wA: alone, wA does NOT poll or scan on request.
    writeFileSync(fileA,JSON.stringify({run_id:'external',spec_id:'watched',overall:'PASS'}));
    await wA.settled();
    r=await handleVerifyApi({home:homeA}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));
    expect(r.body.items[0].overall).toBe('FAIL');
    // Opening a sibling watcher triggers Darwin stream-reset reconciliation on wA.
    wB=watchListIndex(homeB);
    await wA.settled();
    r=await handleVerifyApi({home:homeA}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));
    expect(r.body.items[0].overall).toBe('PASS');
    // Delete without delivering an fs.watch event to wA; closing sibling wB reconciles the deletion.
    rmSync(fileA);
    await wB.close();wB=undefined;
    await wA.settled();
    r=await handleVerifyApi({home:homeA}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));
    expect(r.body.total).toBe(0);
   }finally{
    watchSpy.mockRestore();
    if(wB)await wB.close();
    if(wA)await wA.close();
    rmSync(homeA,{recursive:true,force:true,maxRetries:10,retryDelay:50});
    rmSync(homeB,{recursive:true,force:true,maxRetries:10,retryDelay:50});
   }
  }
  // Part 2 (all platforms, real fs.watch): concurrent sibling close right after FAIL->PASS rewrite.
  for(let round=0;round<5;round++){
   const homeA=mkdtempSync(join(process.cwd(),'tmp/durable-real-a-'));
   const homeB=mkdtempSync(join(process.cwd(),'tmp/durable-real-b-'));
   let wA:ReturnType<typeof watchListIndex>|undefined,wB:ReturnType<typeof watchListIndex>|undefined;
   try{
    await Promise.all([prepareListIndex(homeA),prepareListIndex(homeB)]);
    const fileA=join(homeA,'verify/reports/external.json');
    const {watch}=await vi.importActual<typeof import('node:fs')>('node:fs');
    let readyA=false;
    const readyProbe=vi.mocked(nativeFs.watch).mockImplementation(((dir:any,callback:any)=>watch(dir,(event:any,name:any)=>{if(String(dir).startsWith(homeA)&&name?.toString()==='watch-ready')readyA=true;callback(event,name);}))as any);
    try{wA=watchListIndex(homeA);wB=watchListIndex(homeB);}finally{readyProbe.mockRestore();}
    const sentinel=join(homeA,'verify/reports/watch-ready');
    await vi.waitFor(()=>{writeFileSync(sentinel,'ready');expect(readyA).toBe(true);},{timeout:3000,interval:20});
    rmSync(sentinel);await wA.settled();
    writeFileSync(fileA,JSON.stringify({run_id:'external',spec_id:'watched',overall:'FAIL'}));
    await vi.waitFor(async()=>{await wA!.settled();const r:any=await handleVerifyApi({home:homeA}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));expect(r.body.total).toBe(1);},{timeout:3000,interval:20});
    writeFileSync(fileA,JSON.stringify({run_id:'external',spec_id:'watched',overall:'PASS'}));
    await wB.close();wB=undefined;
    await vi.waitFor(async()=>{await wA!.settled();const r:any=await handleVerifyApi({home:homeA}as any,'GET',new URL('http://local/api/verify/reports?spec=watched'));expect(r.body.items[0].overall).toBe('PASS');},{timeout:3000,interval:20});
   }finally{
    if(wB)await wB.close();
    if(wA)await wA.close();
    rmSync(homeA,{recursive:true,force:true,maxRetries:10,retryDelay:50});
    rmSync(homeB,{recursive:true,force:true,maxRetries:10,retryDelay:50});
   }
  }
 });
});
