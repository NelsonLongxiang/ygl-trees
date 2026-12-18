# ADR #297：首片原生派生工件事务与持久请求收据

> **PROPOSED / 仅设计，不是现有 API、实现 PASS 或实施/迁移/发布授权。**
> Refs [#297](https://github.com/NelsonLongxiang/ygl-trees/issues/297)、[#296](https://github.com/NelsonLongxiang/ygl-trees/issues/296)。
> 调查基线：master `b5e19ded85780f22e74b9055d1e9fc18e48a337c`；树 `479964a49f695ec42e4d6fbbde78688ee9cac4bc`。

## 上下文

[#289 的收敛](https://github.com/NelsonLongxiang/ygl-trees/issues/289#issuecomment-7032698670) 把统一 SDK 公开合同归 #296，复合事务/期望版本/请求收据归 #297。
本稿复用 #297 八组故障标准与 #296 静态盘点，不再提交一份“可准备什么”的矩阵，而选择一条可被否决、替换和实现的首片合同。
已读取[#296设计PR339](https://github.com/NelsonLongxiang/ygl-trees/pull/339)：初读 head `03f26ae1c61f04b9090873956064eb616cb1266f` / tree `c7b75e93b35a70553231d8855dfdb684d57f3520`；该PR现已以 head `c4a11d8e26e439914c8850cd98ad58f9f123681d` 合入 master（merge `5660343bf7c7546f2068843a645281df9d8e988e` / tree `600f115d007d5ed618e7b9aac9786797ab96d3a3`）。两稿仍为设计，设计合入非接口已生效。
本稿消费PR339的公开分层与接缝并在D9列出对齐；CLI/SDK最终方法绑定及schema黄金仍须实施前同评审。二者不能凭彼此草案宣称已接受。
PR339旧头03f26的[非作者评审7273696660](https://github.com/NelsonLongxiang/ygl-trees/pull/339#issuecomment-7273696660)为REQUEST_CHANGES（B1安装身份expected、覆盖范围、describe与真实调用同安装绑定待修），保留为历史。其B1设计返修已随c4a11d8e合入并经非作者增量PASS（[7328011228](https://github.com/NelsonLongxiang/ygl-trees/pull/339#issuecomment-7328011228)）；**设计已返修，安装绑定实施验收仍NOT_RUN**。本稿不以设计合入视为B1实施闭合，D9列其依赖。

### 现有能力与缺口

- [runTx / logEvent](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/pipeline/src/writes.ts#L34-L126) 已有事务内审计、提交后总线与内容去重。
  SQLite writer reservation 在业务 callback 前；忙锁可导致最多额外四次事务尝试，**不是 callback 必然被调用五次**。
- [artifactAdd](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/research/pipeline/src/writes.ts#L1195-L1222) 按 project/kind/title 追加 version；旧入口不具备本稿的期望头检查或通用请求收据。
- [关系服务](https://github.com/NelsonLongxiang/ygl-trees/blob/b5e19ded85780f22e74b9055d1e9fc18e48a337c/packages/ops/tools/src/rels.ts) 已有原生 relations；不能在外层另建领域状态账本。
- [#285 受管生命周期](../../plugin-authoring.md#受管-orm资源协议) 已有 owner、quiesce/drain/await close 和调用局部结果发布。
  成功事务后 cleanup 失败能使 rc0 变 rc1；“返回失败”不是“事务回滚”。
- [retouch #24](https://github.com/NelsonLongxiang/ecom-retouch-flow/issues/24) 已有领域请求算法与精确媒体/上下文引用；它仍钉发行版本。
  既有领域实现不是所有 ygl 写入口均有通用收据的证明；本稿不改其业务验收或立即升级消费者。

## 决策（D1–D8曾获固定头设计PASS；D2A为已接受G2合同落稿，增量待复核）

### D1. 首片只做一个封闭动作，不提供任意事务 callback

选择**追加派生工件并关联一个已存在工件**：创建一个原生 artifact 新版本、写入一条原生 `derived-from` 关系、写审计及持久请求收据，在同一 SQLite 事务完成。
概念操作标识 `artifact.append-derived/v1`对应PR339公共能力槽`artifact.publish`：publish仅指原生工件登记，不是文件或第三方发布。查询对应其`request.receipt.show`槽；准确CLI动词/argv待同评审，均未存在。

- 输入限定一个 active project、一个输出 series（kind/title）、一个 parent artifact 精确引用、输出 content/format。
  首片 kind 固定 `note`、format 固定 `markdown`；不修改 task 状态、claim 裁决、verifier run、grant、接受或发布状态。
- 工件仍在 artifacts，关系仍在 relations，审计仍在 events。新 receipt 是技术幂等索引，不承载领域进度/业务接受状态；不得成为第二套任务权威。
- 不导出 DataSource、EntityManager、任意 SQL、函数 callback 或内部 dist 路径作公共合同。
  公共 handler 调用一个受控服务；事务内 helper 接收当前 manager，由应用组合，禁止调用已自行开事务的 artifactAdd/relAdd 再拼成“整体原子”。
- 沿用当前 artifact version 规则；新动作的受控 helper 复用字段校验/版本分配/审计语义。
  旧 CLI 原样保留，不因新动作暗改所有历史写入口。schema、迁移和 helper 抽取均留后续实施 PR。

**为何不先选 retouch 派发**：那会把外部发送、grant 和领域状态机混入通用底座；本片只登记领域已准备好的文本/引用。
retouch 迁移首片是登记其已有上下文说明/媒体描述工件与原生 parent，不调用图像 API、不派发、不接受成品。
research/task 消费者把研究摘要追加为 note，并关联已有 task artifact；两者均是本动作，但领域完成判据不同。

### D2. 显式目标与稳定请求身份

下列字段为拟议服务 DTO，**不是 #296 已定 DTO**。所有公共键为 snake_case。

| 输入 | 语义与拒绝边界 |
|---|---|
| contract_id | 固定本动作语义版本；能力协商须明确声明支持，不能仅凭 semver 放行 |
| workspace_id / backend / database_incarnation | 服务读取的原生持久身份，调用者必须提交完全匹配值；backend 首片仅 sqlite |
| project_id | 原生 project 精确 ID，不接受隐式当前 project/name 查找；归档项目拒绝 |
| namespace | 受信适配入口所绑定的调用命名空间；不能把调用者自报字符串当认证或业务授权 |
| request_key | 调用者预先持久保留的稳定字符串；ASCII [A-Za-z0-9._:-]，1–128 字符；不自动重生成 |
| intent_schema_id / intent_schema_version | 固定 `artifact.append-derived.intent` / "1"；canonicalization_id/version固定intent-json / "1"，与PR339意图接缝对齐 |
| output | kind=note、format=markdown、title、content 与 output_expected 共同绑定输出 series |
| parent / parent_expected | ref_type=artifact、精确ID/所属project；expected按PR339的version/content_sha256标签，首片同时核原生artifact_kind、version与D4定义的完整行摘要；不是仅正文hash |

完整逻辑请求形状（仅schema示意，所有占位值不是可执行示例；CLI/SDK绑定待#296）：

```json
{
  "contract_id": "artifact.append-derived/v1",
  "operation": "artifact.append-derived/v1",
  "workspace_id": "<server-uuid>",
  "database_incarnation": "<server-uuid>",
  "backend": "sqlite",
  "project_id": "<exact-id>",
  "namespace": "<bound-namespace>",
  "request_key": "<stable-key>",
  "intent_schema_id": "artifact.append-derived.intent",
  "intent_schema_version": "1",
  "canonicalization_id": "intent-json",
  "canonicalization_version": "1",
  "parent": { "ref_type": "artifact", "id": "<exact-id>", "project_id": "<exact-id>" },
  "parent_expected": { "artifact_kind": "task", "version": "1", "content_sha256": "<64-lower-hex>" },
  "output": { "kind": "note", "format": "markdown", "title": "<exact-title>", "content": "<exact-content>" },
  "output_expected": { "state": "absent" }
}
```

output_expected是闭合联合：`{state:"absent"}`，或`{state:"present",head_id,version,content_sha256}`；不接受两者字段混合。
parent_expected.version与原生版本同时核验；input/output字符串按UTF-8不改写，title须非空且不做trim后猜测。
成功结果闭合字段：receipt_id、intent_sha256、artifact（id/project_id/kind/title/version/content_sha256）、relation（src_type/src_id/dst_type/dst_id/rel）；调用附加replayed与current_preconditions，不改存储原结果。

请求唯一键为 (workspace_id, database_incarnation, backend, project_id, namespace, operation, request_key)。
复合字段逐列比较，不能只拼接不转义字符串。session/run_id 是调用诊断，不划开幂等范围；换 session 不变成新业务请求。
同 key 不同意图返回 conflict，不创建业务记录或新成功收据。不同 namespace/project 的相同 key 独立，不表示跨作用域可以绕开业务权限。

**身份取舍**：新增 workspace UUID 与 database_incarnation UUID 由原生维护线在显式迁移中登记，非路径哈希、环境变量或客户端自报。
**G2落稿状态（2026-11-30 14:35Z后）**：A有限收据保留/FK、B保守恢复、C原生维护准入合同均已获属主仅设计接受（KB47989b719a/428790ed03/e91bd5e3a3）；这只冻结后续实施依据，不授迁移/接线/部署，G2实际实现与动态仍未闭。当前Target/readProject不是下述原生权威。
恢复分两类，**不是所有恢复都可沿用原写身份**：
- 只有经获准恢复流程可证明所有已确认成功的receipt/key历史连续、完整保留，才可恢复原workspace/incarnation的写能力；不能用快照自身内容、当前只剩一个authority或旧expected仍匹配作此证明。
- 旧备份回退、丢失日志或任何无法排除“备份之后曾有成功提交”的恢复，原incarnation写能力关闭，原请求提交知识保持unknown。可以显式fork新incarnation，但旧请求target必须因身份不匹配而拒绝，不准client偷偷换身份/key当成重放。来源收据只作历史查询，历史缺失必须标未知而非未提交。
- 连续性证明/恢复批准属于维护线恢复前置，不在本稿新造恢复服务或第二账本。首版一般备份只作历史读或显式fork；保原写身份仅限可证明完整停写搬迁：先撤写/阻新borrow、所有写在途明确commit/rollback、owner排空且旧authority失效；独占搬迁件含必要WAL，目标先write_disabled，完整成功历史可复算一致、登记与维护代次原子切换后才开放。切换/撤销未知则两端禁写；跨机不能保证旧源失效就不支持保身份。路径/UUID/hash/零receipt/MAX时间/仅剩一个authority均不是连续性证明。正常无恢复重启可依受保护登记重核，不声称检测管理员无通知覆写。
- 首版不实现通用日志追赶或远程连续性平台；一般旧备份默认历史读或显式fork，旧请求原target拒，不以自动换key/身份重放。
原样复制同一身份的两份库不能同时作为可写 authority；本片不提供分布式克隆检测或跨库 exactly-once。
若无法证明当前写目标是受准incarnation且D2成功历史连续前提成立，能力不可声明支持写，写入口在进入业务事务前失败关闭；不静默迁移、换home或生成新身份掩盖不确定性。
身份与fork/恢复管理不进入MCP新动作，具体迁移schema与最终编号仍须评审/G3统筹，不由client自动执行。

**已接受原生维护与准入合同（拟补，尚无实际可信提供者）**：受保护维护登记必须绑定实际DataSource对象、owner实例、connection epoch、资源与维护/准入代次；打开时从真实连接核后端/schema/main及attached库和目标身份，与受保护登记逐项比对，再由创建者产生借用能力。plain Target、caller自建DS、结构克隆、readProject回调或请求scope都不是该权威；无可核提供者/可保护撤销配置时unsupported，不公布写能力。每次写在该owner借用和同manager取得writer reservation后重核原生identity、principal+namespace+project+action及当前维护/授权代次，再做receipt/expected/业务写；close/reopen/目标变化/撤销使旧能力失效。撤销与业务按同一SQLite锁/受控变更协议串行；无法提供最终一致性的外部授权适配不启写。只读历史查询独立核read_receipt，删项目默认拒，获准保管角色另准；重放不绕当前append_derived权限。数据库身份不替PR339程序安装身份。

### D3. 可复算 intent，而不是任意 JSON.stringify

服务在写事务前校验并自行计算 digest；客户端可计算以核对，但不能让自报 digest 取代验证。
规范化算法 `intent-json/1` 只接受首片闭合 schema：

1. 拒绝重复 JSON 键、未知字段、非 Unicode scalar 字符串、NaN/Infinity、undefined、函数、prototype 扩展和数值类型；版本整数均为规范十进制字符串（0 或无前导0的正整数）。
2. schema 内固定 ASCII 字段名按字节升序排列；字符串用 JSON 双引号编码，控制字符用最短规定转义（反斜线/引号和 `\b\t\n\f\r`，其余U+0000–001F用小写四位 `\u`）；非ASCII保留其UTF-8编码，不做NFC/NFKC、trim、换行或路径规范化。
3. 数组保序（首片不含无序集合）；null/布尔用 JSON 字面量；不得省略 schema 要求的 null 或空字符串。对象无额外空格，UTF-8，无 BOM、无末尾换行。
4. 对 `UTF8("ygl/intent-json/1\n" + canonical_intent)` 做 SHA-256，以小写64 hex 表示。
   canonical_intent 精确等于D2闭合请求对象去掉request_key后的对象：含contract_id、operation、intent_schema_id、intent_schema_version、canonicalization_id、canonicalization_version、workspace_id、database_incarnation、backend、project_id、namespace、parent、parent_expected、output、output_expected；不含digest自身、session、时钟、trace或凭据（这些不是首片请求字段）。
5. 本片拒绝 canonical_intent 超过 1 MiB UTF-8，拒绝包含 schema 外的凭据/连接串字段；正文并非自动完备秘密扫描，消费者仍须禁止把秘密放进内容。

规范测试向量须随实现同时交付：键顺序同digest；空字符串、null、缺字段分别按闭合schema校验（本片必填字符串为null/缺失即拒，不能互相补值）；换行、Unicode码点序、parent版本、输出title/content、project/namespace任一变化都影响digest；schema升级不能悄悄重用旧key。
拒绝“先补默认值再猜客户端意图”：默认值在公开DTO构建阶段显式物化；服务只接受完整规范请求。

### D4. expected 是原生快照前置条件，不伪造通用版本列

首片只支持 artifact 行及输出 series 的**状态令牌**；不把 task.meta.status_at、更新时间或正文长度冒成通用 revision。

- parent_expected.content_sha256：对当前 artifact 的 id/project_id/kind/title/format/content/version/created/meta 全部原生值按指定字段schema进行同规范SHA-256（独立前缀 `ygl/artifact-state/1\n`）。
  meta 按原存储字符串逐字节，不假定其 JSON 对象字段顺序；版本为规范十进制字符串。
- parent ID 必须存在于project，parent.project_id必须等于顶层project_id，原生kind与parent_expected.artifact_kind一致、version与parent_expected.version一致。父可为既有task artifact，但本片只能读它，不能改task状态。
- output_expected 指定输出 series 的当前头 (head_id/version/content_sha256)，或显式 `absent`。
  事务内计算该 series 最高 version；存在则精确比较三项，不存在才满足 absent。首片创建 note 新行 version=head+1（空series为1）。
- 所有比较发生在取得 SQLite writer reservation **之后**、业务写入之前；两个请求同旧输出头至多一个提交，另一个 conflict，不覆盖胜者。
- 状态令牌不是“发生过任意变化”的单调代次：值改后完整改回会得到相同令牌。本片只承诺比较事务内当前状态，不承诺检测所有 ABA；需要不可逆生命周期 fencing 的动作不属此片（不涉及接受/授权/派发）。
- 旧命令可以继续写：writer reservation使本动作检查与所有SQLite写事务串行化；旧入口绕事务/库损坏属于不支持条件，能力应拒绝而非声称全面防护。

缺parent/错kind/跨project/陈旧token、输出series已变化均为业务拒绝，无本请求业务写入；CLI启动审计另算。
同请求成功重放首先按 D6查receipt，不因parent已变化而假称旧事务未提交；但返回历史结果绝不执行当前写入或授当前资格。

### D5. 同事务技术收据，选择原生专用表而非复用事件全文扫描

提议在**同一个原生 SQLite**增加 `command_receipts` 技术表（命名待schema专项统一，不是本稿已建表）。
选择持久唯一约束，拒绝仅靠进程缓存、events JSON LIKE查询、文件标记或领域outbox。

- 唯一约束覆盖D2请求元组；值含intent_schema_id、intent_sha256、canonical_intent、不可变原结果、committed_at、contract_id、receipt_id。receipt_id由服务在事务内分配，唯一碰撞就整次回滚；未成功重试可以得到新ID，但只有一个提交ID。committed_at是事务中采样的记录时间，不冒SQLite实际提交瞬间或排序权威。
  同键判等必须比较intent_schema_id与canonical_intent原文，digest只是校验/索引；即使hash碰撞也不允许不同规范意图重放。
- 只存**已提交成功**的收据；没有持久pending/failed占位。未提交失败不消耗key，不自动重新执行；调用方若显式再请求也必须仍满足原expected。
  若需失败请求的不可撤销保留是后继合同，不伪装本片已有。
- 在D2受支持、成功历史连续完整的写incarnation内，本片没有TTL与自动清除，不允许已成功旧key在同scope重用为新动作。回退恢复不能把“查无receipt”当新key；连续性无法证明就禁用原写身份或显式fork并拒旧target。若未来裁剪正文，至少永久保留唯一key/规范意图判等证据/成功身份tombstone，并令旧结果显式不可回放；须另行评审。
- 收据和原生业务对象是两类事实：删除工件不删除成功收据（receipt结果可标引用现已缺失，但原提交事实不变）；不得给receipt加业务对象级联删除。
- schema提升、SQLite迁移、ORM快照、export/restore、PG mirror/migrate DDL、stats/doctor/schema-parity与既有资料按[九触点](../../conventions.md#一加表九触点清单缺一即事故)一起评审。通用“FK全CASCADE”规则与收据保留有冲突，须专项明确此技术表的例外；在批准前不实施或声称符合现行规则。
- PG镜像保存历史收据仅供历史查询，不启用新PG写合同；完整migration/fork/restore身份规则不得遗漏此表。

### D6. 事务顺序与线性化

固定一个受控业务服务，在 #285 owner 内接受调用：

1. 在业务写前核能力/合同、显式target与受信namespace、project准入、完整请求schema/digest，以及D2受控恢复的历史连续写前提；不以client的namespace/hash、库自报身份或单authority充当授权/连续性证明。
2. 进入既有 runTx，SQLite先writer reservation。重新核当前project准入与目标身份，随后按D2查询收据；有同schema+规范意图原文（并核digest）返回原成功结果+replayed=true，不执行expected或业务写；异意图即使digest碰撞也拒绝。归档项目的写入口仍拒绝，历史receipt只经当前获准的只读查询；归档不抹收据。
3. 无收据时同事务重查active project、parent身份/content_sha256与output head；一条检查失败就抛出并rollback。
4. 按当前manager执行 artifact追加，再写new artifact→parent的 `derived-from` 关系；关系目标精确ID，不走含标题模糊解析的CLI辅助器。
5. 原生 artifact.add、relation.add 与请求成功审计、不可变receipt原结果在本事务内完成，唯一键冲突只能rollback整个尝试。结果绑定new artifact ID/version、relation端点/类型与receipt_id/intent_sha256，不返回执行授权。
6. SQLite commit是持久化线性化点；只在transaction确认后冲刷pending总线。之后排空/close，沿用局部单JSON发布边界。

首片无公共 callback。内部 callback 只做可重试DB操作；禁文件/CAS写、网络/发信/付费、加载任意插件、对外发布、响应发出。
每次事务尝试有独立pending袋，rollback时丢弃；同一成功请求审计业务事件仅一套。
记录 txn_attempts 与 callback_invocations 分开；这两个数仅本次调用诊断，不写回不可变receipt原结果，重放不累增业务审计。
既有runTx消息匹配重试不是新的公共重试合同；新动作只复用内部最多额外四次尝试，不允许SDK/client额外隐式写重试。

### D7. 收据查询、进程中断与清理失败

#296的request.receipt.show候选槽须经同一服务提供两种显式只读模式；不能以可选digest替代精确意图比较：

- **match模式**：输入`mode="match"`与完整`expected_request`（D2原提交请求全部字段，包含原request_key，不含调用诊断）。服务先在当前读取授权内校验目标/namespace/project，按D3闭合schema独立验证并规范化预期请求；按请求元组查成功receipt，然后逐字节比较intent_schema_id/version、canonicalization_id/version及完整canonical_intent，digest仅核校验。禁止信任客户端给的规范原文/digest跳过规范化。此模式不检查当前parent/output expected、不启写事务或执行副作用。
- **key_only模式**：输入`mode="key_only"`与D2完整请求元组，只返回历史存在性`found|not_found`、receipt_id及schema标识，不返回原结果/内容；固定`intent_match="not_checked"`，不得升级为调用者当前意图的committed或replay资格。仅key相同无法证明意图相同。
- match返回闭合查询结果：`status=matched|conflict|not_found`、`intent_match=matched|conflict|not_found`，仅matched附D2不可变原结果和`current_preconditions="not_evaluated"`。conflict只说明该key存有不同规范意图，不泄露其正文/结果；not_found仍保持提交知识unknown。查询不带replayed=true（没有业务调用被重放）；写入口D6实际返回原结果才可标replayed。
- 查询需当前读取权限，不因知道key/digest就可越project读取；执行入口仍需当前写权限，历史查询不授写权。成功结果D2仍不暴露canonical_intent，精确比较由服务在match模式内部完成。

| 已知观察 | 合同结论 | 下一步允许动作 |
|---|---|---|
| 原事务rollback已确认 | 该次尝试not_committed；CLI启动审计可存在 | 显式处理冲突/输入；不重发任何外部动作 |
| match查询服务独立规范化完整expected_request，与receipt schema/规范意图原文精确相同并核digest | 该确切预期请求本地committed，历史原结果可读取 | 查询只回matched/current_preconditions=not_evaluated；D6写入口实际返回原结果时才replayed=true |
| match查询找到相同key但schema或规范意图原文不同（无论digest是否碰撞） | intent_match=conflict，仅证明另一个意图的key历史存在 | 不暴露别的意图结果，不把本预期请求标committed；不得自动换key写入 |
| key_only查询found | 仅该key历史有成功receipt，intent_match=not_checked | 不推导当前意图committed/replayed；需match模式核完整预期请求 |
| 任一模式查询完整执行返回not_found | 当前快照无匹配key的成功receipt，预期请求提交知识仍unknown | 不证明原进程已结束/不会随后commit，亦不证明回退前无历史；不自动重试、不得映射not_sent |
| 超时/kill/坏JSON/截断/连接中断 | 调用方local_commit=unknown，除非已取得对完整预期请求的matched或原commit确认 | 保原key及完整原请求，重新只读match查询/对账；key_only found或查询失败仍不能确认当前意图 |
| commit已确认但cleanup失败rc1 | committed与cleanup_failed同时成立 | 查原key恢复结果、保留owner失败；不建新owner静默重开 |
| 外部发送unknown | 外部状态独立未知 | 领域/适配器对账；SDK不重放外部动作 |

存储只有成功receipt，不存“unknown”作为假数据库终态。unknown是调用方观测状态；not_found、无stdout、rc1都不等于not_sent。
只有收到服务明确拒绝/回滚证据才可标not_committed；即使如此也不授权自动外部发送。

新合同结果语义分层：local_commit=committed|not_committed|unknown；cleanup=confirmed|failed|unknown；response=complete|unavailable；external_effect=not_performed_by_this_operation。
上述是client规范结果模型，**不改变旧CLI JSON形状或rc冻结语义**。#296适配器必须保留原始rc/JSON与解析失败信息；不得把所有非零rc统一归none。
服务正常成功/历史重放rc0；合法请求的前置冲突/目标缺失/不支持后端rc1；schema/参数用法错误rc2。cleanup原rc规则仍优先（已有业务rc1/2不被二次错误覆盖）。
新增动作若要增加机器错误字段，需#296兼容设计确认；本稿不覆盖通用错误envelope。

### D8. 首片 PG 写能力明确不支持

本片选择 SQLite-only 写合同。PG模式不公布 `artifact.append-derived/v1` 写能力，调用时业务写前rc1拒绝，不能静默回落本地SQLite或只跑一部分工件/收据。
PG迁移/镜像来的receipt只标historical，读取仍须对应能力显式公布；无能力则拒绝查询，不回落。
PG与SQLite旧已支持动作维持原语义；本稿不扩#176覆盖、不修改G7标准或宣称PG验收PASS。
后续若要支持PG，需要对相同服务合同另作SERIALIZABLE/锁序与唯一键冲突恢复ADR、真隔离PG零skip验证，以及两入口一致性证据；不能把本片mock当PG通过。

### D9. #296 交付对齐闸与验证出口

已按PR339准确头核D1–D8与公开接缝。公共契约父标识拟为其`ygl-public/1.0`，本动作独立语义标识不取代父合同；描述器列`artifact.publish`及`request.receipt.show`的入口/backend/schema与状态。实现完整且故障测试可用后标experimental，F01–F08及PR339 V09–V12独立实测完成后才能升stable；不能要求stable才允许参加验收。设计PR仍为提案，不据此发布schema或SDK。
本稿不增加七读取SDK范围；读ref所需的完整artifact与project字段由PR339的produce.show/project.show承载，缺失就unsupported，不用rel窗口推算版本。包/SDK使用其同包增量子入口提案；禁止提前exports截断旧deep imports。
如#296不支持D2/D4/D7必需语义，应返修两份提案，不用临时深层import或外层账本补洞。
**未闭合安装绑定依赖（PR339 B1）**：workspace/incarnation只标目标库，不能代替程序安装身份。describe自报contract/schema一致不证明真实动作仍由获准安装字节执行。#296须在其返修中定义独立于待验describe的expected安装来源、Node/JS入口及必要bundle/schema覆盖、观测与实际调用同安装的不可变或失败关闭前提；不能仅前后hash冒排除ABA。若查询后路径被同声明不同字节替换或无法证明稳定，client必须在本动作业务写前拒绝；已启动后失联仍按D7 unknown，不自动重新信任或重试。本稿不另造安装验证器；实施前须对#339已合入的准确头（现为c4a11d8e）核这一接缝再冻结实施，未闭合前不得声明可稳定启用本片。

实施验收必须给本动作的F01–F08实际报告，全部当前NOT_RUN：同key顺序/并发、异intent/坏ref/过期expected、两个旧头竞争、工件后/关系后/receipt前rollback及commit后响应丢失、BUSY次数与PG显拒、历史重放非新资格、CLIclient/插件同合同、retouch+research/task真实双消费。
另外必须覆盖（全部NOT_RUN）：
- B1恢复反例：S0备份后K已提交→原库丢失→从S0回退；原incarnation写能力须关闭且旧K同/异意图均拒绝；若显式fork，新incarnation不得静默转换旧K.target；只有成功历史连续完整被证明的恢复才可沿旧身份。
- B2查询反例：key_only found不得令当前意图committed；match相同完整请求才matched；同key异意图须conflict；测试替身强制两意图digest相同而规范原文不同仍conflict；不返还冲突意图正文/结果，不产生业务写/收据/总线事件。
- receipt保留与对象删除、export/restore/fork身份边界、not_found时原进程仍在途、cleanup后rc1但receipt存在、intent规范测试向量；dev与实际发布包都验，不仅源码测试。
不把#298五轮Windows门挪作本合同验收，不接管#286锁修复。verifier只经CLI，MCP不自动增加事务动作。

### D2A. G2已接受合同与实施差距（仅设计落稿，非G2关闭）

**A：有限FK与永久保留**——仅command_receipts不向可删除业务project/artifact/relation设级联FK；成功scope tuple、schema/规范化版本、canonical原文及digest、原结果/receipt身份/commit信息永久保留。业务行删除只处理业务事实，不删成功key、不把历史ref冒充活对象；PK/unique、原文精确匹配与历史查回权限不变。敏感内容准入/退役另批，不能以永久保留为由免除准入；法律删除/清场与原文冲突时另案退役/隔离并禁写/重放，不提供删正文仍精确重放的虚假模式。首版无TTL/自动redaction/仅摘要替代。

**B：保守恢复**——一般备份/导出恢复只历史读或显式fork；fork新incarnation保origin，来源receipt不改成新scope成功，旧请求target硬拒。保原写身份只限完整受控停写搬迁（撤写/排空/旧源失效/完整含WAL搬迁件/目标先拒写/历史比对/登记原子切换），无法证明就拒。普通export缺receipt或身份配置须标不完整，不具原身份可写恢复资格；过滤/精简export不用于可写恢复。PG镜像仅历史，无本片PG写。

**C：原生维护与准入**——受保护登记绑定实际DS/owner/epoch及维护准入代次，同锁同事务重核当前principal+namespace+project+action；无可信提供者unsupported。敏感内容准入、敏感退役、销毁/删除业务对象均不由本设计自动授权。

**与v3.1未提交实现的差距**：下表“代码已写”只表示未提交候选源码存在且经静态复核，绝不表示已接线或动态通过。v3.1为12文件patch SHAa5a3d6598df5b8c327c9f294ca4236401a97215cb234eaf80b9d6d62476ff14a；base b5e19ded85780f22e74b9055d1e9fc18e48a337c/tree479964a49f695ec42e4d6fbbde78688ee9cac4bc。

| G2条款 | v3.1已有源码/缺口 | 状态与待验 |
|---|---|---|
| command_receipts永久复合PK/unique、无业务级联FK、成功才写 | DDL/entity/原事务写入和export/mirror/migrate/stats触点已写；无业务关系映射 | 代码已写；A设计已接受，迁移/删除语义N09/N10/N14 NOT_RUN，最终schema号待G3 |
| 业务删除/导出/fork不改原receipt | 没有专门fork/restore/退役流程或删除策略实现，当前表无cascade只是DDL事实 | 未接线；N08/N09/N11及过滤export/退役另批，不能声明语义已验 |
| 实际DS/owner/epoch绑定与受保护维护登记 | 仅Target参数和DS方言/project状态比较；没有登记、私有借用句柄、owner epoch、main/attached/redirect核验或真实连接绑定 | 未实现/无实际可信提供者；N01/N02必须unsupported而非把回调当权威 |
| 同锁同事务当前namespace/project/action准入 | requireTarget只核active project，lookup仅readProject回调；无principal/namespace/action提供者、撤权锁序/代次 | 未实现；N03/N04/N12待补合同适配和负例 |
| 历史读权限/删项目默认拒/无存在性泄露 | match规范化与key_only分离已写；项目删除后的保管角色/无侧漏边界未实现 | 查询算法已写未动态验证；N04及历史读未接线 |
| 完整停写搬迁/源失效/目标先拒/历史比对/原子切换 | 无维护流程、搬迁件、独占/旧源失效、连续性核验或状态机 | 未实现；N05–N08/N11全NOT_RUN，旧备份只能按合同历史读/fork，当前代码没有该模式 |
| 正常恢复与fork/旧target拒绝 | 无恢复/fork命令或历史只读模式 | 未实现；不能将现字符串比较称为连续性证明 |
| 敏感内容准入/退役与销毁 | 没有提供者、政策执行或退役流程 | 另批，不在首片代码中推定；N14只列待验 |

**N01–N14逐项出口（全部NOT_RUN，源码存在不等实测）**：N01错库同Target→实际绑定拒/零写；N02伪句柄/旧owner epoch→拒且新owner重核；N03错namespace/project/action或旧代次→当前准入拒无存在性泄露；N04撤权/删项目→写拒、历史读仅受准保管角色；N05备份后K提交回退旧快照→旧身份禁写、同异意图均拒且缺K仍unknown；N06在途未知/漏WAL/源未失效/切换失败→不保原身份、两端拒；N07完整停写搬迁正例→历史一致且不重写；N08 fork旧target拒且来源历史不变；N09业务删除receipt保留/权限不变/不冒活对象；N10强制digest碰撞异原文仍冲突、裁剪不冒精确判等；N11过滤/缺身份export不授原身份恢复；N12撤权与业务同锁明确胜负；N13 PG历史可镜像但新写拒无fallback；N14单删成功receipt后旧域不得继续写，销毁另案。每例需验证commit/cleanup/response/external知识分层、owner排空关闭和基表/关系/receipt/audit/bus零泄漏或准确增量。

**精确未决前置**：实际可信维护/恢复/准入提供者与受保护配置落点、可证独占/旧源失效及OS目标身份能力、namespace授权与SQLite锁一致性适配、删项目后的保管授权来源、敏感内容准入与退役另批、G3统一schema编号/迁移顺序、PR339安装binding。上述任一未闭均保持unsupported或NOT_RUN，不以A/B/C设计接受、G1源码补齐或本落稿替代。

## 后果

### 选择收益与代价

- 固定单动作/SQLite，降低公开callback、PG隔离与跨系统原子性的不实承诺；仍可用两个语义消费者证明可迁移性。
- receipt永久唯一身份与同事务解决本地丢响应对账，代价是持久存储增长、迁移/备份/恢复纪律与身份管理。
- 状态token避免给所有对象强加revision列，但不具备ABA防护或授权fencing；有此需求的领域动作不得误用。
- 单事务helper需要有限重构已有内部写函数，不改变旧CLI；必须用回归证明而非本文宣称兼容。
- workspace身份与receipt表FK保留取舍已经G2 A/B/C仅设计接受；实际迁移、接线与动态仍待专项实施和验证，不把“设计已接受”升级为迁移或运行批准。

### 拒绝备选

1. events全文扫描作唯一收据：无可靠唯一键/索引和永久保留约束；并发重复难证明。
2. 领域文件/outbox/第二数据库：业务与receipt不原子，制造第二事实权威。
3. 任意SQL/callback SDK：重试可重复外部副作用，权限/兼容面无限扩张。
4. 先独立检查expected再另事务写：竞争窗口不满足至多一个赢家。
5. rc1/超时统一not_committed、unknown换key重发：可能重复已提交写/外部动作。
6. 一开始承诺全kind通用revision或SQLite+PG同能力：当前版本/关系DTO不同，真PG及兼容代价未交付。

### 推迟项与未授权操作

推迟PG写、公开callback、批量事务、全kind版本协议、自动receipt裁剪、外部IO/文件发布、业务授权引擎、HTTP服务、调度、自动安装升级。
本PR只新增本ADR，不改源码、schema、迁移、测试、包版本、锁、技能或工具登记；不合并、发版、部署或关闭#297。
历史#285生命周期和旧消费者钉版继续有效；新动作/schema/SDK/F01–F08及G2 N01–N14运行全部NOT_RUN。G2 A/B/C为已接受设计而非已实现或动态通过；D2A及差距清单增量待非作者复核，PR340旧头PASS不自动迁新稿。

### 本文档候选验证（不代新合同实现验收）

本票获准独占clone冻结安装并启原.githooks，不免门、不使用YGL_SKIP_HOOKS。提交前原pnpm test于2026-11-30T08:58:50Z–09:38:38Z自然rc0：单元2325 passed/145条件skipped、perf10/10，完整demo/contract/README/skills/ratchet完成；条件skip不是PG实测。随后仅补本文依赖评审与验证记录文字，未改产品/测试/锁/门。最终提交仍须正常push原hook的完整test+meta终态；未终态不记通过，也不替PR338/339补记本门。

### #296 公共绑定附录（已核PR339提案，不代表已生效）

| 依赖 | 当前状态 | 绑定前必须核的内容 |
|---|---|---|
| #296设计PR/H/tree | PR339已合入master：head c4a11d8e26e439914c8850cd98ad58f9f123681d，merge 5660343bf7c7546f2068843a645281df9d8e988e / tree 600f115d007d5ed618e7b9aac9786797ab96d3a3；B1设计已返修，安装绑定实施验收NOT_RUN | 实施前须对该已合入准确头复核安装expected/稳定执行绑定并做接缝验收；本稿不替其实施出门禁/验收 |
| 合同/能力查询 | ygl-public/1.0 + sdk.describe候选；静态描述不启库 | 动态workspace身份/迁移在受管服务业务前核；本稿不改变静态describe无业务库约束 |
| Ref读取与expected | NativeRef以artifact精确ID/project/target；ExpectedRef用version/content_sha256，本动作二者都需 | 摘要按D4全行schema，不是任意kind通用正文hash；实施前schema黄金冻结 |
| 提交/收据查询 | artifact.publish→本片append-derived；request.receipt.show→D7 match/key_only两模式提案 | match必须完整expected_request服务规范化后比较原文；key_only found仅历史存在。receipt保原expected_refs和完整意图但不因查询泄露；本片无TTL不产生expired，其他版本expired仍unknown不可not_sent |
| client/capability/包 | 同包增量ygl-trees/sdk及schema、client argv/受管窄服务 | 旧rc/JSON不变；客户端CommitKnowledge映射D7，公共response按339允许附加字段，本片请求/不可变receipt结果闭合 |

### 与 `verify chain`（#94 第 4 项 / #518 S7）写口边界说明

`verify chain` 按 #94 第 4 项①复用 `command_receipts` 表的独立命名空间（`project_id='_verify'`、`namespace='verify.chain'`、`operation='step.<cmd>'`、`contract_id='ygl-workflow/1'`），用于宿主本地工作流步骤断点续跑。该写口遵循本 ADR D2A A 设计的永久不可变语义：每个意图使用包含 `intent_sha256` 的独立 `request_key`，仅执行 `ON CONFLICT DO NOTHING` 并回读核对 `intent_sha256` 与 `canonical_intent` 一致（冲突报 `ChainReceiptConflictError`，绝不原地 `DO UPDATE` 改写历史回执），且工作区作用域（SQLite `workspace_identity` / PG `workspace_identity` 或 `meta.backend_binding`）缺失时 fail closed。该写口与研究管线 `artifact.append-derived/v1` 及 C3/C4 授权接缝（`appendDerivedWithAuthority` / `lookupReceiptWithAuthority`）相互隔离，不绕过也不替代 C3/C4 授权接缝，亦不开放研究管线在 PG 上的事务回执执行或查询。
