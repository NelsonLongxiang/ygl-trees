#!/usr/bin/env node
/**
 * G5 关键断言变异校验运行器（roadmap/#96 条目 4，对照 docs/reviews/mutation-pins.md）。
 *
 * 纪律：每条已登记钉测必须同时证明两件事——
 *   1. 基线（未变异）定向测试绿（rc=0）；
 *   2. 仅命中唯一锚点写入变异体后，同一测试必红（rc≠0，KILLED；Vitest 钉还要求 JSON 回执含失败用例，
 *      收集失败或空跑不算击杀，报告 runner-error）；
 *   3. 无论通过/失败/异常，finally 内按原字节恢复并核 sha256，不留脏工作树。
 *
 * 用法：
 *   node scripts/mutation-pins.mjs [--list] [--check-anchors] [--pin <id[,id...]>] [--json]
 *                                  [--record <receipt.json>] [--root <repo>] [--manifest <pins.json>]
 *   node scripts/mutation-pins.mjs --verify <receipt.json> [--head <ref>] [--root <repo>] [--manifest <pins.json>] [--json]
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url))); // #267: decodes %XX / 8.3 paths
const isWin = process.platform === "win32";
export const RECEIPT_SCHEMA = "ygl.g5.mutation-pins.v1";

/** Built-in G5 pin registry matching docs/reviews/mutation-pins.md (pins 1-4). */
export const DEFAULT_PINS = [
  {
    id: "pin-1-92-meta-rereg",
    issue: "#92",
    summary: "meta-tooling silent-rehash rejects post-hoc reregistration backfill",
    file: "scripts/meta-tooling.mjs",
    anchor: "if (!chainedOn(ledgerAt(atCommit), from, to) && !inBaseline(from, to)) {",
    replacement: "if (!chainedOn(rr, from, to) && !inBaseline(from, to)) {",
    testFile: "packages/ops/tools/tests/meta-audit.spec.ts",
    testName: "#92: 事后补登的 reregistration 不被接受",
    rebuild: false,
  },
  {
    id: "pin-2-93-pg-stats",
    issue: "#93",
    summary: "dual-backend-matrix PG leg keeps pg-stats step bound to pgUrl",
    file: "scripts/dual-backend-matrix.mjs",
    anchor: '["pg-stats", ["node", "dist/bundle/bin.cjs", "db", "stats", "--json"], { timeoutMs: 30_000, env: { YGL_HOME: pgHome, YGL_DB_URL: pgUrl } }],',
    replacement: "/* G5 pin-2 mutant: pg-stats step removed */",
    testFile: "packages/ops/tools/tests/b7-cli-pg-boot.spec.ts",
    testName: "matrix PG leg steps include pg-stats",
    rebuild: false,
  },
  {
    id: "pin-3-91-last-flag",
    issue: "#91",
    summary: "lastFlagOf keeps last-wins semantics for repeated MULTI_FLAGS",
    file: "packages/core/database/src/types.ts",
    anchor: 'return Array.isArray(v) ? String(v[v.length - 1] ?? "") : String(v ?? "");',
    replacement: 'return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");',
    testFile: "packages/research/pipeline/tests/batch-jsonl.spec.ts",
    testName: "#91: repeated --db keeps last-wins",
    rebuild: true,
  },
  {
    id: "pin-4a-96-g3-bad-rc",
    issue: "#96",
    summary: "real-calls rejects non-numeric rc taken through a pipe (bad-rc)",
    file: "scripts/real-calls.mjs",
    anchor: 'if (rc && !/^\\s*[0-9]+\\b/.test(rc[1] || "")) findings.push({ section: sec.title, kind: "bad-rc", detail: `rc must start with a bare number, got: ${(rc[1] || "").trim().slice(0, 40)}` });',
    replacement: "/* G5 pin-4a mutant: bad-rc check removed */",
    testFile: "packages/ops/tools/tests/g3-real-calls.spec.ts",
    testName: "rejects an rc taken through a pipe",
    rebuild: false,
  },
  {
    id: "pin-4b-96-g3-is-example",
    issue: "#96",
    summary: "real-calls keeps narrow isExample matcher so 反例 sections are never skipped",
    file: "scripts/real-calls.mjs",
    anchor: "const isExample = (t) => /^(例|示例)[:：]?/.test(t);",
    replacement: "const isExample = (t) => /例[:：]|示例/.test(t);",
    testFile: "packages/ops/tools/tests/g3-real-calls.spec.ts",
    testName: "rejects a judgement that offers tools/list as its round trip",
    rebuild: false,
  },
];

const SHA_RE = /^[0-9a-f]{40}$/i;
const ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;
const KNOWN_FLAGS = new Set(["--list", "--check-anchors", "--pin", "--json", "--record", "--root", "--manifest", "--verify", "--head"]);
const RAW_JSON_MODE = process.argv.slice(2).includes("--json");

function isValidIso8601Timestamp(value) {
  if (typeof value !== "string") return false;
  const m = ISO_8601_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > maxDay) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
  if (m[7] !== "Z") {
    const tzHour = Number(m[9]);
    const tzMin = Number(m[10]);
    if (tzHour < 0 || tzHour > 23 || tzMin < 0 || tzMin > 59) return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function usage(msg, asJson = RAW_JSON_MODE) {
  const errorMsg = msg ? `mutation-pins: ${msg}` : "mutation-pins: invalid arguments";
  if (asJson) {
    console.log(JSON.stringify({ error: errorMsg }));
    process.exit(2);
  }
  if (msg) console.error(`mutation-pins: ${msg}`);
  console.error(
    "usage:\n" +
    "  node scripts/mutation-pins.mjs [--list] [--check-anchors] [--pin <id[,id...]>] [--json] [--record <file>] [--root <dir>] [--manifest <file>]\n" +
    "  node scripts/mutation-pins.mjs --verify <receipt.json> [--head <ref>] [--root <dir>] [--manifest <file>] [--json]"
  );
  process.exit(2);
}

function canonicalPath(p) {
  const real = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  const abs = resolve(p);
  const tailParts = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tailParts.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(real(cur), ...tailParts);
  } catch {
    return abs;
  }
}

function isSameFilePath(a, b) {
  if (canonicalPath(a) === canonicalPath(b)) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.dev && sb.dev && sa.ino && sb.ino && sa.dev === sb.dev && sa.ino === sb.ino) return true;
  } catch {}
  return false;
}

function readGitState(root) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", timeout: 5_000 });
  if (top.error || top.status !== 0) {
    return { head_sha: null, worktree_dirty: null, worktree_dirty_files: [] };
  }
  try {
    if (realpathSync(String(top.stdout || "").trim()) !== realpathSync(root)) {
      return { head_sha: null, worktree_dirty: null, worktree_dirty_files: [] };
    }
  } catch {
    return { head_sha: null, worktree_dirty: null, worktree_dirty_files: [] };
  }
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5_000 });
  const rawSha = !r.error && r.status === 0 ? String(r.stdout || "").trim() : "";
  const head_sha = /^[0-9a-f]{40}$/i.test(rawSha) ? rawSha : null;

  const st = spawnSync("git", ["status", "--porcelain", "--untracked-files=no", "-z"], { cwd: root, encoding: "utf8", timeout: 5_000 });
  if (st.error || st.status !== 0) {
    return { head_sha, worktree_dirty: true, worktree_dirty_files: ["<git status failed>"] };
  }
  const parts = String(st.stdout || "").split("\0");
  const dirtySet = new Set();
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) dirtySet.add(filePath);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      i += 1;
    }
  }
  const worktree_dirty_files = [...dirtySet].sort();
  return { head_sha, worktree_dirty: worktree_dirty_files.length > 0, worktree_dirty_files };
}

function pinsDigest(pins) {
  const canonical = pins.map((p) => ({
    id: p.id,
    issue: p.issue || "",
    file: p.file,
    anchor: p.anchor,
    replacement: p.replacement,
    testFile: p.testFile || null,
    testName: p.testName || null,
    testCmd: Array.isArray(p.testCmd) ? p.testCmd : null,
    rebuild: Boolean(p.rebuild),
    rebuildCmd: Array.isArray(p.rebuildCmd) ? p.rebuildCmd : null,
  }));
  return sha256(Buffer.from(JSON.stringify(canonical), "utf8"));
}

function writeReceiptAtomic(recordPath, report) {
  mkdirSync(dirname(recordPath), { recursive: true });
  const tmpFile = `${recordPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  try {
    writeFileSync(tmpFile, JSON.stringify(report, null, 2) + "\n", "utf8");
    renameSync(tmpFile, recordPath);
  } catch (err) {
    try { rmSync(tmpFile, { force: true }); } catch {}
    throw err;
  }
}

function writeOrInvalidateReceipt(recordPath, report) {
  try {
    writeReceiptAtomic(recordPath, report);
  } catch (err) {
    // If atomic replace fails (e.g. unwritable parent dir), still try to invalidate
    // any stale receipt file at recordPath so an earlier ok:true cannot survive on disk.
    try {
      if (existsSync(recordPath) && statSync(recordPath).isFile()) {
        const invalidated = { ...report, ok: false, record_error: String(err?.message || err) };
        try {
          writeFileSync(recordPath, JSON.stringify(invalidated, null, 2) + "\n", "utf8");
        } catch {
          try { rmSync(recordPath, { force: true }); } catch {}
        }
      }
    } catch {}
    throw err;
  }
}

let activeRecordContext = null;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function insideRoot(root, rel) {
  if (typeof rel !== "string" || !rel || isAbsolute(rel)) return null;
  const abs = resolve(root, rel);
  const back = relative(root, abs);
  if (!back || back.startsWith("..") || isAbsolute(back)) return null;
  return abs;
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

let activeChild = null;
let interruptedSignal = null;

function runCmdSync(cmd, args, cwd, timeout = 180_000) {
  const r = isWin && cmd === "pnpm"
    ? spawnSync("cmd", ["/c", "pnpm", ...args], { cwd, encoding: "utf8", timeout })
    : spawnSync(cmd, args, { cwd, encoding: "utf8", timeout });
  const signal = r.signal ?? null;
  const error = r.error
    ? String(r.error.message || r.error)
    : (signal ? `terminated by signal ${signal}` : null);
  return {
    rc: r.error || signal ? -1 : (r.status ?? -1),
    signal,
    error,
    output: (r.stdout || "") + (r.stderr || ""),
  };
}

function runCmd(cmd, args, cwd, timeout = 180_000) {
  return new Promise((resolveRun) => {
    const child = isWin && cmd === "pnpm"
      ? spawn("cmd", ["/c", "pnpm", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    activeChild = child;
    let output = "";
    let timedOut = false;
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      resolveRun(res);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeout);
    if (child.stdout) child.stdout.on("data", (d) => { output += d.toString("utf8"); });
    if (child.stderr) child.stderr.on("data", (d) => { output += d.toString("utf8"); });
    child.on("error", (err) => {
      done({ rc: -1, signal: null, error: String(err?.message || err), output });
    });
    child.on("close", (code, sig) => {
      const signal = sig ?? null;
      const error = timedOut
        ? `command timed out after ${timeout}ms`
        : (signal ? `terminated by signal ${signal}` : null);
      done({
        rc: timedOut || signal ? -1 : (code ?? -1),
        signal,
        error,
        output,
      });
    });
  });
}

function resolveVitestEntry(root) {
  const local = join(root, "node_modules", "vitest", "vitest.mjs");
  if (existsSync(local)) return local;
  const fallback = join(DEFAULT_ROOT, "node_modules", "vitest", "vitest.mjs");
  if (existsSync(fallback)) return fallback;
  return null;
}

async function runPinTest(root, pin, opts = {}) {
  if (Array.isArray(pin.testCmd) && pin.testCmd.length > 0) {
    const [cmd, ...rest] = pin.testCmd;
    const bin = cmd === "$NODE" ? process.execPath : cmd;
    return runCmd(bin, rest, root);
  }
  const vitestEntry = resolveVitestEntry(root);
  if (!vitestEntry) {
    return { rc: -1, signal: null, error: `vitest entrypoint missing under ${root}`, output: "", vitestEntry: null };
  }
  const args = [vitestEntry, "run", pin.testFile];
  if (pin.testName) args.push("-t", pin.testName);
  if (!opts.collectVitestJson) {
    const res = await runCmd(process.execPath, args, root);
    return { ...res, vitestEntry };
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "ygl-g5-vitest-"));
  const reportFile = join(tmpDir, "report.json");
  try {
    args.push("--reporter=json", `--outputFile=${reportFile}`);
    const res = await runCmd(process.execPath, args, root);
    let vitestReport = null;
    if (existsSync(reportFile)) {
      try { vitestReport = JSON.parse(readFileSync(reportFile, "utf8")); }
      catch { vitestReport = null; }
    }
    return { ...res, vitestEntry, vitestReport };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function runPinRebuild(root, pin) {
  if (Array.isArray(pin.rebuildCmd) && pin.rebuildCmd.length > 0) {
    const [cmd, ...rest] = pin.rebuildCmd;
    const bin = cmd === "$NODE" ? process.execPath : cmd;
    return runCmd(bin, rest, root);
  }
  return runCmd("pnpm", ["build:bundle:only"], root);
}

function runPinRebuildSync(root, pin) {
  if (Array.isArray(pin.rebuildCmd) && pin.rebuildCmd.length > 0) {
    const [cmd, ...rest] = pin.rebuildCmd;
    const bin = cmd === "$NODE" ? process.execPath : cmd;
    return runCmdSync(bin, rest, root);
  }
  return runCmdSync("pnpm", ["build:bundle:only"], root);
}

function tail(text, max = 400) {
  const s = String(text || "").trim();
  return s.length > max ? "…" + s.slice(-max) : s;
}

function parseCli(argv) {
  let root = DEFAULT_ROOT;
  let manifestPath = null;
  let recordPath = null;
  let verifyPath = null;
  let headRef = null;
  let seenRoot = false;
  let seenManifest = false;
  let seenRecord = false;
  let seenVerify = false;
  let seenHead = false;
  let seenList = false;
  let seenCheckAnchors = false;
  let seenJson = false;
  let listOnly = false;
  let checkAnchorsOnly = false;
  let asJson = false;
  const selectedIds = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) usage(`unexpected positional argument: ${a}`);
    if (!KNOWN_FLAGS.has(a)) usage(`unknown flag: ${a}`);
    if (a === "--list") {
      if (seenList) usage("duplicate --list");
      seenList = true;
      listOnly = true;
    } else if (a === "--check-anchors") {
      if (seenCheckAnchors) usage("duplicate --check-anchors");
      seenCheckAnchors = true;
      checkAnchorsOnly = true;
    } else if (a === "--json") {
      if (seenJson) usage("duplicate --json");
      seenJson = true;
      asJson = true;
    } else if (a === "--root") {
      if (seenRoot) usage("duplicate --root");
      seenRoot = true;
      const v = argv[++i];
      if (!v || !v.trim() || v.startsWith("--")) usage("--root requires a path");
      root = resolve(v);
    } else if (a === "--manifest") {
      if (seenManifest) usage("duplicate --manifest");
      seenManifest = true;
      const v = argv[++i];
      if (!v || !v.trim() || v.startsWith("--")) usage("--manifest requires a JSON file path");
      manifestPath = resolve(v);
    } else if (a === "--record") {
      if (seenRecord) usage("duplicate --record");
      seenRecord = true;
      const v = argv[++i];
      if (!v || !v.trim() || v.startsWith("-")) usage("--record requires a file path");
      recordPath = resolve(v);
    } else if (a === "--verify") {
      if (seenVerify) usage("duplicate --verify");
      seenVerify = true;
      const v = argv[++i];
      if (!v || !v.trim() || v.startsWith("-")) usage("--verify requires a receipt JSON file path");
      verifyPath = resolve(v);
    } else if (a === "--head") {
      if (seenHead) usage("duplicate --head");
      seenHead = true;
      const v = argv[++i];
      if (!v || !v.trim() || v.startsWith("-")) usage("--head requires a git commit ref");
      headRef = v.trim();
    } else if (a === "--pin") {
      const v = argv[++i];
      if (!v || !v.trim() || v.startsWith("--")) usage("--pin requires one or more pin ids");
      const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0) usage("--pin requires at least one non-empty pin id");
      for (const id of ids) selectedIds.push(id);
    }
  }
  if (headRef && !verifyPath) usage("--head requires --verify");
  if (verifyPath && recordPath) usage("--verify cannot be combined with --record");
  if (verifyPath && listOnly) usage("--verify cannot be combined with --list");
  if (verifyPath && checkAnchorsOnly) usage("--verify cannot be combined with --check-anchors");
  if (verifyPath && selectedIds.length > 0) usage("--verify cannot be combined with --pin");
  if (listOnly && checkAnchorsOnly) usage("--list cannot be combined with --check-anchors");
  if (listOnly && recordPath) usage("--record cannot be combined with --list");
  return { root, manifestPath, recordPath, verifyPath, headRef, listOnly, checkAnchorsOnly, asJson, selectedIds };
}

function runVerify(opts, allPins) {
  if (!existsSync(opts.verifyPath)) usage(`receipt file not found: ${opts.verifyPath}`);
  let st;
  try {
    st = statSync(opts.verifyPath);
  } catch {
    usage(`receipt file not found: ${opts.verifyPath}`);
  }
  if (!st.isFile()) usage(`receipt path is not a regular file: ${opts.verifyPath}`);

  let receipt;
  try {
    receipt = JSON.parse(readFileSync(opts.verifyPath, "utf8"));
  } catch (e) {
    usage(`invalid receipt JSON (${opts.verifyPath}): ${e?.message || e}`);
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    usage(`receipt must be a JSON object: ${opts.verifyPath}`);
  }

  let expectedHead = null;
  if (opts.headRef) {
    const r = spawnSync("git", ["rev-parse", "--verify", `${opts.headRef}^{commit}`], {
      cwd: opts.root,
      encoding: "utf8",
      timeout: 5_000,
    });
    const sha = !r.error && r.status === 0 ? String(r.stdout || "").trim() : "";
    if (!SHA_RE.test(sha)) usage(`invalid --head ref: ${opts.headRef}`);
    expectedHead = sha;
  }

  const expectedDigest = pinsDigest(allPins);
  const findings = [];

  if (receipt.schema !== RECEIPT_SCHEMA || receipt.gate !== "G5") {
    findings.push({ kind: "bad-schema", detail: `expected schema=${RECEIPT_SCHEMA} gate=G5, got schema=${receipt.schema} gate=${receipt.gate}` });
  }
  if (receipt.mode !== "run") {
    findings.push({ kind: "bad-mode", detail: `expected mode="run", got ${JSON.stringify(receipt.mode)}` });
  }
  if (!isValidIso8601Timestamp(receipt.recorded_at)) {
    findings.push({ kind: "bad-recorded-at", detail: `invalid ISO 8601 recorded_at timestamp: ${String(receipt.recorded_at)}` });
  }
  if (receipt.ok !== true) {
    findings.push({ kind: "not-ok", detail: `receipt.ok must be true, got ${JSON.stringify(receipt.ok)}` });
  }
  if (receipt.worktree_dirty !== false) {
    findings.push({ kind: "dirty-worktree", detail: `release receipt requires worktree_dirty=false, got ${JSON.stringify(receipt.worktree_dirty)}` });
  }
  if (typeof receipt.head_sha !== "string" || !SHA_RE.test(receipt.head_sha)) {
    findings.push({ kind: "head-mismatch", detail: `invalid 40-hex head_sha: ${String(receipt.head_sha)}` });
  } else if (expectedHead && receipt.head_sha.toLowerCase() !== expectedHead.toLowerCase()) {
    findings.push({ kind: "head-mismatch", detail: `expected head ${expectedHead}, receipt has ${receipt.head_sha}` });
  }
  if (receipt.pins_sha256 !== expectedDigest) {
    findings.push({ kind: "pins-digest-mismatch", detail: `expected pins_sha256 ${expectedDigest}, got ${String(receipt.pins_sha256)}` });
  }

  const expectedIds = new Set(allPins.map((p) => p.id));
  const seen = new Set();
  if (!Array.isArray(receipt.pins)) {
    findings.push({ kind: "bad-pins", detail: "receipt.pins must be an array" });
  } else {
    if (receipt.total !== allPins.length || receipt.killed !== allPins.length) {
      findings.push({
        kind: "count-mismatch",
        detail: `expected killed=${allPins.length} total=${allPins.length}, got killed=${String(receipt.killed)} total=${String(receipt.total)}`,
      });
    }
    for (const row of receipt.pins) {
      const id = typeof row?.id === "string" ? row.id : "";
      if (!expectedIds.has(id)) {
        findings.push({ kind: "unexpected-pin", detail: `unexpected pin result: ${id || "<empty>"}` });
        continue;
      }
      if (seen.has(id)) {
        findings.push({ kind: "duplicate-pin", detail: `duplicate pin result: ${id}` });
        continue;
      }
      seen.add(id);
      if (row.ok !== true || row.status !== "killed" || row.restored !== true) {
        findings.push({
          kind: "pin-not-killed",
          detail: `pin ${id} not verified killed+restored (ok=${String(row.ok)}, status=${String(row.status)}, restored=${String(row.restored)})`,
        });
      }
    }
    for (const pin of allPins) {
      if (!seen.has(pin.id)) {
        findings.push({ kind: "missing-pin", detail: `missing pin result: ${pin.id}` });
      }
    }
  }

  const ok = findings.length === 0;
  const out = {
    schema: RECEIPT_SCHEMA,
    gate: "G5",
    mode: "verify",
    ok,
    receipt_path: opts.verifyPath,
    head_sha: typeof receipt.head_sha === "string" ? receipt.head_sha : null,
    expected_head: expectedHead,
    expected_pins_sha256: expectedDigest,
    pins_verified: seen.size,
    findings,
    verified_at: new Date().toISOString(),
  };
  if (opts.asJson) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(`mutation-pins --verify (G5): ${ok ? "OK" : "FAIL"} (${seen.size}/${allPins.length} pins, ${findings.length} finding(s))`);
    for (const f of findings) console.error(`  ✗ [${f.kind}] ${f.detail}`);
  }
  process.exit(ok ? 0 : 1);
}

function loadPins(manifestPath) {
  if (!manifestPath) return DEFAULT_PINS;
  let raw;
  try { raw = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch (e) { usage(`failed to read manifest ${manifestPath}: ${e.message}`); }
  const pins = Array.isArray(raw) ? raw : raw?.pins;
  if (!Array.isArray(pins) || pins.length === 0) usage("manifest must be a non-empty pin array or { pins: [...] }");
  for (const p of pins) {
    if (!p || typeof p.id !== "string" || !p.id || typeof p.file !== "string" || typeof p.anchor !== "string" || typeof p.replacement !== "string") {
      usage("each pin requires string id, file, anchor, replacement");
    }
    if (typeof p.testFile !== "string" && !Array.isArray(p.testCmd)) {
      usage(`pin ${p.id} requires testFile or testCmd`);
    }
  }
  return pins;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const allPins = loadPins(opts.manifestPath);
  if (opts.verifyPath) {
    runVerify(opts, allPins);
  }
  const byId = new Map(allPins.map((p) => [p.id, p]));
  let pins = allPins;
  if (opts.selectedIds.length > 0) {
    for (const id of opts.selectedIds) {
      if (!byId.has(id)) usage(`unknown pin id: ${id} (available: ${[...byId.keys()].join(", ")})`);
    }
    pins = [...new Set(opts.selectedIds)].map((id) => byId.get(id));
  }

  if (opts.listOnly) {
    const rows = pins.map(({ id, issue, file, testFile, testName, rebuild, summary }) => ({
      id, issue: issue || "", file, testFile: testFile || null, testName: testName || null, rebuild: Boolean(rebuild), summary: summary || "",
    }));
    if (opts.asJson) console.log(JSON.stringify({ gate: "G5", mode: "list", pins: rows }, null, 2));
    else for (const r of rows) console.log(`  ${r.id} (${r.issue || "-"})  ${r.file}  →  ${r.testFile || "<custom>"}`);
    process.exit(0);
  }

  // Guard --record against colliding with any pin target file, testFile, or manifest.
  if (opts.recordPath) {
    const protectedCandidates = [];
    if (opts.manifestPath) protectedCandidates.push(opts.manifestPath);
    for (const pin of pins) {
      const fAbs = insideRoot(opts.root, pin.file);
      if (fAbs) protectedCandidates.push(fAbs);
      if (pin.testFile) {
        const tAbs = insideRoot(opts.root, pin.testFile);
        if (tAbs) protectedCandidates.push(tAbs);
      }
    }
    if (protectedCandidates.some((cand) => isSameFilePath(opts.recordPath, cand))) {
      usage("--record path must not collide with any pin target file, testFile, or manifest");
    }
  }

  const gitState = readGitState(opts.root);
  const manifestSource = opts.manifestPath ?? "builtin";
  const digest = pinsDigest(pins);
  const mode = opts.checkAnchorsOnly ? "check-anchors" : "run";

  if (opts.recordPath) {
    activeRecordContext = {
      recordPath: opts.recordPath,
      asJson: opts.asJson,
      mode,
      head_sha: gitState.head_sha,
      worktree_dirty: gitState.worktree_dirty,
      worktree_dirty_files: gitState.worktree_dirty_files,
      manifest_source: manifestSource,
      pins_sha256: digest,
    };
    // Invalidate any stale receipt at recordPath BEFORE reading targets or running checks.
    const startAt = new Date().toISOString();
    const inProgress = {
      schema: RECEIPT_SCHEMA,
      gate: "G5",
      mode,
      status: "in-progress",
      recorded_at: startAt,
      at: startAt,
      head_sha: gitState.head_sha,
      worktree_dirty: gitState.worktree_dirty,
      worktree_dirty_files: gitState.worktree_dirty_files,
      manifest_source: manifestSource,
      pins_sha256: digest,
      ok: false,
      error: "G5 run in progress (not completed)",
    };
    try {
      writeOrInvalidateReceipt(opts.recordPath, inProgress);
    } catch (e) {
      const failReport = {
        ...inProgress,
        status: "record-error",
        ok: false,
        record_error: String(e?.message || e),
      };
      delete failReport.error;
      if (opts.asJson) console.log(JSON.stringify(failReport, null, 2));
      else console.error(`mutation-pins: failed to initialize receipt ${opts.recordPath}: ${failReport.record_error}`);
      process.exit(1);
    }
  }

  // Validate target paths & anchor uniqueness up front.
  const anchorChecks = pins.map((pin) => {
    const fileAbs = insideRoot(opts.root, pin.file);
    if (!fileAbs) return { id: pin.id, file: pin.file, ok: false, reason: "file path escapes root" };
    if (!existsSync(fileAbs)) return { id: pin.id, file: pin.file, ok: false, reason: "target file missing" };
    if (pin.testFile) {
      const testAbs = insideRoot(opts.root, pin.testFile);
      if (!testAbs) return { id: pin.id, file: pin.file, ok: false, reason: "testFile path escapes root" };
      if (!existsSync(testAbs)) return { id: pin.id, file: pin.file, ok: false, reason: `testFile missing: ${pin.testFile}` };
    }
    const content = readFileSync(fileAbs, "utf8");
    const hits = countOccurrences(content, pin.anchor);
    if (hits !== 1) return { id: pin.id, file: pin.file, ok: false, hits, reason: hits === 0 ? "anchor not found" : `anchor ambiguous (${hits} hits)` };
    if (pin.anchor === pin.replacement) return { id: pin.id, file: pin.file, ok: false, hits, reason: "replacement equals anchor (no-op mutant)" };
    return { id: pin.id, file: pin.file, ok: true, hits: 1, fileAbs };
  });

  if (opts.checkAnchorsOnly) {
    const now = new Date().toISOString();
    const dirtyRefused = Boolean(opts.recordPath && gitState.worktree_dirty === true);
    let ok = anchorChecks.every((c) => c.ok) && !dirtyRefused;
    const report = {
      schema: RECEIPT_SCHEMA,
      gate: "G5",
      mode: "check-anchors",
      recorded_at: now,
      at: now,
      head_sha: gitState.head_sha,
      worktree_dirty: gitState.worktree_dirty,
      worktree_dirty_files: gitState.worktree_dirty_files,
      manifest_source: manifestSource,
      pins_sha256: digest,
      ok,
      ...(dirtyRefused ? { dirty_worktree_refused: true, reason: "dirty worktree: tracked files have uncommitted changes; refusing ok:true receipt for head_sha" } : {}),
      checks: anchorChecks.map(({ fileAbs: _ignore, ...rest }) => rest),
    };
    if (opts.recordPath) {
      try {
        writeOrInvalidateReceipt(opts.recordPath, report);
      } catch (e) {
        ok = false;
        report.ok = false;
        report.record_error = String(e?.message || e);
      }
    }
    if (opts.asJson) console.log(JSON.stringify(report, null, 2));
    else {
      for (const c of report.checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.id}  ${c.file}${c.ok ? "" : ` — ${c.reason}`}`);
      if (dirtyRefused) console.error(`mutation-pins: dirty worktree (${gitState.worktree_dirty_files.join(", ")}) — refusing ok:true receipt for ${gitState.head_sha}`);
      if (report.record_error) console.error(`mutation-pins: failed to write receipt ${opts.recordPath}: ${report.record_error}`);
      else if (opts.recordPath) console.log(`  ~ receipt recorded: ${opts.recordPath}`);
      console.log(`mutation-pins: anchor check ${ok ? "OK" : "FAIL"} (${report.checks.length} pin(s)) (G5)`);
    }
    process.exit(ok ? 0 : 1);
  }

  // Child commands run asynchronously via spawn so SIGINT/SIGTERM handlers fire
  // immediately (including Ctrl-C sent to the whole process group). The handler
  // forwards the signal to the active child and lets the per-pin finally block
  // restore original bytes, verify sha256, rebuild if needed, emit runner-error,
  // and exit with 130 (SIGINT) / 143 (SIGTERM).
  let activeMutation = null;
  const onSignal = (sig) => {
    if (!interruptedSignal) interruptedSignal = sig;
    if (activeChild) {
      try { activeChild.kill(sig); } catch {}
    }
  };
  const onExitFallback = () => {
    if (activeMutation && !activeMutation.restored) {
      try {
        writeFileSync(activeMutation.fileAbs, activeMutation.originalBuf);
        activeMutation.restored = true;
      } catch {}
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("exit", onExitFallback);

  const vitestEntry = resolveVitestEntry(opts.root);
  const results = [];
  for (let i = 0; i < pins.length; i += 1) {
    if (interruptedSignal) break;
    const pin = pins[i];
    const check = anchorChecks[i];
    const t0 = Date.now();
    if (!check.ok) {
      results.push({ id: pin.id, issue: pin.issue || "", file: pin.file, status: "anchor-error", ok: false, reason: check.reason, ms: Date.now() - t0 });
      continue;
    }

    // For rebuild pins, build the unmodified tree before running baseline so
    // clean checkouts (without dist/bundle) never silently skip baseline tests.
    if (pin.rebuild) {
      const preBuild = await runPinRebuild(opts.root, pin);
      if (interruptedSignal) {
        results.push({
          id: pin.id, issue: pin.issue || "", file: pin.file, status: "runner-error", ok: false,
          phase: "pre-baseline", signal: interruptedSignal, error: `interrupted by signal ${interruptedSignal}`,
          restored: true, ms: Date.now() - t0,
        });
        break;
      }
      if (preBuild.signal || preBuild.error || preBuild.rc !== 0) {
        results.push({
          id: pin.id, issue: pin.issue || "", file: pin.file, status: "rebuild-failed", ok: false,
          phase: "pre-baseline", rebuild_rc: preBuild.rc, signal: preBuild.signal, error: preBuild.error,
          tail: tail(preBuild.output), ms: Date.now() - t0,
        });
        continue;
      }
    }

    const baseline = await runPinTest(opts.root, pin, { collectVitestJson: true });
    const pinVitestField = baseline.vitestEntry ? { vitest_entry: baseline.vitestEntry } : {};
    if (interruptedSignal) {
      results.push({
        id: pin.id, issue: pin.issue || "", file: pin.file, ...pinVitestField, status: "runner-error", ok: false,
        phase: "baseline", signal: interruptedSignal, error: `interrupted by signal ${interruptedSignal}`,
        restored: true, ms: Date.now() - t0,
      });
      break;
    }
    if (baseline.signal || baseline.error) {
      results.push({
        id: pin.id, issue: pin.issue || "", file: pin.file, ...pinVitestField, status: "runner-error", ok: false,
        phase: "baseline", baseline_rc: baseline.rc, signal: baseline.signal, error: baseline.error,
        tail: tail(baseline.output), ms: Date.now() - t0,
      });
      continue;
    }
    if (baseline.rc !== 0) {
      results.push({
        id: pin.id, issue: pin.issue || "", file: pin.file, ...pinVitestField, status: "baseline-failed", ok: false,
        baseline_rc: baseline.rc, error: baseline.error, tail: tail(baseline.output), ms: Date.now() - t0,
      });
      continue;
    }
    if ("vitestReport" in baseline) {
      const passed = baseline.vitestReport?.numPassedTests;
      if (typeof passed !== "number" || passed <= 0) {
        results.push({
          id: pin.id, issue: pin.issue || "", file: pin.file, ...pinVitestField, status: "baseline-failed", ok: false,
          baseline_rc: 0, num_passed: typeof passed === "number" ? passed : 0,
          reason: "baseline executed 0 passed tests (all skipped or empty run)",
          tail: tail(baseline.output), ms: Date.now() - t0,
        });
        continue;
      }
    }

    const originalBuf = readFileSync(check.fileAbs);
    const originalSha = sha256(originalBuf);
    const originalText = originalBuf.toString("utf8");
    const mutatedText = originalText.replace(pin.anchor, () => pin.replacement);
    let rebuilt = false;
    let wroteMutant = false;
    let restoredOk = false;
    let restoreError = null;
    let outcome = null;
    const mutationState = { fileAbs: check.fileAbs, originalBuf, restored: false };

    try {
      activeMutation = mutationState;
      writeFileSync(check.fileAbs, mutatedText, "utf8");
      wroteMutant = true;
      if (pin.rebuild) {
        rebuilt = true;
        const b = await runPinRebuild(opts.root, pin);
        if (interruptedSignal) {
          outcome = { status: "runner-error", ok: false, phase: "mutant-rebuild", signal: interruptedSignal, error: `interrupted by signal ${interruptedSignal}`, tail: tail(b.output) };
        } else if (b.signal || b.error || b.rc !== 0) {
          outcome = { status: "rebuild-failed", ok: false, phase: "mutant", rebuild_rc: b.rc, signal: b.signal, error: b.error, tail: tail(b.output) };
        }
      }
      if (!outcome && !interruptedSignal) {
        const mutRun = await runPinTest(opts.root, pin, { collectVitestJson: true });
        if (interruptedSignal) {
          outcome = { status: "runner-error", ok: false, phase: "mutant", mutant_rc: mutRun.rc, signal: interruptedSignal, error: `interrupted by signal ${interruptedSignal}`, tail: tail(mutRun.output) };
        } else if (mutRun.signal || mutRun.error) {
          outcome = { status: "runner-error", ok: false, phase: "mutant", mutant_rc: mutRun.rc, signal: mutRun.signal, error: mutRun.error, tail: tail(mutRun.output) };
        } else if ("vitestReport" in mutRun) {
          const failed = mutRun.vitestReport?.numFailedTests;
          if (mutRun.rc === 0) {
            outcome = { status: "survived", ok: false, baseline_rc: 0, mutant_rc: 0, num_failed: typeof failed === "number" ? failed : null, tail: tail(mutRun.output) };
          } else if (typeof failed === "number" && failed > 0) {
            outcome = { status: "killed", ok: true, baseline_rc: 0, mutant_rc: mutRun.rc, num_failed: failed };
          } else {
            outcome = { status: "runner-error", ok: false, phase: "mutant", baseline_rc: 0, mutant_rc: mutRun.rc,
              error: `mutant Vitest exited ${mutRun.rc} with no failing tests (${failed ?? "missing"} in its JSON report)`, tail: tail(mutRun.output) };
          }
        } else if (mutRun.rc !== 0) {
          outcome = { status: "killed", ok: true, baseline_rc: 0, mutant_rc: mutRun.rc };
        } else {
          outcome = { status: "survived", ok: false, baseline_rc: 0, mutant_rc: 0, tail: tail(mutRun.output) };
        }
      } else if (!outcome && interruptedSignal) {
        outcome = { status: "runner-error", ok: false, phase: "mutant", signal: interruptedSignal, error: `interrupted by signal ${interruptedSignal}` };
      }
    } catch (e) {
      outcome = { status: "runner-error", ok: false, phase: wroteMutant ? "mutant" : "mutate-write", error: String(e?.message || e) };
    } finally {
      try {
        const currentSha = sha256(readFileSync(check.fileAbs));
        if (wroteMutant || currentSha !== originalSha) {
          writeFileSync(check.fileAbs, originalBuf);
        }
        mutationState.restored = true;
        const afterSha = sha256(readFileSync(check.fileAbs));
        restoredOk = afterSha === originalSha;
        if (!restoredOk) restoreError = `restored sha256 mismatch (${afterSha} !== ${originalSha})`;
        if (rebuilt) {
          // Use sync rebuild during restore so an in-flight SIGINT/SIGTERM does not
          // leave dist/bundle built from the mutated source.
          const rb = runPinRebuildSync(opts.root, pin);
          if (rb.signal || rb.error || rb.rc !== 0) {
            restoredOk = false;
            restoreError = `post-restore rebuild failed (rc=${rb.rc}${rb.signal ? `, signal=${rb.signal}` : ""}): ${tail(rb.output, 200)}`;
          }
        }
      } catch (e) {
        restoredOk = false;
        restoreError = String(e?.message || e);
      } finally {
        if (activeMutation === mutationState) activeMutation = null;
      }
    }

    if (!restoredOk) {
      results.push({
        id: pin.id, issue: pin.issue || "", file: pin.file, ...pinVitestField,
        status: "restore-failed", ok: false, restored: false, error: restoreError, ms: Date.now() - t0,
      });
    } else {
      results.push({
        id: pin.id, issue: pin.issue || "", file: pin.file, ...pinVitestField,
        ...outcome, restored: true, ms: Date.now() - t0,
      });
    }
    if (interruptedSignal) break;
  }

  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  process.off("exit", onExitFallback);

  const now = new Date().toISOString();
  const dirtyRefused = Boolean(opts.recordPath && gitState.worktree_dirty === true);
  let ok = !interruptedSignal && !dirtyRefused && results.length > 0 && results.every((r) => r.ok && r.restored !== false);
  const report = {
    schema: RECEIPT_SCHEMA,
    gate: "G5",
    mode: "run",
    recorded_at: now,
    at: now,
    head_sha: gitState.head_sha,
    worktree_dirty: gitState.worktree_dirty,
    worktree_dirty_files: gitState.worktree_dirty_files,
    manifest_source: manifestSource,
    pins_sha256: digest,
    ok,
    ...(dirtyRefused ? { dirty_worktree_refused: true, reason: "dirty worktree: tracked files have uncommitted changes; refusing ok:true receipt for head_sha" } : {}),
    killed: results.filter((r) => r.status === "killed").length,
    total: results.length,
    ...(vitestEntry ? { vitest_entry: vitestEntry } : {}),
    ...(interruptedSignal ? { interrupted_signal: interruptedSignal } : {}),
    pins: results,
  };
  if (opts.recordPath) {
    try {
      writeOrInvalidateReceipt(opts.recordPath, report);
    } catch (e) {
      ok = false;
      report.ok = false;
      report.record_error = String(e?.message || e);
    }
  }
  if (opts.asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const r of results) {
      const mark = r.ok ? "✓" : "✗";
      console.log(`  ${mark} ${r.id} (${r.issue || "-"})  [${r.status}]  ${r.ms}ms${r.reason ? ` — ${r.reason}` : r.error ? ` — ${r.error}` : ""}`);
    }
    if (dirtyRefused) console.error(`mutation-pins: dirty worktree (${gitState.worktree_dirty_files.join(", ")}) — refusing ok:true receipt for ${gitState.head_sha}`);
    if (report.record_error) console.error(`mutation-pins: failed to write receipt ${opts.recordPath}: ${report.record_error}`);
    else if (opts.recordPath) console.log(`  ~ receipt recorded: ${opts.recordPath}`);
    console.log(`mutation-pins: ${report.killed}/${report.total} KILLED — ${ok ? "PASS" : "FAIL"} (G5)`);
  }
  if (interruptedSignal) {
    process.exit(interruptedSignal === "SIGINT" ? 130 : 143);
  }
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  const errMsg = String(err?.message || err);
  if (activeRecordContext?.recordPath) {
    const now = new Date().toISOString();
    const fatalReport = {
      schema: RECEIPT_SCHEMA,
      gate: "G5",
      mode: activeRecordContext.mode,
      status: "fatal-error",
      recorded_at: now,
      at: now,
      head_sha: activeRecordContext.head_sha,
      worktree_dirty: activeRecordContext.worktree_dirty,
      worktree_dirty_files: activeRecordContext.worktree_dirty_files,
      manifest_source: activeRecordContext.manifest_source,
      pins_sha256: activeRecordContext.pins_sha256,
      ok: false,
      error: errMsg,
    };
    try { writeOrInvalidateReceipt(activeRecordContext.recordPath, fatalReport); } catch {}
  }
  if (RAW_JSON_MODE) {
    console.log(JSON.stringify({ error: `mutation-pins: fatal error: ${errMsg}` }));
  } else {
    console.error(`mutation-pins: fatal error: ${String(err?.stack || err)}`);
  }
  process.exit(1);
});
