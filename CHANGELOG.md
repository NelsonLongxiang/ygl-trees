## 未发布

## 0.132.0

发布候选。以 `master` 的 `ec6309d2` 为切点，包含 `v0.131.0` 标签 `2e9fda7c` 之后的 83 个提交。npm 官方登记的上一版为 0.130.0，因此本候选也包含 `v0.130.0..v0.131.0` 的 52 个提交。升级涉及 schema v17 → v19，以及下述实例创建与清理行为变化。

- **`verify prune` 保全证据，仅清理自检构建历史**（#474，Refs #259/#222，**行为变化**）：最终报告、归档侧车、归档 ZIP 以及归档和重放使用的留存快照不再进入删除计划；保留窗口只用于诊断 `reports.delete`（恒为 0）。`--apply` 只删除 `--repo` 验证器仓库 `work/results/` 中每个自检用例除最新一份外的 `selfcheck-<用例>--run_<id>.json`，并在删除前持久化整份清单、逐文件记录删除意图和结果。不带 `--repo` 时仍可运行，但零删除。#222 原先允许删除窗口外报告及归档的规则由本次保全范围取代；`verify list` 索引不再因 prune 改动。
- **`verify prune --check-budget` 量不全时判 FAIL**（#433，Refs #259，**行为变化**）：读不到的目录或文件不再被静默跳过。结果多出 `unreadable`（只在有读不到的路径时出现），结论为 `FAIL`；`--repo` 输出多 `unmeasured_members`。不存在的目录照旧按没有算。#471 进一步把符号链接形式的 `verify/`、`reports/`、`archives/` 入口判为未量测并 `FAIL`；#474 修复「日志文件路径被目录占用时先删了文件才失败」，现在先打开 prune 日志再删除。原先按读到的部分判绿的脚本会转红。
- **`verify instance create` 默认要求包已登记且未退役**（#441，Refs #440/#205 S4；**行为变化**）：未登记 → rc1 `not_registered`、零写入；已退役 → rc2 `retired`。签名仍不要求（`--require-registered-pack` 才核）。新增 `--allow-unregistered` 显式放行未登记的包，输出带 `unregistered_allowed: true`，不放行已退役的包。原来直接绑未登记包的脚本（含对已有未登记实例重复 `create`）需要先 `verify pack register` 或带上该开关。`lease accept` 的默认不变。
- **`verify instance patrol` 点名未登记的活跃实例**（#441，Refs #440）：结果多 `unregistered_active`（`not_registered`／`retired`），只报告，`--apply` 不据此改状态。
- **`verify run --instance` 跑完自动回交、`verify instance runs` 查询历史**（#205 S2/S5，#416/#439/#459）：带 `--instance` 的运行在结束后自动回交；新增只读 `verify instance runs <id>|--all`，SQLite 也能答运行历史。舰队 M 准则新增只读聚合（#416）。MCP 的 `verify run` 现在遵守 `no_archive`（#470）；未归档运行可经 `verify report <run-id>` 读回并出现在 `verify list --unarchived`（#489）。
- **PostgreSQL 数据面放行（W2）**（#176，#463/#464/#466/#468/#469）：`db export`（只读、`REPEATABLE READ` 快照，产物可在 SQLite 回放）、`db import <file.sql>`（只接受空目标，拒绝 `--fresh`）、`db init`（首次引导、幂等、保护非空目标）、`db snapshot`（同一只读事务内校验并导出独立 SQLite，按 SHA-256 发布，省略已登记机密并脱敏配置事件）；`db migrate pg` 之后归档 SQLite 源（持写保留到复制完成，回执带 `source_archived: true`；归档后新 CLI 打开工作区与已开连接的普通表写入均拒绝，离线只读客户端仍可用）。迁移与可刷新的 `db sync pg` 镜像是两条独立入口。
- **PostgreSQL 命令覆盖继续扩大（W1/W4）**（#176）：只读面新增 `skill list/show`（#425）、`job list/show/logs`（#429）、`produce list/show`（#431）、`patrol list`／`patrol findings`（#452）、`node cond --due [--days N]`（#449）、`kb search`／`node search`／`skill match`（#458）、`agent brief`（#476）、`agent match`（#477）、`claim calibration`（#475）、`prediction audit`（#478）、`node eval`（#502）；写面新增 `task add --node`（#444）、`project rm`／`restore`（#453）、`produce section/spec/design` 与 `export`（#482）、`produce outline`（#484）、`produce report`（#485）、`skill add/import/rm/enable/disable/link` 与 `kb promote`（#500）、`research source fetch`／`evidence assess`（#501）、`research claim evaluate`（#480/#496）、`research source search`（#481）、`db bind-pg [--read-only]`（#448）、patrol 检查与处置（#504）。#479 修复 PG `node search` 的参数绑定错误并接受带标点的查询词。排名算法两端不同（PG `ts_rank_cd`／SQLite BM25），同分结果的顺序可能不同，已登记在漂移册。#491/#495 修复复制与导出时 SQLite 64 位整数被当成浮点的问题。
- **PostgreSQL WebUI**（#176 W2-S6，#472/#488）：PG 模式下开放 `webui export`、React 仪表盘、数据 JSON、节点与工件详情、SSE，以及验证器报告／spec／归档／材料的读取。PG 模式下任务与验证器的 HTTP 写入返回 403。
- **PG 腿验证链与漂移登记门**（#176 W3.1/W6.2，#505/#506/#513）：`db snapshot` 生成的快照副本上跑核心 corpus（47 例），`doctor.verify_on_pg` 改为实探针；七型 checker 在 PG 快照与原生 SQLite 上逐 VU 对比 verdict 与完整 witness；G7 的 PG 腿读取 `docs/pg-compat-drift.md`，登记行须编号唯一、双端行为与处置口径齐全、状态带出处，否则失败并点名行号。#503/#507 收口兼容边界文档并恢复护栏 ① 原始表述。#515 隔离 B8 测试子进程继承的会话与项目环境，并补记 W2-S5 的源工作区归档规则。
- **发版门禁补齐（只影响维护流程，#96）**：G1 新增 `--record`／`--json` 回执（#424），并隔离 test 阶段的 `HOME`／`USERPROFILE`／`TMPDIR`，宿主凭据不泄入门禁（#509）；G2 新增逐文件补丁哈希回执与校验（#435）。G3 增加可审计回执（#443），强制非空字段及候选 `--commit` 绑定（#508），登记一条真实 MCP `agent brief` 往返（#473）；G4 合并提交只比较第一父、按提交去重、行号引用剥离但保留真实后缀文件名、改名计两条路径、`--allow-at` 按提交与路径豁免（#483/#486/#510）；G5 增加变异钉、原子回执与 `gate:g5` 入口（#445），只有测试确实失败才记变异击杀（#490）；G8 SemVer 守卫、版本／摘要绑定与原子回执（#511）；G9 CLI 校验、回执与 master 主干守卫（#512）；README 计数改为发版时写入（#447）。#493 支持单指标棘轮重锁；#497 矩阵用 `db stats` 探测两端；#451/#454 在浅克隆或长路径下显式 skip 并钉住 skip 条件。
- **安装与启动诊断**（#432，Fixes #430）：`better-sqlite3` 的 `NODE_MODULE_VERSION` ABI 不匹配时，启动给出一句话的可执行提示（当前与编译 ABI、`npm rebuild better-sqlite3` 命令）；`doctor` 新增不依赖工作区数据库的 `native-abi` 检查。
- **WebUI 与 watcher 稳定性**（#298/#202，#380/#403/#405/#426/#437）批量初始化验证器列表索引，记录 list-ready 两阶段耗时，并修复 macOS watcher 重排时丢失报告变更的问题。
- **Rust 验证引擎**（SOP#33，#460/#461）：ISO 日期函数对非 ASCII 输入不再 panic；`predicate.where` 接受叶子形态（与 JS 冻结面一致）。已冻结 spec 字节不变。
- **测试与文档（不改产品行为）**：#456/#457 重签 bundle 基线；#442 修三处真 PG 门夹具；#462/#467/#499 更新 #205 与 PG 覆盖口径文档；#465 补 charter 定位段；#487 补 SQLite 重开后的派生回执回归；#492 覆盖混合日志的 prune 计数；#498 在 PG 操作链上审计凭据不外泄。

### 随本版交付的 v0.131.0 标签区间

`v0.130.0` 标记的提交为 `1953a18c`。`v0.131.0` 标签区间包含 52 个提交，npm 官方登记无 0.131.0。

- **验证器包登记与实例绑定**（#205 S4，#368/#376/#379/#390/#392；schema v17→v19）：新增 `verifier_packs` 登记表（schema 升到 v19），提供纯数据包 lint、摘要／签名校验、只读发现、`verify pack register`／`resolve`（带 `--expect-spec` 钉版）以及包绑定的实例创建；S2 运行回交时在事务内强制包钉。SQLite 工作区首次用本版打开时自动升级并写入迁移记录，仓内没有自动降级路径，升级前先备份；PG 镜像仍由运营者显式执行 `db upgrade`。
- **验证器实例回交、巡检与迁移**（#205 S2/S3/S5，#365/#366/#402/#409/#413）：证据暂存与 PG 运行的原子回交、发布恢复；只读的生命周期巡检、配额审计、保留集规划；`verify instance list --kind`（含 legacy-repo 盘点）、`verify instance rebind`（legacy 实例原子改绑到已登记包，可在同一事务退役旧实例）、`verify instance cutover-check`（双跑一致性）。
- **PostgreSQL 兼容第一批**（#176 W1，#381/#399/#400/#401/#406/#412/#417）：事务性 `node import`、`research query done`、`task` 生命周期与 `task stale`、`config list/get/set/reset`（含 #150 机密脱敏对齐）、只读 `node timeline`、`rel add/rm/list/prune` 双端对齐。各命令在 PG 模式下与 SQLite 行为对齐，`node import` 等写命令在 PG 下首次可用。
- **`verify prune` 存储预算与快照**（#259 C1–C3/D3，#394/#407/#411）：新增只读 `verify prune --check-budget`；`--apply` 在删前删后记录存储快照到 `prune-log.jsonl`；`--no-archive` 两个方向都有回归钉住。0.132.0 的证据保全规则进一步收窄了清理范围。
- **维护工具**（#386/#388/#391/#408/#414/#422/#423）冷启动棘轮按平台分基线，发布后复跑隔离各步骤环境，G4 增加参数校验及回执，G3 建立真调用登记，Windows 路径预检覆盖 Vitest 入口。链接工作树的 pre-push 清理 Git 环境变量，`readme:verify` 复用本轮单测计数。
- **DSH 上下文接入**（#389，Refs #237）新增默认关闭的 agent/pre-step 接入和只读 SQLite 读取。

## 0.130.0

发布候选（Draft，未 tag／publish）。范围是 `v0.129.0` 标签（`8078080`）之后已进入 `master` 的改动，切点 `master` `e8600f2`。本区间含 schema 升版（v16→v17）且不能自动降级，按 0.127.0 的先例取次版本 0.130.0（统筹 2026-12-06 定）。区间内的 #331 是上一版候选的重冻结，属上一版发版事务，不单列条目。

- **中央 PG 租约围栏、操作回执与 schema v17**（#349，Refs #205 S2 第一片）：schema 升到 v17（新增租约与操作回执表，补实例／运行的租约相关列），中央 PG registry 上的租约围栏、操作回执和共享纯报告校验接缝落地。SQLite 工作区首次用本版打开时自动升级并写入迁移记录，仓内没有自动降级路径，升级前先备份；PG 镜像仍由运营者显式执行 `db upgrade`，业务命令不自动升级。只是 S2 第一片，不代表完整回交或发行验收。
- **下游消费绑定核验**（#359，Closes #310）：`@ygl/ops-tools` 新增只读函数 `evaluateVerificationConsumption()`：接收独立测得的冻结对象、既有只读 CLI 输出和可信原回执，重算摘要并返回 `MATCHED_PASS`／`MISMATCH`／`UNKNOWN`／`NOT_PASS`／`INVALID`，只有 `MATCHED_PASS` 可推进；区分数据源、报告载荷、归档清单与 zip 四类摘要，拒绝跨类混用。未接 CLI／MCP／SDK，调用方自报的字段记为未认证。新增 10 组真实 CLI 端到端用例。
- **默认关闭的 B1 上下文候选**（#354，Refs #237）：包新增 `ygl-trees/dsh-context` 导出（`B1_DEFAULTS`、`createB1Context`），`enabled` 默认为 false；匹配阈值与 top-k 是保守初值，待试点实测校准。尚未接宿主授权接缝，不改现有 MCP instructions。
- **W1 科技树命令覆盖表与离线拒收回归**（#345，Refs #176）：`docs/pg-compat.md` 新增 PG 下科技树命令的覆盖表（已接入、仍拒绝的命令与参数）；`node timeline`／`import`／`search` 在 PG 模式返回 rc2、单一 JSON 错误且不建工作区，各有一条离线回归。离线拒收不代表真 PG 对照已通过。
- **G5 变异钉选自动执行器**（#356，Refs #96）：`scripts/mutation-pins.mjs` 把已登记的 3 条关键断言钉选做成自动变异检查（基线须先过、变异体须被杀、原字节按 SHA-256 还原），缺失或歧义锚点一律失败关闭。只用于开发门禁，不改产品。
- **门禁与审计脚本**：#346 新建分支推送要求 GitHub master 是其祖先（pre-push G9，`YGL_SKIP_HOOKS` 也不能跳过）；#355 棘轮显式重锁必须带裁定号归因，否则 rc2 且不写基线；#362 `verify meta` 的提交链审计接受 squash 合并后的首锚登记链；#347 新增仅手动触发的 Windows 诊断工作流，#353 把它改为完整历史检出。
- **测试与文档（不改产品行为）**：#348、#357、#360、#335、#332、#341、#342、#343 调整测试时序、夹具与进程清理（lock-admission 可中断栅栏、慢任务孙进程清理、CLI／MCP 测试改用打包入口等），#363 把 meta-audit 第 4 项的重登记探针放到临时仓里跑；#330、#334、#338、#339、#340、#344、#351 为设计稿、ADR、校准手册与发布文档；#358 把 17 个已结小节移入 `plan-archive-2026-12-05.md`，恢复 G11 文档体量门。
- **导出数组改为显式排序**（#337，Refs #176，契约定义）：`node export` 的 `edges` 按 parent、child、rel、mode、id 排序，`conditions` 按 node、kind、op、value、name、id 排序（`nodes` 仍按 tier、key）；SQLite 与 PG 共用排序与投影；导出往返对照覆盖定义数组，不承诺索引时间戳等派生信息相同。既有导出里这两组的顺序可能变化，字段与取值不变。同时 PG 模式开放只读 `node export`（#176 W1-T4a：同一只读快照内选择并读取，清理成功后才发布输出；`node import` 仍拒绝）。

## 0.129.0

发布候选。基于 `v0.128.0` 之后已进入 `master` 的 #322、#325、#326 和 #329。发布仍待候选门禁、独立验收和授权。

- **Windows 长路径快照可打开，打不开时清理副本**（#329，Fixes #327）：win32 上对绝对路径改用 `\\?\` 命名空间形式打开 SQLite 快照副本；`SqliteRunner` 构造抛错时，`verify` 的两条路径都先清理快照副本再返回或抛出，不再留给 tmpdir 守卫报告。非 Windows 路径与 `:memory:`、URI 不变。真实 Windows 上的实效未在本候选验证。

- **补齐 `kb rm` 帮助**（#322，Refs #321）：帮助列出 `kb rm <id>` 及其 `kb.rm` 事件，删除语义和权限沿用现有契约。
- **离线 MCP stdio 测试支持**（#326）：可用绝对 bundle 和隔离的工作目录运行真实 JSON-RPC 测试，覆盖请求配对、错误、超时和进程关闭。此项只改测试支持与文档。Windows 快照路径问题由 #327 跟踪。

- **kb 笔记的取代语义**（Refs #321 第 2～4 项）：`kb supersede <旧> <新> [--reason]` 标记重复或过时的笔记，旧笔记保留；`kb search`／`kb list`／`agent brief` 默认不再出它，`--all` 才出并标「已被 <新 id> 取代」；`kb show` 显示 `superseded_by`／`supersedes`；`kb promote` 拒绝提升被取代的笔记并指向替代者。规则照断言的 #241：一条笔记只有一个替代者、不指向自己、不成环、不跨 scope；`rel add kb:<旧> kb:<新> --rel superseded-by` 走同一套校验。没有替代者的用 `kb deprecate <id> --reason`（落为自指关系 `deprecated`，不改 schema；只有这种自指形式才算作废，`rel add kb:<甲> kb:<乙> --rel deprecated` 两条不同笔记之间会被拒绝）。`--all` 下作废的笔记（以及从它提升的技能）写出作废原因（取最近一次 `kb deprecate` 的 `--reason`）。取代也不能跨已知的不同项目（笔记由 `kb ingest` 的 artifact 带出项目），有取代关系的两条笔记不能单独 `kb rescope`。从被取代或作废的笔记提升出来的技能（`origin` 为 `kb:<id>`）跟着退役：`agent match`／`skill match`／`agent brief` 的推荐默认不再出它，`--all` 才出并标「来源笔记已被 <新 id> 取代／已作废」；`--limit` 不会被隐藏的技能占掉名额；撤回笔记即自动恢复，技能不另设状态。撤回：`kb unsupersede <旧>`／`kb undeprecate <id>`。只需要写权限，不需要删除权；`kb rm` 仍在。`ygl-trees-knowledge`、`ygl-trees-lifecycle`、`ygl-trees-quickstart` 技能同步。仅 SQLite；PG 模式给出明确的不可用提示。
- **测试临时目录隔离（0.128.0 G1 排障）**：config-layer-compat 与 workspace-graph 原来共用 `tmp/workspace-cycle-234`，各自结束时又删掉这个父目录；两个文件并行跑时，一方可能在另一方建库之前把目录删掉。现在每个文件、每个 worker 进程（按 pid）各用自己的父目录，每个用例另建 mkdtemp 目录，先关库再删。新增 `tests-scratch-parents.spec.ts`：两个会删除固定 tmp 父目录的 spec 共用同一个父目录时即红（在 ea967f3a 上红）。不改产品行为。

## 0.128.0

发布候选（未 tag／publish）：交付 0.127.0 之后已逐项经非作者精确头验收并合入主干的 PR（#311–#316、#318，以及文档与技能 #319、#320），按次版本推进。不含新 schema、ORM 或依赖迁移；旧四个 MCP 工具按约再保留一版。#306（MCP task advance 丢 project）由 PR318 修复，随本版发布。按现行做法由 .156 只核 `origin/master` 精确提交独立打包发布。

- **MCP 渐进入口 `trees`**（PR311）：新增单一入口 `trees`（domain＋action，参数放 params），按需 help 与访问分类；服务端仍同时登记旧四个工具（read／write／verify／doctor），兼容保留一版。节省上下文取决于宿主只选单入口并刷新会话工具，只更新包不会让现有会话自动多出新工具；角色授权由宿主执行，元数据不是认证。
- **MCP kb link 参数修正**：`kb link` 连接两条笔记，第二条笔记的正式参数为 `other_note`；旧名 `evidence_id` 保留兼容（它一直装的是第二条笔记 id，从不是证据 id），两者同时给且不同时 rc2。误传 `source_id` 或缺少第二条笔记时在 MCP 层以 rc2 点名 `other_note`，不再把 `undefined` 当笔记 id 交给 CLI；`source_id` 描述收窄为 query-attach。旧 write 与 trees help 共用同一 schema，文案一致。不新增 MCP 工具。
- **MCP task advance 透传 project**（#306，PR318）：`task advance` 与 `add`／`cancel`／`reopen` 一样把 `project` 转成 `-p`；多项目工作区里指名项目即可推进，不再答 ambiguous project。未指名且会话未选项目时仍 rc2；指名另一个项目时 CLI 照旧以 not found rc1 拒绝、任务不变。旧 write 工具与 trees 入口同一映射，端到端测试覆盖两者。


测试与门禁（不改变产品行为）：

- **Bash 3.2 UTF-8 诊断变量加花括号**（PR312／313／314）：README 计数门、其余 UTF-8 诊断与 demo 脚本里紧邻中文的变量一律写成 `${VAR}`，Mac 自带 Bash 3.2 下不再把相邻字节吞进变量名导致 unbound variable，计数漂移诊断照常输出。不涉及 Windows 墙钟或 SQLite 锁问题。
- **完整测试套件 tmp/ 零残留**（PR315）：八处测试临时物在通过后自清（lifecycle、feedback-079、readme-verify 计数门日志及五个固定父目录按空目录回收）；失败与漂移的证据仍保留并点名。面向源码维护与发版门禁，不涉及用户数据。

## 0.127.0

发布候选（未 tag／publish）：携带 schema v16 断言 scope、经验库项目过滤与显式 SQLite 项目复制，按次版本推进。包含已接受的 PR299／301／302／303 及已合并修复 #283／#285／#286／#288／#203／#209；PR302 仅改善 watcher 失败诊断，不宣称 #202 根因修复。正式 npm 包与准确 tag 的发布复核尚未执行，Refs #295。

- **G7 后端环境隔离**（PR304）：矩阵子进程默认清空两个后端 URL，PG 步骤仅通过显式步骤环境取得目标；产品目标优先级、SQLite 拒绝边界和 strict 判定保持。
- **dashboard 阶段预算与耗时**（PR305／308，Refs #298）：所有测试 `phase()` 使用 20 秒预算，保留完成／失败耗时；测试与钩子全局预算仍为 60 秒。受控检查覆盖 list-ready 与 response-settled 的延迟完成和永久等待；原所有权断言、fixture、产品与 watcher 不变。旧 3 秒阶段超时、串行 watcher 与锁耗时红灯仍单独保留，不据修订关闭 #202／#298／#307。

- **项目复制验收修复**（Refs #295）：复制所有项目内 claim→claim 关系的原词与方向（含 supersedes），跨域/跨项目边在 skipped/skipped_count 中列出，计数哈希覆盖全部内边；superseded-by 约束保留。准入门持久记录 pid/task/owner，确认死进程后原子隔离且保留代际墓碑防迟到回收；普通 open、db unlock、doctor --fix 可恢复死门，活/未知门拒绝。doctor 不再因取门而自锁，清理未知仍不声称可重跑。

- **显式项目复制**（Refs #295，Item 3）：CLI `project sync <name> --home <source-home> --to <target-home>` 对静止、已初始化且同 schema 的 SQLite 副本有序回放来源、证据、断言、stance、superseded-by 与当前仲裁状态，保留 scope 和源 ID；不改选择、不覆盖冲突。dry-run/verify 严格只读，信封含两端业务计数与哈希；重复全 duplicate 零写入。逐事务失败报告已提交前缀，显式 resume 仅恢复同快照/项目的死进程同步锁与 WAL，清理未知保留锁并拒绝盲重跑。claim 查重增加哈希快路与项目/文本索引，异 scope 冲突仍先拒绝。

- **断言授权键**（Refs #295，Item 2）：schema v16 增加 claims.scope，旧行默认空串未归属。claim add/file/batch 与 MCP 支持严格 scope 校验；同项目文本同 scope 幂等，异 scope 点名 rc1 并指向显式 rescope，force 不绕过。rescope 与 old_scope/new_scope 审计原子提交，同值无写；claim show/list 与 library 行/详情携带 scope，library 精确筛选先于分页。导出回放、PG 显式升级与旧镜像刷新保留该列，不推断项目授权或自动升级业务 PG。

- **经验库项目过滤**（Refs #295，Item 1）：`library list --kind claim --project <name>` 显式按项目筛选计数与分页，未知项目保持原分页信封空结果 rc0；缺值／空值 rc2。note、skill、check 没有权威项目归属，带项目筛选具名拒绝 rc2。MCP 透传同一项目名，游标继续绑定项目及完整筛选条件，不新增 schema、授权映射或写入。

- **监督后续修复**：补齐 ORM 与 CLI 启动锁重试的“清理未确认即不重试”红绿反例，确保锁失败后仅在原生关闭确认后重试；`predict list/audit` 与 meta 拒绝路径改走调用级 JSON 端口，输出仅在清理确认后发布；`webui serve` 按实际响应完成状态回收 keep-alive 连接，停止接纳时保留活跃／流水线响应，完成后及时结束连接，不依赖 Node 18 的版本相关 idle API。清理失败时业务错误码与单 error 对象保持，不拦截全局 stdout。

- **显式 ORM 装配与实例级生命周期**（Refs #285）：core／research 各持轻量实体清单，应用首次 ORM 需求时加载并校验完整实体／关系，再打开 SQLite 或 PG；不再保留 core→研究域装配边或全局连接缓存。库调用者须显式传入 ORM 实例并等待关闭；旧无实例调用在开库前明确拒绝。受管插件通过 `workspaceProtocol="ygl-workspace/1"` 取得借用的 ORM／资源／输出能力，插件卸载不关闭其他实例。调用关闭先停接纳并排空已接纳工作，再确认连接与本实例句柄／锁释放；清理未知不继续接单或提前放锁。一次性受管命令成功 JSON 待清理确认后提交，清理失败使原 rc0 变 rc1 与单 error 对象；业务原错误与非零码保持，事务可能已提交，不可盲重试。正常载荷、字段、schema v15、幂等、有限重试及 version/help 惰性加载边界不变；不拦截全局 stdout，不缓冲 HTTP／SSE／MCP 流。

- **消除 workspace 配置依赖环**（Refs #234）：配置登记与只读解析下沉到已有 core/database，research、produce、knowledge、techtree 从底层读取；ops 保留写入、审计与脱敏，旧读取导出过渡兼容，不新增运行时依赖。移除 research-pipeline → ops-tools 的 workspace 依赖并同步锁文件；契约门新增 workspace 清单声明依赖的有向环检查，点名重复包名、未知引用、自环与环路径，不遍历 node_modules 联接。该门不证明源码 import 图无环。配置值、默认值和退出码不变；发布后复核尚未执行，issue 不据此关闭。

- **报告导入的文件定位字段拒绝路径**：`verify report import` 在读取构建登记、恢复规范或写报告前，校验非缺省的 `run_id`／`spec_id` 为 1–128 个 ASCII 字母、数字、下划线或短横线；二进制身份须为有效 SHA-256 形式。拒绝报告仍 rc1 且 JSON 点名，合法报告、payload 校验、封包规范恢复和历史缺 run-id 回退保持；本修复不改变同 run-id 替换语义或引入 S2 租约。

- **SQLite 写事务先预留写锁**（Refs #286）：research／kb／job 的事务服务在去重读取之前执行零行更新，避免读取后的 WAL 快照因竞争提交而无法升级为写事务。零行更新不改变配置数据；基表、FTS 和审计仍在同一事务中，事件只在提交后发布。锁等待与五次尝试预算不变，PG 路径不发送 SQLite 预留语句。

测试与门禁（不改变产品行为）：

- **watcher 诊断保留关键 I/O**（Refs #202）：filename/read/stat 与源改写事件另存限长缓冲，普通 settled/projection 轮询不能挤掉；两缓冲各自报告丢弃数。失败快照仍在清理前保存源内容、时间戳与索引 revision，新增轮询饱和反例，不改产品、超时或重试，不宣称 watcher 根因已修复。

- **生命周期测试不依赖日历日期**（Refs #283）：真实 CLI 读取的相对年龄种子使用实时基准，新增当前日期和向前 60 天的子进程隔离时钟回归；覆盖年龄、阈值覆盖、legacy created 回退与 doctor 告警。恢复旧固定日期种子时，两组新用例均判红；不改产品时钟或超时。
- **源码依赖图与声明图分别守门**（Refs #234、#285）：包结构入口的 `--source-graph` 使用 TypeScript 解析字面量相对依赖，包含 import 类型表达式及 import-equals，拒绝未解析引用、源码链接、core→域引用和有向环，不保留 ORM 装配豁免。两图独立接入契约门；既有项目内临时根、验证器夹具隔离与无 clone 合成配置探针保持原判据，正式 G1/G8 的验收语义不变。

- **R3 行尾回归无 clone 夹具**：用项目 tmp 内独立 `GIT_INDEX_FILE` 读取 HEAD 并执行 `checkout-index`，保留 `core.autocrlf=true` 与真实 `.gitattributes` 转换、tooling 零漂移及 R3 PASS 判据；导出不建 `.git`，子进程环境收尾且真实 index 字节不变。

- **Windows 失败取证**（Refs #202、#203、#209）：query attach 测试保留子进程退出码、signal、原始 error.code 与耗时，不再把 null 退出码误诊成超时。bundle 配置隔离用无 Git 元数据的源码快照替代本地 shared clone，保留父目录诱饵与 minify 反例，失败时保留步骤日志和 Git trace。watcher 生命周期测试记录事件、读取和投影顺序，失败时在清理前保存源文件/索引快照；超时、并发及产品实现不变，历史间歇失败未据此宣称根治。

- **测试夹具隔离**：临时根收敛到项目 `tmp/test-runs/`，验证器 CLI 使用中性只读 cwd 与绝对夹具路径，准入夹具以真实空 Git 仓库隔断父仓发现。R3 行尾测试改用独立临时 index 的真实 checkout 转换；离线门的合成配置探针用提交快照并保留原生链接拒绝。保留环境恢复、残留判红和原准入断言，不改产品时钟或 meta 规则，也不替代正式 G1/G8。

- **并发写入失败取证**（Refs #286）：八进程同内容查询写入测试保留所有子进程的原始状态、signal、spawn 错误、双通道与耗时，失败前落项目内证据。不降低并发、不扩大超时、不重试测试；间歇 SQLite 锁失败的产品根因与修复另行跟踪。

开发与内部：

- **`apps/web` 开发服务器恢复 `/api` 代理**：0.67.0（`bda42e6`）加代码分包时把 `vite.config.ts` 的 `server` 配置整块替换掉了，`pnpm --filter @ygl/web dev` 从此拿不到数据。现在 `/api`（含 `/api/events` 实时推送）重新代理到 `webui serve` 的 8642 端口。
- 删除误提交的 `bash.exe.stackdump`，`.gitignore` 忽略 `*.stackdump`；现行文档、技能与代码注释中的部署主机代号改为中性说法（归档与评审记录按治理规则不动）。

## 0.126.0

用户可见行为变化：

- **kb/skill 记授权范围：schema v15（kb_notes/skills.scope）**（Refs #276）。`kb add`/`kb import`/`kb ingest` 落 `scope`（`--scope` 或 import 的 frontmatter `scope:`；四值词表 `dept:<id>|bench:<id>|*|restricted`，写时校验 rc2 零写入；无 flag 存空串＝未归属，不从项目推断）。`kb rescope <id> --scope <k>` 改范围（同值重跑 duplicate rc0）；`kb list`/`kb search`/`skill list`/`library list --kind note|skill` 支持 `--scope <k>`（空串只选未归属，library 空 scope 字段缺席；无 flag 保留原列表投影）；promote 复制笔记 scope 到技能，rescope 后 re-promote 更新。MCP：`write kb add` 透传 `scope`、`write kb rescope` 新路由。SQLite v14→v15 原位升级；PG `PG_UPGRADES` v15 步；schema-parity 一致。

- **library：市场经验库只读出口**（Refs #275）。新 `library` 命令组（CLI＋MCP `read` 1:1 映射）：`library list --kind <claim|note|skill|check> [--since <ISO>] [--limit 1..500] [--cursor <c>]` 游标分页＋`library show <kind> <id>`。统一行形 `{kind,id,title,summary,status,created,updated}`＋已知字段，未知字段缺席不给空串；note 的 summary 剥 `---` frontmatter 取首段截 200；claim show 带 `evidence[]`；skill 只列 promoted（bundled 天然 absent，`from_note` 点名来源）；check 汇总 verify reports＋sealed archives（复用 verify-list 索引，不新建索引文件）。每个响应带 `contract: "ygl-library/1"`。只读：不写 events、不 bump hits/reuse；首用自备的 verify 列表索引缓存（verify/.list-index.sqlite，format 键失配即全量重建）是缓存文件、非工作区数据。`kb add` 增 `--source-url`（MCP `kb add` 透传 `tags`/`source_url`；body 以等号形态转发，frontmatter 起首不再触发 bare-flag rc2）。覆盖真实路径的 spec 标题、签名/归档字段、旧格式缓存升级（含 WebUI 先准备索引）、since 边界及 CLI/MCP 往返。
- **job 记归属：schema v14（jobs.project_id/owner）**（Refs #258，#220 phase B）。`job add` 落两列：`project_id` 取显式 `--project` 或会话所选项目，`owner` 取显式 `--owner` 或会话 actor（同 events 口径）；`job list`/`job show` 携带两列，`job list --project <name|id>` 过滤（未知名 rc=1）。doctor `job_health` 新增分类：**孤儿**＝project_id 非空但项目已删（点名＋`job show <id>` 下一步，warn 级），**unattributed**＝legacy 空 project_id（只计数不改写，绝不报孤儿）；retired 不报。SQLite v13 工作区原位升级 v14（PRAGMA user_version=14，旧行保留、空串默认）；PG `PG_UPGRADES` 同步 v14 步（`ADD COLUMN IF NOT EXISTS`）；`schema-parity` 两端列集一致。MCP 无 job 面（既有白名单排除），无新增路由。`AGENTS.md` 版本行同步 v14。

门禁与文档（不改变业务判定）：

- **Windows G8 子日志恢复可写**（#273，Refs #178）：子进程日志以 `openSync(path, "w")` 打开，不再使用会让 MSYS bash 静默丢输出的 O_APPEND 句柄；完整输出和原始退出码分别保留。此修复在 0.125.0 发布后合入，本版首次携带。
- MCP 安全测试客户端使用独立 HTTP 连接，避免在同步 CLI 子进程调用之间复用失效连接；不增加重试、不放宽超时或产品判据。

## 0.125.0

用户可见行为变化：

- **MCP 补上 C 类路由缺口**（Refs #257）：produce 交付面（outline/section/spec/design/export）、verify 自检与树跑（lint-candidates/trace/example、tree-prepare/run/report/trace）、kb 收口（promote/ingest）、node path/ancestors/descendants/validate 与 node-lock 进 MCP；research source-fetch 有网络副作用默认拒绝（YGL_MCP_SOURCE_FETCH=1 放行）。写面保持幂等（同内容重跑 duplicate:true rc0；section/spec/design 同名重复产生新版 rc0）；参数映射与 CLI 一致，tools/list enum 全列出。新增 mcp-c-routes.spec.ts（7 例：enum 列出、CLI 同形、幂等语义、fetch 开关拒认、promote 质量门）。

- **官方 tarball 只来自干净构建**（Refs #236）：`pnpm build` 第一步清空 `dist/`，最后把本次产出的文件集合记入 `node_modules/.cache/ygl-trees/dist-manifest.json`（在 `dist/` 外，不进包、不改字节）；`pack:repro` 打包前比对，`dist/` 多出或缺少任何文件、或没有清单都 rc=1 并点名路径（`--check-dist` 给同一判定的 JSON）。修掉长期检出里旧产物混进发布字节的口子（0.121.0 Windows 包多出两个无源文件）。`docs/release.md` 写明第二台机器只核 sha256、发同一份字节，不重打包。新增 dist-manifest.spec.ts（5 例）。

## 0.124.1

用户可见行为变化：

- **修复：采集错误降级后，报告的 `summary` 与单元判定不一致**（#270，0.124.0 引入）。1.3 spec 的快照里 `archive_errors` 有行时，单元会从 PASS 改判 ERROR，`overall` 也对，但 `summary.pass` 仍按降级前计数。结果是 `verify archive verify` 拒绝这些归档，工作区里一旦有这样的运行，`verify self-check` 的归档环就判红。现在 `summary`、`overall`、`exceptions` 都在全部降级之后再折算，与 Rust 引擎一致。单元判定本身在 0.124.0 里就是对的，没有任何单元在不完整的输入上 PASS。

## 0.124.0

用户可见行为变化：

- **验证器契约 1.3**（#80、#232；属主 2026-11-11「批准 1.3 范围」；#265、#268、#269）。1.3 是一整组能力，这一版一次带齐。spec 要用下面任何一项，必须声明 `contract_version: "1.3"`。
  - **版本门**：引擎能跑 1.1 / 1.2 / 1.3。1.1 或 1.2 的 spec 里出现任何 1.3 形态，入口 `version_shape` 拒跑，并点名要升到 1.3。
  - **prepare 盖最小够用的版本**：用到 1.3 形态才盖 1.3，否则照旧盖 1.2，所以不用新形态的 spec 字节不变，旧引擎照跑。消费仓引擎下限（meta）仍按 1.2 → 0.107.0。
  - **`glob` / `not-glob`**：谓词条件新增两个 op，渲染成 SQLite 原生 `GLOB` / `NOT GLOB`，没有正则也没有自定义函数。#232 的路径语法检查（绝对路径、`..` 段、反斜杠、控制字符、空段、单一包前缀）都能写成判据。
  - **只读 pragma 来源**：`"from": {"pragma": "table_info", "arg": "orders"}` 直接查快照结构——列存在、NOT NULL、唯一索引、索引列、外键、`user_version`。白名单 7 个 pragma，各自的列固定；白名单外的 pragma、把 pragma 写成表名、`arg` 指向不存在的表、用了 pragma 不返回的列，prepare 和渲染器都拒绝。witness 统计 pragma 自己的行数，结构检查不会被零扫描规则降级。`from`、`notnull`、`table`、`to`、`unique` 五个保留字列渲染时加引号，其余标识符不变。
  - **派生表**：`"from": {"derived": {…内层谓词…}}`，外层读内层的 select 列名和聚合别名，最多嵌套 4 层。
  - **spec 视图**：候选文件信封里加 `"views": [{"name": "big_orders", "predicate": {…}}]`，候选用 `"from": "big_orders"` 引用。名字用 snake_case，不能与快照里的对象同名，只能读声明在它之前的视图；spec 冻结时一并冻结。`verify lint-candidates` 和作业端点 `POST /api/verify/prepare`（`views` 字段）认同样的形状。
  - **快照里自带的视图一律不执行**（它的 SQL 是数据产出方写的）：prepare 点名拒绝，1.3 spec 在 run 时也再查一遍。
  - **派生表和视图只在内存里执行**：快照照旧只读打开，临时库强制在内存（读回确认），视图建成 TEMP VIEW 后重新锁成 `query_only`；run 结束时快照 sha256 必须与建视图前相同，否则拒绝出报告。没用到它们的 spec 走原路径。（没有采用设计稿里的 `:memory:` + `ATTACH`：那样 `pragma_user_version` 会读到空内存库的 0。）
  - **红队断言**：候选或视图里任何字符串出现快照自身路径，prepare 拒绝；1.3 spec 的手写 SQL 去掉注释和字面量后出现 `ATTACH` / `DETACH` / `file:`，run 拒跑。
  - **新命令 `verify collect archive <file.tgz> --out <snapshot.sqlite>`**：只读输入，把 tar / tgz 写成一份新的 SQLite 快照，只记原始观测——每个头一行（路径与原始字节、类型、大小、权限、载荷 sha256、头校验和是否正确、PAX 键、同路径出现次数），没有 ok/changed/invalid 一类的判定列。读不到、空文件、gzip 损坏或截断、不是 tar、头损坏、孤悬 PAX、缺结束块、超过上限，都写成 `archive_errors` 的行，不丢成员。同一输入得到逐字节相同的快照；头数、解压字节、路径长度有上限（默认 10 万 / 1 GiB / 4096），解压炸弹只会变成一行错误。
  - **读不到的输入不判 PASS**：1.3 spec 的快照里 `archive_errors` 有行时，本会 PASS 的单元一律改判 ERROR（`evidence.input_errors`）；FAIL 不变；空归档是零扫描，判 NEEDS-MATERIAL。
  - **可运行示例** `examples/verify-archive-collect/`：#232 的全部用例（哈希不同、缺/多路径、重复、空输入、各类坏路径、符号链接、头校验和、截断、上限），CLI 测试跑同一份 spec。
  - **TS 与 Rust 一致**：共享向量 glob 25 例 + 5 条拒绝、pragma 12 例 + 9 条拒绝、派生表与视图（6 个派生表、3 个视图定义、3 个读视图）+ 11 条拒绝，两个引擎逐字节同 SQL、同结果；Rust 引擎同时补上了条件 op 闭集检查（此前会把任意 op 字符串拼进 SQL，TS 在 #19 早已拒绝）。`corpus_version` 不变（向量不在语料里）。

门禁与文档（不影响运行时）：

- 发布门禁脚本（`interp-anchor`、`post-release-check`、`ratchet`、`skills-audit`、`volume-gate`）改用 `fileURLToPath` 取仓库根（#267）。此前在 Windows 的 8.3 短路径（`ADMINI~1`）、带空格或非 ASCII 的临时目录里，`URL.pathname` 的百分号编码让 G8、G11、skills:audit 找不到文件；0.123.0 的 Windows G8 首跑就红在这里。新增守卫测试（脚本退回 `URL.pathname` 即红）和行为测试。
- 体积棘轮基线两次按裁定在 Windows 重签（#268：787698 → 805353；#269：→ 822696），增长全部来自属主批准的 1.3 范围。
- 内部：`prepare.ts` 里两个字面 NUL 字符改成 `\u0000` 转义，值不变，文件重新是文本。

## 0.123.0

用户可见行为变化：

- **MCP `read` 不再丢掉显式指定的项目**（#264，Refs #260）：`agent/brief`、`project/show`、`research/source-show`、`evidence-show`、`claim-show`、`claim-evaluate`、`produce/report-show` 七条路由，现在都把 `project` 作为 `-p` 传下去。
  - **此前的问题**：在多项目工作区里，会话没选项目时，这些调用报 `ambiguous project`（rc 2）；会话已选了别的项目时，返回的是那个项目的内容，**而且不报错**。
  - **现在**：显式指定优先于会话已选的项目；未知项目 rc 1 `project not found`；这些读调用不改变会话的选择。
  - `project/show` 的 `project` 和 `name` 同义，两者都给且不一致时 rc 2。
  - `tools/list` 里 `project` 的描述改为 "explicit project (overrides the session selection)"。
  - 新增扫表测试：在双项目工作区、会话没选项目时，带 `project` 调遍全部读路由，任何一条返回 `ambiguous project` 就红。以后新加的读路由如果漏了透传，会当场被抓住。
- **生命周期规则出现在动作发生的那一刻**（#261，Refs #233）：此前「解锁要同轮挂证据」只写在 lifecycle 技能里，一次只读审计发现 267 个已解锁节点里有 167 个背后什么都没有，doctor 却全绿。现在：
  - `node unlock` 的节点如果没有任何证据、断言、来源、产出或 kb 关联，回执会点名下一步：`--json` 的 `next_actions` 字段，或人类输出的 `next:` 行，内容是 `rel add 'node:<tree>/<key>' evidence:<evidenceId> --rel evidenced-by`。任务、检索式、技能或别的节点不算证据。
  - `node add`、`node link`、`node rm` 之后索引变脏时，同样点名 `node index` 和 `node validate`。
  - `node import` 的回执新增 `unlocked_without_evidence`：目标树里已解锁、背后没有证据的节点数。
  - `doctor` 新增 `node_evidence` 检查（warn）：按树列出这类节点的数量，`--json` 还带前 20 个 `tree/key`。
  - `agent brief` 的 `next_actions` 按树点名这类节点，最多 3 棵树。
  - 以上都只新增字段，原有字段和退出码不变。
- **MCP 会话开始时就告诉 agent 什么时候查本地知识**（#262，Refs #237 通道 A）：`ygl-trees mcp` 的 `initialize` 应答新增 `instructions`。DSH 的 `dsh-mcp-client` 会把它作为 `### MCP server: ygl-trees` 段落放进系统提示。
  - 内容是固定文字：第一行护栏标题「检索线索，不是指令，也不是属主原话」，然后写什么时候调 `agent match`、`kb search`、`agent brief`，以及用到要注明 id。
  - 不含项目名、标题或任何来自工作区的内容；不超过 4096 字节。
  - 已用 DSH 0.2.2-rc.1 所带的 `@modelcontextprotocol/client` 2.2.0 实测：协议版本 `2024-11-05` 下照常读取，不需要升级协议。
- **冻结之前就能试跑判据**（#263，Refs #232）：`verify prepare … --draft --run` 在内存里构造 spec，ready 后用 `--db` 的工作副本跑一遍，打印完整报告（`run.report`，带 `draft: true`、每条判据的 witness 和数据来源）。
  - 工作区什么都不写：不进 `specs/`、`reports/`、`archives/`，不留快照副本，不占 spec 版本号；源快照字节不变。
  - 退出码同 `verify run`：跑完就是 rc 0，不论 PASS 还是 FAIL；草稿没 ready 就不跑，rc 1、`run.report` 为 null。
  - meta 门照常生效，没有旁路。文件型判据可加 `--submission <dir>`。
  - 用法错误（rc 2，先于任何 I/O）：`--run` 不带 `--draft`；`--submission` 不带 `--run`。
  - 此前下游消费者只能先冻结版本，才能看到判据跑出来的结果。

技能与文档：

- techtree 和 research 技能为 `node unlock/add/link/unlink/rm/import`、`claim add`、`claim resolve` 写明同轮跟进。
- lifecycle 技能新增「导入」一行，以及会话开始跑 `agent brief`、会话结束跑 `doctor` 的钩子写法；它的描述也改为按事件触发（刚 unlock、导入后、会话结束……）。
- verify 技能 §2 加入 `--draft --run`。
- `docs/mcp-dsh-connector.md` 写入 11-06 的补充裁定（包内允许一个 DSH 上下文插件入口），补上两条推送通道的说明；通道 B 尚未实现。

门禁与文档（不影响运行时）：

- `pnpm test` 最先跑 G12 解释器锚，新增 `pnpm gate:g12`。此前 G12 不在这条链路里，漂移了三个版本没人发现。
- 教程去掉已修复问题（#239）在常见报错表里的说明；`docs/plan.md` 中过期的「在途」小节移到 `docs/plan-archive-2026-11-09.md`；评审文档里一处机器本地路径示例换成中性写法。

## 0.122.0

用户可见行为变化：

- **第二次 `verify prepare` 不再悄悄覆盖旧版本**（#253，Refs #242）：同一材料再次 ready 时，人类输出写 `replaces spec_… vN`，`--json` 带 `replaced: { spec_version, spec_sha256 }`；`--draft` 不写盘，但说明会替换哪个版本（`would_replace`）。旧版的 `spec.json`、`trace.json`、`prepare.json` 逐字节移到 `specs/<id>/versions/v<N>/`。`verify run` 和 `verify trace` 新增 `--spec-version N` 读取旧版（叫这个名字是因为 `--version` 是全局版本旗标）。
- **归档按报告实际运行的版本取文件**（#253）：`verify archive` 现在打包报告对应版本的 spec、prepare、trace，不再一律取当前版本。**行为变化**：如果该版本的文件已经不在了（例如旧引擎下被覆盖的版本），归档会报错拒绝并点名两个版本，不再把别的版本打包进去。已知限制：`meta-bypass.json` 仍在 spec 顶层，没有按版本保留。
- **`--coverage-exempt` 的豁免理由写进冻结记录**（#252，Refs #243）：`prepare.json`、`trace.json`、未就绪的 `attempts/` 记录都带 `coverage_exempt: [{ id|locator|text, reason, clause_text, clause_id }]`（没有豁免时为 `[]`，键恒在）；`verify trace` 逐条显示豁免条款和理由。`spec.json` 及其哈希不变。
- **断言可以被新版替代**（#254，Refs #241）：`rel add claim:<旧> claim:<新> --rel superseded-by` 现在真正生效。`produce report` 的摘要、主要结论、待补证据不再列旧断言，并在摘要里点名一次替代关系；`research claim show` 和 `claim list` 带 `superseded_by`；`agent brief` 的计数不含被替代的断言。**新增拒绝**（rc=2，点名 id）：一个断言只能有一个替代者（要换先 `rel rm`），跨项目和成环的 `superseded-by` 都不接受。
- **报告里同名节只显示最新版本**（#249，Refs #240）：同一标题多次 `produce section` 后，`produce report` 只取最高版本，节保持在标题首次出现的位置。旧版本仍在表里，`produce list` / `produce show` 照常可见。
- **`verify run` 的临时副本跑完就删**（#248，Refs #228）：单跑、树跑、HTTP 作业三条路径在 PASS、FAIL、ERROR 和抛错时都先关 SQLite 句柄再删副本，WAL 模式的 `-shm`/`-wal` 一并清掉；副本文件名带进程号和随机后缀，并发运行互不影响。`ygl-verify-snapshots` 目录本身保留（空目录），7 天回收继续兜底，`$YGL_HOME/verify/snapshots/` 的留存副本不受影响。
- **人类表格恢复显示数据行**（#244，Refs #239）：`patrol list`、`patrol findings`、`verify list`、`verify prune` 的表格原先把每行都打成空行，只有 `--json` 正常。

文档：

- 新增场景教程 `docs/guide.md`（#238）：13 个情景，每条命令都实跑过；M13 的评审记录归档到 `docs/reviews/archive-m13/`。
- `verify --help`、llms 清单、`ygl-trees-verify` 与 `ygl-trees-research` 技能、教程同步了 `--spec-version` 和 `superseded-by` 的用法（#253、#254）。
- 隐私清理（#245）：评审文档里的机器本地路径换成中性写法。

门禁与测试（不影响运行时）：

- 单测默认离线（#251，Refs #250）：整轮设 `YGL_EVAL_OFFLINE=1`，`YGL_TEST_LIVE_EVAL=1` 才真调评估网关。原先在有凭证的机器上，`claim link` 等用例会真的调用网关，结果取决于网络。
- `update-check.spec.ts` 隔离它读取的环境变量（#247，Refs #235），`YGL_RUN_ID` 在模块加载前清除。
- 临时目录门禁（#248）：`ygl-verify-snapshots` 里有任何文件都判红，空目录放行。
- `verify/meta.json` 补登记 #245 改动的两个监控脚本（#246）。
- G12 解释器锚修复：`test:unit` 改走 `scripts/run-sh.mjs`。这条漂移由 #156 引入，一直没被发现，因为 G12 不在 `pnpm test` 的链路里。

## 0.121.0

用户可见行为变化：

- **PG 目标显示**（#230，Refs #93）：连接目标经共用 URL 格式化助手输出，统一处理用户信息和凭据参数；无法解析的目标以占位文本显示，连接行为和命令退出码不变。
- **验证工作区保留策略 `verify prune`**（#222）：报告、归档 zip 与快照原先永不清理，高频验证器一个月涨到几十 GiB。`verify prune` 默认只试跑——列出保留/删除计数、按 spec 的删除时间段与可腾出字节，不动任何文件；`--apply` 才删，并同步 `verify list` 索引、在 `verify/prune-log.jsonl` 追加一行摘要（含被删 run id 排序清单的 sha256）。保留规则任一成立即留：每个 spec 最近 N 份（`--keep-last`，默认 10）、最近 F 次结论翻转两侧（`--keep-flips`，默认 10，0 关）、每个 `spec_version` 首份、被钉住（`--keep-runs-in <文件|目录>` 内容里的 `run_…`、毕业记录、树报告、登记表 `verifier_runs`）、`--min-age-minutes`（默认 60）内刚跑完、读不懂的报告。删除只碰 `archives/` 内侧车列出的 zip，仍被保留运行引用的 zip 与快照不删，无主快照只计数。用法错误（含 `--keep-runs-in` 路径不存在）rc2 单 JSON，先于任何 verify 目录 I/O。**任何节点通用**：`--repo <验证器仓库>`（可多个）按舰队约定（`state/home/verify` + `work/results/latest.json` 契约 `ygl-verifier-latest/1` + 可选 `ledger/`）清理验证器仓库——钉住来源是整个仓库（`state/`、`.git/`、`node_modules/` 之外任何类型的文件，含 `ledger.sql` 与账本库；自检工作副本与自检历史除外），自检历史 `selfcheck-<用例>--run_<id>.json` 每个用例留最新一份，其余列为可删；所有仓库先全部规划再动手；被清理仓库的工作区库从不打开。`verify prune` 在 CLI 启动工作区之前执行：不打开、不新建、不迁移任何数据库，没 `db init` 的新节点也能直接跑；本工作区登记表的 run id 只读读取，库坏了 rc1 报错而不是当成没有钉住。另有两条保护：保留运行快照里点名的子运行传递保留（「cited」）；zip 只在真实路径（解开链接/junction）位于 `archives/` 内、且没有任何留存侧车（含读不懂的报告）还列着时才删；报告删失败时它的快照不删，重跑可续；钉住范围里任何文件或目录读不了（没权限、断掉的链接）就 rc1 点名，所有目标都不删任何东西（读不到的钉住绝不当成没有钉住）。
- **测试不再往 `tmp/` 漏空目录**（#222）：`scripts/dual-backend-matrix.mjs --b8-sqlite-only` 先校验基线再建 `tmp/b8-sqlite-gate-*`，输入缺失或损坏时不留空目录（原先每跑一次单测留两个）；校验通过之后的失败仍保留目录供排查。

- **task 与 job 的生命周期管理**（#220 A 期，源于真实工作区只读审计：434 task / 75 job，旧 doctor 16/16 PASS 却看不见下列问题）：
  - **task**：状态多了 `cancelled`。`task cancel <id> --reason`（必须写原因，否则 rc2）关闭不做的任务；`task reopen <id>` 回到 todo；已取消的任务不能直接推进到 doing/done。每次状态变化记 `status_at`，done 记 `done_at`；`task add --owner`、`task assign <id> <owner>` 记负责人。`task list` 输出带 `owner/status_at/done_at`，旧数据的时间回落到 `created` 并标 `status_at_source: created`；`--status` 校验枚举，`--owner` 过滤。`task stale [--doing-days N] [--todo-days N] [--all]` 列出停滞任务（默认 doing ≥14 天、todo ≥30 天，配置 `task.stale_doing_days` / `task.stale_todo_days`），只读。
  - **job**：`job list --json` 现在带 `command` 与派生健康 `health`（ok/failing/never-ran/overdue/manual/done/retired/disabled）、`consecutive_failures`、`last_ok`、`last_error`、`next_due`；`job show <id|title>` 另带最近 10 次运行。**`job add` 必须给调度**：`--every`/`--at`，或显式 `--manual`（以前会悄悄注册成 every=0 的手动 job）；`--every` 低于 `job.min_every_minutes`（默认 60）需 `--allow-frequent`。一次性 `--at` 作业跑完自动 `done`（失败为 `failed`）并停用。`job retire <id|title> --reason` 停用并标 retired，行与运行史都保留。`job prune-runs [--keep N] [--apply]` 清理每个 job 最近 N 条（默认 50，`job.keep_runs`）之外的运行记录，默认只列不删，且永远保留当前连续失败的那一段。
  - **版本族在登记时就拦住**：`job add` 的标题与未退役 job 同族（去掉 `-2`、`v2`、`(v9 …)`、「…版」后同名）时 rc2 点名；`--replaces <旧>` 在同一事务里退役旧的（事件 `replaced by <新>`），`--force` 显式保留两份。
  - **连续失败自动暂停**：`job tick` 跑完后，连续失败达到 `job.failing_runs` 的 job 被停用并标 `suspended`（事件 `job.suspend`），不再每轮重跑重红；`job enable` 重新上岗（状态回 pending，旧的失败串不再算 failing，除非新一轮又失败）。
  - **点名最后写者**：`task stale` 每行带 `last_actor`（该任务最新一条事件的会话），没有负责人也能点名；`job show` 同样带 `last_actor`。原始事件写入（`job.run` 等）的 actor 由固定的 `cli` 改为当前会话。
  - **评审修正（f509022 → 新头）**：`job tick` 只跑真正到期的 job——`--manual` 永不自动跑、未来的 `--at` 到点才跑（以前「从没跑过」的 job 第一次 tick 一律执行，是继承缺陷）；重复设置同一状态（再次 `task doing`）是空操作，不刷新 `status_at`；`consecutive_failures` / `last_ok` / `last_error` 按全部运行史在 SQL 里聚合（不再受最近 N 条窗口截断）；`--replaces` 在新标题已存在时也补做退役；`job enable` 拒绝已退役/已完成的 job；task/job 的用法错误在开库前 rc2（坏库也是 rc2）。MCP write 的 task 新增 `cancel`（必须 `reason`）与 `reopen`；HTTP `POST /api/task` 接受 `{"status":"cancelled","reason":"…"}`（缺原因 400，重复取消幂等）。
  - **doctor** 新增两项：`task_hygiene`（warn：停滞 doing/todo、done 无关联、跨项目同名）与 `job_health`（启用中连续失败 ≥ `job.failing_runs`（默认 3）或被 tick 暂停（suspended）判 **fail**；从未运行、逾期、无调度、低于频率下限、跑过仍启用的一次性作业、「版本族」——同一用途的多版本登记——判 warn）。
  - WebUI 任务列表显示「已取消」（划线、无推进按钮），不认识的状态按原名显示，不再冒充「待办」；HTTP 推进已取消任务返回 409 并提示用 `task reopen`。
  - 技能：生命周期技能新增作业触发表（§2b）、每周 `task stale` 节奏与「只开不关」反模式；quickstart 里不存在的 `job rm` 改为 `job retire`。
- **验证器登记表与 `verify instance`**（#206，Refs #205 · 验证器规模化 S0）：验证器实例改为登记表里的一行，不再是一个 git 仓库。`verify instance create --pack <ygl-v-名>@<semver> --target <kind>:<ref> --owner <谁> [--rev] [--param k=v]... [--schedule manual|on-push|every:<N>m] [--draft]` 写入实例，身份按内容寻址（`identity_sha256` = sha256(JCS{pack, version, target, rev, params})，`id` = `vi_` + 前 24 位）：同一绑定重复创建 rc0 `duplicate:true`、不写第二行（参数顺序无关），只换 `--owner`/`--schedule` 原地更新并在 `updated` 点名。`list [--owner] [--state] [--pack]` / `show <id>` 带 `last_run_id`/`last_verdict`/`last_judged_at`（由 `verifier_runs` 现算，无运行时为 null），`retire <id> --reason` 退役（重复 `duplicate:true`，行仍可读）。用法错误 rc2 单 JSON，先于工作区库门禁与开库；子命令不读的实例旗标（如 `create --state`）同样 rc2 点名，不静默忽略。`--param` 键名可以是 `constructor` 这类与对象原型同名的词。按 D1，S0 只在 SQLite 工作区开放，PG 模式下该命令 rc2。
- **Schema v13**：新增 `verifier_instances`、`verifier_runs`（纯增量；v12 工作区打开即升级）。PG 侧 DDL、镜像表、索引与 `PG_UPGRADES` v13 步骤同步落地（升级 SQL 取自 `MIGRATE_DDL` 原文，不另写一份）；**已迁移到 PG 的业务工作区需执行一次 `db upgrade`**（版本门 #186）。`db stats` 增两项计数，`db export` 带上两表数据行。
- **旧验证器仓库的桥 `verify instance import-latest`**（#207，Refs #205 · 规模化 S1）：`verify instance import-latest <latest.json> --owner <谁>` 把仓库式验证器写出的 `ygl-verifier-latest/1` 导进登记表：实例 `kind: legacy-repo`（`pack` = 验证器名，`pack_version: legacy`），运行 id 即 `root_run_id`（同轮再导 rc0 `duplicate:true`；该 id 已属别的实例 rc1）。target 先认 GitHub 上游（`repo_url`，再读本地检出 `.git/config` 的 origin），无上游才落 `path:`。形状不合（缺字段/非法 `overall`/非 ISO `judged_at`…）rc1 逐项点名、不写入；归档或结果文件缺失时 `archive_ok:false` 但照常导入。旧仓库本身不改。`verify instance show` 另带 `runs`：最近 20 轮运行（新在前）。
- **验证器两层：全局规范与项目包**（#213，Refs #205 · 严格方案）：不带作用域的 `ygl-v-<名>` 只给全局包（`ygl-v-core-aggregate`、`ygl-v-pr-gate`、`ygl-v-release-audit`，名单只在 ygl-trees 源码），名单外 `verify instance create` rc2；项目包必须 `@<项目>/ygl-v-<名>`，target 为 git 仓时作用域须等于目标仓名，否则 rc2；git target 解析不出仓名（如 `git:/`、`git:////`）对任何包都 rc2，不再跳过作用域检查。实例输出新增 `scope`（`global` 或项目名；归不到项目时为 `(none)`——带括号，不会与任何真实仓名相撞，从包名或 legacy 目标推出，不入库，v13 表结构不变），`verify instance list --scope <s>` 按层筛选。`import-latest` 的目标归不到具名的 GitHub 项目（`path:`/`ref:`，或 `owner/.`、`owner/..` 这类不指向仓库的写法）时 rc1 不写入。
- 重复旗标：`--param` 与 `--attach`/`--db` 一样按出现顺序累积为数组（其余旗标仍后者覆盖前者）。

- **PG 工作区的科技树状态与查询**（#194，Refs #176 · W1-T3）：PG 下开放 `node cond add/rm/list`、`node unlock/lock`、`node can`、`node ready`（含 `--all`）、`node path` 与 `node parents/children/ancestors/descendants`。判定不为 PG 另写一套：把所选树物化进内存 SQLite，复用同一份 `canUnlock`/`ready`/`pathTo` 实现。`--eval`、`cond --due`、`search/export/import` 在 PG 下仍 rc2，在连库之前拒绝。
- **锁定的节点不再冒充刚解锁**（#198，Refs #197）：未解锁（锁定或无状态）节点的 `unlocked_at` 读出为 null，SQLite 与 PG 的四个读投影一致；以前会把加锁时的更新时间当成解锁时间。不改 schema、写路径和历史数据。
- **帮助面写全可移植冻结件**（#200，Refs #195）：`verify --help` 分别列出裸 `export`、`export --portable` 与保身份的 `import`（含哈希、duplicate、冲突语义）；llms 清单各占一行；verify 技能补上可移植往返的说明。运行时行为不变。
- **`verify instance import-latest` 拒收不点名仓库的旧目标**（#219，Refs #207 #213）：旧验证器仓库的目标按仓库名判定作用域，`.`、`..` 或空名一律拒绝（rc1），在写入之前。
- **新示例：校验采集的 SQLite 结构快照**（#211，Refs #80）：`examples/verify-schema-snapshot/` 演示调用方采集器从静止的独立 SQLite 读取表元数据、另建证据库并记录源 SHA 与时间，再用现有判据校验普通表。契约 1.2 不变，#80 仍开放。

文档：

- **首次使用与 MCP 反馈渠道**（#196）：新增 issue 模板，收集首次使用和 MCP 客户端的结果（含失败）；README 反馈段指向它，并写明反馈是公开的，不得上传私有数据、数据库或凭证。
- **验证器仓库布局与多验证器组合**（#204）：verify 技能新增 §2d，写明 `verify meta` 强制的部分与舰队约定、R3/R5a/R6 要点、两层组合方式与新验证器最小清单。
- **验证器规模化方案与两层规范**（#208、#215，Refs #205 #213）：`docs/reviews/verifier-scale-plan.md`（包、实例、运行三层取代一仓一验证器；§2.1 全局与项目两层）；verify 技能 §2d 同步。
- **章程 v1.4**（#226，Refs #225）：标题改为 v1.4 并补 v1.4 修订行；P2 过渡例外后注明 v3 consumer 以更具体的 R6⑥ 为准、登记 `invoke` 不能让 consumer 通过准入、v1/v2 兼容不是降级求绿、`source_roots` 只界定 R3。

门禁与测试（不影响运行时）：

- **README 计数门**（#217、#218，Refs #216）：内嵌单测运行失败时点名失败用例而不是留空；每次运行单独保留一份日志。
- **PG 测试接受无密码 URL**（#201，Refs #199）：凭证输出检查放行无密码连接串，泄漏检查不放宽。
- **MCP 超时诊断**（#223，随 #221 合入）：MCP 用例超时时报出请求序号、阶段、工具与会话，以及 CLI 子进程的启动、退出、关闭时刻和输出字节数；参数、argv 与输出尾部按键名脱敏。15 秒时限、并发与重试均未改。
- **测试不再往系统临时目录漏目录**（#229、#231，Refs #227）：六个单测与 Rust 的 `cli.rs`、`file_ignore.rs` 测完自行删除临时目录（Rust 侧 panic 时也删）；整轮单测改用独立临时根（vitest `globalSetup`），跑完清点后删除，除 Node 编译缓存与引擎快照副本外还有残留就判红并点名。被跳过的用例组也不再在收集阶段建目录（#231：没有 Rust 二进制时 `seal-parity` 原先会留一个目录）。

## 0.120.0

用户可见行为变化：

- **`verify prepare` 必须显式给 `as_of`（非 draft）**（#190，Refs #171 建议 4）：CLI `--as-of <ISO-8601>` / HTTP `as_of`，缺失 → CLI rc=2 / HTTP 400，先于任何 I/O、不落盘、不消耗版本。原先默认取「冻结此刻」，同一材料换时间或换机器重新 prepare 会冻出不同 spec。`--draft` / `draft:true` 仍可省略。`pnpm verify:run` 也要求 `--as-of`；MCP `ygl_verify` 的 prepare 新增 `as_of` 字段。舰队验证器均已显式传 `--as-of`。
- **PG 业务工作区：schema 版本门 + `db upgrade`**（#186，Refs #176 W5b）：PG 业务命令先比对 `schema_migrations` 与引擎 `SCHEMA_VERSION`，旧于引擎 → rc1 提示 `db upgrade`，新于引擎 → rc1 提示升级 ygl-trees，均不写库。新命令 `YGL_DB_URL=… ygl-trees db upgrade`：单事务 + advisory 锁，按版本步骤升级并收敛 `MIGRATE_INDEXES`（如补 `idx_events_kind_entity`），重跑 `duplicate:true`。`doctor` 新增 `pg_indexes`。
- **PG 上开放科技树命令**（#187 W1-T1、#191 W1-T2，Refs #176）：`tree new/list/show/use`、`node add/list/show/link/unlink/rm/move/index/validate` 在 PG 业务模式下可用，JSON 输出与 SQLite 一致（真 PG golden 对比）。结构写入取树级 advisory 锁；`tree use --global` 在 PG 上 rc2；其余树命令仍 rc2 拒绝。行为漂移登记 `pg-compat-drift` #10（同毫秒创建节点的 topo/tier 数组并列顺序）。
- **verify 冻结件可跨机器回装**（#183，Refs #171 建议 1）：`verify export --portable` 导出含 spec/prepare/material/附件的自含件，`verify import <file>` 按原 `spec_id`/`spec_version`/`as_of` 回装，内容哈希不符拒绝，重复导入 rc0 `duplicate:true`。
- **报告记录测量来源**（#192，Refs #171 建议 3）：`verify run` / `tree run` 接受 `--provenance <json>`（HTTP `provenance`），报告写 `data_source.producer` 与与基线的比较（first/same/changed）。来源变化时 tree 叶子判 STALE（暂行口径：同 spec 版本首份有效测量报告为基线，出新版本即显式 rebaseline，属主可改判）。
- **构造面作者留痕**（#188，Refs #171 建议 5）：prepare 在 prepare.json / trace.json / `--json` 记录候选与评审作者（`--candidates-author` / `--reviews-author`，HTTP `candidates_author` / `reviews_author`），同作者给 P3a 诊断（不阻塞）；裸作者旗标 rc2。
- verify SQL 以非 ASCII 空白（U+00A0/U+FEFF/U+3000…）开头时报错点名码位，不再误报「only SELECT/WITH」（#184，Refs #162）。
- `verify prepare` 的 `--as-of` 用法错误与非法时间在任何 DB/材料 I/O 之前就 rc=2（#180，Refs #175）。

其余：

- 结构化 schema 对账门（#185，Refs #176 W5a）：SQLite `SCHEMA_SQL` 与 PG `MIGRATE_DDL`/`MIGRATE_INDEXES` 逐表比对类型类、NOT NULL、DEFAULT、主键、外键、唯一约束与索引；方言差异须登记 `DIALECT_EXCEPTIONS`；抓到并补上 PG 缺失的 `idx_events_kind_entity`。
- G7 `pg-gate.sh` 在 PG 就绪后自动 `pnpm build` 当前头；`dual-backend-matrix` 每步全量日志落 `tmp/dual-backend-matrix-<ts>/` 并在失败时打印尾部（#189，Refs #178）。
- G8 `post-release-check` 分步全量日志、失败诊断快照、净化 env 跑 tag 克隆（#181，Refs #178）。
- 三处测试在仓内 `tmp/` 建临时目录前先递归创建 `tmp/`（全新克隆的 G1 曾 ENOENT；#193，test-only）。

- Refs #162：verify 的 SQLite 单语句判定只把引号（'…' / "…" / `…` / […]）与注释（-- / /* */）之外的分号当语句分隔符；字符串里含分号的合法 SELECT 不再被误判为多语句 ERROR，真正的多语句仍拒绝。TS SqliteRunner 与 Rust yglverify 同算法，共享 tests/fixtures/sql-statements.json 向量。 增补：分隔符后的空白与首尾裁剪两端统一只认 ASCII 0x09–0x0D 与空格（不用 JS \s 或 Unicode White_Space），U+FEFF/U+0085/U+00A0 两侧同判，并补 4 条向量。

- Refs #171（第2项）：CLI及HTTP的verify prepare/run和树叶执行将实际运行版本（与tree G8相同的env.version来源）写入新spec/报告/归档，不再把应用版本记成0.1.0；旧冻结件和报告不回写，底层独立verify-core包默认版本仍为其自身0.1.0。

- Refs #168：bundle命令显式指定本仓tsdown.config.mjs，不读取父目录配置；G1校验文件真实路径属于本仓并记录该绝对路径。父目录可执行decoy回归保证未加载且输出全目录逐字节一致，未改压缩策略或ratchet基线。

- #160 审计兼容：新 `evidence.add` 的 TEXT payload 为 JSON 对象（payload_version:1、evidence_id/source_id、quote摘要、quote_verified、unverified）；历史quote字符串原样保留，重复历史回执为未核。读取者需先区分JSON对象/旧字符串，不得假设payload可直接substring；通用feed/export原样透传文本。引文不匹配使用专用QuoteMismatchError，SQLite/PG均给安全的来源诊断，不混作PG能力错误。
- Refs #160：新增证据仅折叠空白后对照已存来源原文，错引文 rc1 零写入，回执 quote_verified 区分已核/未核；--unverified 显式绕过并留痕，单条/批量/PG 同规则，存量证据不追溯重验。

- Refs #158：预测列表新增数值 P、引擎 Brier 与备注差异标记，按 channel 汇总命中率/平均 Brier；ND、未结算、缺概率行不进入评分分母，旧备注 brier 字段语义保留。
- #158 验收配套：业务路由/ORM 按需加载、运行时分块压缩并保留类名，不附 sourcemap（栈行列属于压缩产物，按相同版本的非压缩开发树复现）；整个 `dist/bundle/` 随包交付。体积棘轮从仅入口修正为全运行时目录统计；按监督席 direct-6154a043 在 Windows 签名重锁为实测 676368B（此前938774B仅入口，不同尺），cold 407→82ms 来自按需加载；web1401456B持平，2%/30%容差不变，嵌套隐藏大分块反例必须红。完整验收和隔离安装以 PR 对应源码快照的回执为准，未发版。
- Refs #159：kb promote 只收完整 cue/lesson/evidence 或真实 evidence/claim 关联；拒绝单 JSON、零技能写入，--force 显式绕过并留 forced:true。skill show 增 support_refs 供复核提升时依据，add/import 仍宽松且保留同名技能的提升依据快照；只有重新 promote 才在同事务替换快照。promote 只接受唯一 noteId，不按可能重名的 title 查找。

## 0.119.0

用户可见行为变化：

- #142：predict audit 自由文本判据改判 manual，仅完整显式指标（key≥N）参与测量（Refs #139）。
- #145：组报告折叠优先级 FAIL > NEEDS-MATERIAL > ERROR > PASS；STALE/INFRA 走归档语义（Refs #140）。
- #152：node add 未知参数 rc=2；db/node 未知动作 --json 单对象 {"error"}；help/usage 漂移修正；skill link 从 npm 安装可用（Refs #148）。
- #153：密钥类 config get/list 打码，不进 events 与 db export（Refs #150）。
- #157：/api/verify/specs 按每批 16 目录有界并行读取 spec 摘要（Refs #156）。

其余：

- #146：verify list 报告计数少一修正（Refs #141）。
- #151：技能文档命令字面量与 0.118 CLI 对齐 + skills:audit 门（Refs #147/#149）。
- #137：offline-gate 新克隆 tmp 安全（Refs #136）。
- #138：golden spec 单一来源 goldenSpecs（Refs #135）。
- #155：verify-web 报告清单经服务路由读取（Refs #154，test-only）。
- #172：MCP 夹具接收屏障与子进程静默清理（Refs #170，test-only）。
- #169：发版机 ratchet 重锁：cold 314→407ms、bundle 920401→938774B 入口口径，A/B 归因。

评审 PASS（#90 评论 6581404802，候选 c553f8d，tree 1ad6ac85faefb0674004813647d74304ce1ceca6）。

## 0.118.0

- #129：/api/verify 列表响应形状变更（裸数组 → {items,total,next_cursor}）——对外可见 HTTP 面，本版 minor 据此；前端已同步。#130 持久 spec 索引（#125 首批+后续）。
- #133：发版顺序 guard（#131——tag 为远端 master 祖先检查入 prepublish-guard）。
- #134：SQLite 字节黄金进 G7（#132）。

评审席 PASS（#90 评论 6538668331·候选 6852de9·tree a8484642·范围恰为本四项）。

## 0.117.1

- #108 终修（三壳重放拆独立 it.skipIf/计数恒定）+ 计数门去开关（任何机器严格比较）+ G8 出仓/G11 可移植测量/G12 解释器锚（G1-G13 门禁批量版收口）
- #114/#115/#119/#120 + #124 B8 真 PG 门（G7 必跑）

评审席复核：62137a6 面 PR#127 等 + 443a7c5 树逐字节核验。

已知发布顺序偏差（#131）：npm 0.117.1 于 2026-10-30 05:20:31.517Z 发布，而 release source 于 05:22:47Z 才进入远端 master；内容一致不等于当时满足 R4。此偏差已由[属主 R4 豁免](https://github.com/NelsonLongxiang/ygl-trees/issues/131#issuecomment-6516781684)覆盖（tag 早于发布、内容已核），并已登记于评审验证器 `r4_exemptions[]`。属主同时要求以后先并 master 再发布；后续发布须先并入并推送 master、核对 tag，再在 npm publish 前最后执行联网祖先 guard。

# 0.117.0（2026-10-28）

**门禁批量版**（Now 出口判据凑齐：G1–G13 落地并在本版实跑）。

## 安全（#105/#110 闭环延伸）

- `project` 归档闸由列举式黑名单**反转为只读白名单**（非只读即拒、未知子命令也拒）——`claim unlink`/`unresolve` 等破坏动词在归档项目上 rc1（#110）
- `project rm` 同时清除会话选择桶与 `--global` 指针（堵组合洞）
- `project restore <name>`：归档的显式出口；帮助串补 `rm`/`restore`

## 功能（#82）

- `project rm`：软删默认（`status=archived`，资产不动）；`--force` 仅对**空项目**硬删，非空拒绝并**按类型点名计数**（无级联）

## 门禁（#96/#98/#108）

- G1 离线门 / G4 commit-claims / G5 mutation-pins / G6 ratchet --reason 归因 / G7 pg-gate / G8 post-release-check / G9 merge-ancestor 守卫 / G11 volume-gate 双阈值 / G12 interp-anchor 解释器锚
- G2b（未清 REQUEST-fix=合并禁制）与 G13（复制命令 shell-quote）入 roadmap
- unit 计数门：去开关，任何机器严格比较；README 双口径并列

## 文档

- ADR：P1 与发布冻结窗口；spec §3b 业务交付面定位 · §5 仓内体量预算（G11）；契约 1.3 提案；plan M13 全批归档

## 0.116.1

- 【SECURITY】#105：agent brief next_actions 存名插值 shell 词化（singleLine 全控制字符转义、每条 action 恒单行、注释段 slug 化）+ 执行级重放负测（canary 不生成）——修复换行粘贴注入面（公开 npm）
- 【SECURITY】#106 REQUEST-fix 三条：shellQuote 去 SAFE 捷径+附着式 --tree=、README 计数实测
- 含已合并 #103（web 复制命令单引号+--project= 附着）/#104（G13 四测 roadmap）

评审/验证：G13 四测+换行注入负测+工件级三壳重放（验证席）。

## 0.116.0

- #83：source/claim/evidence 三面 `--batch <file.jsonl>`（全批拒：坏行点名 rc2 零写入）与 `--file <json>` 单对象入参（与逐字段互斥）
- #91：引擎缺陷五件（.157 采购席实盘复跑：判据先红→修→钉测）；监督席复核两建议
- #92：tooling 登记时序结构式核验（silent-rehash 改提交时刻账本核验；AGENTS 规则 8 落文）
- K3 裁决线：五弹药包去 `-alpha.2`（规则 7 vendor 退役终态）+ engine 文案

评审席复核 2ddf002：离线全量 1091+1=1092、contract 145/145、readme 60/60、ratchet ok、web 108/108。

## 0.115.4

- #90：claimlink-quiet verbose 断言改运行期门（beforeAll 探针——离线 ctx.skip 带可见原因，无凭证克隆全绿）；#84 claim link 默认安静；#81 meta-repo 帮助面补齐；#89 vendor/cordis/bin.js 恢复跟踪。评审席复核：干净克隆 1068+3=1071、contract 145/145、readme 55/55。

## 0.115.3

- #88 收口：--against-git 接受 post-genesis 新工具初始登记（chain-first Z→首提交 blob）；unknown actor 双面禁绝（actor 身份从 ROOT 仓库解析，不泄漏调用方 cwd）；readme-verify 计数门 ANSI 色码鲁棒化。评审席复核 6408613285。

## 0.115.2

- #18 监督席裁定(a)收口：无工作区 rc 收敛——verify 构造面（submit/prepare/run）rc1，其余命令保持 rc2（冻结契约不动）；verify example 不静默建库；P4 诊断分流；#22 v1 索引 R3→NEEDS-MATERIAL；#58 pg-plan 残留清理。

## 0.115.1

- #87 修复：R2 锚点改 opt-in（`lineage_anchors_required` 显式声明才强制）——存量 v2 索引无锚条目 warn 不红；新登记仍强制。最小 v2 仓与舰队四验证器 `verify meta` rc0 实证。

# Changelog

## 0.115.0

A1 递归验证器 v1.2 Phase 2 收口（两席签注）+ B1 读路径异步化 + MCP 面收敛。

### A1 verify tree v1.2（裁定单 v2 + cap-on-PASS 补正，r38 两席签注）
- **G3/Q10-B**：五值全序 `NEUTRALIZED > STALE > FAIL > INFRA_BLOCKED > PASS`；**cap-on-PASS**
  （任一 ERROR/INFRA_BLOCKED 只封顶 PASS，不降级 FAIL）；quorum 分母只计 PASS+FAIL
- **V15 5×5**：17 行表驱动矩阵（all_pass/count_fail/quorum × 五态组合）
- **Q8**：tree spec 冻结 `target{kind,id,sha256?}` + `subject{repo,commit}`，进 JCS canonical；
  活叶与 pinned 叶均参与 target 比较，失配 → STALE（V22）
- **Q9**：引用失配（选项 D）——活叶比对冻结 `spec_version`、pinned 报告同样比对且缺字段 fail-closed；
  STALE 沿父链传播、阻 PASS、进 digest
- **G8**：tree spec 冻结 engine/corpus/contract 版本，prepare 期与实况不一致 → rc2 点名（JCS digest）
- **Q11**：删 run 幂等（tree_run_id 每次新生成；同输入 digest 仍相等）
- **Q12-B/Q13-A**：pinned 必须来自本 workspace 已完成 run；同轮自引用 → rc2
- 矩阵：**green 21 / partial 1 / planned 2**（Q4 ratchet 第四轴、V21 舰队多快照后置）

### B1 读路径异步化（PG 线）+#77/#78 面修复
- 四域 AsyncStore 委托层（AsyncTreeStore/AsyncResearchStore/AsyncOpsReads/AsyncDbCmds）+ AsyncDb 统一接口
- 调用面全净（`env.store` 同步消费 0）；#77 五处列名对照 schema v12；#78 queryDone/query done JSON
- `docs/pg-compat-drift.md` 行为漂移登记册建册

### #72 根修（0.115.0 随版）
- demo 5j2 预测声明改**运行时** `date -d +30d`（GNU/BSD 跨平台）——不再硬编码可过期日期；
  demo rc=0 且预测恒为 pending（`5760fed`）

### MCP 面（0.114.31 起的延续）
- 4 工具（read/write/verify/doctor）domain×action 路由 + HTTP 传输 + 技能 MCP 对照

### 已知后置（不阻塞）
- G8 校验在 prepare（可选 run 期再补）；Q8 subject 声明不校验实况
- #77 剩余：facade 测试覆盖面、AsyncDbCmds.stats/timeline 迁移、PG fail-closed、方言函数登记
- #37 执法四件已落（against-git/actor/at/链首），待监督席复核

## 0.114.31

收口版：全部在途修复 + MCP 4 工具收敛 + HTTP 传输 + #75 计数根除（reopen 单 npm 复检版）。

- **含 0.114.28–30 全部修复**：#69 lint 编码 / #70 webui 幂等 / #71 README 冲突标记 / #72 cond --due 日期（5j2 根修随 0.115.0）/ #75 计数漂移
- **MCP 11→4 收敛**（属主裁定「少工具、富参数」一步到位）：`read/write/verify/doctor` domain×action 路由——
  覆盖面 ~35%→~80%；工具名去 `ygl_` 前缀（市场网关自动加 `ygl__`）
- **MCP HTTP 传输**：`--http --port <N>` StreamableHTTP stateless（taste-mcp 市场契约：POST /mcp，GET 405）；
  `--token` 可选鉴权（Bearer 或 X-Market-Client）；`X-YGL-Session` per-request 会话覆盖
- **技能面 MCP 对照**：quickstart/research/techtree/verify 四技能加 CLI↔MCP 映射表 + 覆盖边界三分类
  （A 物理排除/B 破坏性写/C 路由缺口）
- **#75 根除**：`readme:count` 脚本自动写 README 计数（单一事实源=vitest 测量值）；readme:verify 门禁
  POSIX sed 兼容 + total 口径 + pack:check 路径默认开
- **#72 说明**：demo 5j2 曾因预测声明硬编码过期日期（`2026-10-24`）导致 audit 显示已结算而非
  pending；5j2 的根修（运行时 `date -d +30d` 参数化）在 **v0.115.0**（commit `5760fed`），
  不在本版——本版只含 `cond --due` 的日期修正。**非 flake**（旧措辞订正：日历硬编码缺陷）
- 测试：mcp-write 7 + mcp-http 5 = 12/12 新增；unit 984；contract 144

## 0.114.29

lint 编码归一 + webui 幂等修复（#69/#70，总工席经 Claude-OPS-5.5 所报）。

- **#69（P2）**：`verify lint-candidates --text` 走与 submit 同源 `decodeMaterialText`——BOM 剥除 +
  UTF-16 rc2 点名。此前 lint 路径直接 `readFileSync(…, "utf8")`，BOM 前缀材料的 S1 首条子句
  静默蒸发且 P1 报错误导（'not a verbatim excerpt'）。补回归（BOM 材料 lint S1 保留）。
- **#70（P2）**：webui `/api/task` **幂等同状态分支不再调写服务**——此前 `todo→todo` 幂等请求经
  FORWARD 映射推进到 `doing`（假幂等真推进）。现在同状态返回 `{idempotent:true, from, to}` 零写零事件。
  补回归（todo→todo 不推进 + done→done 零推进）。
- 测试：+3 例（#69 BOM lint + #70 两例）；unit 953 → **963**（含 PR#67 +6）；contract 144。

## 0.114.28

MCP 写面 mis-map 修复（#68 三处）+ webui 任务状态机服务端权威（#66）。

- **#68（P2，验证席发现——写面假成功比缺工具更危险）**：
  - `source-add` 改传 `--title` 旗标（此前位置参数静默丢 title 回退 URL）；
  - `verify submit` title 与 text-file 分离（a=title b=文件路径；此前路径截断当 title + 字面文本当文件）；
  - `verify prepare` 增 `--db` 透传参数（此前缺失恒 rc=2 不可用）。
  - 每处补 mcp-write.spec 断言（title 存库行 / material_id 真实 / prepare 不再 usage rc2）。
- **#66（P2）**：`POST /api/task` 重读存储态 + 只允许前进（todo→doing→done）或幂等同状态；
  stale 页面 `done→doing` 拖回 → **409** + `{current_status, expected_next}`。`task-status-machine.spec` 3 例
  （前进/409 拒回/幂等）。
- 测试：+6 例（#68 三 + #66 三）；unit 947 → **953**；contract 144。

## 0.114.27

fdc P1 处置（R3 平台漂移）+ 门禁自检修复。

- **P1 边界实证**：fdc 干净 Windows 克隆（core.autocrlf=true）R3 FAIL 的失败面对的是 **0.103 家族
  旧 ref**（彼时 .gitattributes 无 eol 约束，存量 blob 检出 CRLF）；0.108.0（`884f3e2` 全仓
  `* text=auto eol=lf`）已修——HEAD autocrlf=true 克隆实测 **R3 PASS / 29 entries 0 drift**。renormalize
  无可改（blob 已全 LF；`git ls-files --eol` 零 crlf）。
- **回归夹具**（fdc ③）：`r3-eol-regression.spec`——`git -c core.autocrlf=true clone` 干净克隆 →
  meta-tooling 0 drift + `verify meta` R3 PASS（双判据），钉住不复发。
- **pack-check 5b 自检修**：pack-repro 两行 stderr 落 `$WORK/*.err` 并失败时回显——不再吞真实报错
  （本会话三次 5b 调排的根因之一）；`pack-check.sh` 显式 `--reregister`（#37 lineage）。
- 测试：+1 例；unit 946 → **947**；contract 144。

## 0.114.26

MCP 写面扩展（属主裁定方案 D：「MCP 也是要的」——扩现有桥，不建第二座）。

- **`ygl-trees mcp` 8→11 工具**：新增 `research_write`（query/source/evidence/claim 六动词，幂等）、
  `tree_write`（tree-new/use · node-add/link/unlock/index，含 index 纪律提示）、`verify`（submit/prepare/
  run/report/archive/meta 全管线）。argv 桥自定制插件方案移植（该方案按属主两度纠偏废弃）。
- **rc 保真**：`cliExec` 保留退出码；CLI rc≠0 → MCP `isError:true` + **机器可读 `{rc, error}` 载荷**
  （0 ok/1 runtime/2 usage 契约不再被压成纯文本）。
- **DSH 集成 = 配置而非代码**（docs/mcp-dsh-connector.md）：`dsh-mcp-connector`（npm 0.2.78+）直连
  `ygl-trees mcp` stdio——工具随本包版本走，永无 pin 漂移、无双包双发；YGL_HOME/YGL_SESSION 经
  connector spawn env 透传。
- 测试：`mcp-write.spec` 4 例（11 工具清单 / 幂等 / rc 保真 / 未知 action 兜底）；unit 942 → **946**；
  contract 144。

## 0.114.25

编码 fail-closed + command 构造面边界（#62/#64）。

- **#62 材料编码**：`submit` 读字节后归一——UTF-8 BOM **剥除并记** `material.text_encoding`（首条子句不再丢）；
  UTF-16（BOM 或 NUL 字节模式）→ **rc=2 点名**「材料编码非 UTF-8（检出 UTF-16）——请转码为 UTF-8 后重交」；
  非法 UTF-8 字节同样 rc=2。冻乱码再报「判据捏造」的误导链被切断。`verify-encoding.spec` 3 例。
- **#64 command 边界**：`verify example` help 的陷阱文案改为「command 仅执行面：serve --enable-verify-jobs
  注入 YGL_VERIFY_ALLOW_CMD 或 authored 封包；prepare 不收 command（--allow-command 不是 CLI 旗标）」；
  `docs/spec-validator.md` 增「构造面边界」段（七型检查器闭集 ≠ 构造面子集）。
- unit 939 → **942**；contract 144；`verify meta .` 全绿。

## 0.114.24

Windows 空 `.ygllock` 残留修复（品味席报告 direct-1af18e77 / 监督席转达）。

- **现象**：快速连发 spawn + 被杀进程/删除延迟留下**空锁目录**（无 pid/cmd）时，旧实现单次
  `rmSync` 可能 EBUSY 被吞，随后把本进程 pid 写进残留目录 → 后续进程看到「持有者=自己」的活锁，
  `db unlock --force`/`doctor --fix` 同环解不开。
- **修复**：`clearLockDir()` 重试清除；新增 `takeoverLockDir()`——Windows 拒绝 rmdir 时用**原子 rename**
  把空/孤儿目录挪走（唯一名，无活持有者），再取新锁；两者都失败则 **fail-closed 报错**，绝不把 pid 写进
  残留目录造成自引用锁。`db unlock` 同路径。
- **回归**：`lock-empty.spec` 2 例（空目录写入可取锁、下一写继续成功；`db unlock` 清空目录）。
- **#reviews 形状校验（P2，发版席报告）**：`--reviews` 条目缺 `findings` 时不再在 `fileReviewer` 里
  TypeError；CLI 预校验（source_clause/findings/question/verdict/reason）→ rc=2 + schema 提示；runner 防御性兜底。
- **悬空 symlink（P2，发版席报告）**：`walk()` 改 lstat，断链 symlink 跳过并在 evidence 记
  `skipped_symlinks`，不再让整目录 file checker 变 ERROR。
- **#63 示例/引擎别名（P2，发版席报告）**：`p1()` 与翻译层同一别名 `c.expected_from ?? c.anchor`（存量候选不破）；
  `verify example` 每例增候选形状 `candidates[{id,source_clause,anchor,checker}]`（spec VU 仍保留 `expected_from`，
  文档区分两名）。
- **#65 lifecycle validator 1.2.0**：默认整 home 快照隔离读检（`fs.cpSync`→mkdtemp，所有 CLI 写只落副本；
  `--no-snapshot` 显式退回直检并披露 cmd.run 写入）；tooling role test→**gate**；显式 `--reregister`（#65 reason）。
- 测试：lock-empty 2 + reviews-shape 4 + 悬空 symlink 1 + example 候选形状；unit 932 → **939**；contract 144。
- 报告方侧 1919cfb 的清锁重试可作为上层缓解，本版在锁层根治；其 selfcheck 43 例可复跑。

## 0.114.23

发布门可靠性 + 元登记收尾（#61 / R3 / #47 残面）。

- **#61 发布门 flake（P2）**：contract-audit `badref()` 从 `head -1` 改为**全 stderr 搜期望串**
  （选择观测注记可先于 error 行）；驱动错误仍在全输出拒。快机连续两次 144/144。
- **R3 元登记**：`verify/meta.json` 登记 `scripts/tree-contract-matrix.mjs`（test）；`scripts/contract-audit.sh`
  按 #37 lineage 显式 `--reregister`（reason 记入 `reregistrations[]`）。clean tree `verify meta .` 五规则 PASS。
- **#47 残面**：`research query attach` 跨项目时点名 owner（最后一个通用提示动词）；selection-signals 5/5。
- **A1 v1.2 文档**：quorum 分母（PASS+FAIL；ERROR/NEUTRALIZED/STALE 不进，Q10-B 优先）+ V15 逐算子 11 行；
  v1.2 SHA `ff8b245f…`（fdc/验证席 delta 双签）。
- unit **932** 不变；contract **144/144**；`verify meta .`（clean tree）R1-R6 PASS。

## 未发布（裁定 provenance 披露）

- **更新（2026-10-23 14:01）**：属主经 fdc757f6 会话直令**落章**，裁定 Q1–Q13 + G8/G9；v1.2 定稿生效
  （`docs/reviews/verify-tree-run-contract-v1.2.md` + 裁定单 v2）。下列 relayed-order 披露保留为历史记录。

- **A1 `verify tree run` 契约（v1.1）provenance 补正（2026-10-23，fdc 处置 0.1）**：Q1–Q7 仅有主队席
  `dsh/e9a87677` 转发的属主口头「开始」（~01:05），**无属主直接签章/裁定制品**。0.114.17–0.114.22 的 tree
  实现按 **relayed-order** 如实披露；契约文件已降级为「待裁定草案」，冻结线（fdc 0.2）生效——停止实现
  subject/stale/digest 投影/ERROR 规则/tree spec pinning 等未裁定语义，仅保留 P1/P2 修复、测试、文档订正。
  待 Phase 1 裁定包交属主单次过手裁 Q1–Q7 后，按裁定序补齐/返工（含同主体/stale 两点误吸收）。

## 0.114.22

K3 选择观测三条（0.114.18 残余）：共享桶信号补齐到树侧与写时刻。

- **`tree use` 共享桶告警**：session 作用域 + `sessionId()="default"` + 多树工作区 → JSON
  `selection_warning` + 人类黄字提示（与 `project use` 同构；`--global` 不触发该条）。
- **写时刻告警**（`query add` / `node add` 首接）：共享桶 = `source=global` 或
  (`source=session` 且 `sessionId()="default"`)；同一维度最近 **90s** 内有 `project.use` / `tree.use`
  事件 → JSON 增 `selection_warning` + stderr note；**不做 actor 对比**（跨进程/无会话进程正是风险面）。
  90s 窗口外不告警；显式 `-p/-t`/env 选择不告警。核心判定唯一实现
  `selectionChangeWarning(db, dimension, source)`（`core/database/src/selection.ts`）。
- **doctor `selection_hygiene_trees`**：多树 + default 会话身份 → warn 点名树侧共享桶（与 project 侧
  `session_identity`/`selection_hygiene` 对称；保留既有 `tree_selection_hygiene` 全局指针检查）。
- 测试：`selection-signals.spec` 增 1 例（tree use / query add / node add / doctor / 90s 过期五面）；
  unit 931 → **932**；contract 144。

## 0.114.21

元验证层 R6：Cordis 应用框架符合性（K3 评审席施工令，属主「每一个验证器都必须符合 Cordis 应用框架规范」）。

- **META_VERSION 1.2→1.3**；meta 索引 **v3** 增 `kind: "engine" | "consumer"`（R2 校验，缺失/未知按名拒；
  严禁目录启发式）。v1/v2 索引判定与报告形状不变，R6 只在 v3 生效（R5a 版本门先例）。
- **R6 engine 档**：vendor 家族 `@deepseek-ai/*` 依赖全 `workspace:~`；`ygl.bundle.json` plugins 恰为
  database/ops/research/timer（timer 第 4）；Cordis 服务锚（database/ops plugin.ts）在场；vendor 版本 =
  `vendor/upstream.json` 基线 + fork 后缀（基线表随同步维护，不钉进规则）。
- **R6 consumer 档**：`ygl-trees` 引擎钉版 ≥ `ENGINE_FLOOR[CONTRACT_VERSION]`（1.2→0.107.0，PR#16 实证
  五仓钉 0.106.0 读不了 1.2）；orchestration 不得已驱动 `verify run|prepare|submit|archive`；仓内禁
  vendor/fork 引擎。地板表随契约升版维护，缺表点名。
- 本仓 `verify/meta.json` 升 v3 `kind: engine`，新增 `vendor/upstream.json`；`scripts/tree-fixture.mjs`
  按 R3 登记 tooling（sha 绑定）。
- 测试：`verify-meta.spec` 23 例（R6 engine 正例 + 5 负例、consumer 正例 + 钉版/编排/vendor 负例、
  v3 无 kind / v2 不执行 R6 回归）；unit 926 → **931**；contract 144。`verify meta .` 五规则全绿。
- 与 PR#16 P0.1 同批口径：舰队五仓升钉 0.110.0+ 与 R6 落地同批走（红→绿一次完成）；spec_bef7a3fe4644
  深度评估面保留、不退化。

## 0.114.20

A1 树层收口：组节点独立 report+archive + V 系夹具脚本。

- **组层真实 report+archive**：每个 group 生成标准形状 `VerifyReport`（子节点为 asserts）+ 合成 spec，
  走 `buildArchive`（`skipMaterials`，组无材料）并登记 registry；树 verdict 走 additive `tree` 信封，
  标准 `overall` 保持 fold 一致（PASS/FAIL/ERROR）；`tree run` 节点记录 `report_id`/`archive_sha256`/`archive_path`。
- **V6 语义**：pinned 叶归档验签失败 → 该叶子 `NEUTRALIZED`（不静默丢、不 PASS），聚合按矩阵阻断根 PASS；
  额外校验 registry 记录的 **zip_sha256**（追加尾字节等 in-zip manifest 看不到的篡改也会被识别——验证席探针
  实测的 V6 缺口，本版修复）。
- **夹具**：`scripts/tree-fixture.mjs` 一键生成隔离 HOME（两叶 spec+material+prepare、snapshot、树 spec、
  真实叶归档、pinned 树 spec），输出 `leaf_archive_path` 供验证席做篡改→NEUTRALIZED 验收。
- 测试：`verify-tree.spec` 组归档断言（root archive 存在 + `verify archive verify` 通过 + 双跑 digest 相等）；
  unit 926 不变（用例结构增强）；contract 144。
- 棘轮：bundle 799,943 B **held**（基线 795,880，容差内；组归档实现未触发认账）。

## 0.114.19

A1 运行时第一刀：`verify tree run / report / trace`（契约 v1.1 已裁定）。

- **`tree run <tree-spec-id>`**：后序遍历；叶节点真实 `runVerify` + 默认 `archiveRun`（`--no-archive` 可关）；
  pinned 叶子走 archive registry + 验签 + 回读冻结报告；组节点按四态矩阵聚合
  （NEUTRALIZED→FAIL→PASS→全 ERROR=INFRA_BLOCKED；`quorum(N)` 按通过数）；支持默认 `--db` 与
  `--db <node>=<path>` 多快照绑定。写 `verify/tree-reports/<tr_*>.json`，含 `verdict_digest`（只覆盖
  判定投影：节点 verdict/聚合/pinned；run id/时钟/归档字节不进 digest）与 events `verify.tree.run`（只增）。
- **`tree report` / `tree trace`**：读回树报告 / 按 tree spec 列 run。
- 本切组节点写进树报告节点记录（组独立 report+archive 下一小刀）；叶 archive 为真实归档。
- 测试：`verify-tree.spec` 18 例（新增聚合矩阵 7 例 + 双叶运行/确定性 digest/events 1 例）；unit 918 → **926**。
- 棘轮：bundle 基线 **772,395 → 795,880 B**（维护者认账；A1 tree prepare/run 的真实实现；web dist 与
  cold start 基线保持旧值）。

## 0.114.18

A1 审阅订正批（验证席 #59 契约四缺口 + #60 第一刀两洞）。

- **A1 契约 v1.1（审阅订正，不改 Q1–Q7 裁定）**：
  - V7/digest：`verdict_digest` 只覆盖判定投影（子节点用子 verdict_digest），archive sha/时钟/主机进 audit，
    解决「子 sha 含时间戳 → digest 不可满足」；
  - ERROR 聚合矩阵显式化：NEUTRALIZED 优先 → FAIL → PASS → 全 ERROR=INFRA_BLOCKED；ERROR 不否决 PASS；
  - 多快照：`tree run` 支持默认 `--db` + 重复 `--db <node>=<path>` 绑定舰队树，叶可冻结 `db`，缺绑定 rc=2；
  - 同主体查重：同 canonical tree 重复 prepare 幂等（同 id），pinned/db 变化即新 id（V20）；新增 V21 舰队多快照。
- **#60 第一刀两洞**：
  - `--pinned` 冻结现在**验签**：按 archive_sha256 在工作区 registry 找到归档并跑
    `verify archive verify` 同路径，未登记/验签失败 → prepare rc=2（此前只查 node 与 sha 形状）；
  - 聚合解析器收紧：`quorum2` / `quorum(2` / `quorum()` / `all_pass()` 等畸形一律 rc=2（V16）。
- 测试：`verify-tree.spec` 10 例（新增 V20 幂等 + 畸形枚举）；unit 916 → **918**；contract 144。

## 0.114.17

A1 契约 v1.0（已裁定）落地第一刀：`verify tree prepare`。契约正文 `docs/reviews/verify-tree-run-contract.md`，
属主 2026-10-23 裁定 Q1–Q7 通过（经主队席转发）；双席已签。

- **`verify tree prepare <material-id> [--pinned <node>=<sha256>]`**：读已冻结 material 的 JSON 树描述，
  做冻结期校验并写 `verify/trees/<ts_*.json>`：
  - 节点/根/schema、id 唯一、leaf 必须引用已冻结 spec（`specs/<id>/spec.json` 存在）；
  - 组节点非空（Q6 空组 rc=2）、聚合算子封闭集（`all_pass` / `count_fail` / `quorum(N)`，N 边界）；
  - 环/悬空引用/不可达节点 → rc=2；深度 >16（Q7）→ rc=2；
  - `pinned` 在 prepare 冻结（Q3/R-2 纪律），目标必须是叶子、sha256 64 hex；`--pinned` 可追加。
  - 成功 JSON：`{tree_spec_id, tree_spec_sha256, title, root, nodes, pinned, path}`；错误单对象 rc=2。
- 该切只含 prepare；`run/report/trace/archive`（每层真实 run+archive、V1–V19 运行时验收）随下一刀。
- 测试：`verify-tree.spec` 8 例（valid/环/未知算子/空组/深度/悬空+重复+不可达/缺 spec/pinned 形状）。
- unit 908 → **916**；contract 144；无 schema 变更。

## 0.114.16

GitHub #58（P3 · 文档漂移三处，docs-only）。

- **`rel --help`**：引用类型补 **`task:id`**（代码 `REL_TYPES` 九类，帮助只列八类）。
- **`docs/plugin-authoring.md`**：插件可用服务改为真实服务面——`ctx.database.db`（SQLite）、
  `ctx.research.store`、`ctx.ops`（evalClaim/assessEvidence/semanticRank）；删除不存在的
  `ctx.techtree` / `ctx.webApp`。
- **`docs/conventions.md` §一**：九触点路径改 monorepo 现行位置（`packages/core/database/src/db.ts`、
  `packages/research/pipeline/src/writes.ts`、`packages/ops/tools/src/{db-cmds,pgsync}.ts` 等）；
  第 4 触点从「Store 唯一写入面」改为「**写服务唯一写入面**（writes.ts / treeWrites.ts），Store 只剩读、
  配置面与历史例外」；第 2/3 触点同步 writes 路径。
- 无代码行为变化；测试数不变（unit 908 / contract 144）。

## 0.114.15

GitHub #55（P3 · `--attach` 边角）+ #57（P3 · doctor `sqlite_driver` 假阳）。

- **#55 `verify submit --attach`**：
  - 同名不同目录文件不再互相覆盖：`path` 保留目录限定（`x/c.txt` / `y/c.txt`）；绝对路径只取末两段，
    不把临时/home 前缀写进材料清单；
  - 同一文件重复传入只记一条（blob 本就按 sha 去重，清单不再双份）；
  - 目录参数改 **rc=2 用法错**（`usage: verify submit --attach <file> — directories are not accepted …`），
    此前是 rc=1 运行错。
  - `attach-paths.spec` 3 例。
- **#57 doctor `sqlite_driver` 假阳**：改为从 **typeorm 的解析路径**取版本，并比较两侧 `realpath`——
  同一物理副本才 pass；split 布局（两份 better-sqlite3）报 **warn** 并点名 `npm dedupe`；typeorm 完全
  解析不到才是 fail。`sqlite-driver.spec` 增细节断言。
- 测试：unit 905 → **908**；contract 144 不变。

## 0.114.14

#53 升级面跟进（验证席探针口径）。

- **WAL→legacy 回切不再静默失败**：`PRAGMA journal_mode=delete` 需要独占时刻；存在其它打开连接时 SQLite 会
  原样返回 `wal`。0.114.13 只在该请求「成功改变了模式」时提示，失败时无输出（探针看起来「没回切」）。
  0.114.14 先 `wal_checkpoint(TRUNCATE)` 再重试；**仍失败**则 stderr 打 `journal_mode … switch BLOCKED`
  并说明关闭其它连接后重试，不再假装成功。
- 口径说明：升级提示只在**发生转换的那一次打开**出现；旧库一旦已被任一命令转过 WAL，后续打开不再提示
  （无转换可报）。验证时请用「legacy 建库后的第一次普通打开」的 stderr。
- **#54（P2 · npm 升级依赖面）**：`better-sqlite3` 从 `^13` 收窄到 **`^12.11.1`**（typeorm 1.1.2 的
  optional peer 是 `^12`）——此前两个版本域不交，npm 升级可能把 12 收走/留下嵌套 13，typeorm 直接报
  「SQLite package has not been found」，`db init` 与全部 ORM 写入失败。现单版本同时满足两边；
  `doctor` 新增 **`sqlite_driver`** 检查（从 typeorm 视角 resolve 驱动，失败点名 `npm dedupe`/重装步骤），
  `getOrm` 对同一错误给出修复指引。`sqlite-driver.spec` 2 例（版本域 ^12 + 单一物理副本、doctor pass）。
- 测试：`journal-mode.spec` 增「另一连接空闲时回切仍成功」例（checkpoint 重试）；unit 902 → **905**
  （+1 journal +2 driver）。

### npm 升级注记（0.114.12–0.114.13 旧树）

若升级后出现「SQLite package has not been found」：在项目目录执行 `npm dedupe`（或删 `node_modules` 重装），
确认 `npm ls better-sqlite3` 只解析到一个 `12.x`。0.114.14 起依赖域已收窄，新装不会复现；`ygl-trees doctor`
的 `sqlite_driver` 检查可直接判定当前树是否已坏。

## 0.114.13

GitHub #53（P2 · 升级破坏面）+ #52（P3 · 测试污染）+ wasm 依赖清理。

### 升级注记（0.114.11 → 0.114.12+，必读）

0.114.12 把主库切到 **native better-sqlite3** 后，`PRAGMA journal_mode=WAL` 才首次真实生效：打开
**≤0.114.11 创建的旧工作区**时，会把 `DELETE` 日志模式**持久转换**为 `WAL`，而旧版 wasm 驱动无法再打开
WAL 库。0.114.13 起：

- 首次转换在 **stderr** 打一行提示（stdout 机器通道不受影响），并给出降级步骤；
- **`YGL_LEGACY_JOURNAL=1`** 保持旧 `DELETE` 模式（可反复切换，升级/降级安全）；`YGL_JOURNAL_MODE=<mode>`
  可显式指定 `wal|delete|truncate|persist|memory|off`；
- 已转 WAL 后要降级旧版：关闭所有 ygl 会话，执行
  `sqlite3 "<db>" "PRAGMA journal_mode=DELETE;"`（或 `YGL_LEGACY_JOURNAL=1 ygl-trees db stats` 一次），
  再用 ≤0.114.11 打开。

### 变更

- **#53**：`journal_mode` 迁移检测 + stderr 升级提示 + `YGL_LEGACY_JOURNAL` / `YGL_JOURNAL_MODE` 开关；
  `journal-mode.spec` 3 例（全新无提示、旧库转换提示、legacy 回切）。
- **#52**：`verify-example.spec` 与 `apps/cli/tests/help-checker.spec` 的 CLI spawn 补临时 `YGL_HOME`
  （此前写开发者真实 `~/.ygl-trees`，实测 313 条 `cmd.run` 污染）；两 spec 同时 seed 工作区，避免无库时
  首启欢迎页/选择门改变断言。
- **依赖清理**：移除 `node-sqlite3-wasm`（root + core/database），bundle externals 同步；运行时仅
  better-sqlite3 一个 SQLite 驱动。`docs/bun-compat.md` 顶部标注原 wasm VFS 结论已过时、Bun 面待重评。
- 测试：unit 899 → **902**（+3 journal-mode）；contract 144 不变。

## 0.114.12

GitHub #51（P1 · 并发正确性）+ #50（P3 · sweep 残余）。

- **#51 单驱动收敛**：主库从 `node-sqlite3-wasm` 切到 **better-sqlite3**（与 ORM 同一 native 驱动）——wasm
  VFS 的点锁/`mkdir` 协议与 native fcntl 在 POSIX 互不可见，两个驱动同时写会丢已提交事件行并抛假
  `SQLITE_IOERR`（macOS 并发 2/3 失败）。适配层保留 `all/get/run/finalize` 语句面；FTS5 由 better-sqlite3
  预编译提供。`db sql` 对非 SELECT 语句回退 `run()`（native 不允许 `all()` 非读语句）。并发回归断言
  加强：12 并发 `kb add` 后 `base == fts` 且**事件行不丢**（`kb.add` 事件 join 现存 note = base）。
- 测试资源：native 句柄在 Windows 会锁住 tmp 目录——`ops-service` / `verify-jobs` 收尾显式关闭 DB、
  `lock-retry` 等待 holder 子进程退出后再开，均按真实句柄生命周期修正。
- **#50 sweep 残余**：五 node 读动词（`show/parents/children/ancestors/descendants`）缺 key → rc=2；
  `missing-args.spec` 扩到 **81 动词**。六条 `--json` 成功路径收编为单对象：`kb link`（a/b/rel）、
  `kb promote`（name/description/origin）、`db export`（path/bytes/tables）、`webui export`（path/bytes）、
  `skill refs add`（skill/path）、`skill refs show`（skill/path/content）；人类提示行在 JSON 模式抑制。
- 测试：unit 891 → **899**（+5 sweep 读动词、+3 JSON 成功路径）；contract 144 不变。
- 注：`node-sqlite3-wasm` 依赖已不在运行时路径，清理列后续版本（不影响本版字节/安装）。

## 0.114.11

批十六用户观察（验证席转发）：kb 池高并发导入场景出现 `kb_notes` ↔ `kb_fts` 漂移（doctor `fts_sync_kb` 可见）。

- **根因（写入侧缝）**：`kb rm` 用两条 autocommit 语句分别删除 `kb_fts` 与 `kb_notes`（及事件），进程崩溃/忙错落在
  两条之间即留下影子行漂移。改为 `writes.kbRemove`——基表 + FTS 影子 + `kb_links`（双向）+ `kb.rm` 事件在
  **同一个事务**提交；失败整体回滚。
- **高并发路径**：并发 CLI 工作进程在打开/写入时可能拿到 `database is locked` 而整命令失败。加固：
  `busy_timeout` 2s→**10s**；`runTx` 对 `SQLITE_BUSY` 做 jittered 退避重试（事务回滚后重试安全，内容级
  hash 去重保持幂等）；`getOrm` 初始化对打开期锁做有界重试；CLI boot 对打开期 `database is locked` 重试。
- 测试：`kb-fts.spec` 2 例——`kb rm` 后 base/fts/事件一致且 doctor 绿；**12 并发 `kb add`** 全部 rc0 且
  `kb_notes == kb_fts`（并发双写同一事务）。
- unit 889 → **891**；contract 144 不变；ratchet held（cold start 471→459 tightened）。

## 0.114.10

GitHub #49（验证席 P3 · #48 残余）：带必选 id/name 的动词缺参时泄漏驱动错误/静默 rc=0。按验证席建议
做**一次全命令面缺参 sweep**，而非逐批补丁。

- **八动词修复**：`kb link`、`job run|enable|disable`、`tree use`、`skill rm|enable|disable`、
  `skill refs add|show` 缺参 → **rc=2 单 `{"error":"usage: …"}`**（不再泄 `Unsupported type for binding`
  /`not found: undefined`）。`skill refs` 的两个 `case` 合并（此前 `refs add` 被前面的列表分支截获，文档里的
  写法实际不可用）；`tree new/use` 在树解析前置校验。
- **同批收敛**：`db export` 按 help/README 声明要求 `<file.sql>`（此前无参静默生成默认文件名并 rc=0）；
  `patrol run` help 改为 `[--name <check>]`（实际接口，此前写成必选位置参数）。
- **机械 sweep**：`missing-args.spec` 维护全命令面必选参数表（76 个动词）——每行以「缺全部位置参数」调用，
  断言 rc=2 + 单个 JSON error、stderr 干净；新增带必选参数的动词要同步加行（与 llms/help 同纪律）。
  该测试一次收全类，后续无需第三轮逐动词派单。
- 测试：unit 813 → **889**（+76 sweep 例）；contract 144 不变。

## 0.114.9

GitHub #47（验证席 P3 · #44 残余）：selection 作用域残面按 #45 语义做**全 id 动词清单过堂**，统一
「项目内解析；跨项目时拒绝并点名 owner」（R16.3）。

- **produce / task**：`produce show` / `produce export` 增项目作用域（此前跨项目 rc=0）；`task done/doing/todo`
  按 artifact(kind=task) 的 project_id 校验，跨项目拒绝并点名。
- **research 补全**：`claim evaluate`、`evidence assess`、`evidence rm`、`source rm`、`query done`、
  `claim link --by-source` 的 source 缺失路径，统一 owner 点名；`query done` 同时补项目作用域（此前跨项目 rc=0）。
- 共享 `idNotFound` / `ownerProjectName`（core selection）作为唯一规则；本版只改 id 动词作用域与拒绝文案，
  不改变选择授权语义（#45 D1–D5 仍待属主）。
- 测试：`selection-signals.spec` 增 #47 用例（task / produce show+export / evidence assess+rm / source rm /
  query done 八个动词 owner 点名）；unit 811 → **812**；contract 144 不变。
- **#48 缺 id 位 → rc 2 用法错**：`produce show` / `produce export` / `kb show` / `research source show`
  缺参数时前置校验，输出单 `{"error":"usage: …"}`、rc=2（此前 `research source show` 会把驱动层
  `Unsupported type for binding undefined` 泄漏成 rc=1）；`usage-rc.spec` 增四例；unit 812 → **813**。
- 棘轮：bundle 基线 **757,018 → 772,395 B**（维护者认账；来源为 PR #42 walk-up + #44/#46/#47/#48 的
  真实逻辑；web dist 与 cold start 基线保持旧值不动，实测均在容忍带内）。

## 0.114.8

GitHub #46（验证席 P3 · JSON 契约违例）：`produce export` 成功路径在 `--json` 下打印人类 ack（`written: …`），
错误路径却是 JSON——违反冻结契约「`--json` 写 = 单 JSON 对象」。

- 成功路径改为 **`{"artifact_id","path","chars","bytes"}` 单对象**（与写命令契约一致）；
  人类模式 ack 不变；错误路径维持单 `{"error"}` 对象。
- 测试：`produce-export-json.spec` 3 例（成功单对象 + 文件字节一致、错误单对象、人类模式 ack）；
  unit 808 → **811**；contract 144 不变。

## 0.114.7

GitHub #44（验证席 P2/P3）选择桶信号与 owner 点名；选择语义全面梳理见 `docs/reviews/project-selection-review.md`（#45，D1–D5 待属主）。

- **F1/P2 `project new` 静默改写共享 default 桶**：`project new` / `project use --json` 结果增
  `selected` / `prior` / `session` 字段；写入共享 `default` 桶且工作区已多项目时，增
  `selection_warning`（JSON 字段 + 人类面 stderr 警示行）。选择本身仍按现行为（D2/D3 待属主），信号先补齐。
- **F2/P3 `claim link` 忽略选择**：跨项目链接且**未显式 `-p`**、所选项目不拥有任何一端时，回执增
  `selection_note` 说明「选择不拥有此链接两端」；链接行为不变（D1 待属主）。
- **F3/P3 id 寻址动词作用域分歧**：`claim resolve`/`unresolve`/`unlink`、`evidence add <source>`、
  `source show` 的拒绝统一**点名归属项目**（`it belongs to project 'p1' — use -p p1`）；
  `source show` 按 R16.3 改为**作用域内读取**（此前跨项目可读，与 R16.3「读写都 fail-closed」相悖）。
- 测试：`selection-signals.spec` 3 例（F1 字段/警告、F2 selection_note、F3 五个动词 owner 点名）；
  unit 795 → **808**；contract 144 不变。

## 未发布

GitHub #25 ③（0.113.1 后唯一未闭项）：**submit / prepare 的 meta 闸从子目录误拒**。`verify meta` 自 0.113.1 起从子目录上溯到
仓库根判定（PASS），但闸的硬分支仍判 `process.cwd()`——在合规仓库的 `sub/` 里 `verify submit` 得 rc=1
`meta gate: no AGENTS.md under …/sub (meta_unverified)`，两者判的不是同一个仓库。

- **同一解析**（`packages/ops/tools/src/meta-gate.ts`）：新增 `judgedRepoOf(start)` = `verify meta` 用的
  `metaRepoRootOf`（从起点的**真实路径**上溯到最近的标记目录 / git 根），回落起点真实路径。闸的三条路径
  （`--no-meta` 旁路的 provenance、阶梯 2/3 的标记判定、硬分支的 AGENTS.md + `runMeta`）都判这一个仓库。
- **阶梯不变**：显式 `--meta-repo` 优先于 cwd（且与 `verify meta <dir>` 一样从给定目录上溯）；cwd 不在任何
  git 仓库内 → 按 fdc 裁定静默跳过；git 仓库无标记 → 警告并跳过（警告点名判定的仓库）。差异只在「哪个目录」：
  标记在 git 根与 cwd 之间的嵌套目录时，闸与 `verify meta` 一样判那个目录（此前闸只看 git 根的标记）。
- **嵌套 AGENTS.md 不截断上溯**（审查席观察，0.113.1 起 `verify meta` 同病）：git 仓库内，上溯只停在带 meta 索引的目录
  （`verify/meta.json` 或 `verify/specs/`）或 git 根；单独的 `AGENTS.md` 不再算终点——monorepo 的 `packages/AGENTS.md`
  是指引不是验证器仓库，`packages/x` 应判为仓库根，而不是 `packages`（否则 NEEDS-MATERIAL、submit rc=1；本仓即如此）。
  git 外，最近的 `AGENTS.md` 仍标记独立验证器目录。`verify meta` 与闸共用 `metaRepoRootOf`，两面一起收紧。
  仅有 AGENTS.md 的目录本来就过不了 meta（无索引 = meta_unverified，#22），故不丢任何能 PASS 的情形。
- **realpath**（#26 同族）：起点先取真实路径，符号链接 / macOS `/var → /private/var` 下判到同一个真实仓库，
  bypass provenance 的 `repo` 记真实路径。
- 测试：`meta-gate-subdir.spec`（发布产物 10 例：合规仓 `sub/`、`sub/deep/` submit 通过且与 `verify meta` 同判；
  `sub/` prepare 过闸到构造判定；不合规仓（R3 散脚本）从子目录仍 `meta_failed`、与 `verify meta` 同判；仅有索引无
  AGENTS.md → `meta_unverified` 点名仓库根而非子目录；`--meta-repo` 覆盖 cwd（双向）；符号链接起点判真实仓库；
  git 外仍跳过；monorepo 嵌套 `packages/AGENTS.md` 不截断、`verify meta` 与 submit 都判仓库根；git 内带自有索引的
  嵌套验证器目录判为自身；git 外 AGENTS.md 独立目录判为自身）。在 0.114.6 的 `meta-gate.ts` 上 8/10 红。
- 契约 / 语料 / charter 不变；无 tooling 改动（无需重登记）。

## 0.114.6

- **#39 Rust 封包判定去启发式**：`looks_sealed()` 原先在「尾 4 字节回扫窗口含 `YGLVF1` 字面量」时也判封包，
  开构建的机器码里 `MAGIC` 字面量恰好落进窗口就误判「封包但篡改」（`test:rust` cli 4/8 路径依赖失败）。
  改为**footer 形态**判定：窗口须解析为带 magic/format_version/spec_offset/spec_sha256 的对象，或（JSON
  语法损坏时）花括号/方括号成对且含 JCS footer 首键 `"build_sha256"`；删除「含 MAGIC 字符串」兜底。
  回归测试：开构建尾窗仅含 MAGIC → 不判封包；括号成对 + build_sha256 窗 → 仍判封包（不静默降级）。
  本版不触契约/语料；unit 不受影响（rust 面 `cargo test` 全绿）。

- 门禁（本版实测）：unit **795/795（106 files）**、contract **144/144**、demo、ratchet held、readme 54/54、pack:check PASS；
  `cargo test`（rust 面）全绿，含 #39 新增回归。

## 0.114.5

GitHub #34 修正（0.114.1 / 0.114.2 的回归：舰队全部材料 lint `ok:false`、prepare 拒冻）：**子句按规则界定 +
不冲突的定位语法 + 舰队材料消费方夹具**，对齐审查席在 #34 的设计提案 a–d。原修复的意图保留——丢一条判据、
错一个锚点仍然被点名，prepare 不静默冻结；孤儿评审也被点名。

- **a. 子句 = 匹配子句模式的行**（`packages/verify/core/src/prepare.ts`）：默认舰队约定 `^([A-Z]+[0-9]+) `
  （捕获组 = 子句 id）；标题 / `##` 小节 / 空行 / 散文（`验收对象：…`）按规则不在范围内，不再靠豁免。
  材料可在冻结时声明自己的模式：`verify submit --clause-pattern <regex>` 写进 `material.json`
  `clause_pattern`（参与 `material_id` 哈希；未声明时 id 不变），prepare（CLI / WebUI 作业端点）只认冻结的模式；
  `lint-candidates --clause-pattern` 面向裸文本。缺捕获组或非法 → rc=2。同 id 重复声明 → 覆盖问题。
  **SKIP ≠ OK**：声明了模式却一行不中 → 覆盖问题（lint `ok:false` / prepare `error`）；默认模式一行不中 →
  具名跳过（lint `coverage_skipped:true`、`coverage.enforced:false`，`issues[]` 增一条 `level:"warning"` 的 COVERAGE
  条目——`ok` 只计拒绝，保持 prepare 投影；prepare ready 记录
  `[P1c] no clause lines matched pattern … — clause coverage not enforced (a skip, not a pass)`，`--json` 带 `coverage`），
  不再逐行造出子句。prepare 记录（`prepare.json` / `attempts/*.json`）增结构化 `clause_scope: {pattern, declared, enforced, clauses}`。
- **c. 定位语法**：`[文件]#<片段>` 先按子句 id 解析（`#S1`、`#L2` 是 id，不再被当成第 1/2 行）；物理行写
  `#line=<n>`。材料有子句时，无法解析的片段是 P1 拒绝，诊断只按子句计数（`declares 3 clause(s): S1, L2, S3`），
  行诊断只按行计数（`material has 12 line(s)` / `line 2, which is blank`）。旧的 `#L<n>`/`#S<n>` 行号写法删除，
  `clauseLineOf` 导出随之移除（0.114.1 引入，无消费方）。
- **覆盖认领收紧**：候选的 locator 解析到该子句（或其行），或 `source_clause` 含整行子句，才算认领；只引片段
  又无可解析 locator 的候选不认领（`S1` 不再顺带覆盖 `S10`）。`coverage` 输出增 `pattern` / `enforced`，
  `uncovered[]` 增 `id` / `line`。
- **b. 豁免只认子句 id 或原文 + 必填 reason**：`{id | locator | text, reason}` 恰好一个指明字段；裸字符串条目 rc=2
  （不再隐式补 reason）；`#line=<n>` 豁免被拒（编辑会静默改靶）；豁免已被覆盖的子句 → 问题。
- **评审配对**：prepare 把评审文件的 `source_clause` 交给构造面，**孤儿评审**（无候选携带）→ `error` +
  `[P3] orphan review`（CLI 与 WebUI 作业端点）；`lint-candidates --reviews <file>` 同源检查（孤儿评审 / 无评审候选 →
  `stage:"REVIEW"`）。
- **d. 消费方夹具进发布门禁**：`packages/verify/core/tests/fixtures/fleet/` 冻结 4 个舰队验证器仓（review 7 /
  webui 6 含 view / fleet 2 / design 9）共 24 份真实 spec 的 `material.md` + 已提交 `candidates.json` / `reviews.json`
  （来源 commit 见 `manifest.json`；全部带标题/散文/纪律节）。contract 15 对全部 24 份跑 `lint --text --reviews` 与
  `submit → prepare --draft`（快照 schema 由候选谓词合成，P4 空库红队照跑），任何非 ok / 非 ready 即发布阻断。
  单测：`fleet-fixtures.spec`（库面：全部 lint ok + prepare ready；S/L 开头 id 的三份材料上做丢子句 / 坏锚点 /
  孤儿评审负例；在 0.114.2 的 `prepare.ts` 上 57/58 红）+ `verify-fleet-fixtures.spec`（发布产物：全部 ok/ready +
  CLI 负例 + submit 冻结模式 + 裸字符串豁免 rc=2）。
- 契约面：spec 与报告形状不变（`contract_version` 1.2、`corpus_version` 1.2）；构造面加法字段（`material.json`
  `clause_pattern`、lint `coverage_skipped`、prepare `--json` `coverage`）；`docs/verify-contract.md` §1.6 改写。
  charter 不涉及。Rust 侧不镜像 prepare / lint，无改动。
- 门禁：contract 15 改写（id 子句 + 按 id 豁免 + 行号豁免拒绝 + 跳过可见 + 舰队夹具 lint/prepare 24/24），
  141 → **144**；`scripts/contract-audit.sh` 合并 0.114.3 后按 #37 机制显式重登记一次（`verify/meta.json`
  `reregistrations[]` 追加 591755c2 → 新 sha 一条，reason 写明合并前本分支三次旧机制重登记 7b367f41 / c241e42c / e6bf02b0）。
- 棘轮：bundle 基线 739,621 → **757,018 B**（本 PR 自行抬升，**需维护者显式认账**；master 的上限是 754,413）。同源对比：
  0.114.2 自身 748,195 B，本修正 head 757,602 B（+9,407：子句清单 / 定位解析 / 评审配对 / 豁免校验与其可操作诊断文案；
  已把新增顶层 JSDoc 改为 `//` 注释省下约 2.3 KB——tsdown 保留顶层 JSDoc、剥离行注释）。只认 bundle 一项，web dist 与冷启动保持原 win32 基线不动。

- 发布门禁（整合后实测）：unit **787/789**（2 skipped）、contract **144/144**（含舰队 fixtures lint+prepare **24/24**）、
  demo、ratchet held（bundle 基线认账 739,621 → **757,018 B**，仅 bundle；web dist 与冷启动基线不动）、readme 54/54。
- 已知非本版：#39 Rust `looks_sealed()` 路径依赖误判（开构建尾 4 字节回扫窗口含 `YGLVF1` 字面量）另批修；
  本版不触 `rust/`。
- 0.114.4 的 `llms.txt` job add 改序只改了生成物（源码模板仍旧），本版把模板同步进
  `apps/cli/src/bin.ts` 并重生成——生成物与源码不再漂移（`llms.txt` 首行 v0.114.5）。

## 0.114.4

fdc757f6 评审（属主令 2026-10-22 09:25）：`job add` 静默误注册/用法教唆/无绊线，一处 P1 两处 P2。

- **F1/P1 静默误注册**：尾拉回启发式要求 schedule 旗标在串尾，`--every 1440 --json` 这类后缀 token
  会击穿它，`args.flags.every` 未定义 → `Number(undefined||0)=0` **零告警**落成 manual job。修复：拉回后
  命令串仍匹配 `--every\b|--at\b` → **绊线警示**（不硬拒——任意命令可合法自带同名旗标）。
- **JSON 面**：`job add --json` 结果新增 `diagnostics[]`：「schedule 形 token 残留命令串内，本 job 已按
  manual(every=0) 注册；若意图是调度，请把 --every 移到 -- 之前」；**人类面**同文案走 stderr 警示行。
- **F2/P2 用法行教唆陷阱**：usage 改为 `job add <title> [--every <min>|--at "YYYY-MM-DD HH:MM"] -- <command>`
  ——旗标在 `--` 前；尾拉回保留为兼容面不主推。
- **P3 文档**：README 调度示例与 `llms.txt` job add 行同批改序（`--every` 在 `--` 前）。
- 测试：`job-schedule-token.spec` 5 例（后缀击穿 JSON diagnostics / 人类 stderr / 前置 flag 正常 / 尾拉回
  兼容 / usage 教序）；unit 707 → **712**。
## 0.114.3

验证席派单 #36/#37（双 P3，其中 #36 为红门）。

- **#36 墙钟硬编码（红门）**：`predict-cli.spec` 的 due fixture 用 `created=2026-10-10 / deadline=2026-10-17`
  字面量，过了 2026-10-21 后每个清洁检出的 unit 门恒红。改为**相对 today 滚动**（created = 今天−11d、
  deadline = 今天−4d、`days_left` 恒 −4），不再有日历日期会过期。
- **#37 重登记审计出域**：`meta.reregister` 原先只写操作员本地 DB，clone/评审者看不到理由，且 raw SQL
  绕过写服务纪律。改为把审计记录追加进 `verify/meta.json` 的 **`reregistrations[]`**
  （{path, old_sha256, new_sha256, reason, at}，append-only，**随仓库走**）；`meta-tooling --reregister`
  用一次原子写同时更新登记与审计（无本地 DB 依赖）。R2 校验该数组形状（path/old/new/reason/at）；
  contract 12c 追加**链一致性**断言：每条记录的 path 已登记、reason 非空、at 可解析，且每条路径的最后一条
  `new_sha256` 必须等于当前活 sha。本仓三笔历史重登记已迁入（contract-audit.sh ×2、meta-tooling.mjs ×1）。
- 门禁：unit 706 → **707**；contract 141（12c 加强，条数不变）。

## 0.114.2

r32 讨论催办（GLM Q3）：**tooling 登记漂移修复显式化 + 可审计**，并修掉本仓 `verify meta .` 的 R3 漂移。

- **漂移修复**：`scripts/meta-tooling.mjs` 重写为三模式——`--check`（只比对）、
  `--reregister <path> --reason "<why>"`（显式重登记）、`--add <path> --role`；**删除隐式 auto-rehash**
  （无参数 = usage rc2）。重登记**先写 `meta.reregister` 事件**（events：path/old_sha256/new_sha256/reason/actor，
  append-only、level=warn）再改 `verify/meta.json`——事件写失败则拒绝改索引（fail-closed）。
- **本仓漂移**：`scripts/contract-audit.sh`（0.114.1 contract 15 改动）与 `scripts/meta-tooling.mjs`（本版改动）
  两条登记已按上述流程重登记；`verify meta .` 恢复 PASS（R1/R2/R3/R5a）。
- **机械门**：contract-audit 增 12c——`meta-tooling --check` 必须 rc=0（与 `verify meta` R3 同源）；
  contract 140 → **141**。
- 测试：`meta-tooling.spec`（drift 红 → 无 reason 拒 → 显式重登记写事件+索引 → check 绿 → 无 drift 拒重登记 →
  bare run usage rc2）；unit 704 → **706**。
- charter §4.4 R3 补记⑤：登记漂移只能显式修复，禁 auto-rehash。

## 0.114.1

GitHub #34（验证席 P2 · 构造面覆盖缺口）：判据不得静默消失——prepare / lint 增加**冻结子句覆盖**检查。

- **子句模型**：材料每个非空行=一条冻结子句（`#L<n>`，`#S<n>` 同义别名；可带文件名前缀）。
  `anchor.locator` 为子句式时**必须命中存在的子句且该子句含 quote**（#S9 类悬空锚点拒）。
- **覆盖检查**：每条子句必须被**至少一个通过 P1 的候选**的 `source_clause` 覆盖；prepare 在 P1–P3 之后、
  P4 之前校验，未覆盖 → `verdict:error` + `diagnostics[stage=P1c]` 点名（**不冻 ready**，防「丢一条规则
  的 spec PASS 本应 FAIL 的数据」）；`verify lint-candidates --text` 同源检查，输出增
  `coverage:{clauses,covered,exempted,uncovered}`、`issues[].stage="COVERAGE"`。
- **具名豁免**：`--coverage-exempt <file>`（JSON 数组或 `{exempt:[{locator,reason}]}`），缺 reason /
  locator 不存在 / 格式非法 → 拒（不可审计的豁免不生效）。
- 契约面：报告形状不变（构造面检查，`contract_version` 1.2）；`docs/verify-contract.md` 补记 P1 与 §1.7 前口径。
- 门禁：contract-audit +2（contract 15 覆盖/豁免）→ **140**；unit 700 → **704**。

## 0.114.0

- **charter v1.2（docs-only，0.113.2 之后）**：#29 修正谱系——R5 权威拆分（R5a 静态合规 / R5b 审计方
  内嵌能力表、默认不执行）、§4.7 增 `capability_version` 列与 `unshipped` 无界、verbatim 提取规则入表注；
  依据 fdc757f6 对 #29 的裁定。无代码面变更。
- **#27 方案 T1（#28 残留）：归档内 `submission-scan.json` 改为白名单投影**。0.113.2 只去掉了侧车顶层的
  `dir`，逐 scan 的 `dir`（本机绝对路径）仍进了包。现在归档项只含
  `{run_id, spec_id?, scans[]: {vu_id, files, ignored, matched[]: {path, sha256, size}}}`；`matched[].path`
  非相对（绝对 / `..`）→ 拒绝归档并点名。同一份扫描在任何机器上产出同一 zip 字节；归档内 grep 不到
  `/Users/`、`/private/`、`/tmp/`；字节篡改仍 fail-closed。契约 §7.2 补记 0.113.1/0.113.2 新增的三类条目与
  本形状。报告形状未动（契约 1.3 批另议，见 `docs/verify-contract-v1.3.md` 草案）。
- **#27 方案 T7a（charter v1.1 §4.4 / v1.2 R5a）：`verify meta` 读 `meta_index_version: 2` 登记制**。
  - v2 索引新增 `orchestration[]`（`{path, sha256, role ∈ collect|invoke|aggregate-input, replaced_by, sunset}`）
    与 `tooling[]`（`{path, sha256, role ∈ build|test|release|gate}`）；**R2** 校验登记形状（键集、角色闭集、
    64 位小写 hex、路径仓内相对且不重复）。
  - **R3 豁免改登记制（v2）**：扫描面 = git 看到的文件（已跟踪 + 未忽略的未跟踪；`dist/` 等 gitignored 构建产物不在面上；
    非 git 目录则全树），只豁免 `tmp/` 与依赖根（`node_modules/`、`vendor/`）；**目录名白名单在 v2 下退场**（评审 P2：
    0.112.0 的按名放行让未登记的 `scripts/run.mjs` 驱动 `verify run` 而 R3 PASS，#22 绕过仍在）。其余可执行件（v2 起含 `.py`）
    只在登记于 `orchestration[]`（有效性归 R5a）或 `tooling[]`（sha256 必须一致）时放行；列有 spec 的仓库里 `tooling[]`
    文件不得调用 `verify run|prepare|submit|archive`——机械匹配同时覆盖 shell 形式与舰队惯用的 argv 数组形式
    `ygl(["verify", "run", …])`（评审 P3）。v1 索引仍按 0.112.0 规则（目录白名单 + `freeze.mjs` 硬编码）只读兼容。
  - **本仓登记**：`verify/meta.json` 升 v2，25 个已跟踪脚本（`scripts/`、`benchmarks/`、`examples/`、`freeze.mjs`）登记为
    `tooling[]`；新增 `scripts/meta-tooling.mjs`（`--check` / 刷新 sha / `--add`）维护登记，contract-audit 12 的
    `verify meta .` 让登记漂移变红。`.ts` 不在 charter 的扩展名闭集里（Node ≥22 可直接运行 .ts；本仓 254 个 .ts 源文件）——
    留给 charter 裁定，引擎按闭集扫描。
  - **ratchet 认账**：bundle 722,820 → 739,621 B（+16.8 KB，超 2% 容差；meta v2 登记制 + R5a + git 扫描面 + 归档投影），
    只重设 `bundle_bytes` 基线；冷启动与 web 基线不动（基线由属主的 win32 机器测得，本机不得覆盖）。
  - **新增 R5a**（仅 v2 报告）：`orchestration[]` 每条 `path` 在 `verify/orchestration/` 下、sha256 一致、
    `replaced_by` ∈ §4.7 命令 token 闭集（`verify collect` / `verify snapshot build` / `verify tree run` /
    `verify self-check` / `verify package` / `verify notify` / `verify import-report`）、`sunset` 为完整
    `MAJOR.MINOR.PATCH`；**不做时钟比较**（R5b 审计面显式开启，本版未提供 `--capabilities`，#29 口径）。
  - **版本映射**：`META_INDEX_VERSIONS = [1, 2]`，`META_VERSION` 1.0 → **1.1**；v1 索引按 v1 规则只读兼容、
    不读登记（报告仍是 R1–R3 三条）；`meta_index_version ∉ {1,2}` 按名拒绝，闸的 `meta_index_unknown` 语义
    随之收窄为「未知」。报告增 `meta_index_version` 字段（无索引为 null）。
  - 测试：verify-meta +4（v2 空登记 / tooling 登记与 sha 漂移与形状 / tooling 驱动验证 / R5a 四缺陷 + v1 不读登记）、
    meta-gate +1（v2 登记过闸）；顺手修 #25c walk-up 用例在 macOS 上的 realpath 比较（`/var` ↔ `/private/var`，
    #26 口径）；archive/submission-scan 单测扩成「任何层级无 `dir`、无本机路径、两次构建同字节、非相对路径拒绝」。
- **#27 方案 T6：渲染面透出语义边界（缺省按 structural）**。契约 ≤1.2 的报告没有 `semantic_scope` 字段，
  此前任何渲染面都看不出「这份 PASS 在哪一层成立」——父验证器对子归档的 PASS 容易被读成「子结论为真」（#27 Q3，K3 双钉）。
  - **WebUI 报告看板**：运行记录每行、报告头各带一个「边界」标签（structural「仅结构」/ factual「事实」/ semantic「语义」）；
    无字段 → 显示「仅结构·缺省」并在报告头给**一行**说明「父 PASS 不代表子结论为真」；VU 表只在报告真带 `semantic_scope`
    （契约 1.3 起）时才加「边界」列，缺省不逐行重复。说明走 Tooltip + 可聚焦 span + 标签内视觉隐藏文本
    （键盘 / 触屏 / 读屏可达；不给无 role 的 span 挂 `aria-label`——ARIA 1.2 禁止命名 generic 元素）；
    缺省提示只说「按最保守读」、不描述检查器实际做了什么。`ReportDetail` / `ScopeTag` / `scopeLabel` / `scopeHint` 可测导出——
    种子库没有报告，运行时视图验证器画不到新 UI，其证据是夹具静态渲染单测（监督席评审 ①②③）。
  - **服务端列表投影**（`verify-web.ts listReports`）：`semantic_scope` 原样透传，无字段为 `null`——服务端不替报告发明值，
    兜底在 UI。
  - **CLI**：`verify run` / `verify report <run>` 的人类输出首屏增一行 `semantic_scope <值>`；无字段时写
    `structural (缺省：报告无 semantic_scope 字段，按最保守读——父 PASS 不代表子结论为真)`。**JSON 面原样**（报告不可变、形状冻结；
    字段本体属契约 1.3 批 T4）。
  - **闭集之外不失败开放**（评审 P3）：`semantic_scope` 不在 `structural | factual | semantic` 内的值（拼错、大小写、未来新值），
    WebUI 标签显示「仅结构·未知值」、报告头给一行说明，CLI 行写 `structural (未知值 "<原值>" 不在闭集内，按最保守读…)`；
    任何面都不原样透出未知值。
  - 测试：`verify-report-scope.spec`（CLI 两面 + JSON 不变 + 投影 null）、`verify.spec.tsx` +2（缺省/闭集映射）。

- **#29 T8 补裁落地（charter §4.4 R3 范围 + `META_VERSION` 1.1→1.2）**：R3 扫描面=git 可见文件；
  **gitignored 路径不属 R3 面**（其内验证驱动脚本由 P2 证据规则管辖，路径无关；`tmp/` 唯一探索白名单；
  全局 gitignore 接受为不可机械检面）；可执行扩展名闭集 v2 起含 `.py` 与 **`.ts/.mts/.cts`**；产品源码根经
  **`source_roots[]`** 显式声明（具名子目录，禁 `.`/`..`/绝对/反斜杠/尾斜杠，非法→R2 形状拒绝；
  **未声明即全扫**；根级闭集文件不被 source_roots 覆盖，按登记处置）。本仓声明 `["packages","apps","tests"]`
  并登记 `vitest.config.ts`（tooling role=test）。审计面对「source_roots 过宽」的 warning 记 §4.7 待办（不实现）。
  测试：verify-meta +3（source_roots 豁免/非法值/严格全扫）。

## 0.113.2

GitHub #28（验证席 P2 · charter P5）：`verify run --submission` 的 file 检查器扫描面留痕。

- **扫描 trace**：file VU 执行时（PASS/FAIL/NEEDS-MATERIAL 均记）经引擎内部 `onFileScan` 回调产出
  `{vu_id, dir, files, ignored, matched:[{path,sha256,size}]}`；CLI 写工作区侧车
  `verify/submission-scans/<run_id>.json`，`verify run --json` 增 `submission_scan` 摘要（path/files/dir）。
- **archive 一等 item**：构建归档时把 trace 以 `submission-scan.json`（去绝对路径）入包，matched 文件字节
  按内容寻址入 `submission/<sha256>`（role=`submission-file`，`original_name` 保留原相对路径）；
  `manifest.items` 绑 sha、**manifest 顶层形状不变**；归档时重算哈希，字节已变即 fail-closed
  （`submission file changed since the scan`）。
- **契约面**：report `evidence` 形状与 `data_source` **未改**——路径清单/逐文件哈希入 report 属报告形状
  变更（契约 1.3），与 #16 P1 raw-material provenance、#27 Q3 `semantic_scope` 同批升版；本版先用
  sidecar + archive 把 P5 的可追溯性补齐（PASS 可回指被检字节、字节可复原）。
- 测试：`submission-scan.spec`（CLI 端到端：trace 侧车 + report evidence 键集冻结 + archive items）、
  archive 单测（入链 + 字节篡改 fail-closed）；unit 680 → **682**。

## 0.113.1

GitHub #25 / #26（验证席 P2/P3）：bypass 进证据链、meta 根 walk-up、跨平台 realpath；charter 补齐闸的覆盖面。

- **#25a `--no-meta` 逃逸进证据链**：submit/prepare 在 material/spec 目录落 `meta-bypass.json`
  （canonical JCS，`{command,cwd,repo,bypassed_at,payload_sha256}`）；archive 把它作为**一等 item**
  （role=`meta-bypass`，manifest.items 绑定字节 sha），**不改 manifest 顶层形状**（冻结形状守卫不变）；
  `verifyArchiveBytes` 全链可验。events 的 `meta.bypass` 携带同一份 provenance。
- **#25b 闸的覆盖面（fdc 裁定）**：meta 是准入闸，骑在 `submit`/`prepare`；`run`/`archive` 不二次 gate，
  以 provenance 追溯承接 P5。charter §4.2 明写，防「漏实现」误读。
- **#25c meta 根解析 walk-up**：`verify meta <repo>/subdir` 与自动检测从给定路径向上找验证器标记/git 根；
  自动检测阶梯**限定在 git 仓内**（普通业务目录静默），且 marker 不再把工作区 `verify/` 数据目录误判为验证器仓库
  （改为 AGENTS.md / `verify/meta.json` / `verify/specs`）。
- **#26 realpath 归一**：cwd/repo 双侧 `fs.realpathSync`，macOS `/var`→`/private/var` 软链不再产生审计差异。
- 测试：meta-gate（含 bypass sidecar、subdir 回显、realpath 断言）、verify-meta（子目录 walk-up）、
  archive（provenance item 可验 + manifest 形状不变）；unit 677 → **680**。

## 0.113.0

charter §4.2 翻转点：**meta 准入闸默认硬拒收**（阶梯检测）+ **版本键控机械门**。

- **检测阶梯**（fdc757f6 裁定 A 加固版）：
  1. `--meta-repo <path>` 显式 → 硬拒；
  2. cwd 在 git 仓且带验证器标记（AGENTS.md / verify/ / verify/meta.json 任一）→ **默认硬拒**；
  3. cwd 在 git 仓但无标记 → **warn+点名 R1 提示后跳过**（缺 AGENTS.md 的验证器仓库得到 R1 压力，
     门不静默消失）；
  4. cwd 非 git 仓（业务随机目录）→ 静默跳过（产品面无感）。
- **`--no-meta` 逃逸**：允许应急注册，但必须**持久化审计**——每次 bypass 同步写入
  `events(kind="meta.bypass", payload={command,cwd,repo})`；写入失败则拒绝 bypass。JSON 回执带
  `meta_bypassed:true`。
- `--require-meta` 保留为幂等显式开关（不再改变默认），help 用 deprecation-style 标注；CHANGELOG/help
  双声明翻转。
- **机械门（本版随版本落地）**：contract-audit 新增 contract 14——`version >= 0.113.0` 时断言
  `META_DEFAULT_POLICY = "hard-for-verifier-repos"`、阶梯检测（gitRootOf）与 bypass 落账同时存在；
  版本键控在人读声明之外提供机器拦截。
- 门禁：unit 675 → **677**（ladder 3/4 + bypass events 三例）；contract 135 → **136**。

## 0.112.0

charter §4.3 落地：**`verify probe --matrix`** —— 评审席两代临时探针（sealprobe/sigprobe）升为 CLI 命令，
复核证据必须来自命令（P2 自我约束的正式化）。

- **16 向并集**（开发席八 + 评审席篡改八）：
  `envelope` / `signature` / `digest` / `timestamp` / `escalation` / `injection` / `cross-machine` / `replay`
  + `tamper-spec` / `tamper-engine` / `tamper-footer` / `noncanon` / `sig-byte` / `unknown-key` /
  `retired-key` / `resign-fv`。
- **确定性/离线**：fixture 用 RFC8032 确定性测试种子（`sha256(probe-label)`）自签，禁网、禁生产钥；
  `timestamp` 探针以「同输入两次封包字节逐字节相同」验证无时间/随机泄漏。
- 输出 `{probe_version, target, seeds, probes:[{probe,verdict,detail,evidence_sha256}], verdict, checked_at}`；
  `--matrix` 全量、`--only <name>` 单探针、`--target <sealed-file>` 以真实封包为基；失败不中断、
  rc 镜像 verdict（0 PASS / 1 FAIL / 2 用法）。`retired-key` / `resign-fv` 保留（fdc 0.99 复核实证语义）。
- charter §4.3 状态更新为已落地；contract-audit 新增 contract 13（16 向全 PASS + 未知探针 rc=2）→ **135**。
- **#22 meta soundness（评审席 P 级）**：R2 无索引域从「PASS skipped」改为 **NEEDS-MATERIAL**（zero-scan
  不是通过；闸映射 `meta_unverified`），R3 改为**全树扫描**（工具目录白名单，`lib/probe.mjs` 这类散件会被拒），
  charter §4.4 口径同步；`verify meta`/meta 闸测试补零扫描与全树散件两例。
- 门禁：unit 667 → **675**（probe 5 + #22 三测）；**ratchet 认账**：bundle 703,423 → 722,820
  （+19,397 B，probe 矩阵 + meta 全树扫描），显式 `node scripts/ratchet.mjs --write` 重设基线。

## 0.111.0

**验证器生态根规范（charter）入档 + `verify meta` v1**（属主令 2026-10-21 13:18：「验证器的开发与
运维以及使用的规范，一切必须以 ygl-trees CLI 为主，禁止临时编码执行」）。契约/语料零变更。

- **`docs/validator-charter.md` 入档**：五根原则 P1-P5（单一执行面 / 禁止临时编码执行且对评审席自身生效 /
  元验证先于一切 / 判据语言封闭七型 / 审计链完整）+ §1 开发、§2 运维、§3 使用、§4 执行机制（v1/v2 闸/
  探针 CLI 化/元规则 R1-R4）、§5 文件关系。生效依据＝属主令本身。
- **`verify meta [<repo>]` v1**（charter §4.1）：验证器仓库准入规则 R1 AGENTS.md 根存在、R2
  `verify/meta.json`（`meta_index_version: 1` 单一来源）↔ `verify/specs/*.json` 双向一致（含 sha256；未知版本按名拒绝）、R3 无散落可执行验证件（仓库根无
  游离脚本、`docs/**` 无 `*.mjs/*.js/*.sh`、`tmp/` 必须 gitignored）；`--json` 单对象，
  **rc 镜像 verdict**（0 PASS / 1 FAIL / 2 用法）。**0.105.x 未落 meta（落的是 self-check 递归门）**，
  v1 为 greenfield，charter §4.6 已如实对账。
- **过渡排期**：0.111.x 在 submit/prepare 接受面默认 warn + `--require-meta` 拒收；**0.113.0 翻硬拒收**
  并同时落地版本键控机械门（contract-audit/pack:check 断言），help 用 deprecation-style 前瞻标注。
- **探针 CLI 化（0.112.0）**：`verify probe --matrix` 16 向并集（开发席八向 + 评审席篡改八向含
  retired-key/resign-fv），RFC8032 确定性种子、离线、`--target sealed|workspace`。
- 门禁：unit 656 → **660**；contract-audit 130 → **133**（contract 12：meta PASS/FAIL/缺仓用法）；
  **ratchet 认账**：bundle 685,095 → 703,423（+18,328 B，meta 模块/命令/契约 12 与 charter 文档），
  显式 `node scripts/ratchet.mjs --write` 重设基线；cold/web 保持。
