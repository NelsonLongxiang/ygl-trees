#!/usr/bin/env bash
# G1 离线门（roadmap/#96 条目 1）——干净克隆 + 无凭证环境跑完整 pnpm test。
# 判据：env -i 剥离一切凭据环境变量；install 阶段保留宿主 HOME 以复用本机 pnpm store，
# test 阶段将 HOME（及 Windows USERPROFILE）切至本轮隔离空目录、TMPDIR 切至本轮隔离临时目录
# （阻断 ~/.vercel.ai-gateway.env 与 ~/.ygl-trees 泄漏），install rc0 + pnpm test rc0。任何失败 rc≠0。
# 用法：bash scripts/offline-gate.sh [ref] [--record <path>] [--json]     # 缺省 HEAD
set -uo pipefail

CALLER_PWD="$(pwd)"
REF=""
RECORD_ARG=""
JSON_OUT=0
usage() {
  echo "usage: bash scripts/offline-gate.sh [ref] [--record <path>] [--json]" >&2
  exit 2
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --json)
      JSON_OUT=1
      shift
      ;;
    --record)
      if [ -n "$RECORD_ARG" ] || [ "$#" -lt 2 ] || [ -z "$2" ] || [[ "$2" == -* ]]; then
        usage
      fi
      RECORD_ARG="$2"
      shift 2
      ;;
    -*)
      echo "offline-gate: unknown flag $1" >&2
      usage
      ;;
    *)
      if [ -n "$REF" ]; then
        echo "offline-gate: unexpected extra argument $1" >&2
        usage
      fi
      REF="$1"
      shift
      ;;
  esac
done
[ -n "$REF" ] || REF="HEAD"

RECORD_ABS=""
if [ -n "$RECORD_ARG" ]; then
  RECORD_ABS="$(node -e 'const path=require("node:path");console.log(path.resolve(process.argv[1],process.argv[2]))' "$CALLER_PWD" "$RECORD_ARG")" || exit 2
fi

START_MS=""
if [ -n "$RECORD_ABS" ] || [ "$JSON_OUT" = "1" ]; then
  START_MS="$(node -e 'console.log(Date.now())')"
fi
COMMIT=""
TSDOWN_CONFIG=""

log() {
  if [ "$JSON_OUT" = "1" ]; then
    printf '%s\n' "$*" >&2
  else
    printf '%s\n' "$*"
  fi
}

emit_receipt() {
  local ok_flag="$1" exit_code="$2" failed_step="$3"
  if [ -z "$RECORD_ABS" ] && [ "$JSON_OUT" != "1" ]; then
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [ref, commit, okStr, exitStr, failedStep, tsdownCfg, startMsStr, recordAbs, jsonOut] = process.argv.slice(1);
    const startMs = Number(startMsStr);
    const payload = {
      gate: "G1",
      ref,
      commit: /^[0-9a-f]{40}$/.test(commit) ? commit : null,
      ok: okStr === "true",
      exit_code: Number(exitStr),
      failed_step: failedStep || null,
      tsdown_config: tsdownCfg || null,
      node_version: process.version,
      platform: process.platform,
      duration_ms: Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0,
      at: new Date().toISOString(),
    };
    const text = JSON.stringify(payload, null, 2) + "\n";
    if (recordAbs) {
      fs.mkdirSync(path.dirname(recordAbs), { recursive: true });
      const tmp = recordAbs + ".tmp-" + process.pid;
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, recordAbs);
    }
    if (jsonOut === "1") process.stdout.write(text);
  ' "$REF" "$COMMIT" "$ok_flag" "$exit_code" "$failed_step" "$TSDOWN_CONFIG" "$START_MS" "$RECORD_ABS" "$JSON_OUT"
}

cd "$(dirname "$0")/.." || { emit_receipt false 1 "chdir"; exit 1; }
WORK_PARENT="$(pwd -P)/tmp"
mkdir -p "$WORK_PARENT" || { echo "✗ cannot create work parent directory" >&2; emit_receipt false 1 "work_dir"; exit 1; }
WORK="$(mktemp -d "$WORK_PARENT/offline-gate.XXXXXX")" || { echo "✗ cannot create work directory" >&2; emit_receipt false 1 "work_dir"; exit 1; }
[[ "$WORK" == "$WORK_PARENT/offline-gate."* && "${WORK##*/}" =~ ^offline-gate[.][[:alnum:]]{6}$ && -d "$WORK" ]] || { echo "✗ invalid work directory" >&2; emit_receipt false 1 "work_dir"; exit 1; }
trap 'rm -rf -- "$WORK"' EXIT
CLEAN_HOME="$WORK/home"
CLEAN_TMP="$WORK/tmp"
mkdir -p "$CLEAN_HOME" "$CLEAN_TMP" || { echo "✗ cannot create isolated home/tmp directory" >&2; emit_receipt false 1 "work_dir"; exit 1; }
NATIVE_CLEAN_HOME="$(node -e 'console.log(require("node:path").resolve(process.argv[1]))' "$CLEAN_HOME")" || { log "✗ cannot resolve isolated home"; emit_receipt false 1 "work_dir"; exit 1; }
NATIVE_CLEAN_TMP="$(node -e 'console.log(require("node:path").resolve(process.argv[1]))' "$CLEAN_TMP")" || { log "✗ cannot resolve isolated tmp"; emit_receipt false 1 "work_dir"; exit 1; }
log "offline-gate: cloning $REF into $WORK"
REPO_TOP="$(git rev-parse --show-toplevel)" || { log "✗ clone failed"; emit_receipt false 1 "clone"; exit 1; }
git clone -q "$REPO_TOP" "$WORK/repo" || { log "✗ clone failed"; emit_receipt false 1 "clone"; exit 1; }
git -C "$WORK/repo" checkout -q "$REF" || { log "✗ checkout $REF failed"; emit_receipt false 1 "checkout"; exit 1; }
if [ -n "$RECORD_ABS" ] || [ "$JSON_OUT" = "1" ]; then
  COMMIT="$(git -C "$WORK/repo" rev-parse HEAD 2>/dev/null || true)"
  if ! [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
    COMMIT="$(git -C "$REPO_TOP" rev-parse "${REF}^{commit}" 2>/dev/null || true)"
  fi
fi
cd "$WORK/repo" || { emit_receipt false 1 "chdir"; exit 1; }
# 干净环境：
# - install 阶段保留宿主 HOME/USERPROFILE/LOCALAPPDATA/APPDATA 以复用本机 pnpm store/cache，
#   同时经 env -i 剥掉一切 YGL_*、AI_GATEWAY_* 等凭据变量；
# - test 阶段将 HOME（及 Windows USERPROFILE）切到本轮隔离空目录 $WORK/home，
#   并将 TMPDIR（及 Windows TMP/TEMP）指向 $WORK/tmp，彻底阻断 ~/.vercel.ai-gateway.env
#   与 ~/.ygl-trees 等宿主主目录凭据/状态泄漏进 pnpm test。
run_clean_install() {
  # #98 家族第三例（验证席 direct-f720918e）：Windows PATH 含空格，字符串拼 env 会被拆参。
  # 正解：**数组**传参——每个 NAME=VALUE 是一个元素，不经 word splitting。
  local -a args=("HOME=$HOME" "PATH=$PATH" "TMPDIR=$NATIVE_CLEAN_TMP")
  local v val
  for v in SYSTEMROOT SystemRoot COMSPEC PATHEXT NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE USERPROFILE LOCALAPPDATA APPDATA; do
    eval "val=\${$v:-}"
    [ -n "$val" ] && args+=("$v=$val")
  done
  [ -n "${TMP:-}" ] && args+=("TMP=$NATIVE_CLEAN_TMP")
  [ -n "${TEMP:-}" ] && args+=("TEMP=$NATIVE_CLEAN_TMP")
  env -i "${args[@]}" bash -c "$1"
}
run_clean_test() {
  local -a args=("HOME=$NATIVE_CLEAN_HOME" "PATH=$PATH" "TMPDIR=$NATIVE_CLEAN_TMP")
  local v val
  for v in SYSTEMROOT SystemRoot COMSPEC PATHEXT NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE LOCALAPPDATA APPDATA; do
    eval "val=\${$v:-}"
    [ -n "$val" ] && args+=("$v=$val")
  done
  [ -n "${USERPROFILE:-}" ] && args+=("USERPROFILE=$NATIVE_CLEAN_HOME")
  [ -n "${TMP:-}" ] && args+=("TMP=$NATIVE_CLEAN_TMP")
  [ -n "${TEMP:-}" ] && args+=("TEMP=$NATIVE_CLEAN_TMP")
  env -i "${args[@]}" bash -c "$1"
}
log "offline-gate: env -i install --frozen-lockfile"
if [ "$JSON_OUT" = "1" ]; then
  run_clean_install "pnpm install --frozen-lockfile" >&2 || { log "✗ offline install failed (G1)"; emit_receipt false 1 "install"; exit 1; }
else
  run_clean_install "pnpm install --frozen-lockfile" || { log "✗ offline install failed (G1)"; emit_receipt false 1 "install"; exit 1; }
fi
log "offline-gate: env -i pnpm test (full chain)"
TEST_LOG="$WORK/g1-test.log"
if [ "$JSON_OUT" = "1" ]; then
  run_clean_test "node -e 'const fs = require(\"node:fs\"), path = require(\"node:path\"); const root = fs.realpathSync(\".\"), config = fs.realpathSync(\"./tsdown.config.mjs\"); const script = require(\"./package.json\").scripts[\"build:bundle:only\"]; if (!script.startsWith(\"tsdown --config ./tsdown.config.mjs \") || path.relative(root, config) !== \"tsdown.config.mjs\") throw new Error(\"G1 requires repository-owned tsdown config\"); console.log(\"offline-gate: tsdown config: \" + config)' && pnpm test" 2>&1 | tee "$TEST_LOG" >&2
  TEST_RC=$?
else
  run_clean_test "node -e 'const fs = require(\"node:fs\"), path = require(\"node:path\"); const root = fs.realpathSync(\".\"), config = fs.realpathSync(\"./tsdown.config.mjs\"); const script = require(\"./package.json\").scripts[\"build:bundle:only\"]; if (!script.startsWith(\"tsdown --config ./tsdown.config.mjs \") || path.relative(root, config) !== \"tsdown.config.mjs\") throw new Error(\"G1 requires repository-owned tsdown config\"); console.log(\"offline-gate: tsdown config: \" + config)' && pnpm test" | tee "$TEST_LOG"
  TEST_RC=$?
fi
TSDOWN_CONFIG="$(sed -n 's/^offline-gate: tsdown config: //p' "$TEST_LOG" | tail -1)"
if [ "$TEST_RC" != "0" ]; then
  log "✗ offline pnpm test failed (G1)"
  emit_receipt false 1 "test"
  exit 1
fi
log "✓ offline-gate: $REF clean under env -i (G1)"
emit_receipt true 0 ""
