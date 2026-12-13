---
name: ygl-trees-quickstart
description: >-
  ygl-trees 工作台快速上手与全局契约：初始化（db init）、研究项目（project new）、
  agent brief 定位下一步、--json 纯净纪律与退出码契约、健康检查（doctor）、
  任务清单（task）、关联织物（rel）、用户插件（plugin install）、WebUI（webui serve）、
  备份导出（db export）、PG 镜像/迁移、调度（job add/tick）、性能基准（pnpm bench）、
  bundle 构建（build:bundle）、临时文件 tmp/ 规范。
  触发词：ygl-trees 入门、初始化、quickstart、工作区、退出码、exit code、备份、export、
  PostgreSQL、sync、migrate、镜像、job、tick、定时、doctor、健康检查、任务、task、
  关联、rel、插件、plugin、WebUI、webui、仪表盘、dashboard、bench、基准、bundle、
  MCP、mcp、read、write、verify、doctor、domain、action、工具、tool。
version: 0.128.0
tags: ygl-trees,quickstart,backup,postgres,schedule,doctor,plugin,webui,bench
---

# ygl-trees 快速上手与全局契约

单一 SQLite 文件是唯一事实源；PostgreSQL 只做单向导出。所有命令支持 `--json`。

## 0. 三种接入方式（选一）

| 方式 | 适合 | 入口 |
|---|---|---|
| **CLI 直调** | 本地开发/脚本/运维 | `ygl-trees <group> <action> [args] --json` |
| **MCP 工具** | AI agent（Claude/DSH/市场网关） | `ygl-trees mcp`（stdio）或 `ygl-trees mcp --http --port 9820`（HTTP） |
| **技能面** | agent 自学 | 你正在读的这个 |

当前文档基线为 0.128.0。包升级与宿主会话刷新是两步：宿主可见 `mcp__ygl__trees` 时优先使用它，只有旧工具时按旧参数和宿主授权操作。旧四工具在本版保留过渡，权限拒绝不能用旧入口绕过。#312–#314 的 Bash 3.2 修复只恢复 UTF-8 诊断；#315 的清理只覆盖测试自建临时物，失败仍留证。README 计数与技能命令由仓内门禁核对。

**MCP 首选单工具 trees**：`{action:"help"}` → `{domain:"kb",action:"help"}` → `{domain:"kb",action:"help",params:{action:"add"}}` 渐进披露；执行用 `{domain,action,params}`。详见 `docs/mcp-trees.md`。标准 annotations 不把混合读写的 trees 标为只读；`_meta["ygl-trees/dispatch"]` 的 `ygl-trees/1` 精确动作表供宿主按角色拦截写面，未知动作拒绝。计数/评估/索引副作用标 write，doctor/check 与 doctor/fix 分开。

**旧四工具保留一版过渡**（参数和返回不变，下列为旧调用形状；trees 将路由以外的参数移入 params）：

```
read   → 一切读面：{domain: "agent|kb|tree|node|task|rel|research|produce|project|db|skill|library", action: "brief|search|state|list|can|ready|path|ancestors|descendants|validate|...", ...}
# library：library list --kind <claim|note|skill|check> [--project <name>] [--since|--limit|--cursor]，contract "ygl-library/1"
# scope（#276）：read kb list/search、skill list、library claim/note/skill list 支持 scope；write claim-add/claim-rescope 与 kb add/ingest/rescope 支持同名键；""=未归属，非 public
write  → 一切写面：{domain: "research|kb|tree|task|rel|project|produce", action: "query-add|source-add|node-add|node-unlock|node-lock|attach|outline|section|spec|design|export|promote|ingest|...", ...}
verify → 验证管线：{action: "submit|prepare|run|report|trace|archive|meta|lint-candidates|example|tree-prepare|tree-run|tree-report|tree-trace", a: ..., b: ..., c: ..., db: ...}
（source-fetch 有网络副作用，默认拒绝；服务端 YGL_MCP_SOURCE_FETCH=1 才放行）
doctor → 健康检查：{fix: true|false}
```

0.128.0：`kb/link` 的 `params` 使用 `{note,other_note}`（两个笔记 ID，MCP 不接收 `rel`）；`evidence_id` 是旧名兼容，`source_id` 拒绝。`task/advance` 的 `params` 使用 `{id,to,project?}`；显式项目传给 CLI `-p`，与任务创建、取消、重开一致。

**MCP 与 CLI 的映射规则**：`domain` = CLI 命令组，`action` = CLI 子命令（`-` 连接），其余参数透传。
例：`read {domain:"research", action:"source-search", query:"供应商"}` ≈ `research source search "供应商" --json`。

`library list --kind claim --project <name>`（MCP `read {domain:"library",action:"list",kind:"claim",project:"<name>"}`）按精确项目名过滤；未知名返回原形空页 rc0。省略 project 不筛项目，缺值／空值 rc2；note／skill／check 无项目归属，带 project 具名拒绝 rc2。游标不能跨项目或其他过滤条件复用。

**安全边界**：MCP 写面是枚举闭集（action 只能取 schema 中列出的值）；管理面（db reset/sql、plugin、config、job、patrol）物理排除在 MCP 之外——agent 只能通过本地 CLI 执行管理操作。

## 0b. MCP 覆盖与 CLI 边界

0.128.0 以 `trees` 的领域和动作 help 为当前目录。A、B 列有意留在本地的操作，C 标明常见的已开放动作和仍需走 CLI 的动作。

### A 类：物理排除——安全边界（不可协商，永不进 MCP）

| CLI 面 | 排除原因 |
|---|---|
| `db reset` | 删库——提示注入可诱导 agent 自毁工作区 |
| `db sql "..."` | 任意 SQL——绕过写服务的事务化/幂等/坏引用保护 |
| `db init / export / sync / migrate` | 工作区生命周期管理——部署者操作，非 agent 面 |
| `project sync` | 显式跨工作区副本写入／恢复，只开放本地 CLI，不经 MCP |
| `plugin install / enable / disable` | 代码执行面——插件可跑任意 JS |
| `config set / reset` | 系统配置变更——影响引擎行为 |
| `job add / list / show / retire / tick` | 调度器管理——可触发任意已注册 job（退役不删行；`job show` 看健康）；v14 起 job 记 project_id/owner（`--owner`/`--project` 可显式指定，`job list --project <name>` 过滤，doctor 点名孤儿，#258） |
| `patrol add / rm` | 巡检管理——同上 |
| `webui serve` | 长驻进程——MCP 工具调用是短生命周期 |

**原则**：agent 能做研究工作但物理不能动基础设施。这些操作只能通过本地 CLI 由人执行。

### B 类：破坏性写面——agent 可建不可毁（永不进 MCP）

| CLI 面 | 排除原因 |
|---|---|
| `research evidence rm --force` | 级联删除+重算——不可逆 |
| `research source rm` | 删来源——级联影响下游 |
| `research claim unlink / unresolve` | 撤销操作——幂等设计里撤销是人的决定 |
| `skill rm / enable / disable` | 技能生命周期——管理面 |

**原则**：MCP 写面全部幂等（同内容重跑=已存在，安全重试）；删除不幂等——被注入的 agent 删了就没了。创建走 agent，销毁走人。

### C 类：0.128.0 已开放或仍走 CLI 的动作

| CLI 面 | 0.128.0 MCP 状态 |
|---|---|
| `research source fetch <url>` | 已有 `research/source-fetch`。涉及联网，服务端默认拒绝，须配置 `YGL_MCP_SOURCE_FETCH=1` 并符合宿主授权。 |
| `produce outline / section / spec / design / export` | 由 `produce` 下对应的同名动作提供。`export` 遵守服务端导出路径限制。 |
| `verify tree prepare / run / report / trace` | 已有 `verify/tree-prepare`、`verify/tree-run`、`verify/tree-report`、`verify/tree-trace`。MCP 使用受支持的参数子集，见[验证器技能](../ygl-trees-verify/SKILL.md)。 |
| `verify example / lint-candidates` | 已有 `verify/example`、`verify/lint-candidates`。 |
| `research predict audit`、`verify self-check / probe` | 当前没有对应 MCP 动作，在本地 CLI 使用。 |
| `skill add / import / refs`、`node export / import` | 当前没有对应 MCP 动作，在本地 CLI 使用。 |

### 汇总

A 类管理操作和 B 类破坏性操作留在本地。C 类按运行目录逐项判断。先用 `{"action":"help"}` 找领域，再用领域 help 找动作和参数。未列出的 CLI 命令走本地授权入口。已列出的动作仍要符合宿主权限及服务端配置。

## 1. 冷启动三步

```bash
npm i -g ygl-trees                              # 或免安装：npx ygl-trees <group> <action>
ygl-trees db init                               # 建工作区（$YGL_HOME，默认 ~/.ygl-trees）
ygl-trees project new <name> -q "<研究问题>"
ygl-trees agent brief                           # 我在哪、有什么、下一步做什么（从这里开始）
```

在本仓库源码里开发时，先 `pnpm build`，再用 `node dist/bundle/bin.cjs …`（发布产物）或
`node dist/apps/cli/src/bin.js …`（tsc 开发树）代替 `ygl-trees`。

MCP 等价：`write {domain:"project", action:"new", name:"...", question:"..."}` → `read {domain:"agent", action:"brief"}`

## 2. Agent API 契约（冻结，勿靠猜）

- **退出码**：`0` 成功（含"重复已存在"）、`1` 运行错误/404、`2` 用法错误
- **--json 纯净**：写 = 单个 JSON 对象（重复带 `duplicate: true`）；读 = 数组/对象
- **写入幂等**：claim/evidence/query/kb/job 按内容 hash 判重；`--force` 显式保留重复
- 输出字段名是冻结契约，snake_case

## 2a. 技能发现（Agent 一键连接）

```bash
ygl-trees skill link              # 连接到 ./.agents/skills/（DSH/Claude 等 Agent 即刻可发现）
ygl-trees skill link --global    # 连接到 ~/.agents/skills/（全局）
```

`skill link` 从当前目录向上找 `skills/`：在仓库检出里运行；从 npm 安装时，技能随包在
`$(npm root -g)/ygl-trees/skills/`，先 `cd` 到包目录再 `skill link --global`。

## 2a2. v2 新命令（0.72+）

```bash
ygl-trees agent ask "<问题>"       # 自然语言路由（projects/search/tree/health/...）
ygl-trees db time-travel "日期"    # 查询过去某时刻的工作区状态
ygl-trees db timeline              # 增长时间线（events/天+里程碑）
ygl-trees db timeline --actor <a> [--session <s>]  # 按 actor/会话过滤 + 最近 20 条原始事件（多 Agent 对账）
ygl-trees db workspace list        # 多工作区管理
ygl-trees db obsidian [dir]        # 导出 Obsidian markdown vault
ygl-trees skill init <name>        # 模板创建技能
ygl-trees skill refs <name>        # 技能引用展示
ygl-trees llms --section <name>    # 能力清单节选
ygl-trees llms --json              # 结构化 JSON
```

## 2b. 运维命令速查

```bash
ygl-trees doctor           # 健康检查（共 18 项，含任务卫生 task_hygiene 与作业健康 job_health、锁 pid 存活、幻影写入对账；--json 看全部项名）
ygl-trees doctor --fix     # 一键安全修复（脏索引 + 死 pid 陈旧锁 + 幻影事件标记 reconciled；活 holder 不动）
ygl-trees db unlock        # 清残留 .ygllock（死 pid 直清；活 holder 回显其命令行并拒绝，--force 强清）
ygl-trees kb rm <id>       # 删除笔记（与 skill rm 对称；重复或过时的优先 kb supersede / kb deprecate，不需要删除权）
ygl-trees webui serve --host 0.0.0.0 --port 8642  # LAN/WSL 可访问
ygl-trees webui serve --help   # 只打印用法不启服务（0.79.1 短路）
ygl-trees webui export --out snap.json  # 服务形态 JSON 快照（0.88：HTML 仪表盘退役，React 唯一前端）
```

PG 迁移预检：`db migrate pg` 前自动逐表扫描 INTEGER 列类型——非整数值会**点名 table.column rowid=N** 而非迁移时才爆。

## 2b2. 多会话安全（0.79 → 0.85）

- **0.85 会话选择分辨率（根治）**：`project use`/`tree use` 写**会话键**（`current_project@<sid>`，sid=YGL_SESSION||DSH_SESSION_ID）——每个 Agent 会话独立选择，互不踩踏；优先级 flag > env（YGL_PROJECT/YGL_TREE）> 会话键 > 全局键。多项目未选择时 `research`/`produce`/`agent brief` fail-closed（rc=2 点名出路），单项目自动命中；`project show --json` 带 `selection_source`，`tree show` 报来源+统计
- **0.83 并发钉住（写命令内联）**：写命令直接钉住目标：`research * --project <p>`、`produce/task * --project <p>`、`node * --tree <t>`（`node import --tree` 是目标树名，非选择器）；写回执带 `· project <名>` 回显落点
- `tree use` / `project use` 落 `tree.use` / `project.use` 事件（`YGL_SESSION` 会话标识）
- `agent brief -p <项目>` / `--project <项目>` 的载荷与 `selection_source=flag` 使用同一显式选择，优先于 env/session；不改项目选择指针，未知项目 rc1。
- `agent brief` 的 `selection_changed`：最近 10 分钟选择变更；跨会话变更置顶提示带 `-t`/`-p`
- `kb add` 回执自检（`verified:true`）+ 工作区回显（防写错 home 的"丢笔记"事故）
- `research claim link <cid> <sid> --by-source`：来源下全部证据一次挂齐；误传来源 id 会列出其证据 id
- `research source add --query` 引用不存在 → 整体拒绝 rc=1 零落地（0.83 半写防护）
- `--help` 任意深度打组帮助 rc=0（如 `kb add --help`）；job 子命令无锁启动（`ygl-trees …` 型任务命令不再与 runner 死锁）
- 到期巡检范式：`job add "到期巡检" --every 1440 -- ygl-trees node cond --due --days 30`（选项都在 `--` 之前）

## 2c. DB 锁行为（0.68 → 0.79.1）

- CLI 短命令：进程级锁（保护写窗口，退出自动释放）；锁文件记录**持有者命令行**，撞锁/`db unlock`/`doctor` 都回显真实持有者身份
- webui serve：无锁（WAL 并发安全，与 CLI 共存；从不取写锁）
- 死锁自愈：下一进程探测持有者 PID，死则即时清（无需手动 rmdir）
- 无锁进程（serve / `db unlock` 自身）退出绝不误清并行会话的活锁（0.79.1 所有权守卫）
- YGL_TEST=1：全旁路（测试并行）

## 3. 健康检查与任务

```bash
ygl-trees doctor                     # 18 项健康检查（schema/索引/任务卫生/作业健康/FTS/重复/孤儿/config/锁存活/eval信封/插件/幻影写入/技能版本…）
ygl-trees task add "<标题>"           # 建任务（todo 起步）
ygl-trees task add "验证 X" --node <tree>/<key>   # 建任务并挂树节点（tracked-by，0.81）
ygl-trees task list                  # 按状态分组
ygl-trees task done <id>             # 勾销（全程留痕；记 done_at）
ygl-trees task cancel <id> --reason "被取代"   # 不做了就取消（必须写原因；task reopen <id> 捡回）
ygl-trees task stale --all           # 停滞的 doing / 挂账的 todo（#220）
ygl-trees job show <id>              # 作业健康：连续失败、最近错误、下次到期
```

## 4. 关联织物（把研究资产挂到树节点）

```bash
ygl-trees rel add node:<tree>/<key> claim:<id> --rel decided-by
ygl-trees rel add node:<key> kb:<id> --rel evidenced-by
ygl-trees rel add node:<key> artifact:<id> --rel tracked-by
ygl-trees rel list --src node:<key>  # 双向过滤 + 对端显示名
```

九类引用：`node claim evidence source query kb artifact task skill`。
详细方法论见 `ygl-trees-relating` 技能。

## 5. 用户插件（业务域扩展位）

```bash
ygl-trees plugin init                          # 建 $YGL_HOME/plugins profile
ygl-trees plugin install <npm包|git地址|本地目录> # 本地目录自动 link:
ygl-trees plugin list                          # 版本 / spec / 可解析态
ygl-trees plugin remove <name>
```

插件契约：`export apply(ctx, config)` + 可选 `export commands = { <组名>: { run } }`
贡献 CLI 命令组。编写指南：`docs/plugin-authoring.md`。示例：`examples/plugin-demo/`。

## 6. WebUI

```bash
ygl-trees webui serve --port 8642   # React 客户端（xyflow 树 + 时间轴 + 产出渲染）
ygl-trees webui export --out d.json # 服务形态 JSON 快照（不是可直接打开的 HTML；可视化走 webui serve）
```

构建 React 客户端：`pnpm --filter @ygl/web build`。设计系统：仓库根 `DESIGN.md`。

## 7. 备份 / PostgreSQL / 调度

```bash
ygl-trees db export <file.sql>          # 全部数据表 + 行数摘要
ygl-trees db sync pg <url>              # 可刷新 PK-only 镜像
ygl-trees db migrate pg [--fresh]       # 由 YGL_PG_URL 选 PG 目标，成功后将源 SQLite 归档为只读
ygl-trees db unarchive                   # 在独立 YGL_HOME 中恢复一个归档副本为 SQLite 工作区
ygl-trees job add <title> --every 60 -- <cmd>      # 选项写在 -- 之前；cron 每分钟跑 job tick
ygl-trees job add "闸门探针" --every 30 -- node probe.mjs   # 树节奏化监控：任意命令皆可（0.79.1 实证）
```

### SQLite 项目副本（CLI 管理面）

先备份并关闭两端写入者、checkpoint；目标须已初始化且 schema 匹配。仅用明确副本，不对在线库运行。

```bash
ygl-trees project sync <name> --home <source-home> --to <target-home> --dry-run --json
ygl-trees project sync <name> --home <source-home> --to <target-home> --json
ygl-trees project sync <name> --home <source-home> --to <target-home> --verify --json
```

复制来源→证据→断言（scope）→stance→项目 claim 之间全部原向原 rel 关系→当前仲裁；外端关系在 skipped/skipped_count 中列出，superseded-by 校验不放宽；保留源 ID，不合并冲突、不改选择。信封 ygl-project-sync/1 含两端 counts/hash；重复全 duplicate 零写入，dry-run/verify 严格只读。缺库/锁/schema冲突 rc1，不自动建库迁移；PG 环境变量 rc2。正常异常给 partial 已提交前缀，原因排除后原命令重跑。崩溃残留同任务死进程锁/WAL 时才显式用 `--resume`（不能与只读模式混用）；清理未知的 rerunnable:false 必须先检查资源和锁，不强清活 holder。不是全工作区备份，不复制 query/task/report/kb/tree 或完整审计历史。

**PostgreSQL 直连（B8，详见 `docs/pg-compat.md`）要点：**

- `db init` 默认建 SQLite 工作区。设 `YGL_DB_URL` 与独立 `YGL_HOME` 可在 PostgreSQL 12+ 的空 schema 初始化。已有 SQLite 数据可从源工作区用 `db migrate pg` 搬迁后直连。
- 凭证只经 `YGL_DB_URL` 环境变量（用户自己配，不放 argv）；必须有 `YGL_SESSION` 或 `DSH_SESSION_ID`；用独立 `YGL_HOME`，业务写不建 SQLite 文件。`YGL_PG_URL` 只给 sync/migrate 出口，不是业务入口别名。
- 首次连接校验/记录 PG `meta.backend_binding` 并写本地无凭证绑定指针；目标冲突、PG 不可达、会话缺失一律拒绝，不回退 SQLite。
- 升级 ygl-trees 后若 PG 业务命令 rc1 报 `PG schema is vN, this engine expects vM`：在同一个 `YGL_DB_URL` 下跑 `ygl-trees db upgrade`（事务化、幂等，重跑回 `duplicate: true`；不收参数）。报「newer than this engine」则是引擎太旧，升级 ygl-trees，别动库。`doctor` 的 `pg_indexes` 点名缺失索引时同样跑 `db upgrade`。
- 已开放的写读面：
  - 批1：`kb add` / `project new`；读回 `kb list/show`、`project list/show`。
  - #176 W1：`project rm <name>`（软删归档）与 `project restore <name>`，输出、报错与审计事件同 SQLite；归档同时清掉指向它的本会话与全局选择键；`project rm --force`（硬删）rc2 拒绝。
  - 批2：`research source/evidence/claim add/list/show`（file/batch 语义原样）；session-only `project use`（返回 prior、发事件、归档拒选、`--global` 拒绝）。
  - 批3：`research query add/attach/list`、`research claim link/unlink/resolve/unresolve`、`research source/evidence rm`、`kb link/import`。
  - #176 W1-T1（科技树第一片）：`tree new/list/show/use`、`node add/list/show`；输出与 SQLite 逐字段一致（键序按二进制、计数是数字）；`tree use` 只写会话选择，`--global` rc2；W1-T2 加上 `node link/unlink/rm/move/index/validate`（PG 上结构写取树级锁；`validate` 会刷新派生索引）；W1-T3 加上 `node cond add/rm/list`、`unlock/lock`、`can/ready/path`（含 `ready --all`）、`parents/children/ancestors/descendants`；W1-T4a/T4b/T5/T6 加上 `node export`、`node import`、`node timeline` 与只读跨树 `node cond --due [--days N]`（不落绑定文件）；`--eval`（含 `cond --due --eval`）与 `node search` 仍 rc2 拒绝。
- 语义保持：项目读取 flag→env→session→唯一项目（不读全局最近项目，多项目缺选择 rc2）；claims 两后端均无全文检索；预测不自动结算；`research claim resolve` 不是 agent 仲裁授权；删除默认保护，`--force` 只删精确锥；import 先预检再整批事务；`research query attach` 成功/重复在两后端都是单 JSON（重复带 `duplicate:true`，rc0）。
- 拒绝而不猜：PG 缺所需列点名拒绝（不自动 ALTER）；最大 ts 仲裁组 NULL seq 歧义拒绝；其他未列 mutation、`project rm --force`、`project use --global` 与 verify-on-PG 一律拒绝/明确 skip（verify 保持 SQLite 快照链）。

## 8. 性能基准

```bash
pnpm bench               # 7 席（startup/写入/检索/索引），结果 tmp/bench-results.json
pnpm build:bundle        # tsdown 单文件 bundle（dist/bundle/bin.cjs，0.118.0 约 0.9MB；体积受 pnpm ratchet 棘轮约束）
```

## 9. 临时文件铁律

一切临时脚本/数据放 `<repo>/tmp/`（已 gitignore），**禁止**写系统临时目录。

## 10. 用户配置（config 表）

```bash
ygl-trees config list                  # 全部键
ygl-trees config set eval.pass_threshold 0.8   # 写入即校验 + 留痕
ygl-trees config reset eval.pass_threshold
```

## 10b. 什么时候动数据（时机问题）

本技能讲"怎么动"；**"什么时候动"看 `ygl-trees-lifecycle` 技能**——事件→动作触发表
（树侧何时 unlock/add/link、研究侧何时写 source/evidence/claim/kb/task）、节奏纪律
（加删节点/删边/改条件后 `node index`+`validate`、解锁后必挂证据、开场 `agent brief`、收口 `doctor`）、
以及漂移反模式。开场先 `agent brief`，收口前 `doctor`。

## 10c. 冻结契约五项（0.55 定契）

| 契约 | 含义 | 门禁 |
|---|---|---|
| ① 退出码 | 0 成功 / 1 运行错误 / 2 用法错误 | contract 4 |
| ② 写入幂等 | 同内容重跑 rc=0 + `duplicate:true` | contract 1+2 |
| ③ 坏引用点名 | `xxx not found: <id>`（不裸异常） | contract 3 |
| ④ --json 通道 | 成功+失败都可整体 `JSON.parse` | contract 5 |
| ⑤ flag 校验 | 裸 flag / 枚举非法 → rc=2，不落库 | contract 6 |

`pnpm contract:audit` 机械化断言以上全部（项数以 README 收口记录为准）。

## 11. 常见坑

- 数据库打不开报 "database is locked"：可能残留 `<db>.ygllock`（`ygl-trees db unlock` 清理，`doctor --fix` 也会清死 pid 锁）
- `job --force` 必须在 `--` 之前（之后都算命令内容）
- 测试工作区：`YGL_HOME=<dir>` 指到临时位置
- Windows 下 `.cmd` shim 需 shell 解析（plugin install 已处理）
- CLI 入口：安装后就是 `ygl-trees`（指向发布产物 `dist/bundle/bin.cjs`）；仓库开发树另有 `dist/apps/cli/src/bin.js`（tsc 产物，rc 契约同源）
