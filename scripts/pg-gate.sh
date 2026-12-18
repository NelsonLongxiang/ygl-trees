#!/usr/bin/env bash
# G7 真 PG 矩阵门（roadmap/#96 条目 6；总工裁 direct-2c7c431a：本地 docker 门，非 GitHub Actions）。
# 起 pinned postgres:16 容器 → B8 真库零跳过 → 固定 npm SQLite 黄金 → dual-backend-matrix --strict → 清理。
# 发版必跑；结果（rc、腿、镜像 tag/digest）贴进发布记录。"矩阵绿"是发布收口条件的一部分。
# 用法：bash scripts/pg-gate.sh [--record <path>] [--json]
set -uo pipefail

CALLER_PWD="$(pwd)"
RECORD_ARG=""
JSON_OUT=0
JSON_MODE=0
for arg in "$@"; do
  if [ "$arg" = "--json" ]; then
    JSON_MODE=1
    break
  fi
done

usage_error() {
  local msg="$1"
  if [ "$JSON_MODE" = "1" ]; then
    printf '{"error":"pg-gate: %s"}\n' "$msg"
  else
    printf 'pg-gate: %s\n' "$msg" >&2
    printf 'usage: bash scripts/pg-gate.sh [--record <path>] [--json]\n' >&2
  fi
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --json)
      if [ "$JSON_OUT" = "1" ]; then
        usage_error "duplicate flag: --json"
      fi
      JSON_OUT=1
      shift
      ;;
    --record)
      if [ -n "$RECORD_ARG" ] || [ "$#" -lt 2 ] || [ -z "${2//[[:space:]]/}" ] || [[ "$2" == -* ]]; then
        usage_error "--record requires one output file path"
      fi
      RECORD_ARG="$2"
      shift 2
      ;;
    --record=*)
      usage_error "--record requires a separate path argument"
      ;;
    -*)
      usage_error "unknown flag (expected --json or --record <path>)"
      ;;
    *)
      usage_error "unexpected positional argument (expected only --json or --record <path>)"
      ;;
  esac
done

is_valid_registry_domain() {
  local LC_ALL=C
  local domain="$1"
  local host="$domain"
  if [[ "$domain" == *:* ]]; then
    host="${domain%%:*}"
    local rport="${domain#*:}"
    if [ -z "$host" ] || [ -z "$rport" ] || [[ "$rport" == *:* ]]; then
      return 1
    fi
    if ! [[ "$rport" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$rport" -gt 65535 ]; then
      return 1
    fi
  fi
  [[ "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]]
}

is_valid_repo_component() {
  local LC_ALL=C
  local comp="$1"
  [[ "$comp" =~ ^[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*$ ]]
}

is_valid_pg_image() {
  local LC_ALL=C
  local img="$1"
  if [ -z "$img" ] || [[ "$img" =~ [[:space:]] ]] || [[ "$img" == *"://"* ]] || [[ "$img" == /* ]] || [[ "$img" == */ ]] || [[ "$img" == *//* ]]; then
    return 1
  fi
  local name_part="$img"
  local has_digest=0
  if [[ "$img" == *@* ]]; then
    local digest_part="${img#*@}"
    name_part="${img%%@*}"
    if [ -z "$name_part" ] || [[ "$digest_part" == *@* ]] || ! [[ "$digest_part" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      return 1
    fi
    has_digest=1
  fi
  local last_seg="${name_part##*/}"
  if [ -z "$last_seg" ]; then
    return 1
  fi
  local repo_name="$name_part"
  local has_tag=0
  if [[ "$last_seg" == *:* ]]; then
    local repo_last="${last_seg%%:*}"
    local tag_seg="${last_seg#*:}"
    if [ -z "$repo_last" ] || [ -z "$tag_seg" ] || [[ "$tag_seg" == *:* ]]; then
      return 1
    fi
    if ! [[ "$tag_seg" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]]; then
      return 1
    fi
    local tag_lower
    tag_lower="$(printf '%s' "$tag_seg" | tr '[:upper:]' '[:lower:]')"
    if [ "$tag_lower" = "latest" ]; then
      return 1
    fi
    if [[ "$name_part" == */* ]]; then
      repo_name="${name_part%/*}/${repo_last}"
    else
      repo_name="$repo_last"
    fi
    has_tag=1
  fi
  if [ "$has_tag" != "1" ] && [ "$has_digest" != "1" ]; then
    return 1
  fi
  local IFS='/'
  local segs=()
  read -r -a segs <<< "$repo_name"
  local seg_count="${#segs[@]}"
  if [ "$seg_count" -eq 0 ]; then
    return 1
  fi
  local start_idx=0
  if [ "$seg_count" -ge 2 ] && { [[ "${segs[0]}" == *.* ]] || [[ "${segs[0]}" == *:* ]] || [ "${segs[0]}" = "localhost" ]; }; then
    if ! is_valid_registry_domain "${segs[0]}"; then
      return 1
    fi
    start_idx=1
  fi
  if [ "$start_idx" -ge "$seg_count" ]; then
    return 1
  fi
  local i
  for (( i = start_idx; i < seg_count; i++ )); do
    if ! is_valid_repo_component "${segs[$i]}"; then
      return 1
    fi
  done
  return 0
}

if [ "${PG_IMAGE+set}" = "set" ]; then
  if ! is_valid_pg_image "$PG_IMAGE"; then
    usage_error "PG_IMAGE must be a valid image reference with a pinned tag (not :latest) or @sha256:<64-hex> digest"
  fi
else
  PG_IMAGE="postgres:16.4-alpine"   # 钉装：镜像 tag 显式记录，漂移即换门
fi

if [ "${PG_PORT+set}" = "set" ]; then
  if ! [[ "$PG_PORT" =~ ^(0|[1-9][0-9]{0,4})$ ]] || [ "$PG_PORT" -gt 65535 ]; then
    usage_error "PG_PORT must be 0 or an integer port 1-65535"
  fi
else
  PG_PORT="0"
fi

RECORD_ABS=""
if [ -n "$RECORD_ARG" ]; then
  RECORD_ABS="$(node -e 'const path=require("node:path");console.log(path.resolve(process.argv[1],process.argv[2]))' "$CALLER_PWD" "$RECORD_ARG")" || usage_error "--record path could not be resolved"
  if [ -d "$RECORD_ABS" ]; then
    usage_error "--record path must be a regular file, not a directory"
  fi
fi

cd "$(dirname "$0")/.."

START_MS=""
if [ -n "$RECORD_ABS" ] || [ "$JSON_OUT" = "1" ]; then
  START_MS="$(node -e 'console.log(Date.now())')"
fi
HEAD_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
IMAGE_DIGEST=""
ST_BUILD="not-run"
ST_B8_PG="not-run"
ST_B8_SQLITE="not-run"
ST_SEED_INIT="not-run"
ST_SEED_MIGRATE="not-run"
ST_MATRIX="not-run"
RECEIPT_EMITTED=0
B8_PG_SUMMARY=""
B8_SQLITE_SUMMARY=""

log() {
  if [ "$JSON_OUT" = "1" ]; then
    printf '%s\n' "$*" >&2
  else
    printf '%s\n' "$*"
  fi
}

if [ "$JSON_OUT" = "1" ]; then
  run_stage() { "$@" >&2; }
else
  run_stage() { "$@"; }
fi

capture_b8_summary() {
  local stage="$1" flag="$2" summary
  summary="$(node scripts/dual-backend-matrix.mjs "$flag" --json)" || return $?
  node -e '
    const [stage, text] = process.argv.slice(1);
    try {
      const s = JSON.parse(text);
      const r = s[stage];
      if (!r || !Number.isSafeInteger(r.passed) || r.passed < 1 || r.skipped !== 0 ||
          typeof s.report !== "string" || !s.report.replaceAll("\\", "/").match(/^tmp\/b8-(?:pg|sqlite)-gate-[^/]+\/vitest\.json$/)) throw Error();
      if (stage === "b8_pg" && (!Number.isSafeInteger(r.files) || r.files < 1 ||
          !Number.isSafeInteger(r.offline) || r.offline < 0)) throw Error();
      if (stage === "b8_sqlite_golden" && (r.passed !== 1 || !s.baseline?.version ||
          !/^[0-9a-f]{64}$/.test(s.baseline.bundle_sha256) || !/^[0-9a-f]{64}$/.test(s.baseline.tar_sha256))) throw Error();
      process.stdout.write(JSON.stringify(s));
    } catch {
      process.stderr.write("pg-gate: invalid or missing " + stage + " summary\n");
      process.exitCode = 1;
    }
  ' "$stage" "$summary"
}

emit_receipt() {
  local ok_flag="$1" exit_code="$2" failed_stage="$3"
  if [ "$RECEIPT_EMITTED" = "1" ]; then
    return 0
  fi
  RECEIPT_EMITTED=1
  if [ -z "$RECORD_ABS" ] && [ "$JSON_OUT" != "1" ]; then
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [
      okStr, rcStr, failedStage, headSha, image, imageDigest,
      stBuild, stB8Pg, stB8Sqlite, stSeedInit, stSeedMigrate, stMatrix,
      startMsStr, recordAbs, jsonOut, b8PgSummary, b8SqliteSummary
    ] = process.argv.slice(1);
    const startMs = Number(startMsStr);
    const payload = {
      schema: "ygl-g7-pg-gate/1",
      gate: "G7",
      ok: okStr === "true",
      rc: Number(rcStr),
      failed_stage: failedStage || null,
      head_sha: /^[0-9a-f]{40}$/.test(headSha) ? headSha : null,
      image,
      image_digest: imageDigest || null,
      legs: ["sqlite", "pg"],
      stages: {
        build: stBuild,
        b8_pg: stB8Pg,
        b8_sqlite_golden: stB8Sqlite,
        seed_init: stSeedInit,
        seed_migrate: stSeedMigrate,
        matrix: stMatrix,
      },
      b8_pg_summary: b8PgSummary ? JSON.parse(b8PgSummary) : null,
      b8_sqlite_golden_summary: b8SqliteSummary ? JSON.parse(b8SqliteSummary) : null,
      node_version: process.version,
      platform: process.platform,
      duration_ms: Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0,
      recorded_at: new Date().toISOString(),
    };
    const text = JSON.stringify(payload, null, 2) + "\n";
    if (recordAbs) {
      let tmp = "";
      try {
        fs.mkdirSync(path.dirname(recordAbs), { recursive: true });
        tmp = recordAbs + ".tmp-" + process.pid + "-" + Date.now();
        fs.writeFileSync(tmp, text, "utf8");
        fs.renameSync(tmp, recordAbs);
      } catch (err) {
        if (tmp) { try { fs.unlinkSync(tmp); } catch {} }
        const code = err && err.code ? String(err.code) : "WRITE_ERROR";
        process.stderr.write("pg-gate: failed to write receipt (" + code + ")\n");
        process.exit(1);
      }
    }
    if (jsonOut === "1") process.stdout.write(text);
  ' "$ok_flag" "$exit_code" "$failed_stage" "$HEAD_SHA" "$PG_IMAGE" "$IMAGE_DIGEST" \
    "$ST_BUILD" "$ST_B8_PG" "$ST_B8_SQLITE" "$ST_SEED_INIT" "$ST_SEED_MIGRATE" "$ST_MATRIX" \
    "$START_MS" "$RECORD_ABS" "$JSON_OUT" "$B8_PG_SUMMARY" "$B8_SQLITE_SUMMARY"
}

PG_PW="gategate"
CONTAINER="ygl-pg-gate-$$"
CONTAINER_ID=""
SEED_HOME=""
cleanup() {
  if [[ "$CONTAINER_ID" =~ ^[0-9a-f]{64}$ ]]; then docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true; fi
  if [[ "$SEED_HOME" == "$PWD/tmp/g7-seed."* ]]; then rm -rf -- "$SEED_HOME"; fi
}
trap cleanup EXIT
trap 'emit_receipt false 130 "signal"; exit 130' INT
trap 'emit_receipt false 143 "signal"; exit 143' TERM

command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || { log "✗ docker unavailable (G7 cannot skip PG)"; emit_receipt false 1 "docker"; exit 1; }
IMAGE_DIGEST="$(docker image inspect --format '{{index .RepoDigests 0}}' "$PG_IMAGE" 2>/dev/null || docker image inspect --format '{{.Id}}' "$PG_IMAGE" 2>/dev/null || true)"
log "pg-gate: starting $PG_IMAGE on loopback :$PG_PORT"
CONTAINER_ID=$(docker run -d --name "$CONTAINER" -e POSTGRES_PASSWORD="$PG_PW" -e POSTGRES_DB=ygl -p "127.0.0.1:$PG_PORT:5432" "$PG_IMAGE") || { CONTAINER_ID=""; log "✗ docker run failed"; emit_receipt false 1 "container"; exit 1; }
[[ "$CONTAINER_ID" =~ ^[0-9a-f]{64}$ ]] || { CONTAINER_ID=""; log "✗ invalid created container ID"; emit_receipt false 1 "container"; exit 1; }
if [ -z "$IMAGE_DIGEST" ]; then
  IMAGE_DIGEST="$(docker image inspect --format '{{index .RepoDigests 0}}' "$PG_IMAGE" 2>/dev/null || docker image inspect --format '{{.Id}}' "$PG_IMAGE" 2>/dev/null || true)"
fi
for i in $(seq 1 30); do
  docker exec "$CONTAINER_ID" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER_ID" pg_isready -U postgres >/dev/null 2>&1 || { log "✗ postgres not ready in 30s"; emit_receipt false 1 "ready"; exit 1; }
PG_PORT=$(docker port "$CONTAINER_ID" 5432/tcp | sed -n 's/^127\.0\.0\.1://p' | head -n 1)
[[ "$PG_PORT" =~ ^[0-9]+$ ]] || { log "✗ missing loopback PG port"; emit_receipt false 1 "port"; exit 1; }
# G7 runs the CLI from dist/. On 11-03 a dist left over from another branch made the gate report false refusals
# (68/7 "needs the SQLite workspace face"), so build the checked-out head every time, once PG is ready. There is
# no fingerprint file: anything written into dist/ ships in the npm package and would break reproducible packing.
mkdir -p tmp
log "pg-gate: building $(git rev-parse --short HEAD 2>/dev/null || echo '?') before the gate"
pnpm build > tmp/pg-gate-build.log 2>&1 || { log "✗ pnpm build failed — G7 refuses to run against a stale dist/ (tail of tmp/pg-gate-build.log):"; tail -20 tmp/pg-gate-build.log >&2; ST_BUILD="fail"; emit_receipt false 1 "build"; exit 1; }
ST_BUILD="pass"
export YGL_PG_URL="postgres://postgres:$PG_PW@127.0.0.1:$PG_PORT/ygl"
export B8_TEST_PG_ADMIN_URL="postgres://postgres:$PG_PW@127.0.0.1:$PG_PORT/postgres"
B8_PG_SUMMARY="$(capture_b8_summary b8_pg --b8-pg-only)" || { RC=$?; ST_B8_PG="fail"; emit_receipt false "$RC" "b8_pg"; exit "$RC"; }
ST_B8_PG="pass"
B8_SQLITE_SUMMARY="$(capture_b8_summary b8_sqlite_golden --b8-sqlite-only)" || { RC=$?; ST_B8_SQLITE="fail"; emit_receipt false "$RC" "b8_sqlite_golden"; exit "$RC"; }
ST_B8_SQLITE="pass"
unset B8_TEST_PG_ADMIN_URL  # dedicated report above owns B8 counts; matrix must not rerun the same suite
# Seed the disposable PG container through the same SQLite migration used by the release fixtures.
mkdir -p tmp
SEED_HOME=$(mktemp -d "$PWD/tmp/g7-seed.XXXXXX") || { ST_SEED_INIT="fail"; emit_receipt false 1 "seed_init"; exit 1; }
YGL_HOME="$SEED_HOME" YGL_DB_URL="" YGL_SESSION="g7-seed" node dist/bundle/bin.cjs db init --json > "$SEED_HOME/init.json" || { log "✗ G7 seed init failed"; ST_SEED_INIT="fail"; emit_receipt false 1 "seed_init"; exit 1; }
ST_SEED_INIT="pass"
YGL_HOME="$SEED_HOME" YGL_DB_URL="" YGL_SESSION="g7-seed" node dist/bundle/bin.cjs db migrate pg --json > "$SEED_HOME/migrate.json" || { log "✗ G7 seed migration failed"; ST_SEED_MIGRATE="fail"; emit_receipt false 1 "seed_migrate"; exit 1; }
ST_SEED_MIGRATE="pass"
export YGL_SESSION="g7-matrix"
log "pg-gate: dual-backend-matrix --strict (image=$PG_IMAGE${IMAGE_DIGEST:+ digest=$IMAGE_DIGEST})"
run_stage node scripts/dual-backend-matrix.mjs --strict
RC=$?
if [ "$RC" -eq 0 ]; then
  ST_MATRIX="pass"
  log "pg-gate: rc=$RC image=$PG_IMAGE${IMAGE_DIGEST:+ digest=$IMAGE_DIGEST} legs=sqlite+pg (G7)"
  if ! emit_receipt true 0 ""; then
    RC=1
  fi
else
  ST_MATRIX="fail"
  log "pg-gate: rc=$RC image=$PG_IMAGE${IMAGE_DIGEST:+ digest=$IMAGE_DIGEST} legs=sqlite+pg (G7)"
  emit_receipt false "$RC" "matrix" || true
fi
exit $RC
