import {describe,it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
const ROOT=resolve(__dirname,'../../../..');
function fixture(mode:string){
 mkdirSync(join(ROOT,'tmp'),{recursive:true});const base=mkdtempSync(join(ROOT,'tmp/g1 temp-')),repo=join(base,'source');
 mkdirSync(join(repo,'scripts'),{recursive:true});writeFileSync(join(repo,'scripts/offline-gate.sh'),readFileSync(join(ROOT,'scripts/offline-gate.sh')));
 const trace=join(base,'trace.log');
 const chain=[
  'G1_REPO="$(cd "$G1_REPO" && pwd -P)"; export G1_REPO;',
  'git() { printf "git %s\n" "$*" >> "$G1_TRACE"; case "$1" in rev-parse) printf "%s\n" "$G1_REPO";; clone) [[ "$4" == "$G1_REPO/tmp/offline-gate."*/repo ]] || return 91; command mkdir -p -- "$4";; -C) return 0;; *) return 92;; esac; };',
  'rm() { printf "rm %s\n" "$*" >> "$G1_TRACE"; [[ "${*: -1}" == "$G1_REPO/tmp/offline-gate."* ]] || return 93; command rm "$@"; };',
  'env() { printf "env install/test\n" >> "$G1_TRACE"; return 0; };',
  ...(mode==='fail'?['mktemp() { printf "forced allocation failure\n" >&2; return 1; }; export -f mktemp;']:mode==='empty'?['mktemp() { return 0; }; export -f mktemp;']:mode==='unsafe'?['mktemp() { printf "/repo\n"; }; export -f mktemp;']:[]),
  'export -f git rm env; bash "$G1_REPO/scripts/offline-gate.sh"'
 ].join(String.fromCharCode(10));
 try{
  expect(existsSync(join(repo,'tmp'))).toBe(false);
  const r=spawnSync(process.execPath,[join(ROOT,'scripts/run-sh.mjs'),chain],{cwd:ROOT,env:{...process.env,G1_REPO:repo.replaceAll('\\','/'),G1_TRACE:trace},encoding:'utf8',timeout:10000});
  expect(r.error).toBeUndefined();expect(r.signal).toBeNull();
  return {status:r.status,out:r.stdout+r.stderr,trace:existsSync(trace)?readFileSync(trace,'utf8'):'',parentCreated:existsSync(join(repo,'tmp'))};
 }finally{rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
}
describe('#136 G1 scratch allocation safety',()=>{
 it('creates the missing tmp parent and reaches install/test in an exported fresh tree',()=>{const r=fixture('normal');expect(r.status,r.out).toBe(0);expect(r.parentCreated).toBe(true);expect(r.trace).toContain('git clone');expect(r.trace).toContain('env install/test');expect(r.trace).toContain('rm -rf -- ');expect(r.trace).not.toContain('git clone -q /repo');});
 it('mktemp failure stops before clone or cleanup',()=>{const r=fixture('fail');expect(r.status).toBe(1);expect(r.out).toMatch(/cannot create.*work|work.*allocat/i);expect(r.trace).toBe('');});
 it('successful mktemp with empty output stops before clone or cleanup',()=>{const r=fixture('empty');expect(r.status).toBe(1);expect(r.out).toMatch(/invalid.*work|empty.*work/i);expect(r.trace).toBe('');});
 it('an unexpected allocation path cannot become a clone or deletion target',()=>{const r=fixture('unsafe');expect(r.status).toBe(1);expect(r.out).toMatch(/invalid.*work/i);expect(r.trace).toBe('');});
 it.each(['local','missing','outside'])('checks repository-owned config in an exported commit snapshot: %s',(mode)=>{
  mkdirSync(join(ROOT,'tmp'),{recursive:true});const base=mkdtempSync(join(ROOT,'tmp/g1-real-')),repo=join(base,'source'),trace=join(base,'install-test.log');
  try{
   mkdirSync(join(repo,'scripts'),{recursive:true});writeFileSync(join(repo,'scripts/offline-gate.sh'),readFileSync(join(ROOT,'scripts/offline-gate.sh')));
   const git=(args:string[])=>{const r=spawnSync('git',['-c','core.symlinks=true','-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{cwd:repo,encoding:'utf8',timeout:10000});expect(r.error).toBeUndefined();expect(r.signal).toBeNull();expect(r.status,r.stdout+r.stderr).toBe(0);};
   writeFileSync(join(repo,'package.json'),JSON.stringify({scripts:{'build:bundle:only':'tsdown --config ./tsdown.config.mjs apps/cli/src/bin.ts'}}));
   if(mode==='local')writeFileSync(join(repo,'tsdown.config.mjs'),'export default {};');
   if(mode==='outside'){writeFileSync(join(base,'outside.mjs'),'export default {};');symlinkSync(join(base,'outside.mjs'),join(repo,'tsdown.config.mjs'));}
   git(['init','-q']);git(['add','scripts/offline-gate.sh','package.json',...(mode==='missing'?[]:['tsdown.config.mjs'])]);git(['diff','--cached','--check']);git(['commit','-qm','synthetic gate fixture']);if(mode==='outside'){expect(lstatSync(join(repo,'tsdown.config.mjs')).isSymbolicLink()).toBe(true);const tree=spawnSync('git',['ls-tree','HEAD','tsdown.config.mjs'],{cwd:repo,encoding:'utf8',timeout:10000});expect(tree.status,tree.stderr).toBe(0);expect(tree.stdout).toMatch(/^120000 blob /);}expect(existsSync(join(repo,'tmp'))).toBe(false);
   // Export the committed synthetic fixture; these probes exercise config ownership, not cloning.
   const chain="G1_REPO=\"$(cd \"$G1_REPO\" && pwd -P)\"; export G1_REPO;\ngit() { if [[ \"$1\" == clone ]]; then local source target=\"$4\"; source=\"$(cd \"$3\" && pwd -P)\" || return; [[ \"$source\" == \"$G1_REPO\" && \"$target\" == \"$source/tmp/offline-gate.\"*/repo ]] || return 91; command mkdir -p -- \"$target\" || return; set -o pipefail; command git -C \"$source\" archive HEAD | MSYS=winsymlinks:nativestrict command tar -xf - -C \"$target\" || return; if [[ -L \"$source/tsdown.config.mjs\" ]]; then [[ -L \"$target/tsdown.config.mjs\" ]] || return 93; fi; elif [[ \"$1\" == -C && \"$3\" == checkout ]]; then [[ \"$2\" == \"$G1_REPO/tmp/offline-gate.\"*/repo && \"$5\" == HEAD && ! -e \"$2/.git\" ]] || return 92; else command git \"$@\"; fi; }; export -f git;\nenv() { echo install-test >> \"$G1_TRACE\"; local cmd=\"${*: -1}\"; if [[ \"$cmd\" == node* ]]; then command bash -c \"${cmd% && pnpm test}\"; else return 0; fi; }; export -f env; bash \"$G1_REPO/scripts/offline-gate.sh\"";
   const r=spawnSync(process.execPath,[join(ROOT,'scripts/run-sh.mjs'),chain],{cwd:ROOT,env:{...process.env,G1_REPO:repo.replaceAll('\\','/'),G1_TRACE:trace},encoding:'utf8',timeout:15000});
   expect(r.error).toBeUndefined();expect(r.signal).toBeNull();expect(r.status,r.stdout+r.stderr).toBe(mode==='local'?0:1);if(mode==='local'){expect(r.stdout).toContain('clean under env -i');expect(r.stdout).toMatch(/tsdown config: .*[/\\]repo[/\\]tsdown.config.mjs/);}else expect(r.stdout).not.toContain('clean under env -i');expect(readFileSync(trace,'utf8').trim().split(/\r?\n/)).toHaveLength(2);
   expect(existsSync(join(repo,'tmp'))).toBe(true);expect(require('node:fs').readdirSync(join(repo,'tmp'))).toEqual([]);
  }finally{rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
 });
});

describe('#96 G1 auditable release-tag receipt (--record / --json) and CLI guards', () => {
  function runG1WithRepo(args: string[], opts: { includeConfig?: boolean; tag?: string; cwd?: string } = {}) {
    mkdirSync(join(ROOT, 'tmp'), { recursive: true });
    const base = mkdtempSync(join(ROOT, 'tmp/g1-rec-'));
    const repo = join(base, 'source');
    const callerDir = opts.cwd ? join(base, opts.cwd) : join(base, 'caller');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(callerDir, { recursive: true });
    writeFileSync(join(repo, 'scripts/offline-gate.sh'), readFileSync(join(ROOT, 'scripts/offline-gate.sh')));
    const git = (gArgs: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...gArgs], { cwd: repo, encoding: 'utf8', timeout: 10000 });
      expect(r.error).toBeUndefined();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return r.stdout.trim();
    };
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { 'build:bundle:only': 'tsdown --config ./tsdown.config.mjs apps/cli/src/bin.ts' } }));
    if (opts.includeConfig !== false) writeFileSync(join(repo, 'tsdown.config.mjs'), 'export default {};');
    git(['init', '-q']);
    git(['add', 'scripts/offline-gate.sh', 'package.json', ...(opts.includeConfig !== false ? ['tsdown.config.mjs'] : [])]);
    git(['commit', '-qm', 'g1 receipt fixture']);
    const headSha = git(['rev-parse', 'HEAD']);
    if (opts.tag) git(['tag', opts.tag]);

    const quotedArgs = args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
    const chain = [
      'env() { local cmd="${*: -1}"; if [[ "$cmd" == node* ]]; then command bash -c "${cmd% && pnpm test}"; else return 0; fi; }; export -f env;',
      `cd "${callerDir.replaceAll('\\', '/')}" && bash "${repo.replaceAll('\\', '/')}/scripts/offline-gate.sh" ${quotedArgs}`,
    ].join('\n');
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/run-sh.mjs'), chain], {
      cwd: ROOT,
      env: { ...process.env },
      encoding: 'utf8',
      timeout: 15000,
    });
    return { base, repo, callerDir, headSha, r };
  }

  it.each([
    ['unknown flag', ['--bogus']],
    ['missing --record value', ['--record']],
    ['flag-like --record value', ['--record', '--json']],
    ['duplicate --record', ['--record', 'a.json', '--record', 'b.json']],
    ['extra positional arg', ['HEAD', 'v0.1.0']],
  ])('rejects invalid CLI args (%s) with rc=2 before touching tmp/', (_label, badArgs) => {
    const ctx = runG1WithRepo(badArgs);
    try {
      expect(ctx.r.status, ctx.r.stdout + ctx.r.stderr).toBe(2);
      expect(existsSync(join(ctx.repo, 'tmp'))).toBe(false);
    } finally {
      rmSync(ctx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('writes structured JSON receipt relative to caller cwd and emits pure JSON on --json pass', () => {
    const ctx = runG1WithRepo(['--record', 'out/g1-pass.json', '--json', 'HEAD']);
    try {
      expect(ctx.r.status, ctx.r.stdout + ctx.r.stderr).toBe(0);
      const recordPath = join(ctx.callerDir, 'out/g1-pass.json');
      expect(existsSync(recordPath)).toBe(true);
      const fileText = readFileSync(recordPath, 'utf8');
      expect(ctx.r.stdout).toBe(fileText);
      const parsed = JSON.parse(fileText);
      expect(parsed).toMatchObject({
        gate: 'G1',
        ref: 'HEAD',
        commit: ctx.headSha,
        ok: true,
        exit_code: 0,
        failed_step: null,
        node_version: process.version,
        platform: process.platform,
      });
      expect(parsed.tsdown_config).toMatch(/[/\\]repo[/\\]tsdown\.config\.mjs$/);
      expect(parsed.duration_ms).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(Date.parse(parsed.at))).toBe(true);
      expect(require('node:fs').readdirSync(join(ctx.repo, 'tmp'))).toEqual([]);
    } finally {
      rmSync(ctx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('writes fail-closed receipt (ok:false, failed_step:test) when offline test fails', () => {
    const ctx = runG1WithRepo(['HEAD', '--record', 'out/g1-fail.json', '--json'], { includeConfig: false });
    try {
      expect(ctx.r.status).toBe(1);
      const recordPath = join(ctx.callerDir, 'out/g1-fail.json');
      expect(existsSync(recordPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(recordPath, 'utf8'));
      expect(ctx.r.stdout).toBe(readFileSync(recordPath, 'utf8'));
      expect(parsed).toMatchObject({
        gate: 'G1',
        ref: 'HEAD',
        commit: ctx.headSha,
        ok: false,
        exit_code: 1,
        failed_step: 'test',
        tsdown_config: null,
      });
    } finally {
      rmSync(ctx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('archives release tag commit on pass and records checkout failure on missing tag', () => {
    const okCtx = runG1WithRepo(['v0.131.0', '--record', 'tag-ok.json'], { tag: 'v0.131.0' });
    try {
      expect(okCtx.r.status, okCtx.r.stdout + okCtx.r.stderr).toBe(0);
      const parsed = JSON.parse(readFileSync(join(okCtx.callerDir, 'tag-ok.json'), 'utf8'));
      expect(parsed).toMatchObject({
        gate: 'G1',
        ref: 'v0.131.0',
        commit: okCtx.headSha,
        ok: true,
        exit_code: 0,
        failed_step: null,
      });
    } finally {
      rmSync(okCtx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }

    const badCtx = runG1WithRepo(['v9.9.9-missing', '--record', 'tag-miss.json', '--json']);
    try {
      expect(badCtx.r.status).toBe(1);
      const parsed = JSON.parse(readFileSync(join(badCtx.callerDir, 'tag-miss.json'), 'utf8'));
      expect(parsed).toMatchObject({
        gate: 'G1',
        ref: 'v9.9.9-missing',
        commit: null,
        ok: false,
        exit_code: 1,
        failed_step: 'checkout',
      });
    } finally {
      rmSync(badCtx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
