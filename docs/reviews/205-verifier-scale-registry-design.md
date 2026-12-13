---
name: 205-verifier-scale-registry-design
description: 验证器从单实例到规模化注册表的架构去向——S0–S5 各期与已合入 PR 的映射（S2 #349/#365/#439、S3 #366/#367、S4 #368/#376/#379/#390/#392、S5 #402/#409/#413/#416）、各期均按切片交付、S5 收仓剩余三步与依赖（设计页，不改代码、不关 #205、不重盘 D1–D5）
kind: 设计
---

# #205 设计页：验证器规模化注册表的架构与剩余路径

状态：Draft。只记录现状与剩余路径。不改代码、不动在途 PR、不重盘已裁定项（D1–D5、Q7/D1–D6 属 #35），不关 #205。

读数时点：2026-12-08。首稿基线 `master@2e9fda7`；返修稿按评审意见在 `master@06ebc893` 上复核映射表（各期 PR 号以 GitHub API 的 `merged_at` 与标题为准）。本页 S2 执行入口于 2026-12-11 UTC 按 `master@b9aa6e0b` 补核。

## 上下文

#205（2026-11-04 发起）回答的问题：各节点各自手搭验证器（2026-11-04 盘点 10 个独立仓）之后，验证如何规模化——
谁登记、谁执行、结论放哪、过期怎么回收。母设计文档 `verifier-scale-plan.md`（PR #208 合入）定了对象模型与裁定：

- **对象模型**：Pack（`ygl-verifier-pack/1` 定义）/ Instance（绑定，注册表行，内容寻址 id）/ Run（证据，内容寻址、append-only）；
- **节点**：从「仓的拥有者」变为「持租约的执行者」；`latest.json` 与舰队聚合退化为查询；
- **裁定**（2026-11-04 监督席，属主授权）：D1 SQLite 试点、S2 起 PG；D2 create 开放、retire 需池负责人；D3 TTL 7 天 / SLA=3×节奏 / K=20 / 每负责人 50 活跃；D4 未登记验证器不调度不聚合、巡检点名、30 天待清理；D5 每日 `db export` + PG 镜像。

本页只补一件事：**S5（收仓）这一期走到哪、还差什么、按什么顺序收口**——S0–S4 的验收判据见母计划 §7，本页不复述。

## 决策（现状映射：切片与已交付物）

#205 的分期（母计划 §7）与实际交付的对应，全部在当前 master 上可核：

| 母计划期 | 状态 | 交付物（已合入 master 的 PR；issue 号另注） |
|---|---|---|
| S0 登记表与入口 | **已合** | issue #206；`verifier_instances` + `verifier_runs` 与 `verify instance create/list/show/retire`（S0 起于 schema v13；现为 v19，见下） |
| S1 桥接 | **已合** | issue #207；legacy-repo 适配器（现有 `latest.json` → 运行记录）、舰队聚合双读 |
| S2 执行者 | **实现已合（三片）** | #349（schema v17、中央 PG 租约围栏与操作回执）、#365（证据暂存与原子 PG 回交）、[#439](https://github.com/NelsonLongxiang/ygl-trees/pull/439)（`verify run --instance` 自动认领、执行、回交、发布与释放租约）。#205 的发版后复查继续按关单条件核对。 |
| S3 生命周期 | **已合（两片）** | #366（S3 Slice 1：只读巡检、配额审计、保留集规划）、#367（S3 Slice 2：7 态状态机迁移、负责人配额强制、保留集回收） |
| S4 包接入 | **已合（五片 + #440 默认收口）** | #368（Slice 1：包 linter 与签名校验）、#376（Slice 2：schema v19 `verifier_packs`）、#379（Slice 3：包登记表 CLI 与绑定实例创建）、#390（Slice 4：`verify pack resolve` 与 `--expect-spec`）、#392（Slice 5：回交时的 pack-pin 强制）；**#440（[#441](https://github.com/NelsonLongxiang/ygl-trees/pull/441)，2026-12-08 合入）把默认翻转为「必须已登记且未退役」**：`create` 不带开关即拒未登记包（指路 register 或 `--allow-unregistered` 逃生门，放行时黄字警告 + 行记 `unregistered_allowed`），`patrol` 点名「活跃但未登记/已退役」实例；`--require-registered-pack` 退化为加验活钥签名的强化路径（与逃生门互斥）。历史注：本行旧文写「拒收需显式开启/默认不开启」，系 #379 时的向后兼容，已不成立 |
| S5 收仓 | **进行中（四切片已合）** | Slice 1 #402 `list --kind`（legacy 清点）→ Slice 2 #409 `rebind` → Slice 3 #413 `cutover-check` → Slice 4 #416 `fleet`（只读 M-criteria 聚合，`--strict` 判 PASS/FAIL） |

schema 版本随各期推进：S0 起于 v13，S2 第一刀（#349）升到 v17，S4 Slice 2（#376）升到 v19；`SCHEMA_VERSION` 现为 19——不是 S0 交付了 v19。

**各期都按切片交付**（不只 S5）：S2 三片、S3 两片、S4 五片、S5 四片，共 14 片（另见 S4 默认行为收口）。各片的验证面不一（有的含真实 PG 套件被记 NOT_RUN、有的完整门禁未跑，见各 PR 正文），本页不对「每片独立可验」作统一断言。

S5 这一期另有其决策含义（本页记录，非新裁定）：原计划的「一个编排脚本 + 原语退场」被拆为**四片逐个送审**（三片只读 #402/#413/#416，一片写入 #409 `rebind`——新建 pack 实例、原子换绑、可同事务 retire），原语就绪后由使用方组合；编排脚本不再前置，退场编排脚本降级为收仓后的一次性脚本。

### S5 剩余三步（收仓路径）

收仓路径按 `cutover-check` 的 `open_legacy_count = 0` 倒推。换绑用 `verify instance rebind`。双跑需要自动回交时，可用 `verify run <spec-id> --db <snapshot.sqlite> --instance <id> --holder <who>`。租约与回交使用由 `YGL_DB_URL` 配置的中央 PG，检查器读取 SQLite 快照。

1. **换绑执行**：对每个 legacy-repo 实例跑 S5 Slice 2（#409）的 `rebind`（原子：建 pack 实例 + 换绑 + 可选同事务 retire）；前置是每个仓的**抽包**（母计划 §6.2：`specs/` + `tree.json` + 夹具 → `@<项目>/ygl-v-<名>`）——抽包是仓内容工作，不是注册表代码，按仓逐个做；
2. **双跑对照**：换绑后并跑 K 轮（D3：K=20），`cutover-check --strict` 核 `verdict_mismatch / unbound / target_sha_mismatch` 全清；
3. **收仓**：`open_legacy_count=0` 后，#205 关单条件达成（含发版后复查），编排脚本按 sunset 退场。

### 与在途/已合 PR 的边界

- **#416（S5 Slice 4）已合入**（2026-12-07T22:36Z，经非作者变基 + 等价核迁移，最终头 `537d2777`）；
- 设计页成文时**没有同区在途 PR**（S5 切片链暂告一段落）；
- 本页不预设后续切片的接口与表结构——若 S5 剩余三步需要新原语（如批量换绑），届时另开切片送审，不在本页锁定形状。

## 后果

- **对使用者**：`verify instance list --kind legacy-repo`（Slice 1）给出待换绑清单；`fleet`（Slice 4）给全舰队健康；`cutover-check --strict`（Slice 3）给收仓判据——三者组合即 S5 剩余三步的操作面，**不需要新命令**；
- **对实现者**：S5 剩余是**数据工作（抽包+换绑）而非平台工作**；平台侧已有 S2 自动回交和 S4 包登记默认校验（见映射表），新需求按需另开片；
- **对维护者**：legacy 退役后，注册表只剩 pack 实例；TTL/保留/配额（D3）继续由 S3 的巡检与状态机（#366、#367）执行；`latest.json` 适配器在全部换绑后可降级为只读归档读取；
- **未决项**（不阻塞本页，留待 S5 执行时按需裁）：①每个仓抽包的验收口径（复用包方案 VP-1/2/3 还是从简）；②双跑对照的节奏与机器预算（D3 只定了 K=20 与 SLA 倍数，没定并发上限）；③编排脚本的 sunset 时点。

## 证据与出处

- 母计划：`docs/reviews/verifier-scale-plan.md`（PR #208 合入；§5 生命周期表、§6 迁移四步、§7 分期验收、§8 裁定 D1–D5）；
- 切片交付（各期）：S2 #349/#365/#439、S3 #366/#367、S4 #368/#376/#379/#390/#392、S5 #402/#409/#413/#416（#416 含非作者变基与等价核记录）；逐号核对以 GitHub API `pulls/<n>` 的 `merged_at` 与标题为准（另注：#367 的 base 是 #366 的特性分支而非 master，其内容经 #366 合入链进入 master，合入链上逐字节一致）（`git log --grep` 的 merge 标题会重复，不可作唯一来源）；
- 身份与边界：#35 设计页（`35-recursive-verifier-identity-design.md`，Q7/D1–D6 已裁，本页不复述）；
- 读数命令：`gh api repos/NelsonLongxiang/ygl-trees/pulls?state=…`（PR 状态）、`git show <ref>:<file>`（内容核），2026-12-08。
