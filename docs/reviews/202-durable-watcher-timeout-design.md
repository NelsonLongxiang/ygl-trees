---
name: 202-durable-watcher-timeout-design
description: "#202 durable watcher 偶发 FAIL→PASS 投影超时的证据口径：截止前区分提交未赶上与已提交未结算"
kind: 设计
---

# #202 设计：durable watcher 偶发 FAIL→PASS 投影超时的证据口径

状态 PROPOSED。只给方案与验收口径；不改源码与判据、不猜根因。

## 1. 问题

`verify-list-durable.spec.ts` 的 `filename watcher maintains external edits and deletions and closes without handles` 在 Windows 全量套件里偶发超时：外部把报告由 `FAIL` 改写成 `PASS` 后，3000 ms 内投影未变 `PASS`。macOS 亦出现过一次（PR #293）。单跑不复现。

## 2. 现状（只读核对；首次核对基 `00a71653`，变基时逐项复核，行号以合入时 master 为准）

主干现状：`watchListIndex` 按 filename 事件入队、单链串行，`settled()` 等 `setImmediate` 两轮并排空链（`verify-list-index.ts:157-188`）；`readRecord` 最多 6 次按 stamp 判稳（`84-111`）；`#302` 的 `io_trace` 与 `#332` 的分阶段时间戳已在；测试侧 `watcherTrace` 每行带 `elapsed_ms`（`verify-list-durable.spec.ts:26-43`），`watcherChainProbe` 记 `chain-link-*`（同文件 54/90）、`transaction-*`（125-132）、`settled-start/end`（161-162）；失败落盘 `tmp/windows-test-diagnostics-202-203-209/`（`236-241`）。

**根因仍 UNKNOWN。** 已知 Windows 自然失败：写入 89 ms，文件名事件 90/93 ms，93 ms 读回 58 B；截止前只有 `settled-start`、无 `settled-end`，丢弃计数 0。但快照在 deadline **之后**取，不能反推提交发生在截止前。

待区分：

| 情形 | 含义 | 证据特征 |
|---|---|---|
| A 提交未赶上截止 | 链上读或事务 3000 ms 内未到 `transaction-commit` | 截止前无 `transaction-commit` 且链仍 pending |
| B 已提交但 `settled()` 未返回 | 索引已更新，`settled()` 仍在等 | 截止前有 `transaction-commit`、无对应 `settled-end` |

macOS 侧已做 490 次/轮压测 0 失败，本页不重复。

## 3. 与在途线的边界

首片与实现片均不改判据（实现片改测试失败路径须另行授权，见 §6）。不重做 macOS 复现，不触发 Windows CI 或诊断入口（`#298` 归口不变），不替 node-a 下根因结论，不改 `#302`/`#332` 字段。

## 4. 方案与代价

**A（推荐）** 不改判据与产品，只把「截止那一刻链走到哪」变成落盘事实：在 `waitFor` 回调内、`expect` 失败前取一次内存快照（复用现有两个 `snapshot()`，不新增探针），失败时并入落盘快照；快照新增派生字段 `verdict`：截止前有 `transaction-commit` 无 `settled-end` → `B`；无 `transaction-commit` → `A`；两者皆缺 → `insufficient`。代价：测试侧一次内存快照，不改产品与超时。风险：`waitFor` 每 20 ms 触发，须只在失败时合并、不写盘。

**B** 只落盘截止前 `chain_trace` 尾部，由人读；代价最小，但把区分留给下一个读者。

**C** 加长超时或重试到绿——否决。#202 原文即写「avoid blanket timeout increase, retry-to-green, request-time scan fallback or serializing all tests」。

## 5. 首片范围与验收

首片只切文档：本页落 `docs/reviews/` 并在索引登记一行。验收：`pnpm readme:verify` 与 `pnpm skills:audit` 不受影响；本页净增约 4.3 KB；主干自身的 G11 已超限（2026-12-06 两个时点实测 885646 / 880000），合入前须先在 `docs/` 归档腾量，超限量以合入时 `node scripts/volume-gate.mjs` 的读数为准。

后续实现片（另行授权）：按 A 补 `deadline_evidence` 与 `verdict`；验收为人工注入两种合成失败各跑一次、`verdict` 分别给出 `A`/`B`，判据仍 3000 ms / 20 ms，通过路径 `pending_links` 与 `open_databases` 仍为空。

## 6. 待属主裁定

1. **测试可动性**：首片只写文档；若要同时改测试失败路径，需授权范围。
2. **Windows 定向入口归谁**：假设仍归 node-a 与既有工作流，本席不触发；`#298` 边界变更请属主定。

## 7. 不声称

不给根因结论；A/B 未经真实失败验证。
