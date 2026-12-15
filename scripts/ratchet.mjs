#!/usr/bin/env node
/**
 * Ratchet 门禁 —— 只降不升的度量闸。
 *
 * 背景：测量一旦存在，就只能往好的方向走。任何一次「这次先慢一点/大一点」的放行，
 * 都会变成下一次比较的基准。所以这里把三条可机械测量的指标钉在 ratchet-baseline.json：
 *
 *   bundle_bytes    发布目录 dist/bundle/ 全部文件字节数（确定值，容差 2%）
 *   web_dist_bytes  dist/apps/web/dist 的字节数合计（确定值，容差 2%）
 *   cold_start_ms   `--version` 冷启动最小值（预热 2 次不计 + 7 次取最小；超容差延迟复测一次；容差 30%，按平台分基线 by_platform[platform]，无平台项时回退顶层 value）
 *
 * 变好：提示收紧，基线不动；显式 `--write --reason "<裁定>: <归因>"` 落盘（G6 归因；冷启动仅更新当前宿主平台项，不覆盖其他平台；`--platform <异平台>` 仅用于只读比对，禁止与 `--write` 联用）。
 * 变坏：超容差即失败（rc=1），要么优化，要么显式 `--write --reason "<裁定>: <归因>"` 认账重设基线（G6 归因）。
 *
 * 不测墙钟总量（单测总时长）——并行负载下它测的是机器忙闲，不是产品快慢；
 * 与墙钟不相关的测量点一律先修测量方式再上闸（评测文章的反面教训）。
 *
 * 用法：node scripts/ratchet.mjs [--write --reason "<ruling>: <why>" [--metric <key>]] [--platform <os>] [--json]
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url)); // #267: decode %XX path escapes (8.3 short name, spaces, non-ASCII)
const BASELINE = join(ROOT, "ratchet-baseline.json");
const BUNDLE = join(ROOT, "dist/bundle");
const BIN = join(BUNDLE, "bin.cjs");
const WEB = join(ROOT, "dist/apps/web/dist");

const args = process.argv.slice(2);
const write = args.includes("--write");
const asJson = args.includes("--json");
// #385: allow explicit --platform <os> override for deterministic cross-platform testing;
// reject missing/duplicate/invalid values or prototype keys before touching bundle or baseline.
const platformIdx = args.indexOf("--platform");
const platformRaw = platformIdx >= 0 ? args[platformIdx + 1] ?? "" : "";
const platformFormat = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
if (
  platformIdx >= 0 &&
  (platformIdx !== args.lastIndexOf("--platform") ||
    !platformFormat.test(platformRaw) ||
    RESERVED_KEYS.has(platformRaw))
) {
  console.error("ratchet: --platform requires one valid platform name (e.g. win32, linux, darwin)");
  process.exit(2);
}
const platform = platformIdx >= 0 ? platformRaw : process.platform;
if (write && platformIdx >= 0 && platform !== process.platform) {
  console.error(
    `ratchet: --platform ${platform} cannot be combined with --write on host platform ${process.platform} (--platform is read-only for cross-platform comparison)`
  );
  process.exit(2);
}
// G6（roadmap/#96 条目 5）：先校验裁定号和增量归因，再测量或写入。
// 校验格式，不查询裁定是否存在；_attribution 保留原始理由。
const reasonIdx = args.indexOf("--reason");
const reason = reasonIdx >= 0 ? args[reasonIdx + 1] ?? "" : "";
const reasonFormat = /^(?:#[1-9][0-9]*|(?:d|direct)-[0-9a-f]{8,64})[ \t]*:[ \t]*\S/i;
if (write && (reasonIdx !== args.lastIndexOf("--reason") || !reasonFormat.test(reason.trim()))) {
  console.error('ratchet: --write requires one --reason "<ruling id>: <attribution>" (G6; e.g. "#83: bundle +6.2 KB; drift ~14.6 KB")');
  process.exit(2);
}

function dirBytes(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    total += st.isDirectory() ? dirBytes(p) : st.size;
  }
  return total;
}

function coldStartMs() {
  // 预热两次不计入：干净检出（新 worktree / 新机器）首次触碰 bundle 与 node_modules
  // 会被杀毒扫描与磁盘冷缓存放大成一次性成本，那不是产品变慢。否则同一 commit
  // 在主树 held、在干净检出 regressed，闸门测的是「路径新不新」而不是「启动快不快」。
  //
  // 取最小值而非中位数：启动耗时存在可达下界，负载尖峰只会抬高个别样本（实测同一
  // commit 在 464–634ms 间摆动，中位数会被三五个尖峰顶穿 30% 容差）。真正的产品
  // 回归会把最小值一起抬上去——最小值是「最理想条件下仍然要花多久」，噪声方向是
  // 单侧的，所以这里用它。预热两次是为了让 JIT 与页缓存之外的首次系统调用也落位。
  for (let i = 0; i < 2; i++) {
    const warm = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
    if (warm.status !== 0) throw new Error(`cold start warmup failed: ${warm.stderr || warm.status}`);
  }
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.status !== 0) throw new Error(`cold start probe failed: ${r.stderr || r.status}`);
    samples.push(dt);
  }
  return Math.round(Math.min(...samples));
}

const METRICS = [
  { key: "bundle_bytes", label: "bundle payload (dist/bundle)", measure: () => dirBytes(BUNDLE), toleranceRel: 0.02, method: "sum-file-sizes-recursive", perPlatform: false },
  { key: "web_dist_bytes", label: "web dist (dist/apps/web/dist)", measure: () => dirBytes(WEB), toleranceRel: 0.02, method: "sum-file-sizes-recursive", perPlatform: false },
  {
    key: "cold_start_ms",
    label: "cold start (--version, min of 7)",
    measure: coldStartMs,
    toleranceRel: 0.3,
    retryOnRegression: true,
    method: "warm2-min7-retry-once",
    perPlatform: true,
  },
];

function resolveBaseline(entry, m, plat) {
  if (m.perPlatform) {
    const byPlatform = entry?.by_platform;
    if (byPlatform && typeof byPlatform === "object" && Object.hasOwn(byPlatform, plat)) {
      const platVal = byPlatform[plat]?.value;
      if (typeof platVal === "number" && Number.isFinite(platVal)) {
        return { base: platVal, baseSource: plat };
      }
    }
    if (typeof entry?.value === "number" && Number.isFinite(entry.value)) {
      return { base: entry.value, baseSource: "default" };
    }
    return { base: undefined, baseSource: null };
  }
  const val = entry?.value;
  return { base: typeof val === "number" && Number.isFinite(val) ? val : undefined, baseSource: null };
}

function writeMetricEntry(prevEntry, m, value, plat, now) {
  if (!m.perPlatform) {
    return { ...prevEntry, value, tolerance_rel: m.toleranceRel, measured_at: now, method: m.method };
  }
  const prevByPlatform =
    prevEntry?.by_platform && typeof prevEntry.by_platform === "object" ? { ...prevEntry.by_platform } : {};
  prevByPlatform[plat] = { value, measured_at: now, method: m.method };
  const fallbackValue = typeof prevEntry?.value === "number" && Number.isFinite(prevEntry.value) ? prevEntry.value : value;
  return {
    ...prevEntry,
    value: fallbackValue,
    tolerance_rel: m.toleranceRel,
    measured_at: prevEntry?.measured_at ?? now,
    method: m.method,
    by_platform: prevByPlatform,
  };
}

const metricIdx = args.indexOf("--metric");
const metricKey = args[metricIdx + 1];
const selectedMetric = metricIdx < 0 ? undefined : METRICS.find((m) => m.key === metricKey);
if (args.some((arg) => arg.startsWith("--metric=")) ||
    (metricIdx >= 0 && (!write || metricIdx !== args.lastIndexOf("--metric") || !selectedMetric))) {
  console.error(`ratchet: --metric requires --write and one metric key (${METRICS.map((m) => m.key).join(", ")})`);
  process.exit(2);
}

// A typo must not broaden a scoped relock into a full baseline write.
if (write) {
  const flags = new Set(["--write", "--json"]);
  const options = new Set(["--reason", "--platform", "--metric"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options.has(arg)) {
      i++; // The recognized option and its value have already been validated above.
    } else if (!flags.has(arg)) {
      console.error(`ratchet: unrecognized argument with --write: ${arg}`);
      process.exit(2);
    }
  }
}

if (selectedMetric?.key !== "web_dist_bytes" && !existsSync(BIN)) {
  console.error("ratchet: 缺少 dist/bundle/bin.cjs —— 先 pnpm build");
  process.exit(1);
}

const previous = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : null;
if (selectedMetric && !previous?.metrics) {
  console.error("ratchet: --metric requires an existing baseline; use --write to seed all metrics");
  process.exit(1);
}
const metrics = previous?.metrics ? { ...previous.metrics } : {};
const report = [];
let failed = false;

for (const m of selectedMetric ? [selectedMetric] : METRICS) {
  const { base, baseSource } = resolveBaseline(metrics[m.key], m, platform);
  const tolerance = base === undefined ? 0 : Math.max(0, Math.round(base * m.toleranceRel));
  const platMeta = m.perPlatform ? { platform, base_source: baseSource } : {};
  let value = m.measure();
  let retried = false;

  // 时间型指标允许一次复测：在测完 494 例单测、demo、契约审计之后，机器可能还处在
  // 回收负载里，7 个连续样本一起被拖慢。真实回归两次都慢，噪声只会命中一次。
  if (!write && base !== undefined && value > base + tolerance && m.retryOnRegression) {
    retried = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    value = Math.min(value, m.measure());
  }

  const now = new Date().toISOString();
  if (base === undefined) {
    metrics[m.key] = writeMetricEntry(metrics[m.key], m, value, platform, now);
    report.push({ metric: m.key, label: m.label, value, base: null, status: "seeded", ...platMeta });
    continue;
  }

  if (write) {
    // 作者席显式认账 / 度量方法变更后的重烘：adopt 本次测量值并盖上 method 戳。
    // 重烘必须连 held 项一起写——否则同一份基线里新旧尺子的读数混住（r27 P3④：
    // 旧冷启动基线烘于 median-of-5，改成 min-of-7 后余量只剩十几毫秒）。
    // 按平台度量的指标只更新当前平台（by_platform[platform]），不覆盖其他平台基线。
    const status = value > base + tolerance ? "accepted" : value < base ? "tightened" : "rebaked";
    metrics[m.key] = writeMetricEntry(metrics[m.key], m, value, platform, now);
    report.push({ metric: m.key, label: m.label, value, base, tolerance, status, ...platMeta });
    continue;
  }

  if (value > base + tolerance) {
    failed = true;
    report.push({ metric: m.key, label: m.label, value, base, tolerance, status: "regressed", retried, ...platMeta });
    continue;
  }

  if (value < base) {
    metrics[m.key] = writeMetricEntry(metrics[m.key], m, value, platform, now);
    report.push({ metric: m.key, label: m.label, value, base, tolerance, status: "tightened", retried, ...platMeta });
    continue;
  }

  report.push({ metric: m.key, label: m.label, value, base, tolerance, status: "held", retried, ...platMeta });
}

const next = selectedMetric ? { ...previous, _attribution: reason, metrics } : {
  version: 1,
  node: process.version,
  platform,
  measured_at: new Date().toISOString(),
  ...(write ? { _attribution: reason } : {}),
  ...(previous?._note ? { _note: previous._note } : {}), // G6 复核：--write 不丢已有 _note
  metrics,
};

// Persist the baseline only when asked. Tightening used to be written back
// implicitly, which made a *measurement* mutate a tracked file: `pnpm test`
// (and any publish hook that runs it) left the tree dirty mid-release, and
// `pnpm publish` then refused with ERR_PNPM_GIT_UNCLEAN. A gate that changes
// what it measures is not a gate — `--write` is the operator's signature.
if (write) {
  writeFileSync(BASELINE, JSON.stringify(next, null, 2) + "\n", "utf8");
}
const tightened = report.filter((r) => r.status === "tightened").length;
if (tightened > 0 && !write) {
  console.log(`\nratchet: ${tightened} metric(s) measured tighter than the baseline — run \`node scripts/ratchet.mjs --write --reason "<ruling>: <why>"\` to lock them in (baseline left untouched)`);
}
// A missing baseline (fresh checkout, new metric) used to be measured and then
// silently dropped: nothing failed, nothing was written, and the next run
// repeated the same no-op. Name the state and the command that fixes it.
const seeded = report.filter((r) => r.status === "seeded").length;
if (seeded > 0 && !write) {
  console.log(`ratchet: ${seeded} metric(s) had no baseline — run \`node scripts/ratchet.mjs --write --reason "<ruling>: <why>"\` to seed the ratchet`);
}

if (asJson) {
  console.log(JSON.stringify({ ok: !failed, baseline: BASELINE, report }, null, 2));
} else {
  for (const r of report) {
    const mark = r.status === "regressed" ? "✗" : r.status === "held" ? "·" : r.status === "accepted" ? "!" : r.status === "rebaked" ? "~" : "✓";
    const delta = r.base === null ? "seed" : r.status === "tightened" ? `${r.base} → ${r.value}` : r.status === "regressed" ? `${r.base} → ${r.value} (tolerance +${r.tolerance})` : r.status === "accepted" ? `${r.base} → ${r.value} (accepted)` : String(r.value);
    const displayLabel = r.platform ? `${r.label} [${r.platform}]` : r.label;
    console.log(`  ${mark} ${displayLabel.padEnd(48)} ${delta}  [${r.status}]`);
  }
  if (selectedMetric) {
    console.log(`\nratchet: 已重锁 ${selectedMetric.key}`);
  } else {
    console.log(failed ? "\nratchet: 指标回归 —— 优化，或显式 --write --reason '<ruling>: <why>' 认账重设基线（G6 归因）" : "\nratchet: 全部指标未退化");
  }
}

process.exit(failed ? 1 : 0);
