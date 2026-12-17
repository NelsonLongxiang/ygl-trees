#!/usr/bin/env node
/**
 * G2 全量 diff 门（roadmap #96 条目 G2）——把「快审/双审盖章前读完整 diff，按 grep 过滤过的行
 * 不算读过（PR#140 事故）」变成可审计、防抽读、防陈旧头的机器校验回执与复核器。
 *
 * 用法：
 *   node scripts/full-diff-gate.mjs <range> [--reviewer <name>] [--record <file.json>] [--allow-empty] [--json]
 *   node scripts/full-diff-gate.mjs --verify <receipt.json> [--head <ref>] [--base <ref>] [--require-reviewer] [--allow-empty] [--json]
 *
 * <range> 支持 `base..head`（两点）、`base...head`（三点，自动取 merge-base）或单提交 `<sha>`（取 sha^..sha）。
 * rc：0 通过/已生成；1 校验失败或空 diff（未带 --allow-empty）；2 用法错误/坏参数/坏引用/坏 JSON。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SCHEMA = "ygl-g2-full-diff/1";
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHA_RE = /^[0-9a-f]{40}$/;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const VALID_RANGE_MODES = new Set(["two-dot", "three-dot", "single"]);
const MAX_BUF = 64 * 1024 * 1024;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function usage(msg) {
  if (msg) console.error(`full-diff-gate: ${msg}`);
  console.error(
    "usage:\n" +
    "  node scripts/full-diff-gate.mjs <range> [--reviewer <name>] [--record <file.json>] [--allow-empty] [--cwd <dir>] [--json]\n" +
    "  node scripts/full-diff-gate.mjs --verify <receipt.json> [--head <ref>] [--base <ref>] [--require-reviewer] [--allow-empty] [--cwd <dir>] [--json]"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    range: "",
    verify: "",
    reviewer: "",
    record: "",
    head: "",
    base: "",
    cwd: process.cwd(),
    allowEmpty: false,
    requireReviewer: false,
    json: false,
  };
  const seenFlags = new Set();
  const markFlag = (flag) => {
    if (seenFlags.has(flag)) usage(`duplicate flag: ${flag}`);
    seenFlags.add(flag);
  };
  const needVal = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.trim() === "" || v.startsWith("-")) usage(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") { markFlag(a); opts.json = true; }
    else if (a === "--allow-empty") { markFlag(a); opts.allowEmpty = true; }
    else if (a === "--require-reviewer") { markFlag(a); opts.requireReviewer = true; }
    else if (a === "--verify") { markFlag(a); opts.verify = needVal("--verify", i); i++; }
    else if (a === "--reviewer") { markFlag(a); opts.reviewer = needVal("--reviewer", i); i++; }
    else if (a === "--record") { markFlag(a); opts.record = needVal("--record", i); i++; }
    else if (a === "--head") { markFlag(a); opts.head = needVal("--head", i); i++; }
    else if (a === "--base") { markFlag(a); opts.base = needVal("--base", i); i++; }
    else if (a === "--cwd") { markFlag(a); opts.cwd = resolve(needVal("--cwd", i)); i++; }
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else {
      if (a.trim() === "") usage("empty positional argument");
      if (opts.range) usage(`unexpected extra positional argument: ${a}`);
      opts.range = a;
    }
  }
  if (opts.verify && opts.range) usage("cannot combine <range> with --verify");
  if (!opts.verify && !opts.range) usage("missing <range> or --verify <receipt.json>");
  if (opts.verify && opts.record) usage("cannot combine --verify with --record");
  if (opts.verify && opts.reviewer) usage("cannot combine --verify with --reviewer");
  if (!opts.verify && (opts.head || opts.base || opts.requireReviewer)) {
    usage("--head, --base, and --require-reviewer are only valid with --verify");
  }
  let cwdStat;
  try {
    cwdStat = statSync(opts.cwd);
  } catch {
    usage(`invalid --cwd directory: ${opts.cwd}`);
  }
  if (!cwdStat.isDirectory()) usage(`invalid --cwd directory: ${opts.cwd}`);
  return opts;
}

function gitBuf(cwd, args) {
  return execFileSync("git", args, { cwd, maxBuffer: MAX_BUF, stdio: ["ignore", "pipe", "pipe"] });
}

function gitText(cwd, args) {
  return gitBuf(cwd, args).toString("utf8");
}

function revParseCommit(cwd, ref) {
  try {
    const out = gitText(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
    if (!SHA_RE.test(out)) return null;
    return out;
  } catch {
    return null;
  }
}

function resolveRange(cwd, range) {
  if (range.includes("...")) {
    const parts = range.split("...");
    if (parts.length !== 2 || !parts[0] || !parts[1]) usage(`malformed three-dot range: ${range}`);
    const left = revParseCommit(cwd, parts[0]);
    const head = revParseCommit(cwd, parts[1]);
    if (!left) usage(`invalid base ref: ${parts[0]}`);
    if (!head) usage(`invalid head ref: ${parts[1]}`);
    let base;
    try {
      base = gitText(cwd, ["merge-base", left, head]).trim();
    } catch {
      usage(`no merge-base between ${parts[0]} and ${parts[1]}`);
    }
    return { range_mode: "three-dot", base_sha: base, head_sha: head };
  }
  if (range.includes("..")) {
    const parts = range.split("..");
    if (parts.length !== 2 || !parts[0] || !parts[1]) usage(`malformed two-dot range: ${range}`);
    const base = revParseCommit(cwd, parts[0]);
    const head = revParseCommit(cwd, parts[1]);
    if (!base) usage(`invalid base ref: ${parts[0]}`);
    if (!head) usage(`invalid head ref: ${parts[1]}`);
    return { range_mode: "two-dot", base_sha: base, head_sha: head };
  }
  const head = revParseCommit(cwd, range);
  if (!head) usage(`invalid commit ref: ${range}`);
  const parent = revParseCommit(cwd, `${head}^`);
  return { range_mode: "single", base_sha: parent || EMPTY_TREE_SHA, head_sha: head };
}

function parseNameStatusZ(buf) {
  const tokens = buf.toString("utf8").split("\0");
  if (tokens.length && tokens[tokens.length - 1] === "") tokens.pop();
  const entries = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const old_path = tokens[i++];
      const path = tokens[i++];
      entries.push({ status: status[0], old_path, path });
    } else {
      const path = tokens[i++];
      entries.push({ status: status[0], old_path: null, path });
    }
  }
  return entries;
}

function parseNumstatZ(buf) {
  const tokens = buf.toString("utf8").split("\0");
  if (tokens.length && tokens[tokens.length - 1] === "") tokens.pop();
  const map = new Map();
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i++];
    if (!tok) break;
    const tab1 = tok.indexOf("\t");
    const tab2 = tok.indexOf("\t", tab1 + 1);
    const addRaw = tok.slice(0, tab1);
    const delRaw = tok.slice(tab1 + 1, tab2);
    const rest = tok.slice(tab2 + 1);
    let path = rest;
    if (rest === "") {
      // Rename/copy entry in --numstat -z: "<add>\t<del>\t\0<old>\0<new>\0"
      i++; // skip old_path
      path = tokens[i++];
    }
    const binary = addRaw === "-" || delRaw === "-";
    map.set(path, {
      additions: binary ? 0 : Number(addRaw),
      deletions: binary ? 0 : Number(delRaw),
      binary,
    });
  }
  return map;
}

// Pin every user-configurable git diff knob & clone-dependent abbrev length so patch bytes & SHA-256 hashes are identical across clones/configs (#435 review).
const GIT_CANONICAL_CONFIG = [
  "-c",
  "core.quotePath=true",
  "-c",
  "diff.suppressBlankEmpty=false",
  "-c",
  "diff.indentHeuristic=true",
  "-c",
  "diff.submodule=short",
];

const DIFF_CANONICAL_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--diff-algorithm=myers",
  "-U3",
  "--no-relative",
  "-M50%",
  "--full-index",
  "--inter-hunk-context=0",
  "-O/dev/null",
];

function computeFullDiff(cwd, baseSha, headSha) {
  const diffPrefix = [...GIT_CANONICAL_CONFIG, "diff", ...DIFF_CANONICAL_FLAGS];
  const baseArgs = [...diffPrefix, baseSha, headSha];
  const statusEntries = parseNameStatusZ(gitBuf(cwd, [...baseArgs, "--name-status", "-z"]));
  const numstatMap = parseNumstatZ(gitBuf(cwd, [...baseArgs, "--numstat", "-z"]));

  const sorted = [...statusEntries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = sorted.map((e) => {
    const stat = numstatMap.get(e.path) || { additions: 0, deletions: 0, binary: false };
    const pathArgs = e.old_path ? [e.old_path, e.path] : [e.path];
    const patchBuf = gitBuf(cwd, [...diffPrefix, "--binary", baseSha, headSha, "--", ...pathArgs]);
    return {
      path: e.path,
      ...(e.old_path ? { old_path: e.old_path } : {}),
      status: e.status,
      additions: stat.additions,
      deletions: stat.deletions,
      binary: stat.binary,
      patch_bytes: patchBuf.length,
      patch_sha256: sha256(patchBuf),
    };
  });

  const rawPatch = gitBuf(cwd, [...diffPrefix, "--binary", baseSha, headSha]);
  const summary = {
    files_changed: files.length,
    total_additions: files.reduce((n, f) => n + f.additions, 0),
    total_deletions: files.reduce((n, f) => n + f.deletions, 0),
    binary_files: files.filter((f) => f.binary).length,
    total_patch_bytes: rawPatch.length,
  };

  return {
    files,
    summary,
    diff_sha256: sha256(Buffer.from(JSON.stringify(files), "utf8")),
    raw_diff_sha256: sha256(rawPatch),
  };
}

function writeAtomicJson(filePath, data) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmp, abs);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
  return abs;
}

function runRecord(opts) {
  const resolved = resolveRange(opts.cwd, opts.range);
  const diff = computeFullDiff(opts.cwd, resolved.base_sha, resolved.head_sha);

  if (diff.files.length === 0 && !opts.allowEmpty) {
    const err = `empty diff for ${opts.range} (${resolved.base_sha.slice(0, 8)}..${resolved.head_sha.slice(0, 8)}); pass --allow-empty if intentional`;
    if (opts.json) console.log(JSON.stringify({ gate: "G2", ok: false, error: err }, null, 2));
    else console.error(`full-diff-gate: ${err}`);
    process.exit(1);
  }

  const receipt = {
    schema: SCHEMA,
    gate: "G2",
    recorded_at: new Date().toISOString(),
    reviewer: opts.reviewer || "",
    range: opts.range,
    range_mode: resolved.range_mode,
    base_sha: resolved.base_sha,
    head_sha: resolved.head_sha,
    diff_sha256: diff.diff_sha256,
    raw_diff_sha256: diff.raw_diff_sha256,
    summary: diff.summary,
    files: diff.files,
  };

  let recordPath = null;
  if (opts.record) recordPath = writeAtomicJson(opts.record, receipt);

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...(recordPath ? { record_path: recordPath } : {}), receipt }, null, 2));
  } else {
    console.log(
      `full-diff-gate (G2): ${resolved.base_sha.slice(0, 8)}..${resolved.head_sha.slice(0, 8)} ` +
      `files=${diff.summary.files_changed} +${diff.summary.total_additions}/-${diff.summary.total_deletions} ` +
      `bytes=${diff.summary.total_patch_bytes} sha256=${diff.diff_sha256.slice(0, 12)}`
    );
    for (const f of diff.files) {
      const label = f.old_path ? `${f.old_path} -> ${f.path}` : f.path;
      console.log(`  ${f.status}  +${f.additions}/-${f.deletions}  ${f.patch_sha256.slice(0, 12)}  ${label}`);
    }
    if (recordPath) console.log(`  recorded: ${recordPath}`);
  }
  process.exit(0);
}

function runVerify(opts) {
  const receiptPath = resolve(opts.verify);
  if (!existsSync(receiptPath)) usage(`receipt file not found: ${receiptPath}`);
  let receiptStat;
  try {
    receiptStat = statSync(receiptPath);
  } catch {
    usage(`receipt file not found: ${receiptPath}`);
  }
  if (!receiptStat.isFile()) usage(`receipt path is not a regular file: ${receiptPath}`);
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (e) {
    usage(`invalid receipt JSON (${receiptPath}): ${e?.message || e}`);
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    usage(`receipt must be a JSON object: ${receiptPath}`);
  }

  const findings = [];
  if (receipt.schema !== SCHEMA || receipt.gate !== "G2") {
    findings.push({ kind: "bad-schema", detail: `expected schema=${SCHEMA} gate=G2, got schema=${receipt.schema} gate=${receipt.gate}` });
  }
  if (typeof receipt.range_mode !== "string" || !VALID_RANGE_MODES.has(receipt.range_mode)) {
    findings.push({ kind: "bad-range-mode", detail: `expected range_mode in two-dot|three-dot|single, got ${String(receipt.range_mode)}` });
  }
  if (typeof receipt.recorded_at !== "string" || !ISO_8601_RE.test(receipt.recorded_at) || Number.isNaN(Date.parse(receipt.recorded_at))) {
    findings.push({ kind: "bad-recorded-at", detail: `invalid ISO 8601 recorded_at timestamp: ${String(receipt.recorded_at)}` });
  }
  if (opts.requireReviewer && (!receipt.reviewer || typeof receipt.reviewer !== "string" || !receipt.reviewer.trim())) {
    findings.push({ kind: "missing-reviewer", detail: "reviewer field is required by --require-reviewer" });
  }

  const baseValid = typeof receipt.base_sha === "string" && SHA_RE.test(receipt.base_sha);
  const headValid = typeof receipt.head_sha === "string" && SHA_RE.test(receipt.head_sha);
  if (!baseValid || !headValid) {
    findings.push({ kind: "bad-sha", detail: `invalid 40-hex base_sha/head_sha` });
  }

  let wantHead = null;
  if (opts.head) {
    wantHead = revParseCommit(opts.cwd, opts.head);
    if (!wantHead) usage(`invalid --head ref: ${opts.head}`);
    if (receipt.head_sha !== wantHead) {
      findings.push({ kind: "head-mismatch", expected: wantHead, actual: receipt.head_sha });
    }
  }
  if (opts.base) {
    const wantBaseRaw = revParseCommit(opts.cwd, opts.base);
    if (!wantBaseRaw) usage(`invalid --base ref: ${opts.base}`);
    const targetHead = wantHead || (headValid && revParseCommit(opts.cwd, receipt.head_sha) ? receipt.head_sha : null);
    if (receipt.range_mode === "three-dot" && targetHead) {
      let mergedBase = null;
      try {
        mergedBase = gitText(opts.cwd, ["merge-base", wantBaseRaw, targetHead]).trim();
      } catch {
        mergedBase = null;
      }
      if (!mergedBase || !SHA_RE.test(mergedBase)) {
        findings.push({ kind: "base-mismatch", expected: null, actual: receipt.base_sha, detail: "no merge-base between --base and head" });
      } else if (receipt.base_sha !== mergedBase) {
        findings.push({ kind: "base-mismatch", expected: mergedBase, actual: receipt.base_sha });
      }
    } else if (receipt.base_sha !== wantBaseRaw) {
      findings.push({ kind: "base-mismatch", expected: wantBaseRaw, actual: receipt.base_sha });
    }
  }

  let filesVerified = 0;
  if (baseValid && headValid) {
    const baseExists = receipt.base_sha === EMPTY_TREE_SHA || !!revParseCommit(opts.cwd, receipt.base_sha);
    const headExists = !!revParseCommit(opts.cwd, receipt.head_sha);
    if (!baseExists || !headExists) {
      findings.push({ kind: "missing-commit", detail: `base_sha or head_sha not found in repository` });
    } else if (!Array.isArray(receipt.files)) {
      findings.push({ kind: "bad-files", detail: "receipt.files must be an array" });
    } else {
      const live = computeFullDiff(opts.cwd, receipt.base_sha, receipt.head_sha);
      if (live.files.length === 0 && !opts.allowEmpty) {
        findings.push({ kind: "empty-diff", detail: "verified diff is empty; pass --allow-empty if intentional" });
      }
      const liveByPath = new Map(live.files.map((f) => [f.path, f]));
      const seen = new Set();
      const duplicates = [];
      const extra = [];
      for (const rf of receipt.files) {
        const p = String(rf?.path ?? "");
        if (seen.has(p)) duplicates.push(p);
        seen.add(p);
        const lf = liveByPath.get(p);
        if (!lf) {
          extra.push(p);
          continue;
        }
        const badFields = [];
        for (const k of ["status", "old_path", "additions", "deletions", "binary", "patch_bytes", "patch_sha256"]) {
          if ((rf?.[k] ?? undefined) !== (lf[k] ?? undefined)) badFields.push(k);
        }
        if (badFields.length) findings.push({ kind: "file-mismatch", path: p, fields: badFields });
        else filesVerified++;
      }
      const missing = live.files.filter((lf) => !seen.has(lf.path)).map((lf) => lf.path);
      if (missing.length) findings.push({ kind: "missing-files", files: missing });
      if (extra.length) findings.push({ kind: "extra-files", files: extra });
      if (duplicates.length) findings.push({ kind: "duplicate-files", files: duplicates });
      if (receipt.diff_sha256 !== live.diff_sha256) {
        findings.push({ kind: "digest-mismatch", field: "diff_sha256", expected: live.diff_sha256, actual: receipt.diff_sha256 });
      }
      if (receipt.raw_diff_sha256 !== live.raw_diff_sha256) {
        findings.push({ kind: "digest-mismatch", field: "raw_diff_sha256", expected: live.raw_diff_sha256, actual: receipt.raw_diff_sha256 });
      }
      const s = receipt.summary || {};
      const badSummary = Object.keys(live.summary).filter((k) => s[k] !== live.summary[k]);
      if (badSummary.length) findings.push({ kind: "summary-mismatch", fields: badSummary });
    }
  }

  const ok = findings.length === 0;
  if (opts.json) {
    console.log(JSON.stringify({
      gate: "G2",
      mode: "verify",
      ok,
      receipt_path: receiptPath,
      base_sha: receipt.base_sha || "",
      head_sha: receipt.head_sha || "",
      reviewer: receipt.reviewer || "",
      files_verified: filesVerified,
      findings,
    }, null, 2));
  } else {
    for (const f of findings) console.error(`  ✗ [${f.kind}] ${JSON.stringify(f)}`);
    console.log(
      ok
        ? `full-diff-gate (G2): verified ${filesVerified} file(s) on ${String(receipt.base_sha).slice(0, 8)}..${String(receipt.head_sha).slice(0, 8)} (complete full diff)`
        : `full-diff-gate (G2): ${findings.length} finding(s) — full diff receipt failed verification`
    );
  }
  process.exit(ok ? 0 : 1);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.verify) runVerify(opts);
else runRecord(opts);
