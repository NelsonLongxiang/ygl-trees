---
name: pg-compat-drift
description: PG 单写后端行为漂移登记册（B0 四护栏之②：发现→登记→统一口径，禁静默改）
kind: 参考
---

# PG 兼容行为漂移登记册

> 依据：`docs/reviews/pg-write-backend-plan.md` §B0 四条护栏之②——「行为漂移登记制：
> 发现 → 登记（本文件）→ 统一口径；禁静默改（digest 血统同族纪律）」。
> 任何 SQLite 与 PG 在同一输入下行为不同的地方，**必须在此登记**，不得在代码里静默分叉。

## 登记格式

| # | 发现时间 | 面 | SQLite 行为 | PG 行为（预期/实测） | 处置口径 | 状态 |
|---|---|---|---|---|---|---|

## 已登记项

| # | 发现时间 | 面 | SQLite 行为 | PG 行为 | 处置口径 | 状态 |
|---|---|---|---|---|---|---|
| 1 | 2026-10-25 | `AsyncOpsReads.runs()` 排序 | `ORDER BY started DESC`（runs 表列为 started/finished/rc，**无 created**） | 同 SQL（方言中立） | 统一按 `started` 排序；不得假设 `created` 存在 | 已修（#77） |
| 2 | 2026-10-25 | `relations` 源列 | 列名为 `src_type/src_id`（**无 `src`**） | 同 schema | facade 一律用 `src_id` | 已修（#77） |
| 3 | 2026-10-25 | `jobs` 名称列 | 列名为 `title/command`（**无 `name`**） | 同 schema | facade 一律用 `title` | 已修（#77） |
| 4 | 2026-10-25 | `patrol_findings` 时间列 | `first_seen/last_seen`（**无 `ts`**） | 同 schema | facade 一律用 `last_seen` | 已修（#77） |
| 5 | 2026-10-25 | `node_conditions` 归属列 | `node_id`（**无 tree_id/node_key**） | 同 schema | facade JOIN `nodes` 取 tree/key | 已修（#77） |
| 6 | 2026-10-25 | `date(ts)` 日粒度 | SQLite `date()` 函数 | PG **无** `date()`（有 `date_trunc`/`::date`） | facade 改用 `substr(ts,1,10)`（双端支持；ISO-8601 前缀即日期） | 已修（#77②） |
| 7 | 2026-10-25 | `datetime('now', '-N days')` | SQLite 相对时间函数 | PG 无此写法（`now() - interval`） | cutoff 在 JS 计算后作参数传入（`WHERE ts >= ?`） | 已修（#77②） |
| 8 | 2026-10-25 | `rowid` 排序 | SQLite 隐式 rowid | PG 无 rowid（需显式序列列） | `events` 用 `ts DESC`（有索引，等价排序） | 已修（#77②） |
| 9 | 2026-10-25 | 同步委托面 | 委托层直接调同步 `Store`/`TreeStore`（SQLite 同步 API） | PG 驱动全异步——同步调用无法到达 | `AsyncDb.dialect` 标记；非 sqlite 方言调用同步委托 **fail-closed 抛错**（`assertSyncDelegationAllowed`） | 已修（#77③） |
| 10 | 2026-11-03 | 科技树 `buildIndex` 节点读取顺序（`node index` / `node validate` 产出的 topo_order、tiers 数组顺序） | 无 `ORDER BY`，返回 rowid（插入）顺序 | 无 rowid；显式 `ORDER BY created, id` | 计数、门槛、解锁判定与 tier 值两端一致；仅当多个节点在**同一毫秒**创建时，数组内并列项的先后可能不同。SQLite 侧不改（避免改动既有输出），golden 用例只用跨进程逐个创建的节点（无同毫秒并列） | 已登记（#176 W1-T2） |
| 11 | 2026-12-14 | `node search` 等分结果内部顺序（`matched` 与 `title_matched` 均相同的行） | 并列时按 `bm25(nodes_fts)` **升序**（越小越相关） | 并列时按 `ts_rank_cd(nodes.ngram_tsv, …)` **降序**（越大越相关） | 两个打分函数量纲不同，并列行的先后两端可不同。召回集合、投影键、每行的 `matched`/`title_matched`、以及 `(matched DESC, title_matched DESC)` 的层序两端一致；这两层相同的行不保证先后。真 PG 对照见 `b8-pg-techtree.spec.ts`（中文、英文、复合词）。修复前 PG 该命令因绑定参数缺失恒 rc1，见 #176 | 最终口径（#176 W4） |
| 12 | 2026-12-14 | `kb search` / `node search` / `skill match` 的带标点查询词（如 `invoice-review`） | token 经 `ngram` 保留整词，连字符等标点不参与分词；无命中时返回 `[]`，rc 0 | 清洗步骤把标点替换为空格后直接作为 `to_tsquery('simple', …)` 实参，裸空格是 tsquery 语法错误，命令 rc 1（`syntax error in tsquery`） | 已修：三处共用 `pgTsQuery`（`core/text`），标点只作词项分隔，多词项以 `&` 连接（`invoice-review` → `invoice & review`），无可用词项时跳过该 token。带连字符查询在两端均为 rc 0 | 已修（#176 W4） |
| 13 | 2026-12-15 | `research claim evaluate` 决策模型不可用时的 `model_label` / `reasoning` | 原先返回 `uncertain` 与缺少凭据的提示 | 原先返回 `离线` 与插件未加载的提示 | 共用回退结果。两端返回 `model_label: "uncertain"`、`model_confidence: null` 和「决策模型不可用，使用手动置信度」，断言、证据和 `claim.eval` 审计保持原值 | 已修（#176 W1） |
| 14 | 2026-12-15 | `research source search` 的 `title_matched` 与末级排序（共用 `aggregateTsv` 的检索也采用同一标题加权） | 每个候选按标题匹配的不同查询词项数加权，末级按 `bm25` 升序 | 标题加权原先随全文候选重复累加，现按 SQLite 规则计数，末级按 `ts_rank_cd` 降序 | 已修标题计数。`quarterly ledger totals reconcile` 对照中，同一来源的全文命中数在两端均为 4，标题计数均为 1。召回集合、投影键和 `(matched DESC, title_matched DESC)` 层序相同，同层结果的末级相关性排序保留差异；索引对标点的分词差异见 #12 | 最终口径（#176 W4） |

## #176 已裁定的边界

[统筹裁定](https://github.com/NelsonLongxiang/ygl-trees/issues/176#issuecomment-7743470978) 采纳 #11 与 #14 为 W4.1 的最终口径。验收按召回集合、投影键和 `(matched DESC, title_matched DESC)` 层序比较，保留同层的末级相关性排序差异。

W1 的 `job` 调度与执行拒绝面、`--global` 会话选择边界和 `project rm --force` 安全边界见 [W1 永久边界](pg-compat.md#w1-永久边界)。W3.1 的验证入口见 [官方 PG 验证链](pg-compat.md#w31-官方-pg-验证链)，`--db` 永久拒收 PostgreSQL URL。

## 纪律

1. **新发现先登记再改码**——登记行含 SQLite/PG 双侧行为与处置口径；
2. **禁止静默改**——同一层行为分叉没有登记行，视为评审阻断项；
3. **口径统一后**——两边实现按登记口径走；若确需保留差异，写明理由与影响面；
4. G7 严格矩阵的 `drift-registry` 步骤校验「已登记项」的表。空表须保留表头；每行须有唯一编号、双端行为、处置口径，以及带议题或 PR 编号的 `已修`、`已登记` 或 `最终口径` 状态。待裁定、缺字段或格式错误会使该步骤失败。
