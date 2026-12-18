# ygl-trees PostgreSQL 兼容方案

日期：2026-10-15 ｜ 状态：**L1 同步 + L1.5 迁移已交付（0.6.0/0.7.0）；L2 双后端 2026-10-15 取消；2026-10-25 属主重新立项单写后端（D1=是，SQLite 默认/PG 可选，永不双写）** ｜ 关联：[research.md](research.md) · [spec.md](spec.md) · [plan.md](plan.md)

## 巡检（#176 W1）

PG 模式的 `patrol add/rm/ack/fp/fix` 在 PG 事务中更新检查或处置队列并记录审计。`patrol run` 使用 `db snapshot` 的捕获逻辑生成内存 SQLite 快照，按 SQLite 方言运行检查，再将发现写回 PG。`patrol list/findings` 直接读取 PG。

## 0. 决策上下文

项目身份是"单一 SQLite 文件就是全部状态、零运行时依赖"。PG 兼容有三种层级，代价差一个数量级。本文档是 L0（方案层）：盘点真实依赖面、给出分层路线与设计，**不动代码**；批准后按 L1 → L2 逐层实施。

| 层级 | 内容 | 工作量 | 零依赖哲学 |
|---|---|---|---|
| **L1 同步目标** | SQLite 仍是唯一事实源；新增 `db sync pg <url>` 单向全量镜像，供 SQL 工具/团队分析 | M（一会话） | 保持（pg 驱动为可选依赖，按需引入） |
| **L2 双后端** | `--db pg://…` 可作为唯一事实源；FTS/迁移/内省/锁全部双轨 | L（多会话） | 放弃（用 pg:// 时 pg 驱动必选） |
| L3 双向同步/多主 | — | 不做（明确非目标） | — |

## 1. 目标与非目标

**目标**：让 ygl-trees 的数据能被 PG 生态消费（L1），并在需要协作/集中管理时能整体切换到 PG 而不丢失任何现有命令语义（L2）。

**非目标**：不改默认体验（无 PG 时一切如旧）；不做双向同步；不引入 ORM（保持手写 SQL + 薄适配层）；不追求 SQLite 与 PG 逐字节一致的 dump。

## 2. SQLite 依赖面盘点（全部触点，含代码位置）

| # | 触点 | 位置 | 现状 | PG 对应 | 代价 |
|---|---|---|---|---|---|
| 1 | FTS5 虚表 ×5（skills/sources/evidence/kb/nodes_fts） | db.ts SCHEMA_SQL | 写入路径维护影子表 | **不迁移结构**：ngram 已是预分词文本列，PG 侧用 `tsvector` 生成列 + GIN 索引（`to_tsvector('simple', ngram)`） | S |
| 2 | `MATCH` + `bm25()` 逐 token 循环 | store.ts fts()、tree.ts nodeSearch | 逐 token OR + hits 计数排序，LIKE 兜底 | 同算法换谓词：`ngram_tsv @@ to_tsquery('simple', $t)`；hits 计数仍在 JS 聚合，**排序语义完全保留** | M |
| 3 | `PRAGMA user_version` 迁移版本 | db.ts migrate() | 整数版本号触发升级 | `schema_migrations(version, applied_at)` 表 | S |
| 4 | `PRAGMA table_info` 列存在检查 | db.ts upgrade2to3 | ALTER 前探测 | `information_schema.columns` | S |
| 5 | `sqlite_master` DDL 提取 | cmds/db.ts export、db.ts tablesPreExist | dump 自带建表语句 | `pg_catalog`/`information_schema`；L2 下 dump 改为方言中立 INSERT 格式（两边一致） | M |
| 6 | `INSERT OR REPLACE`（dump） | cmds/db.ts | 重放幂等 | `ON CONFLICT DO UPDATE`（PG 语法） | S |
| 7 | `rowid` ×2 | events 排序（store.ts:28）、迁移回填（db.ts:386） | 隐式行号 | events 加显式 `seq INTEGER GENERATED ALWAYS AS IDENTITY`（排序改 seq）；回填改 PK 定位 | S |
| 8 | `PRAGMA journal_mode=WAL` / `foreign_keys` | db.ts 构造器 | 每次打开设置 | no-op（PG 服务端自管；FK 声明即可） | S |
| 9 | WASM VFS mkdir 锁（tick.lock、`<db>.lock`） | job.ts、cli.ts | 进程互斥 | L2 用 `pg_try_advisory_lock()`；并发本身由 MVCC 解决 | S |
| 10 | 类型 | 全部 schema | TEXT/INTEGER/REAL | text/integer/double precision，**逐一同形**（布尔语义保持 integer 不转 boolean，避免翻译层） | S |
| 11 | 驱动 | package.json | node-sqlite3-wasm（唯一依赖） | `pg`（node-postgres）作 optionalDependencies + 动态 require，缺失时给出安装提示 | S |
| 12 | 多语句 exec | db.ts exec（SCHEMA_SQL 整段） | sqlite3_exec 天然支持 | node-postgres 简单查询协议同样支持多语句（无参数占位时） | S |
| 13 | `--db <file>` 参数 | cli.ts | 文件路径 | 前缀 `pg://`/`postgres://` 时切 PgBackend | S |

**关键结论**：最硬的 CJK 检索问题已被现有架构化解——ngram 列在**写入时**完成分词，PG 侧用 `simple` 词典的 tsvector 即可获得等价召回，**不依赖 zhparser/pg_jieba 等中文扩展**（多数托管 PG 装不了）。排序语义（hits 优先）由查询算法而非数据库特性决定，跨方言可复用。

## 3. L1 设计与实现：`db sync pg <url>`（已交付，0.6.0）

```
ygl-trees db sync pg <url> [--tables a,b] [--json]
  url 也可来自环境变量 YGL_PG_URL（避免凭证进 shell 历史）
```

**实现与原设计的两处偏差（更优）**：

- **镜像 DDL 不再手写**，改为运行时由 `PRAGMA table_info` 驱动生成（类型映射 + PK），源 schema 演进自动跟随——原方案"双 DDL 漂移"风险在 L1 层面直接消失。镜像表仅保留 PK，不带 FK/UNIQUE（约束活在事实源 SQLite 侧，镜像是分析面）
- **中文检索**：5 张可检索基表（skills/sources/evidence/kb_notes/nodes）在镜像侧用**同一份 ngram 分词器**（text.ts）重算 ngram 列 + `tsvector GENERATED ... ('simple')` + GIN 索引（PG ≥ 12；更低版本退化为 ngram-only 列表，LIKE 可查）

**同步算法**：全量刷新——逐表 DELETE（子表先）+ 批量 INSERT 500/批（父表先），事务内；FTS 虚表不同步。幂等，重复执行结果一致。

**实测验收（docker postgres:16-alpine @ 127.0.0.1:15432）**：

- demo 库 23 表同步成功；`db stats`（已补齐树表口径）与 PG `count(*)` 逐表严格一致（18 张统计表全对齐）
- 中文检索等价：SQLite `kb search "科技树"` 与 PG `ngram_tsv @@ to_tsquery('simple','科技')` 命中同一行；英文 token 同验
- 幂等重跑 ✓、`--tables` 白名单 + 未知表 rc=1 ✓、坏 URL rc=1 ✓、`--json` 纯净 ✓
- `pg` 为 optionalDependencies（8.23.1），无 PG 场景零影响；驱动缺失时给出安装提示

**测试容器**（本机已建，可复用）：`docker run -d --name ygl-pg-test -e POSTGRES_USER=ygl -e POSTGRES_PASSWORD=ygl -e POSTGRES_DB=ygltest -p 15432:5432 postgres:16-alpine`，连接串 `postgres://ygl:ygl@127.0.0.1:15432/ygltest`。

## 4. L1.5：`db migrate pg <url>`（已交付，0.7.0）

**与 sync 的分工**：sync 是可刷新的 PK-only 镜像（SQLite 始终是事实源）；migrate 是**一次性完整保真毕业**——目标库自带全部 FK / UNIQUE / 索引约束。迁移后，在独立 `YGL_HOME` 中使用 `YGL_DB_URL` 和 `db bind-pg` 接入 PG。

- `db migrate pg` 使用 `YGL_PG_URL` 选择目标。迁移期间在源 SQLite 保持写事务，等 PG 确认提交后才落盘只读标记。JSON 成功回执包含 `source_archived: true`。新 CLI 工作区连接拒绝打开归档，已有连接的常规表写入也会失败。可用 SQLite 客户端只读查阅原文件，标记随文件复制保留。需要把某个副本恢复为 SQLite 工作区时，先将它放到独立的 `YGL_HOME`，执行 `ygl-trees db unarchive`，再用该目录运行普通命令。该命令只移除所选副本的标记和写保护，不改 PG，也不会自动解除其他副本的归档。
- PG 的 DDL、数据与计数校验在同一事务。PG 失败时回滚暂存的源库归档操作。两个数据库各自提交。若 PG 已提交但源归档未确认，先停止源库写入并检查两库，再决定如何继续。
- **安全门**：目标非空（我们的表里有数据）默认拒绝并提示 `--fresh`（drop 重建）或改用 `db sync pg`
- **整数保真**：SQLite → PG 的复制按精确整数读取，目标 `bigint` 列保留有符号 64 位值。迁移提交前按十进制文本核对整数列，避免 JavaScript 安全整数范围之外的舍入。
- **防漂移守卫**：手写全量 DDL 与源库 `PRAGMA table_info` 列集逐一比对，不一致即中止——手写 DDL 腐化在迁移期暴露而不是静默错库
- **检索就绪**：5 张可检索基表同样带 ngram + tsvector('simple') + GIN
- **实测**（docker postgres:16）：demo 库 24 表迁移，FK 25 / UNIQUE 60 约束落库且**活体验证**（插入重复 content_hash → 23505；孤儿 FK → 23503）；20 张统计表计数严格对齐；中文 tsv 检索命中与 SQLite 一致

## 5. L2 双后端：已取消（2026-10-15 决策）

原方案的 L2（`--db pg://` 作唯一事实源）取消，两个独立理由：

1. **架构决策（用户裁定）**：避免双后端同写。单事实源 + 单向导出（sync/migrate）覆盖了全部实际场景，双写只会引入分裂脑与一致性税
2. **技术发现（成本再评估）**：Store/TreeStore 全栈同步架构 vs pg 驱动纯异步。实现 PG 写后端要么全栈 async 化（60+ 方法、所有命令层），要么 worker+Atomics 同步桥（脆弱）。原方案文档低估了这层阻抗失配——它才是 L2 的主导成本，比方言分叉大得多

后续若真出现"必须以 PG 为唯一事实源"的场景，应作为**独立工具**重新立项（复用本项目的 schema 设计与 ngram 检索策略），而不是给 ygl-trees 加第二写入面。

## 6. 风险表（更新后）

| 风险 | 等级 | 缓解 |
|---|---|---|
| 生成列 STORED 在旧 PG（<12）不可用 | 低 | 运行时探测 server_version_num，旧版自动降级为 ngram-only（LIKE 仍可查） |
| tsvector 与 ngram 的召回差异（simple 词典停用词） | 中 | simple 词典基本不停用 CJK bigram；实测中英文 token 命中一致；如现差异可改手工 tsvector 拼接 |
| 全量同步/迁移在数据增长后变慢 | 低 | 已预留增量方案（updated 游标）；量级触发再实施 |
| 手写 MIGRATE_DDL 与源 schema 漂移 | 中 | 两道防线：① 迁移期列集守卫强制中止（已实测拦截路径存在）；② CI 结构门禁 `scripts/schema-parity.mjs`（contract-audit 每次跑，#176 W5a）逐表比对列集、类型类、NOT NULL、DEFAULT、主键、外键（含 ON DELETE）、唯一约束与普通索引，方言上不可能一致的差异须登记在 `DIALECT_EXCEPTIONS` 并写理由（当前 1 条：`events.seq` 的序列默认值）。W5a 上线时抓到并补上了 PG 缺失的 `idx_events_kind_entity`。已迁移的 PG 库通过 `ygl-trees db upgrade`（目标取自 `YGL_DB_URL`，见本节「PG 升级轨（#176 W5b）」）取得补的索引；W5b 已交付，回放验收见 [b8-pg-upgrade](../packages/ops/tools/tests/b8-pg-upgrade.spec.ts)。基线 v12 之前的旧库不在升级轨上，需重新 `db migrate pg` 到新库 |
| optionalDependencies 在 pnpm install 默认装上 pg | 低 | 接受（体积小、无传递依赖） |

## 7. 建议与下一步

1. ~~批准 L1~~（已交付）——sync（可刷新镜像）与 migrate（一次性毕业）覆盖单向导出全部场景
2. SQLite 工作区可用 `job` 定时镜像。PG 业务工作区的定时任务由外部调度，见 [W1 永久边界](#w1-永久边界)。
3. ~~L2 已取消（§5）；若未来需要"PG 为唯一事实源"，作为独立工具重新立项~~——2026-10-25 属主重新立项后，PG 作为唯一写后端已按 [B8 单一 PG 业务后端](#b8-单一-pg-业务后端) 交付（永不双写；逐命令可用面与永久拒绝口见 [W1 永久边界](#w1-永久边界)），不再需要另立工具

## B8 单一 PG 业务后端

业务入口使用 `YGL_DB_URL`，可连接通过 `db init`、`db migrate pg` 或 `db import` 准备的目标。`YGL_PG_URL` 只供 `db sync pg` 和 `db migrate pg` 使用。凭证由用户配置环境变量，PG 用独立 `YGL_HOME`。SQLite 文件、显式 `--db` 或不同目标的已有绑定与 PG 选择冲突时，在连库前返回 rc2。

**PG 初始化（#176 W2-S3）**：先准备 PostgreSQL 12+ 的数据库和可写空 schema，设置 `YGL_DB_URL`，再运行 `ygl-trees db init --json`。命令使用新连接的 `current_schema()`，并把该 schema 记入库内及本地绑定。切换 `search_path` 后，原工作区会拒绝初始化、绑定和业务命令，请恢复原值。旧格式的本地绑定缺少 schema 时，使用独立 `YGL_HOME` 初始化新工作区。命令将表、索引、版本台账、工作区与验证器身份和初始化事件放在同一事务中。提交后发布本地 `pg-binding.json`。新建时 `created: true`，对已由本命令初始化且绑定一致的库重跑时返回 `created: false`，并补写缺失的本地绑定。若提交后本地绑定发布失败，回执明确指出已提交，可修正 `YGL_HOME` 后重跑。其他已有表的目标会被拒绝。此入口创建空业务库，内置技能自动导入仍是 SQLite 初始化的行为。

**PG 升级轨（#176 W5b）**：SQLite 开库时自动升级 `PRAGMA user_version`；PG 改为显式 `ygl-trees db upgrade`（目标取自 `YGL_DB_URL`，不收参数）。
- **版本门**：PG 业务命令先读 `schema_migrations` 里 postgres 的最高版本，必须**恰好等于**本引擎的 `SCHEMA_VERSION`。旧于它：rc1，提示跑 `db upgrade`；新于它：rc1，提示升级 ygl-trees。两种情况都不写库、不写绑定，业务命令从不自动升级。
- **基线**：PG 业务面从 v12（0.119.0）开始，`PG_BASELINE_VERSION = 12`；更早的 PG 库不在升级轨上，需重新 `db migrate pg` 到新库。
- **步骤**：`PG_UPGRADES` 每个高于基线的 `SCHEMA_VERSION` 恰好一条，按版本顺序执行，每条写入台账；`pg-upgrade.spec` 强制「升 SCHEMA_VERSION 就必须同时加 PG 步骤」。
- **索引收敛**：最后重跑一遍 `MIGRATE_INDEXES`（全是 `IF NOT EXISTS`），所以只加索引、不升版本的变更（如 W5a 的 `idx_events_kind_entity`）也能到达已迁移的库；`doctor` 的 `pg_indexes` 项会点名缺失索引。
- **原子性**：全程一个事务，加 `pg_advisory_xact_lock` 锁，任一步失败整体回滚；重跑幂等（`duplicate: true`）。目标库的 `backend_binding` 若属于别的目标则拒绝。错误信息只含标识符，不回显驱动消息与凭证。
- **回放验收**：`b8-pg-upgrade.spec.ts`（G7 真 PG）从冻结的 0.119.0 基线 `fixtures/pg-baseline-v12.sql` 升级到当前版本，目录结构（列/约束/索引）必须与全新 `db migrate pg` 逐项相同。
- **v20 只建结构（#289 C1）**：`workspace_identity` 是 SQLite 原生工作区身份，PG 侧建表只为与 SQLite 共用同一份 schema 并过 `schema-parity`；PG **不写**身份行、不启任何写能力，该表不在 `MIRROR_TABLES` 也不在 `MIGRATE_TABLES`，`db stats` 在 PG 上恒为 0。SQLite 侧的登记、默认关闭与导出/恢复处置见 [原生身份与维护合同](reviews/archive-sdk/289-identity-maintenance-contract.md)。

**PG 只读绑定入口（#176）**：`db migrate pg` 只搬迁表结构与数据，不写 `meta.backend_binding`。纯只读面（或只读验证夹具）无需先跑一次业务写命令，可显式运行 `ygl-trees db bind-pg [--read-only] [--json]`（目标取自 `YGL_DB_URL`，不收位置参数，不要求 `YGL_SESSION`）：在单事务内先校验 `schema_migrations` 版本与生成列 `kb_notes.ngram_tsv`，目标库尚无 `meta.backend_binding` 时插入一条 `mode:pg + url_hash`（不写 `events`/`config`/业务表），已有则校验 hash 一致（不一致即 `rc=1` 拒收且不落本地文件）；事务提交后原子写入 `pg-binding.json`。非 PG 模式、位置参数、未知参数或同 `YGL_HOME` 存在 SQLite 库均在连库前 `rc=2` 拒收。

可用面：`kb add/list/show`、`project new/use/list/show/rm/restore`、`research source/evidence/claim add/list/show`（包括各类型已支持的 file/batch 入口）。批量全部行先校验、单事务写入，中段失败整批回滚；`source add --query` 对既有 query 的挂接同 PG 事务。批3补充 `research query add/attach/list/done`（#176 W1-R1 补齐 `query done` 单事务 PG 写路径与归属校验）、`claim link/unlink/resolve/unresolve`、`source/evidence rm` 和 `kb link/import`。#176 W1-T1 补充科技树第一片：`tree new/list/show/use`、`node add/list/show`；W1-T2 补充结构面：`node link/unlink/rm/move/index/validate`。结构写入在 PG 上先取树级事务锁（`pg_advisory_xact_lock`，跨树移动按 id 排序取两把锁防死锁），因为闭包重建会整树删后重插；`node validate` 与 SQLite 一样会先刷新派生索引，所以在 PG 上也是加锁的事务写。`buildIndex` 的节点顺序在 PG 上显式按 `created, id`，见 `pg-compat-drift.md` #10。W1-T3 补充状态与查询面：`node cond add/rm/list`、`unlock/lock`、`can/ready/path`、`parents/children/ancestors/descendants`、`ready --all`。W1-T4a 补充只读 `node export`：PG 在同一个只读事务快照（`REPEATABLE READ READ ONLY`）内解析选择并读取该树的 trees／nodes／node_edges／node_conditions／node_index，复用同步 `exportTree`，不写库。选择无效或有歧义时返回 rc1。快照结束且连接清理确认后才发布成功输出；`--out` 在目标目录内暂存完整 JSON，以原子重命名替换目标，失败不截断已有文件。导出数组顺序是契约的一部分（属主 2026-11-29 裁定，#176）：`nodes` 按 tier、key，`edges` 按 parent、child、rel、mode、id，`conditions` 按 node、kind、op、value、name、id（id 只兜底）；同一树定义在 SQLite 与 PG 上使用相同排序；往返对照覆盖 nodes、edges、conditions，不承诺重建的索引时间戳等派生内容逐字节相同。门槛判定（`canUnlock`/`ready`/`pathTo`/祖先后代）在 PG 上**不另写一份**：`materializeTree` 把当前树的行（trees/nodes/node_edges/node_closure/node_conditions/node_state/node_index，及 telemetry 条件引用的 events 种类）按 `created, id` 复制进内存 SQLite，再跑同一个同步 `TreeStore`——判定逻辑单一来源，离线等价测试逐节点比对源库与副本。`node import`（W1-T4b）、`node search`（W4）、`node can/ready --eval` 与 `node cond --due [--eval]`（W1-T6）均已接入 PG，明细见下文「W1：科技树命令覆盖」表。写路径与 SQLite 共用同一套语句，事务内的 PG 管理器把 `?` 翻成 `$n`；`tree new`/`node add` 在 PG 上用 `INSERT … ON CONFLICT DO NOTHING`，并发同名只落一行；节点检索输入写进 `nodes.ngram`（PG 没有 `nodes_fts`），读回时去掉 `ngram`/`ngram_tsv`，行形与 SQLite 相同；键序用 `COLLATE "C"` 对齐 SQLite 的二进制序，计数转 `::int`。树选择只写会话键 `current_tree@<session>`，`tree use --global` rc2。W1-K1/K2 补充 `task add/list/doing/done/todo/reopen/cancel/assign/stale`（同名并发写按 `(project,kind,title)` 事务锁序列化版本号，行级 `FOR UPDATE` + 跨项目点名；`task stale` 含 `--all`/`--doing-days`/`--todo-days` 为只读路径，读 PG `config` 阈值与 `events.seq` 末次操作者且不落绑定文件；`task add --node` 经 `rel` 挂 `tracked-by`，与 SQLite 一样先落任务再挂关系，节点找不到时任务保留、rc1 点名节点）。W1-C1 补齐 `config list/get/set/reset`（`list/get` 只读不落绑定文件，`set/reset` 单事务并保持 #150 机密键脱敏与历史事件清洗；真 PG 对照用例见 `b8-pg-config.spec.ts`）。W1-L1 补齐 `rel add/rm/list/prune`（`list`/`prune --dry-run` 只读不落绑定文件；`add` 并发幂等、`superseded-by` 事务锁与跨项目提示同 SQLite；`b8-pg-rel.spec.ts`）。W1-P1 补齐只读 `produce list` 与 `produce show <artifactId>`（投影当前项目的 outline/section/report/spec/design 工件，保持跨项目归属点名与归档项目拒绝，只读不落绑定文件；真 PG 对照用例见 `b8-pg-produce.spec.ts`）。W1-J1 补齐只读 `job list [--project]`、`job show <id|title>` 与 `job logs [--limit N]`（读 PG `jobs`/`runs`/`config`(`job.failing_runs`) 与 `events.seq` 末次操作者 `ORDER BY seq DESC NULLS LAST, ts DESC, id DESC`，不落绑定文件；写/调度面 `job add/run/tick/enable/disable/retire/prune-runs` 仍返 rc2；真 PG 对照用例见 `b8-pg-job.spec.ts`）。#176 W1 补齐 `project rm <name>`（软删归档）与 `project restore <name>`：输出、报错与审计事件同 SQLite；归档对项目行取 `FOR UPDATE`（写命令持 `FOR SHARE`，在途写先完成，之后的写看到 archived 被拒），并在同一事务内清掉指向它的本会话与全局选择键；`project rm --force`（硬删）在 PG 上仍 rc2、不写入（离线对照 `project-rm-pg.spec.ts`，真 PG 用例在 `b8-pg-business.spec.ts`）。其他未列命令均按永久 SQLite 边界返回 rc2（不回落 SQLite，并在错误消息中附明确下一步提示），完整清单与替代面见 [W1 永久边界](#w1-永久边界)。

项目解析只读优先级：显式 `-p/--project` → `YGL_PROJECT` → 当前 session 选择 → 唯一项目；多项目无选择 rc2，指定不存在项目 rc1。不会读取全局最近项目作 fallback。读命令不写选择或文件；`project use` 仅更新本 session 并发事件，返回替换前 prior，archived 拒选，`--global` 拒绝。

`agent match` 在 PG 上复用 `skill match` 的全文检索和目标校验，与 SQLite 共用输出格式和 `--all` 退役提示。无检索词项或全文索引未命中时，按技能名或描述做 `LIKE` 回落。PG 的排序使用 `ts_rank_cd`，SQLite 使用 BM25，等分结果的顺序可能不同（[漂移登记 #11](pg-compat-drift.md)）。输出字段与 SQLite 相同，命中数见 `matched`。PG 匹配保持只读。

`agent brief` 复用仪表盘的 PG 只读快照和 SQLite 的项目解析、输出格式。PG 的 JSON `db` 字段为 `null`。CLI 与 MCP 均可传入项目，读取不更新绑定文件或选择。

`agent log`（含 `--level`、`--run`、`--limit`、`--usage`）与 `agent metrics` 在 PG 上复用同一只读事务快照（机密配置与 `config.set` 机密审计事件已脱敏），零写库、不更新绑定文件、不创建本地 SQLite。PG 模式下 `agent log` 按确定性的 `ts DESC, seq DESC NULLS LAST, id DESC` 排序，避免快照内无序 `rowid` 依赖。`agent ask` 保持拒绝（rc2）。

`library list` 与 `library show`（契约 `ygl-library/1`）在 PG 上可用（#176 W1）：`claim`/`note`/`skill` 复用 `withPgDashboardSnapshot` 只读事务快照，支持 `--limit`/`--cursor`/`--since`/`--scope`/`--project`、frontmatter 首段摘录与 promoted skill 过滤，并对 `claim_evidence` 同时间戳按 `e.id` 决胜、`library show` 按精确 id 优先及 `updated DESC, id DESC` 决胜以消除无序 `rowid` 依赖；`check` 复用工作区本地 `verify/.list-index.sqlite` 与 `verify/specs/<spec_id>/spec.json`（不创建 `ygl-trees.db`）；均零写库、不要求 `YGL_SESSION`、不更新 `pg-binding.json`，用法错误在连库前返 rc2，连接/驱动异常脱敏返 rc1。真 PG 对照见 [B8 library 测试](../packages/ops/tools/tests/b8-pg-library.spec.ts)。

`research claim calibration` 在 PG 上可按项目读取。`--all` 可在无项目选择时读取整个工作区。两端共用校准计算，按事件时间和序号取每条断言的最新评估。同一条查询读取评估和当前裁定，调用不写绑定文件或评估事件。

`research claim evaluate` 在 PG 上按项目读取断言及其关联证据，判定仍由 `ctx.ops.evalClaim` 给出，输出字段与 SQLite 相同。判定成功时写入一条 `claim.eval` 审计事件，走与其它断言写入相同的事务、会话与 `backend_binding` 校验，actor 取自会话；判定不可用（未配置决策模型）时返回离线结果且不写事件。断言不存在或不属于当前项目时按 not-found 拒绝，不写事件。

`research predict audit` 在 PG 上读取当前项目的预测以及工作区的树和知识条目计数，与 SQLite 共用判据、`--state`、`--offline` 和输出逻辑。`--all` 仍限当前项目。审计仅报告结果，人工仲裁仍通过 `research claim resolve`。

`research source search` 在 PG 上按项目只读检索来源，使用官方迁移生成的 `sources.ngram_tsv`。全文查询沿用 `ngram()` 归一和逐词项聚合，缺少词项或零命中时在当前项目内回落到标题和摘要的 `LIKE` 查询。两端共用 CLI 输出字段，标题加权均按每个候选标题匹配的不同查询词项数计算。末级相关性排序和标点分词差异见 [漂移登记 #14](pg-compat-drift.md)。真 PG 对照见 [B8 source search 测试](../packages/ops/tools/tests/b8-pg-source-search.spec.ts)。

`research source fetch` 在 PG 上从 PG `config` 读取超时与 `user_agent`/`default_confidence`，抓取 HTML/纯文本并解析标题、摘要与正文成功后再绑定工作区（`bindPgWorkspace`），并复用 `sourceAdd` 事务写服务落入 `sources`（含 `ngram` 触发 `ngram_tsv` 生成列）及 `source.add` 事件，URL 幂等；未绑定库上抓取或内容类型失败时零写库、不写 `meta.backend_binding` 也不创建 `pg-binding.json`。`research evidence assess` 在 PG 上按当前项目查询证据及关联来源，经 `ctx.ops.assessEvidence` 评估：模型评估成功（`quality_score` 非空）时在单事务内更新目标 `evidence.note`（保留原备注并记录 `[assess:<score>/5 <reliability>]`）且写入 `evidence.assess` 事件；无模型凭据或离线回退（`quality_score: null`）时与 SQLite 共用 `unavailableEvidenceAssessment()` 返回同形 JSON，零写库、不改绑定文件；跨项目或不存在的证据按原样点名返回 rc1。真 PG 对照见 [B8 research 测试](../packages/ops/tools/tests/b8-pg-research.spec.ts)。

`produce section/spec/design/export` 在 PG 上可用，与 `produce list/show` 共用同一 `artifacts` 读投影。三个写命令走 TypeORM 写服务 `artifactAdd`：单事务内校验会话与 `backend_binding`、确认项目未归档，并对同 `(project,kind,title)` 的版本号取事务级 advisory lock 后自增；`design` 的 `design_type` 存入 `meta`。`export` 在两端写出相同字节，并记一条 `artifact.export` 事件。artifact 与事件的 id 由 `shortId` 生成，按设计每次不同，两库对照的是行内容、版本号与事件含义。`produce outline` 也走 `artifactAdd`。它按当前项目读取断言和关联来源的证据，按创建时间、id 排序，两端使用相同的 Markdown 模板。`produce report` 在两库共用项目内断言、替代关系、证据、来源和章节投影及 Markdown 渲染，并由 `artifactAdd` 写入。章节按首次创建时间排列，正文取最高版本。模型评估按事件时间倒序取最新条目，同一时间按 `seq`（空值排后）、`id` 倒序决胜。真 PG 对照见 [B8 produce writes 测试](../packages/ops/tools/tests/b8-pg-produce-writes.spec.ts)。

`skill add/import/rm/enable/disable/link/refs`、`kb promote` 与 `kb ingest` 在 PG 上可用（#176 W1）：`skill add`/`import` 经 `skillUpsertIn` 在单事务内校验会话、`backend_binding` 与 `skills.ngram_tsv` 生成列，写入 `skills`（含 `ngram` 触发 `ngram_tsv` 自动生成）与 `skill.upsert` 事件，读回时去掉 `ngram`/`ngram_tsv` 与 SQLite 输出同形；`skill rm` 同事务清理 `promoted-with` 关系与技能行；`skill enable`/`disable` 更新启用状态；`skill link` 仅建立本地目录符号链接，不写库；`skill refs`（`<name>`、`show` 只读不落绑定文件，`add` 经 `skillRefAdd` 事务写入 `skill_refs`）；`kb promote` 复用同一 `skillUpsertIn` 写服务，在单事务内完成准入/退役校验、继承笔记 `scope`、重写 `promoted-with` 支撑快照并记录 `kb.promote` 事件；`kb ingest <artifactId>` 在单事务内校验会话、`backend_binding` 与 `kb_notes.ngram_tsv` 生成列，按 id 读取 `artifacts` 并经 `kbAddPgCore` 幂等写入 `kb_notes`（`origin=artifact:<id>`、`tags=kind`、`duplicate` 保留原 `scope`、`--force` 建新行）与 `kb.add` 事件，不存在的 artifact 返回 rc1（`artifact not found`），缺参或非法 `--scope` 连库前 rc2。`skill init` 维持永久 SQLite 边界（rc2，见 [W1 永久边界](#w1-永久边界)）。真 PG 对照见 [B8 skill 测试](../packages/ops/tools/tests/b8-pg-skill.spec.ts) 与 [B8 kb 循环测试](../packages/ops/tools/tests/b8-pg-kb-loop.spec.ts)。

`kb rm`/`remove`、`kb supersede`/`unsupersede` 与 `kb deprecate`/`undeprecate` 在 PG 上可用（#176 W1）：共用 TypeORM 事务写服务，入库前校验会话、`backend_binding` 与目标表列；`kb rm` 同事务删除 `kb_links` 与 `kb_notes` 并写 `kb.rm` 事件（跳过仅 SQLite 的 `kb_fts`）；`kb supersede`/`unsupersede`/`deprecate`/`undeprecate` 取事务级咨询锁 `pg_advisory_xact_lock(hashtext('ygl:kb-retire'))`，以 `ON CONFLICT(src_type, src_id, dst_type, dst_id, rel) DO NOTHING` 保证幂等，完整复用自替、跨 scope、跨项目、单替代与环路守卫（违规返 rc2）；`kb list` 在 PG 上默认隐藏退役笔记、`--all` 标示退役状态，`kb show` 返回 `superseded_by`/`deprecated`/`deprecated_reason`/`supersedes` 及关联链接，与 SQLite 同形。真 PG 对照见 [B8 kb loop 测试](../packages/ops/tools/tests/b8-pg-kb-loop.spec.ts)。

检索范围以官方迁移为准：sources/evidence 有 ngram + GENERATED ALWAYS ngram_tsv + GIN，输入与基表/events 同事务。**W4.2：claims 全文检索不在 #176 范围内。** 两端均在打开工作区前以 rc2 拒绝 `research claim search`，并提示使用 `research claim list` 或 `research claim show`。PG doctor 的 `claims_fulltext` 为 `skip`。绑定的 PG 工作区通过 `verify_on_pg` 实际物化 SQLite 快照并检查完整性。PG 发布门执行 `db snapshot`，再将快照逐例复制后运行核心 corpus。`verify --db postgres://…` 继续拒绝。

### 断言授权键（schema v16）

`claim add --scope` 和 `claim rescope <id> --scope` 在 SQLite 与 PG 共用事务写服务及 validateScope。旧行默认空串，不推断项目授权。同项目文本同 scope 为 duplicate，异 scope 点名 rc1 并指向 rescope，force 不绕过；同值 rescope 不更新行或事件。PG 按项目/文本取事务级锁，批量键按稳定顺序获取；scope、updated 与 old_scope/new_scope 审计同提交/回滚。show/list JSON 携带 scope。库版本必须显式升级到 v16；PG 镜像刷新为已有 claims 表补齐非空空串列，SQL dump 回放与复制均保留授权键。

### 研究闭环状态与删除边界

claim 状态复用完整 SQLite 规则：预测挂证不自动结算；人工仲裁锁保留 status/updated；unlink 返回 recalculated；unresolve 事件保留。既有边界也镜像：resolve 为 unverified 后再 unresolve 返回 duplicate 且不发解除事件，后续挂证仍受人工锁约束。命令可用不构成授权 agent 仲裁现库断言或结算预测。单条 link 可跨项目（workspace-wide，并给 cross_project 提示），unlink/resolve/unresolve/删除各按原项目边界，不统一收窄。duplicate 表示关系已存在，不保证 stance 改写为 no-op。

PG 关系变更先持有 evidence 读锁，再持有 claim 写锁至事务提交。删除先封锁 source/evidence，受影响 claims 按稳定 id 排序取锁，再做精确删除锥、检索清理、状态重算和事件；默认保护不变。kb import 先排序/预检/解析文件，再整批单事务；>1MB 默认跳过、force 允许尺寸但不取消内容去重。

事件同 ts 使用 PG 单调 seq，而非 rowid。官方迁移历史事件 seq 可能 NULL；若最大 ts 仲裁组有无法确定总序的 NULL/重复 seq，明确报“历史仲裁事件顺序不可确定”并回滚，不猜随机 id、不自动补 seq。单条历史事件无序歧义；原生有序事件正常。

实际命令所需缺列会在写入前以表名.列名提示，SQL/凭据/参数不回显；不自动 ALTER 或扩大迁移。旧 PG 镜像不是升级后的业务库，先备份并核对能力；**不可用 --fresh 覆盖现库当升级**。

`query attach --json` 在 SQLite 与 PG 均返回单对象 `{query, source}`，重复附加 `duplicate:true`，保持 rc0；不带 --json 的人类文本不变。#114 修复的两条 SQLite 成功/重复输出是明确的黄金变更：旧基线人类文本保留作精确对照，新输出单独断言为完整 JSON，其余命令不做字段归一化。

### W1：科技树命令覆盖

下表区分 CLI 放行与实际支持范围。真实 PG 的 SQLite 对照用例见 [B8 科技树测试](../packages/ops/tools/tests/b8-pg-techtree.spec.ts)；离线入口测试只验证拒绝，不代表真实 PG 对照已通过。

| 命令 | PG 状态与边界 |
|---|---|
| `tree new/list/show/use` | 已接入；`tree use --global` 返回 rc2，PG 树选择仅限会话。 |
| `node`（默认 list）、`node add/list/show/link/unlink/rm/move/index/validate` | 已接入；`index` 和 `validate` 会写派生索引。 |
| `node cond add/rm/list`、`node cond --due [--days N]`、`unlock/lock/can/ready/path/parents/children/ancestors/descendants` | 已接入；含 `ready --all` 与只读跨树 `node cond --due [--days N]`（W1-T6，按 `t.name COLLATE "C", n.key COLLATE "C", nc.id` 排序，不落 `pg-binding.json`）。PG 支持 `node can/ready --eval` 与 `node cond --due --eval`，从 PG 读取模型配置与树上下文，离线或模型不可用时回退 `pending`，不写业务库、不打开 SQLite 工作区。`node path` 在两端均保留确定性路径规划。 |
| `node export` | 已接入（[W1-T4a](https://github.com/NelsonLongxiang/ygl-trees/pull/337)）；PG 在单个 `REPEATABLE READ READ ONLY` 事务快照内只读解析选择并导出，不写库；导出数组按契约显式排序，`--out` 原子落盘；真 PG 对照用例见 [B8 node export 测试](../packages/ops/tools/tests/b8-pg-node-export.spec.ts)（离线单测不代替真 PG 验收）。 |
| `node import` | 已接入（W1-T4b）；单事务锁树、写 `ngram`、环检与原子选择。 |
| `node search` | 已接入（W4）：`nodes.ngram_tsv`（官方迁移生成列）逐 token `ts_rank_cd` 查询，命中集合、每行 `matched`/`title_matched`、层序（hits → boost）及 `{key,name,tier,matched,title_matched}` 投影与 SQLite 一致；`matched` 与 `title_matched` 均相同的并列行，先后可能不同（SQLite 按 `bm25` 升序、PG 按 `ts_rank_cd` 降序，见 [漂移登记 #11](pg-compat-drift.md)）；只读，不写派生计数。三条检索命令在中、英、复合词九格上的真 PG 双端对照见 [W4 黄金对照](../packages/ops/tools/tests/b8-pg-w4-golden.spec.ts)：比较召回集合及 CLI 输出。知识笔记比较 `score`，节点与技能比较 `matched` 和 `title_matched`。同一梯队内的先后可不同。 |
| `produce section/spec/design/export` | 已接入（W1-P2）：写服务 `artifactAdd` 的 PG 事务路径（会话/绑定校验、归档项目拒绝、版本号 advisory lock），`export` 写文件并记事件；行内容、版本号与事件含义与 SQLite 一致，id 按设计随机。`outline` 和 `report` 的 Markdown、版本与事件由同一份迁移夹具验证。 |
| `node timeline` | 已接入（W1-T5）；按 `ts DESC, seq DESC NULLS LAST, id DESC` 只读投影当前树节点事件，不写库。 |

未开放命令的拒绝均不会回落到 SQLite，由 [B7 CLI 测试](../packages/ops/tools/tests/b7-cli-pg-boot.spec.ts) 验证（rc2、单一 JSON 错误含明确下一步与替代面提示、未创建本地工作区）；`node search` 已进入 PG 业务检索路径。


## B-verifier：验证器实例的 PG 边界（2026-12-10 成文，#205 S4 后）

`verify instance`/`verify pack`/`verify run` 的单机（SQLite）与中央 PG 能力边界，此前只散在错误文案里，这里写成正式约束：

### 绑定登记约束（单机与 PG 同规则）

- **默认必须已登记**：`verify instance create` 默认要求包已在 `verify pack register` 登记且未退役（#440，[#441](https://github.com/NelsonLongxiang/ygl-trees/pull/441)）；未登记即拒（rc=1，错误文案指路 register 或逃生门）。
- **显式逃生门**：`--allow-unregistered` 只放行「未登记」这一种情形（已退役仍拒），且创建成功后人类输出带黄字警告、行内记 `unregistered_allowed: true`——可审计，不是静默放行。
- **签名强化面仍显式**：`--require-registered-pack` 是在默认登记校验之上再加活钥验签的强化路径（需 `--keys` 或 `--allow-unsigned`）；与 `--allow-unregistered` 互斥。
- **巡检点名**：`verify instance patrol` 会列出「活跃但包未登记或已退役」的实例（#440）；未登记不再是不可见状态。
- 登记表本身（`verifier_packs`，schema v19）：不可变 `name@version`、Ed25519、spec-pin；`resolve --expect-manifest/--expect-engine/--expect-spec` fail-closed。SQLite 与 PG 双面同规则。

### 租约：单机不提供

- **`verify lease claim|renew|release|receipt|accept|publish` 需要中央 PG（`YGL_DB_URL`）；SQLite 明确拒绝发放 S2 租约**（`apps/cli/src/bin.ts`：`verify lease requires central PG (YGL_DB_URL) — SQLite does not grant S2 leases (#205 D1)`）。「谁在跑、租约归谁」在单机 SQLite 上没有权威面；运行登记（`verifier_runs`）单机可写可查，但租约围栏（`lease_generation`/`attempt_id` 防陈旧回交）只在 PG 上成立。
- 这不是能力缺口待补，是**成文的单机边界**（#205 D1）；需要租约语义就接中央 PG。

### 运行历史查询（单机可答）

- `verify instance runs <id>|--all`（[#459](https://github.com/NelsonLongxiang/ygl-trees/pull/459)，只读 SELECT，`--since/--until/--spec/--verdict/--limit`）在 SQLite 与 PG 上同形状可答，不必开 PG、不必手写 SQL。

对应真 PG 对照用例：[B8 verifier packs](../packages/ops/tools/tests/b8-pg-verifier-packs.spec.ts) / [leases](../packages/ops/tools/tests/b8-pg-verifier-leases.spec.ts)（离线单测不代替真 PG 验收）。

## B4 并发语义（2026-10-25 成文）

| 面 | 规则 |
|---|---|
| 事务隔离级别 | **READ COMMITTED**（SQLite 默认行为等价；PG 显式声明）——不声称可串行化，跨事务读写以「写服务事务内幂等判定」为准 |
| 幂等写 | `INSERT ... ON CONFLICT(...) DO NOTHING RETURNING *`（`packages/core/database/src/upsert.ts`）——判重+写入单条原子语句；RETURNING 有行=本次创建，无行=已存在（duplicate:true）。双端同 SQL（差异仅占位符） |
| job tick 单执行 | SQLite 使用单机文件锁。PG 已有会话级非阻塞锁原语 `pg_try_advisory_lock(hashtext('ygl:job-tick'))`（`advisory-lock.ts`）。PG 命令中的调度与执行维持拒绝，未来启用须另立 issue。 |
| 会话选择 | PG 业务命令必须带 `YGL_SESSION` 或 `DSH_SESSION_ID`；缺失即 rc2，不落全局键。`project use` 仅更新 `current_project@<session>` 并返回 prior；`--global` 明确拒绝 |
| 并发验收 | N 进程同内容并发写 → 恰好一行 + 其余 `duplicate:true`、rc=0（`b4-upsert.spec` 8 进程实证）。PG 锁原语的验证见 B6 真库矩阵。 |

## W1 永久边界

[统筹裁定](https://github.com/NelsonLongxiang/ygl-trees/issues/176#issuecomment-7743470978) 选择 C，以下边界作为 #176 的收口口径。

| 命令 | PG 行为 |
|---|---|
| `job` 调度与执行 | PG 只放行 `job list/show/logs`，其余子命令均拒绝（rc=2）。现行其余子命令逐项为 `job add`、`job retire`、`job prune-runs`（dry-run 也拒绝）、`job enable`、`job disable`、`job run`、`job tick`；空子命令同样拒绝。PG 调度交给外部 cron 等调度器。将来若需接入内置调度，另开 issue 并采用 B4 的 advisory lock。 |
| `project use --global`、`tree use --global` | 永久拒绝（rc=2）。按 D4 只写入当前会话的选择，防止共享 PG 中不同会话相互覆盖。 |
| `project rm --force` | 永久拒绝（rc=2），避免在共享库中级联物理删除。`project rm` 软归档，`project restore` 可恢复。 |
| `skill init` | 永久拒绝（rc=2）。本地模板脚手架命令，按设计不走远端库；`skill add`/`import`/`list`/`show`/`match`/`rm`/`enable`/`disable`/`link` 与 `skill refs`（`<name>`、`show` 只读，`add` 经 `skillRefAdd` 事务写入 `skill_refs`）均已接入 PG，见 [B8 skill 测试](../packages/ops/tools/tests/b8-pg-skill.spec.ts)。 |
| `agent ask` | 永久拒绝（rc=2）。同步多表问答拼装仅限本地 SQLite 工作区；PG 读面走 `agent brief`/`log`/`metrics`/`match`。 |
| `plugin`（`init`/`install`/`list`/`enable`/`disable`/`config`/`rm`） | 永久拒绝（rc=2）。单机本地插件目录与配置管理（`~/.ygl-trees/plugins`），无远端 PG 语义。 |
| `project sync` | 永久拒绝（rc=2）。跨本地 SQLite 工作区文件同步命令，不适用于中央 PG。 |
| `db` 本地专用命令 | 永久拒绝（rc=2）。`db export-markdown`、`obsidian`、`time-travel`、`timeline`、`dups`、`sql`、`reset`、`unlock`、`workspace`、`unarchive`、`sync`/`migrate` 仅服务本地 SQLite 文件与排障；PG 运维面由 `db stats/path/upgrade/bind-pg/export/import/init/snapshot` 承接。 |
| `verify` 本地快照工作区命令 | 永久拒绝（rc=2）。`verify submit`/`prepare`/`list`/`report`/`archive`/`trace`/`graduate`/`prune`/`tree`/`export`/`register`/`signature` 等单机本地工件目录子命令继续在本地 SQLite 验证工作区执行；PG 验证走 [W3.1 官方 PG 验证链](#w31-官方-pg-验证链)，中央实例、租约与包登记由 `verify instance`/`lease`/`pack`/`run --instance` 承接。 |

## W4.1 检索验收口径

双端验收检查召回集合、投影键及 `(matched DESC, title_matched DESC)` 的层序一致。两项都相同的结果由各后端按原生相关性分数排序，保留 SQLite `bm25` 升序和 PG `ts_rank_cd` 降序的差异。标题计数采用每个候选标题命中的不同查询词项数。最终口径见 [漂移登记 #11、#14](pg-compat-drift.md#已登记项) 和 [统筹裁定](https://github.com/NelsonLongxiang/ygl-trees/issues/176#issuecomment-7743470978)。

## W3.1 官方 PG 验证链

1. 在已绑定的 PG 工作区中，用 `YGL_DB_URL` 选定目标，执行 `ygl-trees db snapshot [--out <file>] --json`。从 JSON 回执读取 `path`（快照路径）和 `sha256`（带 `sha256:` 前缀的完整摘要）并一并记录；不要依赖普通输出里的摘要前缀或 `--out` 路径推算摘要。
2. 切换到独立的 SQLite 验证工作区并取消设置 `YGL_DB_URL`，执行 `ygl-trees verify run <spec-id> --db <快照路径>`。`--db` 指向上一步生成的业务快照。
3. 用本次运行回执的 `run_id` 执行 `ygl-trees verify archive <run-id>` 生成验证封包，再执行 `ygl-trees verify archive verify <封包路径>` 检查封包。

`--db postgres://…` 和 `--db postgresql://…` 永久拒绝（rc=2），防止连接凭据进入命令行参数历史。快照链的 Linux 真库用例覆盖从快照生成到封包验证的往返。PG 腿 `self-check` 在快照副本上跑核心 corpus，`doctor.verify_on_pg` 为实探针（#505）。[真库用例](../packages/ops/tools/tests/b8-pg-db-snapshot.spec.ts) · [统筹裁定](https://github.com/NelsonLongxiang/ygl-trees/issues/176#issuecomment-7743470978)

## W2：运维面放行进度（2026-12-10 起，最小片制）

按 [#176](https://github.com/NelsonLongxiang/ygl-trees/issues/176) 自定顺序（W5→W1→W4→**W2**→W3→W6），W2 面按「最小可验收片」逐片放行：

| 片 | 命令 | 状态 | 语义与验收 |
|---|---|---|---|
| W2-S1 | `db export <file>` | **已接入（本片）** | PG-direct 下把镜像物化进携带权威 schema 的内存 SQLite（同 [B8/T4a materialize 先例](https://github.com/NelsonLongxiang/ygl-trees/issues/176)），再用与 SQLite 路同一组装形状出 .sql——产物可 `sqlite3 new.db < dump.sql` 回放，逐表行集与 SQLite 侧导出等价，有符号 64 位整数按精确十进制字面量回放为 SQLite `integer`（**仅后端溯源行豁免**：`schema_migrations` 整表、`meta.verifier.registry_*` 的登记身份、`events` 中 export 自身那条 `cmd.run`）。只读；`--lean` 同义。真 PG 验收：[B8 db export](../packages/ops/tools/tests/b8-pg-db-export.spec.ts)（缺 `B8_TEST_PG_ADMIN_URL` 即 skip）。 |
| W2-S2 | `db import <file.sql>` | **已接入（本片）** | 将当前版本 `db export` 产物的数据载入权威 schema 的内存 SQLite，经 `db migrate pg` 的迁移事务写入空 PG。仅接受导出格式中的字面量行，输入文件中的 DDL 不执行。目标自行生成绑定和验证器登记身份。往返验收见 [B8 db import](../packages/ops/tools/tests/b8-pg-db-import.spec.ts)。 |
| W2-S3 | `db init` | **已接入（本片）** | 在 PostgreSQL 12+ 的空 schema 原子引导工作区，提交后发布本地绑定。隔离验收见 [B8 db init](../packages/ops/tools/tests/b8-pg-db-init.spec.ts)。 |
| W2-S4 | `db snapshot [--out <file>]` | **已接入** | 用 `YGL_DB_URL` 和独立 `YGL_HOME`，在同一 `REPEATABLE READ READ ONLY` 事务中核对目标、schema 与版本，读取业务表，生成 SQLite 验证快照。必需表或列缺失即拒绝。产物含 SHA-256 与脱敏来源，过滤机密配置、机密配置审计值和会话选择键。验证与封包步骤见 [W3.1 官方 PG 验证链](#w31-官方-pg-验证链)。见 [B8 db snapshot](../packages/ops/tools/tests/b8-pg-db-snapshot.spec.ts)。 |
| W2-S5 | `db migrate pg` 源库只读归档 | **已接入** | 迁移提交后在源 SQLite 落盘只读归档标记（`meta.sqlite.pg_archive` + 写阻断触发器），JSON 回执含 `source_archived: true`；后续对源库（含移动路径或既有连接）的写入一律以 `read-only archive` 拒绝，`db sync pg` 保持可刷新镜像语义。见 [B8 sqlite archive](../packages/ops/tools/tests/b8-pg-sqlite-archive.spec.ts)。 |
| W2-S6 | `webui serve/export` | **已接入（只读）** | 仪表盘 JSON、节点和工件详情从 PG 只读事务生成临时内存投影。SSE 有订阅时检查数据变化，再刷新载荷。任务及验证器 HTTP 写入返回 403。验证器 GET 使用与 SQLite 工作区相同的本地工件与分页，PG 下首次查询时建立可重建的 `verify/.list-index.sqlite` 缓存。见 [B8 webui](../packages/ops/tools/tests/b8-pg-webui.spec.ts)。 |
