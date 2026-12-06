---
name: adr-336-g7-sqlite-leg-timeouts
description: "#336 G7 sqlite 腿 unit 段超时的分工边界、剩余可独立部分与首片范围"
kind: 设计
---

# ADR #336：G7 sqlite 腿 unit 段两类超时的分工与剩余范围

状态：**PROPOSED；仅设计，未改代码、未改门禁参数、不因合入而生效**。
关联：[issue #336](https://github.com/NelsonLongxiang/ygl-trees/issues/336)。
源码基线：master 1953a18cceea2f016e88ecfa4347738bde6606c6 / tree e7855ec93452419e3e2b83688e533cac2ce8326b。
公开状态读回：2026-12-06T12:24–12:26Z。

## 上下文

G7（`bash scripts/pg-gate.sh`）在 0.129.0 候选上两轮红，红的点不同：第一轮 strict 矩阵 sqlite 腿 `unit` 段
`lock-admission.spec.ts › a late concurrent reclaimer cannot move a newer live gate` 60 s 超时；第二轮同一段撞 45 分钟
步骤上限（2700.1 s，被杀时 192/272 文件通过；**无最终 Vitest 汇总，'0 失败'不能作为结论**），其间
`reads --name from args.flags through actual CLI installation` 已见一例失败、耗时 305,945 ms。
该段在本机正常约 39 分钟，余量约 6 分钟。

### 现状（按公开提交与评论读回）

| 议题排查方向 | 归属与状态 | 依据 |
|---|---|---|
| ① `lock-admission` 60 s | 首片，已完成 | PR #348 合入（b5da050e）；node-a Linux 隔离整轮 PASS，单跑 157 ms |
| 头号慢测 `job-tick-lock.spec.ts`（孤儿孙进程 61 s） | 已完成 | PR #357 合入，合并提交 8818009477 |
| 第二片：最后 5 份仍启动未打包 `bin.js` 的测试改用打包产物 | **已完成** | [认领 12-05T02:22Z](https://github.com/NelsonLongxiang/ygl-trees/issues/336#issuecomment-7430189483)；PR #360 于 12-05T03:44:08Z 合入，提交 dd611cd714 |
| ② `plugin-args.spec.ts` 的真实安装用例 | **未处理** | 该文件自 0c7bdd2bcd（#342 诊断，11-30）后无改动；不在上述任何一片内 |
| ③ `unit` 段 45 分钟上限 | **门禁参数，待属主裁定** | `scripts/dual-backend-matrix.mjs` 第 199 行 `timeoutMs: 45 * 60_000` |

首片判词只对 `b5da050e` 成立；其后主干漂移，判词不迁用。第二片五份文件在基线上均为
「优先 `dist/bundle/bin.cjs`，缺包回退 `dist/apps/cli/src/bin.js`」。

### 关于方向②的已核事实与未知

- `plugin-args.spec.ts` 安装的是**仓内** `examples/plugin-demo`（`plugin install <本地路径>`），不访问 registry；
  议题正文「真实安装是否需要网络」一问，按源码读为否。
- 该文件的每次 CLI 调用是 `spawnSync`，自带 `timeout: 60000`；文件注释写明「spawnSync timeout 不是进程树期限」。
  305,945 ms 超过单次 60 s，所以该耗时不是一次调用的时长。**其构成未经实测**，本页不下根因结论。

### 分工边界

- **不重做已完成的三片**：#348、#357、#360 已在主干；本设计不涉及它们的文件与断言。
- **第二片认领方**（mac 代理席）的范围止于那 5 份文件，且明示不改断言、不改用例数、不改门禁参数；其交付已合入，无在途重叠。
- **本页只覆盖方向②与③**：②是剩余的可独立部分；③只列事实与选项，由属主定。

### 备选与建议（方向②）

- **A（建议）：先定位耗时构成，再决定去向**。在改任何调度之前，先取该用例一次带阶段时间戳的实测
  （`beforeAll` 的 `db init`、`plugin install` 各占多少，greet 占多少，有无超时后拖尾）。
  理由：306 s 远超单次调用上限，现有数据不足以区分「某一步本身慢」与「超时后进程树未回收」；两种成因的处置相反。
- B（推迟）：把该用例移出 `unit` 串行段，在 `dual-backend-matrix.mjs` 的步骤表中独立成步并给独立超时。
  该表的步骤本就各带 `timeoutMs`，结构上可行；但在成因未明时移出只是把不可预期的耗时挪了个位置。
- C（不选）：提高该用例自身的超时。把问题藏进更长的等待。

## 决策（拟议）

1. 方向②先按 A 取证：一次带阶段时间戳的实测，产出各阶段耗时与是否拖尾。
2. 取证结果支持 B 时，B 的实施另开 PR 并引用 #336；本页不预设其结论。
3. 方向③不由本页决定；见「待属主裁定」。
4. 本页不含任何代码或参数改动。

### 首片范围（最小 docs 改动）

- 新增本页，并在 `docs/reviews/README.md` 索引登记为「方案」。
- 不改 `docs/spec.md`、`docs/plan.md`、CHANGELOG、README 命令示例。

### 验收标准

- `pnpm readme:verify` rc=0；`docs/` 内相对链接与 issue/PR 链接均可解析。
- `node scripts/volume-gate.mjs`（G11）rc=0，`docs_active_bytes` 不超 880000。
- 本页每条「已完成」均对应一个可读的合并提交或 PR 号；不出现无出处的状态断言。

## 后果

- 正：#336 的剩余范围有了单一出处；「已完成」与「待裁定」不再靠翻评论分辨。
- 负：方向②按 A 多一步取证，关单时间推后一次实测。
- 中立：本页合入不改变任何门的现行行为。
- **待属主裁定（方向③）**：`scripts/dual-backend-matrix.mjs` 第 199 行 sqlite 腿 `unit` 的 45 分钟上限是否调整。
  可选项：(a) 维持，待②取证与处置后复测余量再议；(b) 提高上限并在提交信息说明理由；(c) 改为相对基线的比例阈值。
  本页不替属主选。
  放宽的代价（只列，不选）：(b) 把「到点即杀」推后，挂起更晚才暴露；该段正常约 39 分钟，放宽不缩短正常耗时，只拉长最坏占用。第二轮被杀时 192/272，且无最终汇总、已见一例失败——放宽后这种「吃光余量、结论还说不清」的轮次会拖得更久才被看见，方向②的 306 秒仍留在段内时尤其如此。(c) 没有②的实测耗时就没有可对照的基线，比例阈值现在定不了。
- **推迟项**：②处置落地后，需在 Windows 与发版侧各复跑一次 G7 取实测耗时，作为③的输入；在此之前调③缺依据。
