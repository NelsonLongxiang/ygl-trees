# ygl-trees 开发计划

日期：2026-10-15 ｜ 规格：[spec.md](spec.md) ｜ 调研：[research.md](research.md) ｜ 规模标记：S ≤ 半会话 / M ≈ 一会话 / L > 一会话

> **评审记录 · 0.84.0（2026-10-17，current_project 全局选中态 v2：源码实证 + 行动计划）**：0.84.0（`3c943c7`）修掉 REVIEW 四 P1 后，评审转向跨会话选择态——用户 v2 复核把根因钉到「会话级概念、机器级实现」。**撤回一条**：kb 不是读侧漏洞（`kb_notes` 无 `project_id`，db.ts:161-173；`kbList/kbSearch` 不收项目参数），kb 是刻意跨项目知识池，上轮「`kb list --project` 被静默忽略」作废。**但顺挖出真缺陷**：`packages/core/text/src/flagcheck.ts:15-23` 的 `rejectBare` 只查裸旗标，未知旗标全仓仅 `packages/techtree/model/src/cmds.ts:832-836` 一处 allowlist；实测 `kb add --project foo` 与 `kb add --bogus x` 均 rc=0 落库，`tree new tA --project nosuch` rc=0 且 `project_id=null`（`techtree/model/src/cmds.ts:106-108` 的 `proj?.id || ""` 静默落空）。
>
> **机制实证**：选中态 = meta 两行 KV（`current_project`/`current_tree`），无 env 通道、无会话作用域（`YGL_SESSION` 只给事件打标）；解析链 `flag > name || metaGet(current_project)`（`research/pipeline/src/cmds.ts:44`、`research/produce/src/produce-cmds.ts:30`、`project-cmds.ts:95`、`reads.ts:32-38`）；`project new` 在写服务事务内两处 UPSERT `current_project`（`pipeline/src/writes.ts:553-579`，duplicate 分支同写），`tree new` 对称自动选中；旁路直读 meta 五处——`ops/tools/src/agent-cmds.ts:15`、`webui.ts:67`（dashboard）、`:93`（tree）、`:914-917`（`/api/artifact` 用当前项目做归属过滤，而 `artifacts.project_id` 是 NOT NULL，db.ts:147-158）、`rels.ts:30`。0.76/0.79/0.83 三代事故同根。
>
> **裁决与校准**：根因是「选择分辨率缺失 + 旁路直读」，不是共享可变本身；① env 只作最高优先级覆写——DSH 每次调用 fresh shell，开场 export 不跨调用，会话态主路用 meta 后缀键 `current_project@<sid>`（sid=`YGL_SESSION||DSH_SESSION_ID||"default"`，DSH 子进程自带该变量），零 schema 变更；② `project new` 去自动选中是破坏性变更，留 0.85，默认只写会话键、`--global` 写全局；③ kb 的 rc=2 文案必须点名「kb 无项目维度」；④ 树悬空不回填（现存三棵全 NULL，回填只能猜），改为非空才校验 + WARN；⑤ contract⑤ 抽公共 `rejectUnknown`（kb 只是第一个暴露点）；⑥ `agent brief` 的 10 分钟事件窗告警应改报 `selection_source`；⑦ **追加裁定（用户 2026-10-17，读写都 fail-closed）**：研究管线几乎全部命令都按 `project_id` 过滤（`pipeline/src/cmds.ts:195/210/419/562/566/625/650/677/703`），连按 id 寻址的 `claim link/resolve` 也是项目作用域——严格授权的覆盖面比预想大，且 `pipeline/src/cmds.ts:41-48`、`produce-cmds.ts:28-35` 的入口急切解析**不必惰性化**；规则 = 工作区项目数 > 1 且来源 ∈ {global, none} → rc=2 点名（JSON 单对象），豁免 = 单项目工作区、`--all`、工作区级命令（db/doctor/project list/kb/node/job/rel/config/agent log）；全局键只服务展示与迁移。规格草稿见 spec R16。
>
> **行动计划**：Batch 0（0.84.1，~1h）公共 `rejectUnknown` + kb 接入 + `tree new --project` 未知名 rc=2 + `contract:audit` 87→90 与 demo 断言；Batch 1（0.85.0）resolver 落 `packages/core/database/src/selection.ts`（策略模式 `project-scoped|workspace`，pipeline/produce 组入口用 strict、`--all` 豁免），优先级 `flag > env > session > global`，写侧会话键，收口 3 解析调用点 + 5 直读点，doctor `selection_scope`，`selection.test.ts`（含 fail-closed 三态）+ demo 4 条；Batch 2 webui `/api/artifact` 按 id 直查 + 面板标注来源；Batch 3 conventions/AGENTS/CHANGELOG/技能。**YAGNI**：不建 `session_selections` 表、不给 kb 加项目维度、不合并双指针、不回填 `project_id`、不在评审冻结窗内做行为变更。**待确认**：`ygl-core-workflow` 技能不在这台机器（`~/.dsh/skills` 与仓库 `skills/` 均无），需给位置或新建。取证全在 `tmp/` 临时 home（`kbflag-probe-*`/`treeproj-probe-*`）跑完即删，真实库零改动。


## 里程碑总览

| 里程碑 | 主题 | 版本 | 包含需求 | 出口条件 |
|---|---|---|---|---|
| M1 | 数据不丢 + 写入幂等 | 0.2.0 | R1、R2、R7.1 | demo 含幂等断言全绿；round-trip 备份实测通过 |
| M2 | 可移植 + 校验补全 | 0.3.0 | R3、R4、R5、R7.2 | export→import 等价性实测；错误出口全部非 0 退出 |
| M3 | 研究管线增强 | 0.4.0 | R6 | source fetch 对 3 类真实页面可用；brief 健康度生效 |

里程碑串行执行；每个里程碑收尾 = `pnpm test` 全绿 + git 提交 + 版本号推进 + README 同步。
> **#158–#171 的「在途」记录**（0.119.0 / 0.120.0 前后）见 [plan-archive-2026-11-09.md](plan-archive-2026-11-09.md)；**0.126.0–0.128.0 及 #234/#276/#282/#285/#288/#293/#295/#303 已结记录**见 [plan-archive-2026-12-05.md](plan-archive-2026-12-05.md)。
>
> **历史执行记录归档**：M1–M10（0.2.0–0.95 时代）见 [plan-archive-2026-10-20.md](plan-archive-2026-10-20.md)；0.41–0.45 与 0.96–0.113.x 及逐版发布记录见 [plan-archive-2026-10-26.md](plan-archive-2026-10-26.md)（2026-10-26 体量拆分，归档按拆分日期命名）。本文件只保留现行里程碑（M11+ 框架）与 0.114.x+ 现行纪元及总览/DoD。

### M13 — spec-validator 验证规范驱动器（2026-10-19 立项 m11350，设计阶段）

> **执行记录已归档**：0.96–0.116 全部子批（七型检查器/封包签名/自校验/契约 1.0→1.2/验证器包规划）→ [plan-archive-2026-10-28.md](plan-archive-2026-10-28.md)。
> 现行工作见 GitHub issues（#80 谓词 1.3 提案 / #94 A 簇）与 docs/reviews/contract-1.3-proposal.md。


## 0.130.0 发布候选（Draft，未 tag／publish）

发布范围为 `v0.129.0`（`8078080964c012cd7f305c2e0038cd27099b0716`）到 `master` `e8600f2fd0a3683d06ee3bb133c9816b921a5164`，含 #337、#349（schema v17）、#354、#356、#359、#345 及其间合入的门禁、测试与文档改动，逐项见[变更记录](../CHANGELOG.md)。只改根版本、变更记录、[能力清单](../llms.txt)与本计划，不带新产品或基线变化。区间含 schema 升版（v16→v17）且不能自动降级，按 0.127.0 的先例取次版本 0.130.0（统筹 2026-12-06 定）。

本票只起草并开 Draft，完整 `pnpm test` 的原生结果随 Draft PR 回填。标签、npm 发布与 G8 回读须待候选经独立验收并获属主批准合入之后，按[发布流程](release.md)执行；G7（真 PG、SQLite 黄金、strict 双后端）未在本候选运行。

## 0.129.0 发布候选

发布范围为 `v0.128.0` 到 `master` `3d88921e74247f3b8832c31089c11239a07274c6`，包括 #322 的 `kb rm` 帮助、#325 的笔记取代及作废语义、#326 的离线 stdio 测试支持和 #329 的 Windows 长路径快照修复（Fixes #327）。#321 已结单，#326 已经非作者最终复核并合入，落地树 `4a47c7b223a29328661b85971ea71b5a009a95c1` 与受验树一致。 [#321 结单回执](https://github.com/NelsonLongxiang/ygl-trees/issues/321#issuecomment-7226106916) · [#326 最终复核](https://github.com/NelsonLongxiang/ygl-trees/pull/326#issuecomment-7228709777)

发布候选按 [发布流程](release.md) 执行 G1、完整 `pnpm test`、封包校验、提交声明核对及 G7。G7 由获准的非作者席在同一候选上执行真 PostgreSQL、固定 SQLite 黄金和 strict 双后端。验收检查点为 2026-11-30 12:00 UTC，拟发为 18:00 UTC。候选经独立验收及属主批准合入后，才进入实际标签、npm 和 G8 回读。

## Windows 诊断待办（#202 / #203 / #209）

从 `1c05e15` 另开测试修复线，不改已审 `release/0.126.0@ee0e66b`。#203 补子进程错误类别/耗时与脱敏命令形状；#209 用 `git archive` 源码快照隔离构建，保留字节比较与诱饵/minify 反例，并保全失败日志/trace；#202 仅补事件、读取和索引投影的失败快照，不改 watcher 产品逻辑，不延长 3 秒等待。首轮定向验证发现诊断 mock 自递归及 tar 盘符解析错误，原红保留；修正后 26/26 通过。提交与交付仍须完整门禁和非作者复核；不以隔离绿灯关闭原间歇故障。

监督席裁定 [#282 合入路径](https://github.com/NelsonLongxiang/ygl-trees/pull/282#issuecomment-6896891194)：开发席将已接受主干 `0186fb9` merge 入诊断分支，变更记录按并集合并且保留已发布 `0.126.0` 节字节，重新完整门禁后正常 push；监督席按新精确头和 macOS 全链复核后决定合并，旧 PASS 不外推。本次迁入已在 `da45a28` 全链验证的必要项目内临时根／仓库边界／无 clone 夹具，不带 #234 配置下沉、声明或源码图门，也不带额外日历回归。新增五项临时根反例、六项隔离定位测试并迁出一条物理仓库外断言，预期主单测 `1959+5+6-1=1969`，仍以实测和 README 二次计数为准。正式 G1/G8、产品 meta 准入与原失败断言不变；本地整合不冒称独立 master 复验。

新基线首轮完整运行 rc1：1844 过/124 跳/1 败，共 1969；唯一失败为八进程同内容 query-add 中一个进程返回 `SqliteError: database is locked`，已建 [#286](https://github.com/NelsonLongxiang/ygl-trees/issues/286)，原红保留。三波各八进程的定额取证捕获两次事务 INSERT 的 SQLITE_BUSY，现有重试恢复；这不证明原失败根因。测试补齐所有子进程 stderr/status/signal/耗时及失败留证，仍保持八进程、300 秒及原 all-rc0/单行断言；B4/诊断定向 9/9 过，产品锁和重试策略未改。后续完整门禁不得据碰巧通过关闭 #286。

## #286 SQLite 写锁候选（独立分支，未交付）

> 2026-12-06 续注：候选 `b016da7` 已随 PR #282 合入主干，本节保留为合入前的现场记录。余项（同一头上的跨平台重复并发读数与关单口径）见 [#286 一页设计](sqlite-concurrency-observation.md)。

#282 的冻结本地头 `25bbff5` 完整门禁 rc0，但正常 push 的 README 二次单测中，十二进程 KB 写入出现 `database is locked`；只停止本席 push 子树，远端分支仍 `598dd0f`，未跳钩子或重推碰绿，原红保留。另开 `fix/sqlite-writer-reservation-286`，不移动 #282 分支。

确定性双连接交错证明一种失败机制：事务去重读取后，另一连接提交会导致 `SQLITE_BUSY_SNAPSHOT`，原五次尝试可被连续耗尽；原未取完整栈的失败进程是否同一原因仍不冒认。候选仅在 SQLite 事务内、回调前执行零行 `UPDATE meta SET value=value WHERE 0` 预留写槽，原等待／重试预算、事务原子性和 PG 路径不变。新增六例中旧代码三绿三红，修正去重拦截范围后与提交后事件测试共 10/10；相同断言移除预留语句再次三红，源码逐字恢复。构建后的原八进程去重、十二进程 KB 双写、事件及新回归共 16/16 通过，无跳过。

预期完整计数 `1969+6=1975`，以本轮全链及 README 二次实测为准。非作者 WIP 评审 `direct-90bee82d` 与监督席交付顺序请求 `direct-9a4407d6` 尚未终态；不把定向绿灯当作完整验收，不将产品修复擅自混入诊断 PR，不关闭 #286、不冒称独立 master／G8 通过。 首轮全链主单测 1849 过/124 跳/2 败，共 1975，唯一失败文件为 quote-mismatch-error 的两个旧 manager mock 缺少 query 方法；没有改变产品错误语义。mock 现严格断言唯一预留 SQL 与调用次数，原 QuoteMismatchError、非 PgCapabilityError、source id 与批次物理行号断言均保留；修正后定向 12/12 通过，原红留存。第二轮完整验证以新冻结输入为准。

## #202 后继：轮询不能挤掉 watcher I/O 诊断（PR302 已合并，根因未修）

按监督队列 `direct-058556cdc0c1` 的 B 项及 [取证缺口说明](https://github.com/NelsonLongxiang/ygl-trees/issues/202#issuecomment-7036632889)，在 Item2 PR301 交付后的空档，初始从 `2c75ddb` 建独立 `test/watcher-io-trace-202`；后依监督新单 `direct-034b751c0d4d` 将旧基线验证停止并保原，从已合入 v16 的实际主干 `2ae9851` 重新验证。两共享席已交回本阶段窗口，Item2 精确头与旧 refs 保留。原测试 256 条环形记录会被 settled/projection 轮询挤掉关键事件；原快照用例加入确定性注入，先观察目标失败，再分离 `io_trace/io_dropped`，普通 trace/dropped 保持。两缓冲各限256条；3000条轮询不挤掉创建/改写的 filename/read/stat、错误及时间戳，I/O 自身溢出如实计数，已取快照不随后续记录改变，序列化仍含原序信息。

原快照的源 PASS／索引 FAIL、revision、脏标记和“不修复索引”断言保留；实际生命周期失败继续在清理前落盘同一快照。PR302 精确头 `6baa42f` 已经监督席 macOS 正常完整链 rc0、三变异杀死及非作者 PASS，合入实际主干 `134c56d`。仅测试诊断，不改产品或超时，#202 仍开放等待真实失败证据；不迁作根因修复。本地正常完整链与带钩子 push 亦 rc0。原队列 A/#178 的 G8 已被监督撤销为 CANCELLED/NOT_RUN，合入 #295 后留待属主批准的发布复核，不改 G8 脚本。

## #27 品味提取六项取舍（D1–D6）已裁，不批开发

[taste-extraction-plan.md](reviews/taste-extraction-plan.md) §4 的六项取舍已由属主于 2026-11-29 裁定，按评审席建议定，原话见 [#27 评论 7252888719](https://github.com/NelsonLongxiang/ygl-trees/issues/27#issuecomment-7252888719)（由观察员代决转达）：D1 运行时 agent 判分不开、远期只在三条件下用于构造期；D2 现在走数据侧前缀约定，spec 侧并入 T4 评估；D3 契约 1.3 先收 `semantic_scope`、原料 provenance、submission 扫描清单，`distinct` 与 `channel` 看试点数据；D4 复审期先走约定；D5 试点案例与判断者由属主提供，评审席只验结构；D6 试点台账用独立 `YGL_HOME`。

裁定只定取舍：**不批开发、发版或关单**，#27 保持开放。方案稿里的 T1–T8 排程与「T1/T2/T7a 可即并行」是 2026-10-21 的原稿表述，不是当前开工授权；各工作流的契约冻结、输入、实现与验收仍须分别核实与承接。D5 的案例与判断者尚未交付；裁定中的「契约 1.3」是原计划批次名称，不证明当前版本已包含该能力，也不冻结后续新增字段、枚举或版本下限。

按[文档治理](doc-governance.md)「一事实一家」与[评审目录约定](reviews/README.md)「报告原文不改写」，裁定状态记在本文件，方案稿正文保持原稿、只在承接行留指针。

## 明确推迟（不进本计划）

- ~~claim 仲裁工作流、query↔source 关联、markdown 批量导入、调度并发锁~~（0.5.0 已交付）
- ~~单测框架~~（0.17.0 已交付：vitest 37 用例）
- npm 实际发布（外部动作需用户确认 registry）、choice/score 题型接入

## 完成定义（DoD，每里程碑通用）

1. `pnpm build` 零报错；`pnpm test`（build + demo 含新断言）全绿
2. 新行为有 demo 断言或可复现验证记录（命令 + 输出贴进提交说明）
3. README / usage 与实际命令面一致
4. 版本号推进 + git 提交（一个里程碑一个合并点，任务可多提交）
