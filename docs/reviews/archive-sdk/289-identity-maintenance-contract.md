# #289 切片 C1：原生工作区身份与维护合同

日期：2026-12-18 ｜ 状态：**C1/C2 身份结构及默认值已实现；C3 内部受管授权接线；维护提供者的部署与 C4 搬迁恢复待实施**
依据：[事务 ADR D2 / D2A-B / D2A-C](sdk-transaction-receipt-adr.md) · [切片设计](https://github.com/NelsonLongxiang/ygl-trees/issues/289#issuecomment-7828254059) · [九触点规范](../../conventions.md)

本片把 ADR D2 里「由原生维护线在显式迁移中登记」的身份落成一张表、一次事务化的升级和一组默认值。它**不**发放任何新的写能力，也不实现搬迁或恢复流程。

## 1. 登记：`workspace_identity`（schema v20）

新建及升级的持久 SQLite 工作区登记一行（`id='default'`）。内存工作区仅建结构。

| 列 | 含义 |
|---|---|
| `workspace_id` | 工作区 UUID。由维护线在升级事务内生成，**不**来自路径哈希、环境变量或调用方自报 |
| `database_incarnation` | 数据库代次 UUID，与 `workspace_id` 分别生成、互不相同 |
| `backend` | 固定 `sqlite`（PG 的复合写能力按 ADR D8 为 unsupported） |
| `write_capability` | 写能力状态。**新建库与升级库均为 `disabled`** |
| `origin` | 身份从何而来。目前只有 `schema-upgrade` |
| `registered_at` / `updated_at` | 登记与最近变更时间 |

`command_receipts` 行里的 `workspace_id` / `database_incarnation` 是调用时提交的目标值；本表保存原生身份值，受保护的维护登记必须独立核验实际资源与代次，二者不是同一回事。C3 内部受管服务已按同一 manager 与 scoped owner 核对二者；生产部署仍需可信维护提供者与 C4 连续性核验。

## 2. 不变量（由测试固定）

1. **一次性登记，永不重键。** 重开、重复升级、重放 DDL 都不改已有的身份行。收据以这些值为主键的一部分，重键会使已提交的历史失配。
2. **默认关闭。** 任何升级、逻辑 dump 恢复、路径变化都不把 `write_capability` 变成非 `disabled`。本仓库目前**没有**任何代码路径会把它打开。
3. **一次升级是一个事务。** DDL、身份行、`PRAGMA user_version`、`schema_migrations` 台账行在同一个 `DB.tx` 内提交；任一步失败则四者全部回滚，结果总是可判定的。
4. **身份不随导出走。** `db export` 的 `dataTables` 与 PG 的 `MIRROR_TABLES` 都不含本表。dump 只带空的建表语句，不带身份行。
5. **恢复的副本得到自己的身份。** 重放 dump 不覆盖、也不重键目标库的身份；dump 里的历史收据原样保留，仍以提交时的身份为键。
6. **历史收据不动。** 升级不修改任何既有业务行、收据行或台账行，只追加一行台账。

## 3. 各路径的身份处置

| 路径 | 处置 | 实现状态 |
|---|---|---|
| 新建工作区 | 登记新身份，`disabled` | 已实现 |
| 旧库升级（≤v19） | 同一事务内登记新身份，`disabled` | 已实现 |
| 正常重开 | 读取既有身份，不重新登记 | 已实现（C3 受管服务重核连接身份及授权） |
| `db export` | 不导出身份行 | 已实现 |
| dump 重放 / 备份恢复 | 逻辑 dump 重放保留目标自身身份，拒绝导入身份行，历史收据原样保全 | 已实现 |
| PG 镜像 / 迁移 / 导入 | 不镜像身份表；PG 侧建表但永不写行 | 已实现 |
| 保身份的完整停写搬迁 | 需维护方证明历史完整、旧源已停写、目标获准接管 | **未实现（C4）** |
| 显式 fork 新 incarnation | 需维护线流程，旧请求 target 硬拒 | **未实现（C4）** |
| 启用写能力 | 需可信维护提供者；默认 unsupported | C3 内部接线，部署仍待确认 |

## 4. PG 侧

`workspace_identity` 的 PG DDL 存在，只为让两种方言共用同一份 schema，并由 `scripts/schema-parity.mjs` 逐列比对（类型、NOT NULL、DEFAULT、主键）。PG 初始化、迁移及升级不登记身份行，`db stats` 可核对该表为空。`PG_UPGRADES` 的 v20 步骤只建结构。

## 5. 维护授权与恢复合同

当前生产提供者状态为 unsupported。数据库中的身份行仅为本地数据，普通业务连接持有的数据库内容不足以证明获准写入。部署维护方负责受保护登记、授权代次和资源的绑定，并保存独立的维护变更回执（操作者、操作、原目标与新目标、原代次与新代次、连续性核对结果和时间）。即使逻辑备份或物理文件中保留 UUID，恢复后写能力仍须由维护方证明连续性后才可启用。无可信授权或连续性事实时状态为 unsupported。C4 须核对旧源停写、收据完整及接管代次，保存回执；普通恢复仅作为历史读取或经批准的显式 fork。

C3 内部服务在应用装配面接入维护提供者。普通 CLI 没有该提供者。借用由真实 scoped ORM owner 登记，核对实际 SQLite 连接、`main` 文件、schema 版本与原生身份，拒绝 attached 库。每次写在 writer reservation 后以同一 manager 重读维护登记、项目状态及授权，按 principal、namespace、project、action、连接 epoch 和维护/授权代次核验。`write_capability` 必须为 `enabled` 且具有写权，历史查询需要独立 `read_receipt`，缺失项目仅接受经提供者授权的保管角色。授权登记变化后旧服务失效，关闭后旧 owner 的借用被拒。提供者必须由可信维护装配层供应，并保证登记更新与 writer reservation 串行，不能由请求参数、普通插件或者数据库内的身份行替代。隔离测试使用合成提供者和合成登记，生产启用、连续性核验和维护变更回执仍由维护线落实。

## 6. 留给评审的未决项

设计注明「具体登记存储和最终字段由维护席评审确定」。本片选了「单行表」而非 `meta` 键值，理由是：类型化、可被 ORM 清单与 schema-parity 约束、且天然只能有一行。以下仍待维护席定夺，本片未预设：

- `write_capability` 的取值集合（现只有 `disabled`；是否需要 `historical-read`、`enabled` 等）。
- 变更审计落在何处（ADR 要求登记变更审计，本片尚无变更路径，故未建审计表）。
- 可信维护提供者的授权登记存储位置与保护方式。
- 与 #205 S2 的 registry / fencing 语义如何并列核对。

## 7. 验证

| 用例 | 文件 |
|---|---|
| 新库、v19 升级、v18 升级、重复升级、失败回滚、DDL 副本一致性 | `packages/core/database/tests/workspace-identity-migration.spec.ts` |
| 导出不含身份行、恢复得到自己的身份、重放不重键 | `packages/ops/tools/tests/workspace-identity-dump.spec.ts`（真实 CLI `db export` + `replayDumpInto`） |
| PG 升级轨每版恰一步 | `packages/ops/tools/tests/pg-upgrade.spec.ts` |
| ORM 目录与关系计数 | `apps/cli/tests/workspace-orm.spec.ts` |
| C3 原生连接绑定、维护授权与 N04 历史读取 | `packages/research/pipeline/tests/transaction-receipt.spec.ts` |
