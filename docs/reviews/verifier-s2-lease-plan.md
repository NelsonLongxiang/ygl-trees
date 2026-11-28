# S2 租约设计单：fencing、原子回交与中央 PG

> **状态：方案返修，待独立评审与 S2 专项立项批准；不是实现或公开 CLI 契约。**
> 承接 #205；对齐 [scale plan](verifier-scale-plan.md) §3/§7/§8 D1–D5、
> [既有条件方向复核](https://github.com/NelsonLongxiang/ygl-trees/issues/205#issuecomment-6892872716)。
> 本次仅修订设计，响应 [PR330 的 F1–F4](https://github.com/NelsonLongxiang/ygl-trees/pull/330#issuecomment-7237832327)。
> 不建表、不改 schema 版本/源码/CLI、不部署、不调度；设计评审通过不等于 S2 产品通过。

## 上下文

S0/S1 已有实例登记、历史导入与运行记录，但没有 S2 租约或执行回交。
旧方案仅核 node + expiry，无法区分同节点的两次领取：A 释放 L1 再领 L2，L1 的迟到结果会误用 L2。
另一个窗口是先检查租约、再写 run：接管或 retire 可插入两步之间。单语句 claim 只解决局部抢占，
不证明完整 fencing、认证、回交原子性或 PG 实现已成立。

S2 只约束注册表承认的执行资格与结果受理。**租约不保证失联旧进程物理停止，也不担保外部副作用 exactly-once**。
不同代次可能同时计算；只有符合以下协议的新结果可以受理。

## 决策（供专项设计审批冻结）

### 1. D1：中央 PG 是 S2 登记与受理的唯一写权威

- 正式 S2 的 instance/lease/operation receipt/run/audit/受理引用全部走**同一个中央 PG**。
  不双写、不静默回落 SQLite；连接不可达、缺 schema/绑定/可信会话时 fail-closed。
- SQLite 只承担 S0/S1 历史源、迁移/镜像/结构兼容和离线模型测试；SQLite 模式下 S2 租约与新回交明确拒绝。
  两侧 DDL 按九触点维护，不代表 SQLite 获得生产 S2 准入。
- 显式历史导入仍标记 historical，不授租约、不更新 S2 最新执行结果，不能作为绕过 fencing 的旁路。
  未知实例不得沿用 S1 的 create-or-reuse 自动创建或复活。
- **registry PG 与 checker target 分离**：注册表连接来自已绑定的受信配置；checker 仍只读显式冻结的 SQLite
  目标快照。registry 的 YGL_DB_URL 不穿透为 checker target；缺 target 时拒绝，不创建业务 SQLite fallback。
  慢执行/验签不长持数据库实例锁。

### 2. 持久领取代次、身份与状态

以下为待实现的数据语义，不声称是现有列。正式 schema 版本及迁移清单由 S2 专项冻结，完整走
[conventions §一九触点](../conventions.md#一加表九触点清单缺一即事故)。不提前创建 S4 packs 表。

| 对象 | 必要语义 |
|---|---|
| registry identity | 稳定受信 registry_id；恢复切换时保证旧执行权不被新库冒认，见第 9 节 |
| instance identity | 不可变 instance_id + incarnation；删除/重建同 id 不复用 incarnation，retired 不复活 |
| verifier_leases | 每实例唯一持久行：generation、holder、expires_at、claimed_at、claim_op_id、terminal_run_id；未领取时 holder 为空 |
| fencing tuple | registry_id + instance_id + incarnation + authenticated holder + generation；回交另绑定 attempt_id |
| operation receipt | 持久唯一 op_id，绑定认证主体、操作种类、请求参数摘要、原结果与产生代次，支持丢 ACK 对账 |
| run/受理引用 | 全局唯一 run_id；不可变执行 tuple、受理回执、已核验且可恢复的 blob 引用、发布状态 |

- generation 是 PG bigint，生命周期内只递增，**不靠时间生成**。JSON/JS 边界用十进制字符串/BigInt-safe 编码，
  禁止 Number 舍入；达到 bigint 上界时拒绝而不回绕。
- 第一次 claim 为新代次，之后每次新领取/过期接管都 generation + 1。
  release、retire、owner 变更、binding/执行权限变更也撤销当前代次并递增；**不删除租约行、不重置计数**。
  owner/binding 变化先撤销，变更后旧 holder 一律 stale；retire 后不能再 claim。
- renew 成功不换代，但仅允许精确当前 tuple 且未过期；不能复活过期代次。
- holder 来自可信调用边界认证主体，不从自报 node 或环境字符串推导权限；node/session 字符串、generation、
  payload hash 都**不是认证**。claimed_at 仅作诊断，不是 acquisition 身份。
- 一次 acquisition = 一次执行 attempt，最多一个 terminal run；同代次换 run_id 不能提交第二个最终结果。
  完成后若需重跑，必须重新 claim 新代次。
- 拟复用既有 events 审计能力保存不可变操作回执，并增加受控唯一操作键与查询索引（如需新列须纳入九触点）；
  受理 tuple/发布状态须落在 run 对应的持久受理元数据，不能只存客户端或 tmp。
  同实例锁下查询操作回执、变更状态、追加成功审计必须同事务；并发同 op_id 跨实例冲突依唯一约束安全拒绝。
  回执及代次 tombstone 在 S2 不删除；后续保留策略不得清空防重放身份。

### 3. 全入口共同锁序与线性化时刻

claim、renew、release、retire、owner/binding 权限变更、hand-back **共用同一实例锁协议**：

1. 在中央 PG 开事务，先按 instance_id 锁既有实例行 FOR UPDATE，校验不可变 identity/权限；
2. 再锁/条件修改 lease；最后写 operation receipt、run、audit 与 latest 投影（需要多实例时按稳定 id 升序）；
3. **全部必要锁取得后**，在最终条件写入中一次取 PG clock_timestamp() 为 t_decision；同一操作复用此 t；
4. 以 t_decision 决定资格并完成状态变更，持锁到 commit；异常 rollback，无部分成功。

不使用客户端墙钟、报告 judged_at、事务开始 now()/transaction_timestamp()，也不使用锁等待前的
statement_timestamp() 授权。条件有效为 expires_at > t_decision，**等于即过期**。
clock_timestamp 是中央 DB 墙钟信任边界，不承诺单调时钟；fence 单调性独立于时钟。

拟定租约 TTL 为有限整数秒 1–3600（默认 60），在专项批准前只是候选公共参数；零、负值、非整数、无穷与超界拒绝。
服务器用同一 t_decision 计算 expiry = t_decision + TTL，客户端不得传绝对 expiry/now。
renew 拟按 max(current_expiry, t_decision + TTL) 延长；重放同一 op_id 不重复延长。
此租约 TTL 与 D3 的草稿 TTL 7 天不是同一概念，不改 D3。

**成功语义**：资格检查/状态写入是锁后线性化点。该点有效、commit 前到期的操作可以成功，竞争 claim/retire
必须等锁并排在其后；不承诺到响应时租约仍有效。commit 失败不算成功。锁超时、55P03、deadlock 是 rc1 过程失败，
不是“抢不到”的 rc2；不降低并发或放宽断言把过程失败伪装成合法 loser。

### 4. claim / renew / release 与丢 ACK

以下命令形状为设计候选，不宣称当前 CLI 已支持：每条写请求必带稳定 op_id；renew/release/hand-back 必带完整 acquisition。
同 op_id 同认证主体/种类/参数摘要只能查询原操作结果，参数变化为 conflict，不能再执行一次。

- **claim**：仅 active 且无有效 holder/已过期、尚无 terminal run 的当前占有可被新请求领取；若上一代已有 terminal run，
  也可显式新 claim 作为下一次执行。按第 3 节先锁实例，再用单条条件 upsert 抢占并递增 generation。
  不是无锁 SELECT-then-INSERT；锁内读身份或回执不等于以读结果代替条件写入。
- **renew**：精确匹配 tuple、无 terminal run、expiry > t；否则 stale，不修改后继代次。
- **release**：精确匹配当前 tuple，清 holder、失效 expiry、generation + 1，保留持久行；迟到 release 对后继代次零影响。
  同 op_id 不再次加代次或释放；释放后资格已失效，旧写请求拒绝，原释放回执只能经第 6 节只读历史查询查回。
- **retire/owner/binding 变更**：共锁后撤销代次并写审计；unknown/非受准状态硬拒，不能在别的写面绕行。

锁后单语句 claim 的拟实现要点（PG 语义伪 SQL，非本次已实现语句）：

~~~sql
-- 已锁实例与既有 lease 后；实例无 lease 时仍由实例行锁保护首次插入。
WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS t)
INSERT INTO verifier_leases (instance_id, generation, holder, expires_at, claimed_at, claim_op_id)
SELECT :instance, 1, :authenticated_holder, t + :validated_ttl * interval '1 second', t, :op_id FROM decision
ON CONFLICT (instance_id) DO UPDATE SET
  generation = verifier_leases.generation + 1,
  holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at,
  claimed_at = EXCLUDED.claimed_at, claim_op_id = EXCLUDED.claim_op_id,
  terminal_run_id = NULL
WHERE verifier_leases.holder IS NULL
   OR verifier_leases.expires_at <= (SELECT t FROM decision)
   OR verifier_leases.terminal_run_id IS NOT NULL
RETURNING generation, holder, expires_at;
~~~

0 行 = 已有有效执行占有，rc2 busy；1 行 = 本次 claim 受理。还须同事务保存 op 回执与审计。
claim 丢 ACK 先按 op_id 查回原 acquisition，不发无标识 claim 猜结果。
原操作已过期/撤销时，查回只说明当时成功，当前 authority=false；不会把旧请求变成新租约。
renew 的同 op 重放不滑动 expiry；新的 op 仍需当前有效 acquisition。

### 5. hand-back：先纯验证，再原子受理

**慢验证在锁外**：复用 report import 的 payload/版本/封包签名/归档校验逻辑，提取为无成功发布副作用的共享接缝，
不能先执行会恢复 spec/写 reports 的整个 import 命令再核租约。
输入先放在受控、不可变内容寻址的持久 staging，校验后不再从可替换路径重读；冻结校验版本与内容 digest。
临时 tmp 不能成为成功 run 的唯一字节来源。

执行上下文必须匹配：registry/instance/incarnation、binding revision、pack 与版本、target revision/快照摘要、
spec_id/spec_version/内容指纹、engine_version、认证 executor、acquisition generation/attempt_id、payload_sha256、
archive_sha256 与签名身份。自洽 hash/有效签名不单独证明 executor、target 或 binding 真实匹配。

**同一受锁事务**按下列顺序执行，受理前再次核对应的不可变校验结果与上下文：

1. 认证与输入形状校验；读取纯验证结果。全局 run_id/op_id 冲突按不可变 tuple 比对，异内容/异实例/异身份为 conflict；
2. 按共同锁序取得实例与 lease，核 active/owner/binding 当前版本；
3. 在最终条件写入的 t_decision 核完整 fence 与 expiry；写 run、执行 tuple/持久证据引用、受理回执、audit，
   以及 instance latest 投影（现有未具备的列/投影必须在正式 schema 设计显式登记）；
4. 同事务设置本代 terminal_run_id，令它不可再受理另一个 terminal run，commit；任一写失败全部回滚。

拒绝优先级与候选 JSON reason（不是现有公开 CLI）：

| 顺序 | reason | 条件与副作用 |
|---|---|---|
| 0 | unauthorized / invalid | 调用方无权或输入非法；不泄露其他实例/holder，零受理写入 |
| 1 | conflict | run_id/op_id 已存在但不可变 tuple 不同，或同 acquisition 换 terminal run；不覆盖、不把它当 duplicate |
| 2 | invalid_evidence | payload/archive/签名/执行上下文不符；零 run/audit/latest |
| 3 | inactive | unknown/retired 或 binding/owner 权限不符；不创建、不复活 |
| 4 | stale_acquisition | 原 R1/R2 合并：不存在、holder/registry/incarnation/generation 不符、过期/撤销均是 stale；包含同 node ABA |

这些业务拒绝拟 rc2；不可达/存储/事务错误 rc1。新 hand-back 不设“先查到旧 run 就成功”的旁路：
即使 run_id 与旧结果相同，过期/撤销/retire 后的新写请求仍拒绝；**历史只读查回**走第 6 节。
诊断失败可经 stderr 或独立遥测留痕，但不得当已接受审计；失败后零受理 run/audit/latest。

受理 commit 后可做条件 release，必须精确匹配原 acquisition；若租约已换代，它是零影响，绝不能删除后继租约。
release 失败不回滚已 commit 的 run，返回“accepted、cleanup pending”的真实状态，按原 release op_id 对账；
terminal_run_id 已阻止本代第二次终态受理，不靠释放成功与否决定结果唯一性。

### 6. 重复、ACK 丢失与历史回执

不可变 run_id 全局唯一，完整 tuple 相同才是同一结果；不同实例同时争同 id，由唯一约束令败者事务回滚为 conflict，
run/audit 不得归错实例。一个 acquisition 只有一个 terminal run；无论是否换 run_id 都不能绕过。

- **写操作重放**：同 op_id/主体/参数摘要且当前资格仍有效时返回原 commit 回执（duplicate），不追加审计、不刷新 latest。
  资格已失效则写入口给 stale/inactive，不把旧成功当新资格；结果未知时不得盲目重做。
- **历史查询**：另设只读 receipt lookup（具体 CLI 命名随专项冻结），认证并按当前读权限查原 op_id/run_id 与完整 tuple。
  已过期/换代/retire 后仍可报告“当时已接受”，返回 historical=true、authority=false；不续租、不改 latest、不追加 audit。
  查询可用不等于仍有写权限；知道 digest 或旧 node 名不授查询权。
- 同 run_id 换 digest/身份，或同 op_id 换参数，永远 conflict，不覆盖历史。
- claim/renew/release 丢 ACK 同样先查历史回执；旧 op 的查回不推进代次、不延时、不复活释放的代次。

### 7. Blob、数据库与崩溃恢复

PG 与文件系统不是一个原子资源。拟定最小协议：

1. **stage**：纯验证的字节存入耐久、受控、内容寻址 store，hash 校验并完成持久化确认；DB commit 前须有可恢复引用。
   路径输入沿用已交付安全边界，不把自报 run/spec id 直接拼成任意路径。
2. **commit**：按第 5 节原子写 accepted run/audit/receipt/latest 的受理引用；不依赖 tmp、不先发布成功导航。
3. **publish**：commit 后用已 commit 引用幂等生成可重建导航/导出，持久记录 pending/ready 状态。
   ready 才声称报告可导航；pending 不说“未受理”，也不说“完整交付就绪”。

| 故障点 | 必须保持的事实与恢复 |
|---|---|
| 纯验证/stage 失败 | 零受理 run/audit/latest；保留唯一原件，不发布 success |
| run INSERT 后/audit INSERT 后/commit 失败 | 事务全回滚；staged blob 未发布，S2 不清理它 |
| commit 后、响应前丢 ACK | receipt lookup 返回既有 commit；不得重跑 checker 或追加另一个 run |
| commit 后导航/导出失败 | accepted + publish_pending；从持久引用显式幂等恢复导航，不重受理，不伪称 ready |
| 确认 commit 后证据字节不可读 | 标记 evidence_unavailable，不生成“有证据的成功”导航；保留 run/审计身份，恢复字节后重验，不覆盖结果 |

发布恢复状态/操作回执/tuple 元数据都是正式 schema 设计的一部分，不能偷偷放在进程内或 tmp。
retention 不删除 pending/恢复引用需要的字节；本片不新建后台恢复调度平台，也不自动清孤儿或唯一原件。

### 8. Retention：保留 D3，执行属于 S3

- D3 已定 **K = 20**，不写“随 S2 实测调整”。草稿 TTL 7 天、SLA 3 倍、负责人活跃配额 50 仍照既定裁定。
- 每实例保留最近 K 次、每次结论翻转的那一次、每个发布对应的那一次；其他运行只留 sha 指针。
- **哈希只证身份、不能还原内容**：字节删除后不能靠 sha 重建报告；需要原件必须在删除前纳入 keep-set。
- **keep-set 在删除前选定并持久落库**，含 pending 发布/恢复的必要引用；内容寻址去重的共享 blob 有任一保留引用就不得删。
- 本文只冻结接口约束，**retention 执行、生命周期 TTL 与删除是 scale plan §7 的 S3 工作**。
  S2 不授删除权、不清孤儿，不因租约释放/备份恢复删除报告或防重放身份。

### 9. 备份、迁移与恢复边界

DDL/升级/实体/export/mirror/stats 等九触点必须同步设计。不能“只导结构、丢掉代次”再声称互斥语义往返不变。
同 registry 的无回退恢复须保全 generation/incarnation/操作回执/terminal 约束；
若恢复旧快照或无法证明 fence 高水位没有回退，**旧 registry 写入与签发停止**，由受控恢复流程采用全新、永不复用的
registry incarnation，旧 acquisition 全失效；禁止两个 registry 权威并写。未完成恢复裁核前租约写面 fail-closed。
SQLite 历史数据迁移到 PG 不携带有效租约，旧历史 run 显式 historical；备份不是向新执行者转授凭证的机制。

## 后果与交付门

### 正面与代价

持久 fence 拒绝同 node ABA；实例行锁封住 retire/接管与回交间隙；锁后 PG 时钟避免客户端快钟和旧事务时间授资格。
代价是同实例短事务串行、持久 op 回执/受理元数据与发布恢复状态；正式实现须在专项 schema 中明确登记这些成本，
不能把本设计当“只加四列”的承诺。不同实例及慢 checker 执行不被全局串行。

### 必须覆盖的可执行正反例

| 判据 | 隔离场景及期望 | 反向变异必须红 |
|---|---|---|
| C1 | 至少 8 条独立真 PG 连接同实例竞争一个 winner；不同实例可并行；busy 与锁错误区分 | 改成无锁 SELECT-then-INSERT |
| C2 | 同 node release→reclaim、过期接管、A→B→A；旧 renew/release/hand-back 零影响，含 >2^53 generation 与重建 identity | 仅比 node；删除行清零；Number 编码 |
| C3 | A 排队等锁，B 使 expiry 到边界后放锁；A 按锁后 t 拒绝；expiry=t 失效、TTL0/负/超界拒绝 | 客户端快钟；transaction_timestamp；锁前时间 |
| C4 | renew/claim/retire/owner/binding 在回交前后真实交错；锁后检查有效但 commit 延后过期仍按本协议成功 | 各入口不共锁；分离 precheck 与 INSERT |
| C5 | run 后、audit 后、commit 失败注入均零受理残留；同run异digest/跨实例冲突；同代次换run拒绝 | run/audit 分事务；prior-first 绕 stale |
| C6 | claim/renew/release/run 丢 ACK；有效重放一次、失效后只读查回 historical/authority=false；不加audit不刷latest不扩权 | 旧op重试变新claim；renew重放延时 |
| C7 | 真 payload/archive/签名/target/binding/executor/acquisition 绑定；验证后文件替换；stage失败/commit后导航失败恢复 | 可变路径重读；先副作用import再核租约 |
| C8 | 中央PG registry + 冻结SQLite checker 全链、原生CLI和sealed包；连接/缺schema/错target脱敏拒绝且无回落 | SQLite写租约；YGL_DB_URL当checker目标 |
| C9 | 备份完整保留高水位与回执；旧快照恢复必须换registry incarnation；S3才执行retention | 只导结构清代次；两个权威同时签发 |

以上是实现验收要求，不是本次测试结果。设计模型只能检验协议反例，不替代真实 PG、CLI、sealed、完整 pnpm test、OPS
和发布后复验。保留本次 FAIL 与原审计，不用新文档抹去旧反例。

### 本次未实现与审批边界

本 PR 只交设计；schema、服务、命令形状、TTL 候选参数、具体错误 JSON 与共享校验接缝均待专项审批后实施。
模型通过只说明该模型断言成立，不授认证、租约服务、PG/跨平台或产品 S2 PASS。
专项批准后才按分支/精确 SHA 非作者代码复核/九触点/真实 PG 负例/完整门禁/OPS/发布复验交付。
S3 删除/配额/巡检、S4 pack 解析分发、S5 收仓、真实调度、#176 排序终裁均不在本片。
