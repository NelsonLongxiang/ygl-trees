/** Real PG acceptance. Supply an isolated admin URL: the suite creates/drops its own random database. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";
import { pgTargetHash, checkPgWorkspace } from "../../../core/database/src/pg-workspace";
import { upsertSql } from "../../../core/database/src/upsert";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", target = "", dbName = "";
let admin: any, client: any;
const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: target, YGL_SESSION: "b8-a", YGL_NO_UPDATE_CHECK: "1", ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
async function concurrent(args: string[], sid: string) {
  return new Promise<{rc: number | null; out: string; err: string}>((resolve, reject) => {
    const p = spawn(process.execPath, [BIN, ...args], { cwd: ROOT, env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: target, YGL_SESSION: sid, YGL_NO_UPDATE_CHECK: "1" } });
    let out = "", err = "";
    const timeout = setTimeout(() => p.kill(), 20000);
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d);
    p.on("error", reject); p.on("close", rc => { clearTimeout(timeout); resolve({rc, out, err}); });
  });
}

describe.skipIf(!adminUrl)("B8 batch 3 D knowledge CLI (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-kb-loop-")); home = join(dir, "home");
    dbName = "b8_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
    client = new Client({ connectionString: target }); await client.connect();
  }, 60000);
  afterAll(async () => {
    await client?.end();
    if (admin) { if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)'); await admin.end(); }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const json=(r:ReturnType<typeof cli>)=>{expect(r.rc,r.text).toBe(0);return JSON.parse(r.out);};let a="",b="";
  it("kb link validates both ends and is idempotent with one relation and one event",async()=>{
    a=json(cli(["kb","add","--title","note-a","--body","one","--json"])).id;b=json(cli(["kb","add","--title","note-b","--body","two","--json"])).id;
    const first=json(cli(["kb","link",a,b,"--rel","supports","--json"]));expect(first).toMatchObject({a:{id:a},b:{id:b},rel:"supports"});
    expect(json(cli(["kb","link",a,b,"--rel","supports","--json"]))).toEqual(first);
    expect((await client.query("SELECT * FROM kb_links WHERE from_id=$1 AND to_id=$2",[a,b])).rows).toHaveLength(1);
    expect((await client.query("SELECT id FROM events WHERE kind='kb.link'")).rows).toHaveLength(1);
    const bad=cli(["kb","link",a,"missing","--json"]);expect(bad.rc).toBe(1);expect(bad.text).toContain("both notes must exist");
  });
  it("Markdown import parses all files before one transaction, updates actual search and counts duplicates",async()=>{
    const folder=join(dir,"notes");mkdirSync(folder);writeFileSync(join(folder,"a.md"),"---\ntitle: imported-a\ntags: fixture\n---\nsearchable 中文 note");writeFileSync(join(folder,"b.md"),"# imported-b\nsecond note");
    expect(json(cli(["kb","import",folder,"--json"]))).toMatchObject({added:2,duplicates:0,files:2,target:folder});
    expect(json(cli(["kb","import",folder,"--json"]))).toMatchObject({added:0,duplicates:2});
    expect((await client.query("SELECT title FROM kb_notes WHERE ngram_tsv @@ to_tsquery('simple','searchable')")).rows).toEqual([{title:"imported-a"}]);
  });
  it("import runtime event failure rolls back the entire batch and generated search rows",async()=>{
    const folder=join(dir,"rollback");mkdirSync(folder);writeFileSync(join(folder,"a.md"),"# rollback-a\nfirst");writeFileSync(join(folder,"b.md"),"# rollback-b\nsecond");
    await client.query("CREATE FUNCTION b8_kb_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='kb.add' AND NEW.payload='rollback-b' THEN RAISE EXCEPTION 'fixture bulk'; END IF; RETURN NEW; END $$");await client.query("CREATE TRIGGER b8_kb_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_kb_abort()");
    try{const r=cli(["kb","import",folder,"--json"]);expect(r.rc).toBe(1);expect((await client.query("SELECT id FROM kb_notes WHERE title LIKE 'rollback-%'")).rows).toEqual([]);expect((await client.query("SELECT id FROM events WHERE kind='kb.add' AND payload LIKE 'rollback-%'")).rows).toEqual([]);}
    finally{await client.query("DROP TRIGGER b8_kb_abort ON events");await client.query("DROP FUNCTION b8_kb_abort()");}
  });
  it("large-file preflight and missing file reject before writes; force permits size but does not bypass dedup",()=>{
    const large=join(dir,"large.md");writeFileSync(large,"# large-note\n"+"x".repeat(1024*1024));
    const refusal=cli(["kb","import",large,"--json"]);expect(refusal.rc).toBe(1);expect(refusal.text).toContain("1MB");
    expect(json(cli(["kb","import",large,"--force","--json"]))).toMatchObject({added:1,duplicates:0});
    expect(json(cli(["kb","import",large,"--force","--json"]))).toMatchObject({added:0,duplicates:1});
    expect(cli(["kb","import",join(dir,"missing.md"),"--json"]).rc).toBe(1);
  });
  it("kb link event failure rolls back the association",async()=>{
    await client.query("CREATE FUNCTION b8_kblink_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='kb.link' THEN RAISE EXCEPTION 'fixture link'; END IF; RETURN NEW; END $$");await client.query("CREATE TRIGGER b8_kblink_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_kblink_abort()");
    try{expect(cli(["kb","link",b,a,"--rel","rollback","--json"]).rc).toBe(1);expect((await client.query("SELECT from_id FROM kb_links WHERE from_id=$1 AND to_id=$2 AND rel='rollback'",[b,a])).rows).toEqual([]);}
    finally{await client.query("DROP TRIGGER b8_kblink_abort ON events");await client.query("DROP FUNCTION b8_kblink_abort()");}
  });
  it("kb supersede/unsupersede, deprecate/undeprecate, rm and PG kb list/show retired parity + rollback",async()=>{
    const sqHome=join(dir,"sqlite-parity");
    const sq=(args:string[])=>{
      const r=spawnSync(process.execPath,[BIN,...args],{cwd:ROOT,encoding:"utf8",timeout:20000,env:{...cleanEnv(),YGL_HOME:sqHome,YGL_NO_UPDATE_CHECK:"1"}});
      return {rc:r.status,out:r.stdout||"",err:r.stderr||"",text:(r.stdout||"")+(r.stderr||"")};
    };
    const sqJson=(r:ReturnType<typeof sq>)=>{expect(r.rc,r.text).toBe(0);return JSON.parse(r.out);};
    sqJson(sq(["db","init","--json"]));

    const n1=json(cli(["kb","add","--title","retire-old","--body","old guidance","--scope","dept:eng","--json"])).id;
    const n2=json(cli(["kb","add","--title","retire-new","--body","new guidance","--scope","dept:eng","--json"])).id;
    const n3=json(cli(["kb","add","--title","retire-third","--body","third guidance","--scope","dept:eng","--json"])).id;
    const nOther=json(cli(["kb","add","--title","retire-other-scope","--body","other scope","--scope","dept:ops","--json"])).id;

    const s1=sqJson(sq(["kb","add","--title","retire-old","--body","old guidance","--scope","dept:eng","--json"])).id;
    const s2=sqJson(sq(["kb","add","--title","retire-new","--body","new guidance","--scope","dept:eng","--json"])).id;
    const s3=sqJson(sq(["kb","add","--title","retire-third","--body","third guidance","--scope","dept:eng","--json"])).id;
    const sOther=sqJson(sq(["kb","add","--title","retire-other-scope","--body","other scope","--scope","dept:ops","--json"])).id;

    const normErr=(raw:string,ids:[string,string,string,string])=>
      String(JSON.parse(raw).error||"")
        .replaceAll(ids[0],"<n1>").replaceAll(ids[1],"<n2>").replaceAll(ids[2],"<n3>").replaceAll(ids[3],"<nOther>");
    const pgRels=async()=>(await client.query("SELECT id,src_type,src_id,dst_type,dst_id,rel FROM relations ORDER BY id")).rows;

    // 1) Pre-supersede guards (rc=2): self & cross-scope match SQLite rc + JSON error and do not mutate relations
    const rels0=await pgRels();
    const pgSelf=cli(["kb","supersede",n1,n1,"--json"]), sqSelf=sq(["kb","supersede",s1,s1,"--json"]);
    expect(pgSelf.rc).toBe(2); expect(sqSelf.rc).toBe(2);
    expect(normErr(pgSelf.out,[n1,n2,n3,nOther])).toBe(normErr(sqSelf.out,[s1,s2,s3,sOther]));
    const pgScope=cli(["kb","supersede",n1,nOther,"--json"]), sqScope=sq(["kb","supersede",s1,sOther,"--json"]);
    expect(pgScope.rc).toBe(2); expect(sqScope.rc).toBe(2);
    expect(normErr(pgScope.out,[n1,n2,n3,nOther])).toBe(normErr(sqScope.out,[s1,s2,s3,sOther]));
    expect(await pgRels()).toEqual(rels0);

    // 2) Supersede + idempotent duplicate (duplicate:true on repeat on both PG and SQLite)
    const pgSup1=json(cli(["kb","supersede",n1,n2,"--reason","v2","--json"]));
    const sqSup1=sqJson(sq(["kb","supersede",s1,s2,"--reason","v2","--json"]));
    expect(pgSup1).toMatchObject({old:n1,new:n2,reason:"v2"}); expect(pgSup1.duplicate).toBeUndefined();
    expect(sqSup1).toMatchObject({old:s1,new:s2,reason:"v2"}); expect(sqSup1.duplicate).toBeUndefined();
    expect(json(cli(["kb","supersede",n1,n2,"--reason","v2","--json"]))).toMatchObject({old:n1,new:n2,reason:"v2",duplicate:true});
    expect(sqJson(sq(["kb","supersede",s1,s2,"--reason","v2","--json"]))).toMatchObject({old:s1,new:s2,reason:"v2",duplicate:true});
    expect((await client.query("SELECT id FROM events WHERE kind='kb.supersede' AND entity_id=$1",[n1])).rows).toHaveLength(1);

    // 3) Second replacement & cycle guards (rc=2): match SQLite rc + JSON error and leave relations unchanged
    const rels1=await pgRels();
    const pgSecond=cli(["kb","supersede",n1,n3,"--json"]), sqSecond=sq(["kb","supersede",s1,s3,"--json"]);
    expect(pgSecond.rc).toBe(2); expect(sqSecond.rc).toBe(2);
    expect(normErr(pgSecond.out,[n1,n2,n3,nOther])).toBe(normErr(sqSecond.out,[s1,s2,s3,sOther]));
    const pgCycle=cli(["kb","supersede",n2,n1,"--json"]), sqCycle=sq(["kb","supersede",s2,s1,"--json"]);
    expect(pgCycle.rc).toBe(2); expect(sqCycle.rc).toBe(2);
    expect(normErr(pgCycle.out,[n1,n2,n3,nOther])).toBe(normErr(sqCycle.out,[s1,s2,s3,sOther]));
    expect(await pgRels()).toEqual(rels1);

    // 4) PG kb list hides retired by default; --all shows retired; kb show surfaces superseded_by/supersedes
    const liveList=json(cli(["kb","list","--scope","dept:eng","--json"])) as any[];
    expect(liveList.map(r=>r.id)).not.toContain(n1);
    expect(liveList.map(r=>r.id)).toContain(n2);
    const allList=json(cli(["kb","list","--scope","dept:eng","--all","--json"])) as any[];
    expect(allList.find(r=>r.id===n1)).toMatchObject({id:n1,superseded_by:n2});
    expect(json(cli(["kb","show",n1,"--json"]))).toMatchObject({id:n1,superseded_by:n2});
    expect(json(cli(["kb","show",n2,"--json"]))).toMatchObject({id:n2,supersedes:[n1]});

    // 5) Unsupersede + repeat rc=1
    expect(json(cli(["kb","unsupersede",n1,"--json"]))).toMatchObject({id:n1,was:[n2]});
    expect(cli(["kb","unsupersede",n1,"--json"]).rc).toBe(1);

    // 6) Deprecate + idempotent duplicate (duplicate:true on both backends) + list/show + undeprecate
    const pgDep1=json(cli(["kb","deprecate",n3,"--reason","obsolete","--json"]));
    const sqDep1=sqJson(sq(["kb","deprecate",s3,"--reason","obsolete","--json"]));
    expect(pgDep1).toMatchObject({id:n3,reason:"obsolete"}); expect(pgDep1.duplicate).toBeUndefined();
    expect(sqDep1).toMatchObject({id:s3,reason:"obsolete"}); expect(sqDep1.duplicate).toBeUndefined();
    expect(json(cli(["kb","deprecate",n3,"--reason","obsolete","--json"]))).toMatchObject({id:n3,reason:"obsolete",duplicate:true});
    expect(sqJson(sq(["kb","deprecate",s3,"--reason","obsolete","--json"]))).toMatchObject({id:s3,reason:"obsolete",duplicate:true});
    expect(json(cli(["kb","show",n3,"--json"]))).toMatchObject({id:n3,deprecated:true,deprecated_reason:"obsolete"});
    expect((json(cli(["kb","list","--scope","dept:eng","--json"])) as any[]).map(r=>r.id)).not.toContain(n3);
    expect((json(cli(["kb","list","--scope","dept:eng","--all","--json"])) as any[]).find(r=>r.id===n3)).toMatchObject({id:n3,deprecated:true,deprecated_reason:"obsolete"});
    expect(json(cli(["kb","undeprecate",n3,"--json"]))).toMatchObject({id:n3});
    expect(cli(["kb","undeprecate",n3,"--json"]).rc).toBe(1);

    // 7) Deterministic id tie-breaker on kb list --all when retired notes share identical reuse & updated
    const tieTs="2026-12-17T10:00:00.000Z";
    const sqDb=new DB(join(sqHome,"ygl-trees.db"),{lock:false});
    try{
      for(const [id,title] of [["kb_tie_c","tie-c"],["kb_tie_a","tie-a"],["kb_tie_b","tie-b"]] as const){
        sqDb.run("INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",[id,title,"body","","","t","B",0,`hash_${id}`,"dept:tie",tieTs,tieTs]);
        await client.query("INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated,ngram) VALUES($1,$2,'body','','','t','B',0,$3,'dept:tie',$4,$4,$2)",[id,title,`hash_${id}`,tieTs]);
      }
    }finally{sqDb.close();}
    json(cli(["kb","deprecate","kb_tie_c","--reason","r-c","--json"]));
    json(cli(["kb","supersede","kb_tie_b","kb_tie_a","--reason","r-b","--json"]));
    sqJson(sq(["kb","deprecate","kb_tie_c","--reason","r-c","--json"]));
    sqJson(sq(["kb","supersede","kb_tie_b","kb_tie_a","--reason","r-b","--json"]));
    const pgTieIds=(json(cli(["kb","list","--scope","dept:tie","--all","--json"])) as any[]).map(r=>r.id);
    const sqTieIds=(sqJson(sq(["kb","list","--scope","dept:tie","--all","--json"])) as any[]).map(r=>r.id);
    expect(pgTieIds).toEqual(["kb_tie_a","kb_tie_b","kb_tie_c"]);
    expect(sqTieIds).toEqual(pgTieIds);

    // 8) Rollback on event failure for kb.rm preserves note and links
    json(cli(["kb","link",n1,n2,"--rel","related","--json"]));
    await client.query("CREATE FUNCTION b8_kbrm_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='kb.rm' THEN RAISE EXCEPTION 'fixture rm'; END IF; RETURN NEW; END $$");
    await client.query("CREATE TRIGGER b8_kbrm_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_kbrm_abort()");
    try{
      expect(cli(["kb","rm",n1,"--json"]).rc).toBe(1);
      expect((await client.query("SELECT id FROM kb_notes WHERE id=$1",[n1])).rows).toHaveLength(1);
      expect((await client.query("SELECT from_id FROM kb_links WHERE from_id=$1 AND to_id=$2",[n1,n2])).rows).toHaveLength(1);
    }finally{
      await client.query("DROP TRIGGER b8_kbrm_abort ON events");
      await client.query("DROP FUNCTION b8_kbrm_abort()");
    }

    // 9) kb rm deletes note + links + records kb.rm event
    expect(cli(["kb","rm",n1,"--json"]).rc).toBe(0);
    expect((await client.query("SELECT id FROM kb_notes WHERE id=$1",[n1])).rows).toEqual([]);
    expect((await client.query("SELECT from_id FROM kb_links WHERE from_id=$1 OR to_id=$1",[n1])).rows).toEqual([]);
    expect((await client.query("SELECT id FROM events WHERE kind='kb.rm' AND entity_id=$1",[n1])).rows).toHaveLength(1);
    expect(cli(["kb","remove",n1,"--json"]).rc).toBe(1);
  });
  it("kb ingest reads PG artifacts in one transaction, matches real SQLite CLI receipts, populates ngram_tsv, preserves scope on duplicate, supports --force, and rolls back on event failure",async()=>{
    const sqHome=join(dir,"sq-ingest-parity");
    const sqCli=(args:string[])=>cli(args,{YGL_HOME:sqHome,YGL_DB_URL:""});
    const norm=(row:any,artId:string)=>({
      keys:Object.keys(row).sort(),
      title:row.title,body:row.body,source_url:row.source_url,
      origin:String(row.origin).replace(artId,"<art>"),
      tags:row.tags,confidence:row.confidence,reuse:row.reuse,
      content_hash:row.content_hash,scope:row.scope,duplicate:row.duplicate,
    });

    json(sqCli(["db","init","--json"]));
    json(sqCli(["project","new","ingest-proj","--json"]));
    const sqArt=json(sqCli(["produce","section","Ingest Fixture","--body","searchable 中文 artifact body","--json"]));
    const sqFirst=json(sqCli(["kb","ingest",sqArt.id,"--scope=dept:ops","--json"]));
    const sqDup=json(sqCli(["kb","ingest",sqArt.id,"--scope=restricted","--json"]));
    const sqForced=json(sqCli(["kb","ingest",sqArt.id,"--force","--scope=bench:shared","--json"]));
    const sqMissing=sqCli(["kb","ingest","no-such-art","--json"]);
    json(cli(["project","new","ingest-proj","--json"]));
    const art=json(cli(["produce","section","Ingest Fixture","--body","searchable 中文 artifact body","--json"]));
    const first=json(cli(["kb","ingest",art.id,"--scope=dept:ops","--json"]));
    expect(norm(first,art.id)).toEqual(norm(sqFirst,sqArt.id));
    expect(first).toMatchObject({title:"Ingest Fixture",body:"searchable 中文 artifact body",tags:"section",origin:`artifact:${art.id}`,confidence:"B",scope:"dept:ops"});
    expect(first.duplicate).toBeUndefined();
    expect(first.ngram).toBeUndefined();
    expect(first.ngram_tsv).toBeUndefined();
    expect((await client.query("SELECT id FROM kb_notes WHERE id=$1 AND ngram_tsv @@ to_tsquery('simple','searchable')",[first.id])).rows).toEqual([{id:first.id}]);
    expect((await client.query("SELECT id FROM events WHERE kind='kb.add' AND entity_id=$1",[first.id])).rows).toHaveLength(1);

    const dup=json(cli(["kb","ingest",art.id,"--scope=restricted","--json"]));
    expect(norm(dup,art.id)).toEqual(norm(sqDup,sqArt.id));
    expect(dup).toMatchObject({id:first.id,scope:"dept:ops",duplicate:true});
    expect((await client.query("SELECT id FROM events WHERE kind='kb.add' AND entity_id=$1",[first.id])).rows).toHaveLength(1);

    const forced=json(cli(["kb","ingest",art.id,"--force","--scope=bench:shared","--json"]));
    expect(forced.id).not.toBe(first.id);
    expect(sqForced.id).not.toBe(sqFirst.id);
    expect({...norm(forced,art.id),content_hash:"<forced>"}).toEqual({...norm(sqForced,sqArt.id),content_hash:"<forced>"});
    expect(forced).toMatchObject({origin:`artifact:${art.id}`,scope:"bench:shared"});
    expect(forced.duplicate).toBeUndefined();

    const missing=cli(["kb","ingest","no-such-art","--json"]);
    expect(missing.rc).toBe(1);
    expect(sqMissing.rc).toBe(1);
    expect(JSON.parse(missing.out)).toEqual(JSON.parse(sqMissing.out));
    expect(JSON.parse(missing.out).error).toContain("artifact not found: no-such-art");

    const rbArt=json(cli(["produce","section","Ingest Rollback","--body","rollback body","--json"]));
    await client.query("CREATE FUNCTION b8_kbingest_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='kb.add' AND NEW.payload='Ingest Rollback' THEN RAISE EXCEPTION 'fixture ingest'; END IF; RETURN NEW; END $$");
    await client.query("CREATE TRIGGER b8_kbingest_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_kbingest_abort()");
    try{
      expect(cli(["kb","ingest",rbArt.id,"--json"]).rc).toBe(1);
      expect((await client.query("SELECT id FROM kb_notes WHERE title='Ingest Rollback'")).rows).toEqual([]);
      expect((await client.query("SELECT id FROM events WHERE kind='kb.add' AND payload='Ingest Rollback'")).rows).toEqual([]);
    }finally{
      await client.query("DROP TRIGGER b8_kbingest_abort ON events");
      await client.query("DROP FUNCTION b8_kbingest_abort()");
    }
  });
});
