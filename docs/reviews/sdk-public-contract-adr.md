# ADR（提案）：统一公开契约与最小类型化 CLI client

- 状态：**PROPOSED / DESIGN ONLY**；Refs #289、#296；事务配套见 #297。
- 本 PR 只新增本方案及评审索引，不改产品代码、包导出、CLI 或权限。
- 即使设计获评审或文档合入，也不表示新接口已经存在、稳定承诺已经生效或获准安装/发布。
- 事实基线：master `b5e19ded85780f22e74b9055d1e9fc18e48a337c`；源码包版本 0.129.0，不据此声明 npm 已发布。

## 上下文

#289 已收敛的是“一套原生事实/契约/事务权威”和责任边界，不是一份已批准的 API。
#296 要解决消费者各自维护子进程、版本钉住、JSON/rc 解释，以及插件依赖内部 dist 的成本。
已有 ygl-workspace/1 和 #285 owner 生命周期必须复用；SDK 不另造状态机或业务授权。

### 现行面与本提案严格分开

| 面 | 固定基线的现行行为 | 本 ADR 提议，尚未实现 |
|---|---|---|
| 发布面 | main 导向 CLI library；无统一 SDK exports/types；library 导出 main/usage/loadBundle 等 | 同一 ygl-trees 发布单元增加独立 SDK 子入口与 schema 目录，不新增平级基础设施包 |
| 机器调用 | CLI --json、snake_case、按动作解释 rc | 逐动作 schema + 客户端类型 + 能力清单来自同一事实源 |
| 受管插件 | ygl-workspace/1，env.orm 借用 ORM、调用局部结果与可等待清理 | 注入窄业务 capability，复用原 owner，不向公共 API 暴露 DataSource |
| 复合写/收据 | 原生 runTx/审计、内容去重可复用；未有本方案的统一收据查询与复合动作 | #297 提供一个原生工件+关系+收据纵片；不是多次 CLI 写的串联 |
| MCP | 显式动作白名单映射 CLI | 白名单不扩；覆盖子集复用相同 schema，不变成 SDK 权限镜像 |
| verifier | CLI 唯一执行面；run rc0 可包含 FAIL | 保留原语义，不发布可 import 的 runVerify 引擎 SDK |

固定源码依据见文末 S1–S8。本次仅源码阅读，未执行 CLI、安装、构建或产品测试。

## 决策（供非作者评审的可执行提案）

### D1. 单一事实源与发布形态

选择 **同包、增量子入口**：拟新增 `ygl-trees/sdk` 与 `ygl-trees/sdk/schemas/*`。
二者目前不存在；这是提交评审的命名，不是可用 import 示例。首片不新增 HTTP 服务或独立 retouch-sdk。

拟由一份版本化动作清单生成/校验：请求 schema、响应 schema、TypeScript 声明、动作/入口/backend 矩阵、
每动作 rc 与错误解释表。schema 采用 JSON Schema 2020-12；请求闭集拒未知字段，响应允许非破坏性附加字段，
但已知字段必需性、类型、null/缺省和枚举不可无声放宽。schema 文件可离线读取，type-only import 不启库。

拟定契约身份 `ygl-public/1.0`；这是 SDK 公共动作契约，**不是** verify 的 contract_version 1.1/1.2/1.3。
每份 schema 有稳定 id 和内容 SHA-256。改变已发布语义/字段类型/删除字段/收紧既有输入属于破坏性变更；
新增可选响应字段或独立动作可走兼容版本，但必须有旧消费者语料。TypeScript 类型从 schema 同步，不手抄两份真相。

本 ADR 不立即加入 package.json 的 exports 围栏。实施时先给 legacy main/已知深层消费者兼容表，
再以可评审的增量映射开放子入口；不能“为了 SDK”立即封禁原可加载路径。
内部 dist 路径不会因此获得长期公共承诺，现有精确钉版也不因本文自动解除。

### D2. 明确首片范围，而非类型化所有命令

首片读动作选以下 **七个**；所有调用均使用 --json，已有 CLI 输出形状不改。
动作 id 是新契约名，右列是现行 CLI 对照；不把 client 方法误认为 CLI 已有动词。

| 拟动作 id | 请求必需字段（另含显式调用作用域） | 现行 CLI 对照与响应类型 |
|---|---|---|
| project.show | project 名称 | project show，显式项目；ProjectShow={project,queries,claims,selection_source}，不是裸 Project |
| research.source.show | project、source_id | research source show；SourceShow，以现行 handler 完整输出为冻结起点 |
| research.evidence.show | project、evidence_id | research evidence show；EvidenceShow 含 source 对象与 claims 数组 |
| research.claim.show | project、claim_id | research claim show；ClaimShow 含 evidence 数组、可选 superseded_by |
| produce.show | project、artifact_id | produce show；ArtifactDetail，含原生 version/content/meta 等实际字段 |
| task.list | project；可选 status/owner | task list；TaskView[]，是工件 meta 投影，不另造 task show |
| rel.list | src 或 dst 至少其一；可选 rel | rel list；RelationView[]，src/dst/rel/显示名；保留最新 200 条窗口 |

rel 首片仅允许 source/evidence/claim/artifact 的精确原生引用；project 不是现行 rel 引用类型，不新增它；不支持需隐式 tree 选择的 node 引用。
project 参数即使某动作不使用，也不能被解释成访问授权；rel 的现行作用域行为必须在动作 schema 单独写清，
若与此窄请求不能无损映射则报 unsupported，不静默扩大查询。Task owner 过滤同样不是角色授权。
SourceShow、ArtifactDetail、TaskView 的完整字段、optional/null、排序与旧行默认值，实施前必须从
相同基线 handler + schema + 真实黄金 JSON 固定；未经黄金语料的类型不能被宣称已交付。

首片推迟 source/evidence/claim list/search、project list、produce list、node/tree、任意写命令及完整 verify 类型化。
它们现有 CLI 照常可用；“推迟 SDK 类型化”不等于删除 CLI 能力。

另外预留三个 **待实现** 的公开动作：

| 拟动作 | 拟入口 | 首片可宣布支持的条件 |
|---|---|---|
| sdk.describe | sdk describe --json | 静态契约清单/schema摘要/动作矩阵从发布包生成，纯查询不启业务库 |
| request.receipt.show | sdk receipt show --request <JSON文件> --json | #297 已提供原生收据存储、查询、保留/缺失语义及黄金输出 |
| artifact.publish | SDK client 与受管插件 capability；CLI 准确动词由 #297 纵片设计确认 | experimental：同事务实现及schema可用；stable：非作者故障矩阵与双消费者证据完成 |

这些入口均未存在；实现 PR 不得只登记 capability 而无实现。SDK 读/describe 可以分片交付，
receipt/publish 在相应阶段未完成时必须标 not_supported；实现后先作为 experimental 能力供两消费者验证，V09–V12 通过后才可标 stable。不能要求 stable 才能参加验收而形成循环，也不能把空实现当支持或宣称 #296 全部完成。

### D3. 客户端与进程观测边界

拟 client 只提供上表动作的类型化调用，不提供任意 shell、SQL、内部模块 import 或原始事务回调。
构造参数必须显式包含 executable（或受支持 JS 入口及 Node executable）、cwd、workspace 绝对根、
backend、session_id；各项目动作还必须有 project。客户端不自动调用 project use，不写父进程环境。

安装身份的 expected 必须来自调用方既有获准安装/冻结绑定及其可核查清单，不反从待验 describe 的自报值构造。
身份范围覆盖实际 Node executable、JS/CLI 入口、必要的完整 bundle 分块、schema 和会改变执行语义的运行时依赖/加载配置；
仅入口路径、package version 或 schema 摘要相同不代表安装内容相同。安装清单的具体算法/格式可留实施，覆盖范围与独立来源不可省略。
首片只支持有可信机制保持上述范围在 describe、装载和动作完成全程受控不可变的安装；可用机制须在实施时给证据，
不能把文件权限名称、一次路径检查或前后 hash 当保证。Node/入口/分块/解析到的加载目标必须是同一获准冻结范围。
正常升级、路径重定向、符号链接/加载解析变化或任何可影响执行字节的变化都使本次绑定失效；不得静默重信任新安装。
无法证明同一稳定内容（包括不能排除 ABA）时，在启动业务动作前拒绝，并记录身份观察 unknown/unsupported；
已经提交后才发现的异常仍按提交知识 unknown 对账，不倒推未提交。不得为实现本保证自行复制、安装或加锁用户环境。

子进程用 argv 数组、shell=false。继承必要操作系统启动环境，但删除可改变 ygl 落点/选择的继承配置，
按显式作用域重建已登记环境键；依赖 caller 明确提供的 host-approved 环境/配置引用传 PG 连接，
秘密不进 argv、错误、日志或能力摘要。不得搜索本机凭据。PG 能力不满足不得回落 SQLite。
如现 CLI 无法无歧义表达指定目标，报 unsupported，不能猜测默认 home/最后选择。

client 默认超时建议 30 秒，stdout/stderr 各 64 MiB 上限，可显式下调/调整；这些是新 client 的有界默认值，
不是现 CLI 性能承诺。达到上限保留 truncation 事实并停止采集/终止子进程；最终退出事实仍须收集。
取消/终止/截断/解码错误/JSON 失败不能推断未提交。不会自动安装、升级、网络获取或默认重试写操作。

客户端局部结果包装与原 CLI payload 分层：

| 局部类型 | 必须保留 | 不能偷换 |
|---|---|---|
| ProcessObservation | rc（可空）、signal、timeout/cancel、stdout/stderr 完整性、decode/parse 状态 | 没读到完整 JSON 不等于未执行 |
| ActionPayload | 原 snake_case 对象/数组，逐动作 schema 校验 | 不强迫 CLI 旧输出统一 envelope，不丢 duplicate 或 null |
| DomainOutcome | 按动作解释判定；verify 将来接入仍以 overall/summary 等为准 | rc0 不自动等于 PASS 或业务完成 |
| CommitKnowledge | committed / not_committed / unknown；只依据该动作可证明的原生收据/拒写证据 | rc1、cleanup error、timeout 不自动等于 rolled_back |

上述枚举是新 client 提案，不回写已有 CLI。schema 无法校验的完整输出应报 protocol_invalid，保留观察事实；
无可靠提交证据时 commit knowledge=unknown。只读动作不应捏造事务提交字段。

### D4. 能力协商不是只看 semver

sdk.describe 的拟响应包含 contract_id/version、schema ids+sha256、package version、
动作 id/version、入口（cli/client/managed-plugin）、backend 支持矩阵及对应 rc/错误表引用。
**静态声明**仅说明发布包的能力；不宣称已连接 workspace、PG schema 可用或业务授权通过。

能力观测只对 D3 的同一获准冻结安装有效，不授信其他同声明安装；保存观测所绑定的安装身份范围及独立 expected 引用。
业务调用前核该绑定仍有效、实际启动/加载目标仍属同一受控不可变范围；失效或不能证实则拒绝，不自动重跑 describe 后重新授信。
客户端在业务动作前核契约主版本、所需动作/入口/backend与schema摘要；不兼容先拒绝，
不靠“版本号足够大”放行。workspace 实际能力由原生服务在业务写前核；失败不得回退其他 backend。
“业务零写入”与 CLI 启动审计/锁/清理可能写入分开测，不宣称整个进程绝对零写。

错误类别建议固定为 usage、not_found、unsupported、version_conflict、intent_conflict、
runtime_error、protocol_invalid；进程未知另在 ProcessObservation/CommitKnowledge 表达。
这是新契约的分类，不改旧 CLI 的 {error:string} 文案/rc。
无法可靠从旧响应确定细类时保留 runtime_error 或 unknown，不按英文错误字符串猜“已回滚”。

### D5. 与 #297 的冻结边界

本 ADR 冻结**需要交换什么与责任**；#297 冻结具体存储、规范化与同事务实现，不把两张整票互相等全部完成。

| 接缝 | #296 合同责任 | #297 实现/纵片责任 |
|---|---|---|
| NativeRef / ExpectedRef | workspace/backend、project、kind、原生 ID；expected tag 为 version / content_sha256，禁止无声 latest | 每个受支持 kind 的有效版本/摘要算法、同事务校验；无可验证 token 的 kind 显式 unsupported |
| RequestIdentity | workspace/backend 原生归属、project（适用时）、namespace、operation、request_key；不是仅本地路径/进程 ID | 稳定目标身份、唯一性约束、并发竞争与保留策略；未有稳定归属先不宣称跨会话重放 |
| Intent | intent_schema_id/version 与 canonicalization_id/version、intent_sha256；确切字段集包括 expected refs | 规范化算法、版本及测试向量；同 key 同 intent 重放，异 intent 冲突；不得只用内容去重替代 |
| Receipt | request identity、intent digest、commit_state、result refs、replayed、原 expected refs、保留状态 | 与业务变更同事务持久化；found / not_found / expired 查询语义，不把查无记录当未提交证明 |
| artifact.publish | 仅一个受支持的结构化工件+关系动作；无 arbitrary SQL/JS callback | 创建/新版本更新选择、允许关系种类/端点、期望校验、审计、收据同事务；准确 CLI 入口与 schema 在实现前同评审 |
| Owner / outcome | 窄注入 capability；不授 close/DataSource；提交/发布/清理分列 | 复用 ygl-workspace/1 / #285 owner；回滚无半套工件/关系/收据，提交后事件与收据事实一致 |

Receipt 的 commit_state 仅在 found 且原生记录确证时为 committed；not_found/expired/读取失败保持 unknown，
不要求实现伪造 not_committed。原生在副作用前确定拒写时，才可返回本请求 not_committed 的明确证据。
原 key 的历史成功只恢复事实，**不返回当前 allow_execute 或业务授权**。

工件版本与内容摘要不是任意 kind 通用字段；禁止以 schema fingerprint、展示标题或时间戳充当期望内容版本。
#297 负责规范化、request key TTL、storage/index、故障注入和 PG 能力；这些子项未完成前不能启用 publish。
本 ADR 不定无限保留或跨系统 exactly-once，不承诺 DB+文件+第三方原子性。

### D6. 受管插件、MCP 与 verifier 的边界

外部 client 只经受支持 CLI；进程内插件借宿主注入的 capability 并与 CLI 内建处理器共享业务服务，
不在持锁插件里再启动同 home 的 CLI。插件不能关别人 owner，也不能积累跨实例全局结果。
runTx 可能重试忙锁事务体；公共 capability 不暴露事务回调，内部重试体不得夹付费请求、发信或文件发布。

MCP 仍为 closed allowlist：SDK 新动作不自动注册 MCP，破坏/管理面继续排除；
同一允许动作的 schema/语义一致，不要求每个 transport 覆盖所有动作。
verifier 继续 CLI 单一执行面、禁止直调 runVerify；verify run rc0=过程结束（FAIL 也可0），
prepare ready 才0，其他动作按原表；不以通用 client 成功替代判定或 charter。

### D7. 兼容、迁移与启用门

1. 设计文档合入不使新公开契约生效；实现、发布、安装和消费切换有独立门。
2. 对既有 CLI 不改 snake_case、既有 payload/rc、参数默认/选择逻辑；typed client 要更窄时在自己请求层拒绝，不能悄悄改老 CLI。
3. exports/types/schema 必须在开发入口与 bundle/发布包同时可用；离线 descriptor/type import 不启业务库。
4. known deep-import 消费者先盘点；retouch 保留精确钉版直至迁移验收，未来封禁路径另给替代与窗口，不能趁增量SDK发布暗删。
5. 分片顺序：契约/describe/schema → 七读取 client → #297 receipt/publish → retouch + 原生 research/task 同合同验收。
6. 描述未支持动作需 not_supported；读片可交不代表写片/#296全项已交。移除旧适配前需两消费者证据与兼容回归，不把单领域成功称通用已验收。
7. 任何历史字段缺失/旧schema不识别时明确不支持或unknown，不造默认版本、不自动迁移或升级。

### D8. 验收标准与证据门（当前全部 NOT_RUN）

| ID | 实施 PR 必交证据与正反例 | 通过标准 |
|---|---|---|
| V01 | schema/TS/describe/CLI/client/插件/MCP许可子集一致性；故意改一字段 | 生成或校验能报漂移；旧snake_case/optional/null语料不变 |
| V02 | 空home type import/describe/help/version，开发与bundle/包入口 | 不启业务库；启动审计有写另声明，不能靠源码通读报PASS |
| V03 | 两home/project/session并发、A失败清理、继承环境污染 | 落点/输出/close互不影响，PG不落SQLite |
| V04 | 空格/中文/短横/重复旗标/--/恶意文本 | argv数据，不进shell；窄请求不扩旧CLI行为 |
| V05 | 七读动作真实黄金JSON及缺ID/跨项目/空列表/null/坏行 | DTO完整，rc与payload保持；关系窗口不伪称全量 |
| V06 | rc0 FAIL、未ready、NEEDS-MATERIAL、ERROR及未知格式 | 进程与领域判定分离；不生成通用PASS |
| V07 | timeout/中断/截断/解析坏、commit后丢响应、清理rc1 | unknown可查原key，不自动写重试，不伪称回滚 |
| V08 | 缺能力/版本/backend；安装 A/B 声明相同但 Node/入口/分块等字节不同；describe A 后路径换为 B；同字节回换但缺不可变保证（ABA） | 每例记录独立 expected 清单、观测身份、实际启动目标、拒绝点及业务状态前后证据；不匹配/稳定性无法证实均在业务动作启动前拒绝，不重新授信；审计/锁副作用独立核 |
| V09 | #297同key顺序/并发同intent；异intent；相同内容不同key | 唯一工件关系收据/重放与冲突符合合同，不把内容去重代请求幂等 |
| V10 | expected竞争、工件后/关系后/收据前失败与commit后失联 | 版本冲突不覆盖；原生事务无半套；收据恢复已提交事实 |
| V11 | SQLite/声明支持的真PG、忙锁重试计数 | 无外部IO重做；缺PG腿明确NOT_RUN不能报跨backend通过 |
| V12 | retouch准确引用与research/task另一语义真实接入 | 同schema/服务合同，两个真实消费者，不伪造第二产品 |
| V13 | 关高级封装/删缓存/任一步中断，从原生引用恢复 | 无外层权威账本，仍区分已发生/未知/允许下一步 |
| V14 | 既有完整门、包内入口/类型、旧钉版与非作者同SHA复核 | 实施时跑项目正式门，不以本次文档检查替代 |

本设计 PR 仅检查文档结构、链接/索引与文档限定 diff；install/build/运行测试 **NOT_RUN**。
实施 PR 仍须遵循仓库正式完整门。本次窄授权不改正式测试政策。

### D9. 仍需属主决定的业务授权点

以下**不阻塞本设计提案提交，也不在此替属主裁定**：

- 哪个可信主体能代表业务提交/接受/外部执行，以及证据/期望版本对应哪一步授权；SDK身份与scope不是授权引擎。
- 如要把历史receipt升级为当前执行许可，或自动执行外部动作/推进业务，必须另提业务政策决定；本提案建议不做。
- 如切换要求立即打断现有消费者、缩短业务证据保留到影响对账，维护线必须先给影响/替代/窗口提案，再由属主决定风险接受。
- 安装/生产/合并/发版不在本票授权，本票作者不合并；任何要求变更verifier charter/MCP权限的提案另行提交，不暗改本文底线。

包名/动作命名、schema/错误分类、最小读取集合和#297技术机制是本ADR给维护线评审的提案，
不是请属主逐项替工程设计，也不是既定业务授权。若评审要变更本文选项，改文档并绑新head复核。

## 后果

- 正向：消费者不再各自猜rc/JSON和internal dist；原生生命周期/事实权威与transport许可范围保持。
- 成本：发布包增加schema/types与黄金语料维护；首片只覆盖七读取，未覆盖动作仍需既有CLI适配。
- 兼容成本：保留legacy入口与钉版迁移一段时间，不能立刻用exports封死所有内部路径。
- 依赖：receipt/publish依#297的稳定身份/意图/版本/保留/事务实现；未完成必须显式未支持。
- 推迟：全量CLI类型化、HTTP、调度、自动跨项目迁移、任意SQL、外部provider重试、凭据管理与跨系统原子性。
- 验收与生效分离：设计评审可PASS，运行仍NOT_RUN；文档合入不关闭#296/#289，也不声称#297已交付。

### 备选与不选理由

| 备选 | 不选理由 |
|---|---|
| 直接export内部writes/DataSource/runVerify | 绑定内部实现/关闭权；verifier违背CLI唯一执行面；同名不等于公共契约 |
| 新平级SDK服务/HTTP/领域账本 | 重复事实/事务权威与部署成本，超过首片 |
| 一次性统一所有CLI输出envelope | 破坏冻结snake_case/动作payload，隐藏verify rc语义 |
| 先全量typed命令再谈消费者 | 范围膨胀；选七读+一个写纵片更可验 |
| 每个transport另做一套 | schema/错误/事务漂移，MCP权限无声扩散 |

### 固定证据导航

这些链接为本提案的现状依据，不是运行测试回执；不引用他席私有目录。

- S1：[公开包入口](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/package.json)、[CLI library](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/apps/cli/index.ts#L1-L4)。
- S2：[ygl-workspace/1与解析边界](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/docs/plugin-authoring.md#L61-L98)、[owner借用/关闭权](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/core/database/src/scoped-orm.ts#L7-L26)。
- S3：[project show](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/produce/src/project-cmds.ts#L353-L369)、[工件show/task路由](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/produce/src/produce-cmds.ts#L17-L52)。
- S4：[evidence DTO](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/pipeline/src/cmds.ts#L886-L909)、[claim DTO](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/pipeline/src/cmds.ts#L1416-L1439)、[rel窗口](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/ops/tools/src/rels.ts#L323-L355)。
- S5：[MCP内部观测与白名单](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/ops/tools/src/mcp.ts#L42-L84)。
- S6：[事务重试/提交后事件](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/pipeline/src/writes.ts#L34-L78)、[清理可能已提交](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/apps/cli/src/workspace-invocation.ts#L41-L53)。
- S7：[verifier SDK边界](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/docs/reviews/verifier-sdk-plan.md#L13-L46)。
- S8：[#289收敛](https://github.com/NelsonLongxiang/ygl-trees/issues/289#issuecomment-7032698670)、[#296首片与顺序](https://github.com/NelsonLongxiang/ygl-trees/issues/296)、[#297事务子项](https://github.com/NelsonLongxiang/ygl-trees/issues/297)。
