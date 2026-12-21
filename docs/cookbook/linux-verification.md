---
name: linux-verification
description: 在 Windows 主机上对指定提交做 Linux 验证的做法（git archive → WSL 原生文件系统 → frozen install）与三个会产出假读数的坑。
kind: 参考
---

# 在 Windows 主机上对指定提交做 Linux 验证

本仓库的日常验证入口（`pnpm test`、`scripts/offline-gate.sh`、`.githooks/pre-push`）只在本机平台跑一遍。开发机是 Windows 时，一次改动的「Linux 上过不过」需要另行取证。本文给出一个固定做法，使不同的人在同一提交上得到可以互相核对的读数。

适用：需要为一个**已经提交**的修订拿到 Linux 平台读数——评审一个 PR、核对一条只在某个平台出现的红、或者为双平台结论补另一半证据。不适用：改代码、加 CI、装工具。

## 一、做法

把指定提交导出成 tar，在 WSL 的**原生文件系统**里解包、安装、再跑。全程不碰 Windows 侧的 `node_modules`，也不在 `/mnt/<盘符>/` 下执行安装。

```bash
# 在 Git Bash 里执行。REPO 是仓库检出；SHA 是要验证的 40 位提交号
MSYS_NO_PATHCONV=1 wsl.exe -e bash -lc "bash /mnt/<盘符>/<路径>/linux-verify.sh $SHA /mnt/<盘符>/<仓路径>"
```

`linux-verify.sh` 的内容如下，放在仓库的 `tmp/` 下（`tmp/` 已被 git 忽略；脚本只调用仓库已有的入口，不新增仓库脚本）：

```bash
#!/usr/bin/env bash
# 用法: bash linux-verify.sh <40位提交> <仓顶的 WSL 路径> [vitest 过滤]
set -euo pipefail
SHA="$1"; REPO="$2"; FILTER="${3:-}"
OUT="$(mktemp -d /tmp/ygl-verify.XXXXXX)"        # WSL 原生盘，不是 /mnt/
echo "sha=$SHA work=$OUT"
run_step() {
  local step="$1" rc=0
  shift
  "$@" > "$OUT/$step.log" 2>&1 || rc=$?
  echo "${step}_rc=$rc"
  echo "${step}_log_bytes=$(wc -c < "$OUT/$step.log")"
  return "$rc"
}
run_step archive git -C "$REPO" archive --format=tar --output="$OUT/src.tar" "$SHA"
mkdir "$OUT/repo"
run_step extract tar -xf "$OUT/src.tar" -C "$OUT/repo"
cd "$OUT/repo"
echo "node=$(node -v) pnpm=$(pnpm -v) platform=$(node -p process.platform)"
test "$(node -p process.platform)" = linux
run_step install pnpm install --frozen-lockfile
run_step build pnpm build
run_step vitest node node_modules/vitest/vitest.mjs run --maxWorkers=2 ${FILTER:+"$FILTER"}
ESC="$(printf "\033")"
sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" "$OUT/vitest.log" | grep -E "^ *(Test Files|Tests) "
echo "log_bytes=$(wc -c < "$OUT/vitest.log")  work=$OUT"
```

要点：

- **`git archive`** 导出的是该提交的树，不含 `.git` 与未提交改动，所以读数只对应这个提交号。仓库 `.gitattributes` 固定 `* text=auto eol=lf`，导出后的行尾即 LF，不需要再做转换。
- **`MSYS_NO_PATHCONV=1`** 关掉 Git Bash 的路径改写，否则 `/mnt/...`、`/tmp/...` 会被改写成 Windows 路径再传给 WSL。
- **调用写成脚本文件**，再 `wsl … bash <脚本>`；不要把一长串命令内联进 `wsl bash -lc '…'`（原因见坑一）。
- **核对登录壳的工具链**：实测同一台机器，`wsl -e bash <脚本>`（非登录）落到 `/usr/bin/node` v12，`wsl -e bash -lc` 才加载用户安装的 v24。以实际打印的版本与目标提交的版本要求为准。
- 进入仓库目录后核对 `pnpm -v` 与目标提交的 `packageManager`。支持自动版本选择的 pnpm 会按钉版切换。定向 vitest 得到的是指定用例的读数，完整门禁请使用仓库的 `pnpm test`。

## 二、三个坑

### 坑一：内联命令没执行，却回显原文并打印 exit=0

从 Git Bash 把复杂命令塞进 `wsl bash -lc '…'`，引号会被 Windows 侧逐层转义。结果是命令**根本没执行**，终端却回显了命令原文，外层退出码也是 0。这是一条会产出**假通过读数**的路径。

是否中招取决于引号层数和内容，靠肉眼判别不可靠，所以一律不内联。**判据是核对本轮产物**：日志文件是否实际生成、字节数多少、汇总及各步骤的真实 rc 是否一致。外层回显的 rc=0 不足以证明测试通过。

```bash
# 错：以外层 rc 和回显为准
wsl bash -lc 'cd … && pnpm test > test.log' ; echo "exit=$?"      # exit=0，但 test.log 不存在
# 对：先核日志文件
ls -l test.log && wc -c test.log                                   # 没有文件 = 没跑
```

### 坑二：拿 Windows 构建的 node_modules 到 WSL 里跑

直接在 `/mnt/<盘符>/…` 的检出里运行 vitest，会报：

```text
Cannot find module @rollup/rollup-linux-x64-gnu
```

vitest 起不来。这是**环境没装齐**——那份 `node_modules` 里只有 Windows 的原生二进制——不是用例失败，更不能记成「Linux 上红」。做法里在原生文件系统重新 `pnpm install --frozen-lockfile` 就是为了避开它；装完后可以核一眼：

```bash
ls node_modules/.pnpm | grep -c rollup-linux-x64-gnu    # 1 = Linux 原生包在
ls node_modules/.pnpm | grep -c rollup-win32            # 0 = 没混进 Windows 的
```

### 坑三：日志带 ANSI 颜色码，grep 匹配不到

重定向到文件的 vitest 输出仍带颜色转义序列，`grep '^\s*Tests '` 匹配不到任何行。实测一份 1263 字节的日志里有 13 行带转义，原始日志 grep 命中 0 行，去色后命中 `Tests 7 passed (7)`。**先去色再匹配**：

```bash
ESC="$(printf '\033')"
sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" vitest.log | grep -E '^ *(Test Files|Tests) '
```

grep 命中 0 行时，先怀疑这一条，不要直接下「没有结果」的结论。

## 三、双平台结论要凑满四格

验证一个跨平台相关的修订时，每个平台都要跑**修前**和**修后**，共四格：

|  | 修前 | 修后 |
|---|---|---|
| Windows | ? | ? |
| Linux | ? | ? |

左下格（Linux × 修前）最容易被省掉，但它回答的是「这个修订有没有改变另一平台原本正确的行为」。只跑右上格，会漏掉把另一个平台弄坏的情况。四格的读数写进报告，缺哪一格就写缺。

## 四、对照树必须完整构建

「修前」那一格需要一份对照树。对照树**一律用正式入口 `pnpm build` 完整构建**，不要只跑 `pnpm build:bundle:only`。后者缺两类产物，会造出假的红：

- `dist/apps/web/dist` 缺失 —— 棘轮相关用例多红一项（`ENOENT` 扫目录）。
- `dist/packages/ops/tools/src/sdk/schemas` 缺失 —— `sdk-client` 整个文件 24/24 全红。

构建后核一下这两处的文件数，再读用例结果：

```bash
find dist/apps/web/dist -type f | wc -l                        # 完整构建后有内容
find dist/packages/ops/tools/src/sdk/schemas -type f | wc -l   # 同上
```

识别信号：整个文件瞬间全红，或单文件耗时比正常低一个量级——先怀疑没构建完整，而不是用例坏了。

## 五、报告里写什么

一次 Linux 验证的读数至少带这几项，别人才核对得了：

| 项 | 来源 |
|---|---|
| 被验证的提交号（40 位） | 传给脚本的 `$SHA` |
| 平台与工具链 | 脚本打印的 `node=… pnpm=… platform=…` 一行 |
| 各步 rc | `archive_rc` / `extract_rc` / `install_rc` / `build_rc` / `vitest_rc` |
| 用例汇总 | 去色后的 `Test Files` / `Tests` 两行 |
| 日志字节数 | `log_bytes=`，用来证明日志确实生成了（坑一的判据） |
| 构建完整性（用到对照树时） | 两处产物的文件数 |

步骤失败即停止，脚本打印该步退出码与日志字节数，返回非零；日志存在仍需核对其中的汇总。四格矩阵里缺的格、没能跑的步骤，照实写「未跑」，不要用推断补。

## 六、边界

- 本文只是做法说明。把它做成仓库脚本（接受提交号与用例路径、自动导出安装运行并回读汇总），或者给 CI 加 Linux runner，都需要另行提议与授权。
- WSL 里能跑的是用户态的工具链；依赖内核行为、设备或系统服务的用例，在 WSL 上的结果不等同于一台独立 Linux 主机，报告里要注明是在 WSL 上取的。
