# plan 执行记录归档 · 2026-12-06（0.129.0–0.130.0 发布候选及 #202/#203/#209/#286 Windows 诊断记录）

> 从 [plan.md](plan.md) 拆出，原文未改。以下小节写于 0.129.0–0.130.0 周期，标题里的「Draft／未 tag／未交付／根因未修」为当时状态；发布候选对应 tag `v0.129.0`、`v0.130.0` 均已存在，PR #282／#301／#302 已合入，#203／#209 已关闭；#202 与 #286 仍开放，余项见 [sqlite-concurrency-observation.md](sqlite-concurrency-observation.md)。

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

