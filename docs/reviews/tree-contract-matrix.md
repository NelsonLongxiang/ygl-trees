---
name: tree-contract-matrix
description: A1 tree run 契约对照表（机器生成，禁手改）
kind: 评审
---

# A1 tree run 契约对照表（机器生成）

> 契约、清单及所列测试源码摘要 sha256: fa999b0ababa542253868973b38061f56ea23b701698c7e94e0e56790b93a72d
> 生成：`node scripts/tree-contract-matrix.mjs --results <vitest.json> --force`。完整测试结果必须通过全部映射用例才可生成。
> green=映射用例通过；partial=映射用例通过但断言面未全覆盖；planned=尚未交付。门禁拒绝缺失、重名、失败或跳过的映射用例。
> **不得手改本表**。contract:audit 复查实时测试结果及表格，verify meta 静态核对摘要和渲染内容。

> 测试列列出文件与映射用例数。逐条完整标题及路径见[台账清单](tree-contract-matrix.json)中对应 ID 的 tests。

| # | 断言 | 来源 | 状态 | 测试 | 探针 | 证据 |
|---|---|---|---|---|---|---|
| G8 | tree spec pin engine/corpus/contract + JCS verdict_digest | v1.2 G8 | **green** | verify-q10.spec.ts (3)<br>verify-tree.spec.ts (1) | 版本 pin 校验、JCS 规范化、双跑 digest 相等 | v1.2 §5 与三份 spec |
| PRECHECK | 运行前检查全部叶的 spec 与绑定：缺任何一项 → rc2，不写盘，先到的叶不执行 | verify-tree-run-contract-v1.2 §4 rc=2 · #518 第 0 步 | **green** | verify-tree.spec.ts (9) | 逐项移除 spec 或绑定后运行 | verify-tree.spec 预检九例 |
| Q1 | 1.2 聚合算子封闭集 count_fail/all_pass/quorum(N)；min/max/and/or 后置；畸形形态 prepare rc2 | v0.4 Q1 | **green** | verify-tree.spec.ts (2) | 未知算子与五种畸形写法 → rc2 | verify-tree.spec V16 两例 |
| Q10 | Q10-B：ERROR/INFRA_BLOCKED 只封顶基础 PASS；基础 FAIL 保留 | v1.2 Q10 | **green** | verify-tree.spec.ts (4) | quorum 基础 FAIL 不被 ERROR 压制 | v1.2 §3 补正表与 verify-tree.spec 四行 |
| Q11 | 删 run 幂等，只保留 prepare | v1.2 Q11 | **green** | verify-q10.spec.ts (1) | 同输入双跑 id 不同、digest 相同 | v1.2 §4 与 verify-q10.spec |
| Q12 | V17 移 run 期：pinned 必须来自已完成 run | v1.2 Q12 | **green** | verify-q10.spec.ts (1) | 已完成 run 引用通过；同轮自引用拒绝 | v1.2 §4 与 verify-q10.spec |
| Q13 | V8 限本 workspace；跨 workspace 信任根尚未交付 | v1.2 Q13 | **green** | verify-q10.spec.ts (1) | 本 workspace 之外的归档 sha → rc2 | v1.2 §4 与 verify-q10.spec |
| Q2 | NEUTRALIZED 独立 verdict，阻断根 PASS | v0.4 Q2 | **green** | verify-tree.spec.ts (1) | pinned 归档追加字节 → 运行结论 NEUTRALIZED | verify-tree.spec V6 段 |
| Q3 | run 发起时 CLI 生成 round_id | v0.4 Q3 | **green** | verify-tree.spec.ts (1) | verify tree run --json \| jq .round_id | verify-tree.spec 双跑用例断言 round_id |
| Q5 | tree spec 用 JSON（可机械校验/digest） | v0.4 Q5 | **green** | verify-tree.spec.ts (1) | verify tree prepare --json | verify-tree.spec |
| Q6 | 空组 prepare 拒绝 rc2 | v0.4 Q6 | **green** | verify-tree.spec.ts (1) | verify tree prepare 空组 → rc2 | verify-tree.spec |
| Q7 | 叶路径深度默认 16，超限 rc2 | v0.4 Q7 | **green** | verify-tree.spec.ts (1) | verify tree prepare 深度 17 → rc2 | verify-tree.spec |
| Q8 | target 声明 + 全叶 data_source/target 一致 + 失配 V 行；subject=repo+commit | v1.2 Q8 | **green** | verify-q10.spec.ts (4) | 活叶与 pinned 目标失配；subject 冻结 | v1.2 §2 与 verify-q10.spec 四例 |
| Q9 | stale=D 引用失配（target 失配 + 冻结 spec_version 漂移；缺字段 fail-closed；沿父链阻 PASS） | v1.2 Q9 | **green** | verify-q10.spec.ts (2) | 活叶与 pinned 归档版本漂移 | v1.2 §2.3 与 verify-q10.spec 两例 |
| REPORT-ADVISORY | tree 报告带 advisory.round_gap，不进 digest | verify-tree-run-contract-v1.2 §2.3 · §5 | **green** | verify-tree-report-fields.spec.ts (5) | 读取报告 advisory 字段 | verify-tree-report-fields.spec CLI 用例断言：活叶为 not_applicable；已核验 pinned 完成时间取最大毫秒差且不进 verdict/digest；缺失、非法、未来时间戳记 unknown；篡改归档不供数；跳过的 pinned 叶不计入（#556，3c112ec7；口径为 #94 裁定 A） |
| REPORT-TARGET | tree 报告顶层带 target | verify-tree-run-contract-v1.2 §5 | **green** | verify-tree-report-fields.spec.ts (3) | 读取报告顶层字段 | verify-tree-report-fields.spec CLI 用例断言：声明即逐字持久化冻结 target，未声明为 null，与运行覆盖及 digest 投影一致（#556，3c112ec7） |
| REPORT-VER | tree 报告带独立 tree_contract_version（1.2 / 1.3） | verify-tree-run-contract-v1.2 §5 · §2.4 | **green** | verify-tree-1_3.spec.ts (1) | 读取报告顶层字段 | verify-tree-1_3.spec CLI 用例断言该字段 |
| T13-1 | 1.3 版本门：1.2 拒绝 1.3 特性；1.3 支持五项扩展并拒绝畸形输入 | ops/tools README §Tree contract 1.3 / #94(3) | **green** | verify-tree-1_3.spec.ts (1) | 版本与算子形态组合校验 | verify-tree-1_3.spec 纯校验 |
| T13-2 | quorum(N) 可判定性：1.3 下基础设施阻塞不计为业务 FAIL（1.2 保持原语义） | ops/tools README §Tree contract 1.3 / #94(3) | **green** | verify-tree-1_3.spec.ts (2) | PASS 不足 N 且含阻塞时的父结论 | verify-tree-1_3.spec 纯函数与 CLI 两例 |
| T13-3 | count_fail(k)：至多容忍 k 个业务 FAIL，不削弱 infra/STALE/NEUTRALIZED | ops/tools README §Tree contract 1.3 / #94(3) | **green** | verify-tree-1_3.spec.ts (2) | k 与 k+1 个 FAIL 的边界 | verify-tree-1_3.spec 纯函数与 CLI 两例 |
| T13-4 | seq 按声明顺序执行，遇第一个非 PASS 即停，其余记 skipped | ops/tools README §Tree contract 1.3 / #94(3) | **green** | verify-tree-1_3.spec.ts (2) | 短路后不再求值被跳过的子树 | verify-tree-1_3.spec 纯函数与 CLI |
| T13-5 | first_decisive 按序尝试，遇 INFRA_BLOCKED 切换；第一个 PASS/FAIL/STALE/NEUTRALIZED 即停，strategy_trace 留痕 | ops/tools README §Tree contract 1.3 / #94(3) | **green** | verify-tree-1_3.spec.ts (2) | 阻塞切换、决定即停、留痕 | verify-tree-1_3.spec 纯函数与 CLI |
| T13-6 | 组严重度 block\|warn 只进阻断投影，不改五值结论 | ops/tools README §Tree contract 1.3 / #94(3) | **green** | verify-tree-1_3.spec.ts (2) | 对比五值结论与 blocking_projection | verify-tree-1_3.spec 纯函数与 CLI |
| V16 | 未知聚合算子（含畸形形态）prepare rc2 | V16 | **green** | verify-tree.spec.ts (2) | quorum2 / all_pass() → rc2 | verify-tree.spec V16 两例 |
| V20 | 同 canonical tree 重复 prepare 幂等同 id | V20 | **green** | verify-tree.spec.ts (1) | tree prepare 两次同 id | verify-tree.spec V20 |
| V22 | 活叶 target 失配 → STALE 传播（固定断言，不是 INFRA_BLOCKED） | v1.2 §3 V22 | **green** | verify-q10.spec.ts (1) | 活叶 target 不匹配后运行并核根结论 | v1.2 §2.2 与 verify-q10.spec |
| V3 | 叶 ERROR/NEEDS-MATERIAL 映射为 INFRA_BLOCKED，根不得为 PASS 或 FAIL | V3 | **green** | verify-q10.spec.ts (1) | 空快照使叶查询出错 | verify-q10.spec 断言叶与根 |
| V5 | 树含环 prepare rc2 | V5 | **green** | verify-tree.spec.ts (1) | tree prepare 环 → rc2 | verify-tree.spec |
| V6 | 归档篡改 → 子树 NEUTRALIZED，根不得 PASS | V6 | **green** | verify-tree.spec.ts (1) | pinned 归档追加字节 → 运行结论 NEUTRALIZED | verify-tree.spec V6 段 |
| V7 | 同输入双跑 verdict_digest 逐字节相等 | V7 | **green** | verify-tree.spec.ts (1) | tree run 两次 diff digest | verify-tree.spec |
| V1 | 组内一叶 FAIL → 根 FAIL，逐层 report | V1 | **partial** | verify-tree.spec.ts (1) | 两层树中单叶 FAIL 向根传播 | verify-tree.spec 两层用例；三层嵌套无专门用例 |
| V15 | 五值聚合：全序 NEUTRALIZED > STALE > FAIL > INFRA_BLOCKED > PASS，cap 只封顶 PASS | V15 | **partial** | verify-tree.spec.ts (19) | 18 行算例与契约补正表 9 行逐格执行 | verify-tree.spec 19 例；契约 V15 的 5×5 父状态表未逐格落例 |
| V21 | 多快照 --db node=path 分叶绑定；舰队批量投影后置 | V21 | **partial** | verify-tree.spec.ts (1) | 双叶各读不同快照 | verify-tree.spec 分叶绑定一例；批量投影未交付 |
| Q4 | V9 规模基线进 ratchet 第四轴 | v0.4 Q4 | **planned** | — | pnpm ratchet（待第四轴） | ratchet-baseline.json 仍只有 bundle、web dist、冷启动三项 |

## 汇总

- green: **30**
- partial: **3**
- planned: **1**
