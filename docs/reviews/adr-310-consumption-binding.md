---
name: adr-310-consumption-binding
description: "#310 当前目标、可信原回执及报告归档配对的拟议消费契约"
kind: 提案
---

# ADR #310：当前目标与验证报告／归档的消费侧绑定

状态：**PROPOSED；供非作者评审，未批准、未实现，不因合入或发布而生效**。
关联：[issue #310](https://github.com/NelsonLongxiang/ygl-trees/issues/310)。
源码基线：master b5e19ded85780f22e74b9055d1e9fc18e48a337c / tree 479964a49f695ec42e4d6fbbde78688ee9cac4bc；package声明0.129.0，不是运行/发布版本证明。
本稿仅设计，未安装、构建、运行verifier；所有动态样例NOT_RUN。不关闭#310，不改node unlock、人工仲裁或任务状态。

## 上下文

接手方要判断的是“证据是否对应当前已授权步骤的对象”，不是“能否读出PASS”。格式合法、内部完整、来源可信、当前对象匹配、业务授权、实际推进是六件不同的事。

| 已核接口 | 当前真实语义 | 不可推导 |
|---|---|---|
| report JSON | 读回报告即rc0，非重验；run的FAIL也可过程rc0 [S1] | rc0不是PASS，更非当前目标PASS |
| 原run或明确run的archive生成回执 | run_id与archive.archive_sha256；显式归档回执为顶层archive_sha256 [S2] | JSON自报不认证来源 |
| archive verify JSON | ok/archive_id/archive_sha256/items/problems/warnings [S3] | 未输出已核run_id/payload；内部对象不等于CLI可用字段 |
| archive内部核验 | items、canonical payload、summary/overall、report/manifest run_id、spec和版本 [S4] | 不证明外部report就是包内report，亦不认证业务目标 |
| 精确trace | --spec-version N读保留版本，缺则拒绝 [S5] | 默认latest不替run对应版本 |
| producer | caller-supplied, not authenticated identity [S6] | probe hash/identity/platform不是认证 |

### 备选与建议

A（推荐）：**独立expected＋可信原回执与原report捕获，零新增产品字段**。复用现有run/archive摘要，来源遗失则UNKNOWN，不给可推进结论。
B（推迟）：确有“仅report＋archive、无原回执”的需求且另获批准，再评估在既有archive verify成功JSON增量暴露已核run_id/payload_sha256。它补配对信息，不解决信任、当前目标或授权；失败时不消费未经核验字段。
C（不选）：新状态账本、watcher或自动unlock。配对问题不需要第二套任务真相源，且会扩大TOCTOU/授权面。

## 决策（拟议）

### D1. 独立expected与支持矩阵

expected在读候选报告之前来自既有获准任务/交付冻结记录及独立测量，不能反从report、manifest、subject/as_of复制生成。它固定当前目标、精确判据、输入覆盖及允许的contract/engine/corpus组合。

| 目标类型 | 可支持的第一阶段范围 | 独立expected最低来源 | 不能证明时 |
|---|---|---|---|
| 冻结SQLite副本 | run实际使用的精确副本字节 | 获准冻结流程的对象/版本与副本SHA256，独立核实际副本；不是对活库临时hash | UNKNOWN |
| 材料/附件 | 精确材料和判据版本 | 获准提交物字节/清单摘要、精确spec_id/spec_version与判据来源 | 缺一项UNKNOWN |
| 文件提交面 | 明确扫描路径/规则与逐文件摘要 | 独立完整输入清单/覆盖范围，对应实际sidecar | 覆盖不足UNKNOWN；输入不同MISMATCH |
| Git代码/包/业务当前版本 | 不自动支持全仓当前性 | 另有获准可信测量把commit/tree/dirty内容/包字节映射到被测输入 | 仅自报SHA/as_of不足，UNKNOWN |

contract_version是格式而非Git/业务版本；schema_fingerprint相同不表示数据相同。逻辑内容摘要不等于SQLite字节摘要。expected与原捕获是既有流程角色，不要求新表/新CLI信封；没有现成可信来源就UNKNOWN，不捏造信任服务。

### D2. 先信任来源，再核完整性

原run回执的获取渠道、保管方式与准确run关联必须已获接受；优先复用已有审核通过的执行回执/受控工件保管。本稿不新增签署方、key表、凭据或跨团队信任。
外部report也须有同源不可被候选替换的绑定：原执行时保留的完整report捕获及其已有payload_sha256/工件摘要，或已接受的精确归档内report。**仅有run_id→archive_sha256回执，而外部report是来源未绑定的可变文件时，仍不足以通过。** 当前run摘要没有直接输出report payload；summary/overall相同不等于report相同。缺可信原report捕获/摘要则UNKNOWN。
重算候选自报payload只证明内部完整，不建立来源信任；仅收到看似原件的回执副本亦UNKNOWN。现行封包签名、注册与report import可信key规则独立适用 [S7]；archive verify不是替代，消费检查不调用写入性的import冒充只读。footer签名不被夸大为对整个测量报告、业务事实或expected授权的签名。

### D3. 配对步骤

以下为消费合同伪步骤，不是新增CLI命令：

1. 固定独立expected、已接受来源政策及本步骤接受判据。来源缺失/政策未定→UNKNOWN。
2. 捕获将使用的report、receipt、archive稳定副本/内容身份。只读获准工件，不执行工件提供的命令，不从report路径扩权限。
3. 明确run_id读report，按其精确spec_id/verifier.spec_version读保留trace，再核trace的material及该版spec/material/attachments。缺旧trace不能退到latest。
4. 核形状和获准版本组合、实际data_source与独立expected、材料/覆盖；按既有算法重算canonical payload [S8]，对照可信原捕获/摘要，不只对照候选自身hash。
5. 原回执run_id须等于report.run_id，精确spec版本须在同次可信report捕获及保留spec/trace链中相符；显式archive生成回执本身未输出spec_version，不假设它有此字段。取原run的archive.archive_sha256或明确run的原archive生成回执archive_sha256。“spec最新一次”的生成回执要先解析成准确run；消费时不重选latest。
6. 对稳定archive字节执行现有archive verify：过程成功、ok=true、problems空；warnings逐条按已批准政策处理，未知warning不默认忽略。失败JSON即使有archive_sha256等局部值亦不作绑定。
7. 核验返回archive_sha256须等于可信原回执所绑定值；不同→MISMATCH。相同仍须满足第4步的外部report原捕获绑定。原zip_sha256若存在再核精确zip字节；四类摘要不能混用。
8. 绑定全部成立、report.overall严格PASS，且summary/VU折叠及本步骤条件一致，才可给MATCHED_PASS。FAIL/NEEDS-MATERIAL/ERROR即使rc0也不得放行；不按pass计数推overall；source角色不是assert计数 [S4]。
9. 动作前重核expected当前身份、证据仍为所验字节；不能原子绑定时，只交证据摘要供核收，不执行状态推进。

MATCHED_PASS/MISMATCH/UNKNOWN/NOT_PASS/INVALID是拟议消费判定词，不是现有CLI新增字段，不改verifier Verdict或rc。

### D4. 四类摘要

| 字段 | 精确对象 | 不能替代 |
|---|---|---|
| data_source.sha256 | 冻结SQLite输入副本字节 | schema、Git SHA、report payload |
| payload_sha256 | 除自身外canonical完整report载荷（sha256:前缀） | 原JSON文件字节hash |
| archive_sha256 | 排除archive_id/archive_sha256后的canonical manifest（sha256:前缀） | zip字节hash |
| zip_sha256 | 精确归档zip字节 | manifest摘要、archive_id或文件名 |

材料、附件、sealed binary等摘要各按原对象核验；仅在明确算法映射下规范化表示，不为字符串相等而混对象/裁前缀。

### D5. 失败关闭表

| 观察 | 消费结果 | 依赖动作 |
|---|---|---|
| 来源/输入/版本/配对全成立且整体PASS | MATCHED_PASS，仅冻结对象/判据/时点 | 最多供既有获准步骤核收，不自动推进 |
| 当前目标、材料、快照或spec版本不同 | MISMATCH | 旧PASS不能覆盖 |
| R1报告/原回执配R2有效归档 | MISMATCH | 两份各自绿亦不放行 |
| 同run_id换report载荷 | 原捕获不符MISMATCH；无原捕获UNKNOWN | run_id相同不够 |
| 无可信回执/报告绑定、缺覆盖、信任政策未定 | UNKNOWN | 不捏造来源 |
| 归档破损/ok=false/过程错/不支持格式 | INVALID；版本政策未明UNKNOWN | 不用失败JSON局部字段 |
| rc0但FAIL/NEEDS-MATERIAL/ERROR | NOT_PASS | 原Verdict保留 |
| 缺档/截断JSON/未知warning | UNKNOWN或明确INVALID | 不猜通过 |
| 检查与使用间目标/证据变化 | MISMATCH；不能排除变化UNKNOWN | 旧结论失效，不自动重跑 |

### D6. TOCTOU与只读边界

检查成功时读过某路径不证明动作时字节相同。文件名、mtime、分支名、as_of/schema/run_id均非内容绑定。
消费方固定受控不可变副本/内容寻址引用，archive verify及使用必须对应同一字节。可变路径经CLI核验时需获准受控捕获与防替换；**仅前后hash相同不排除中途换入再换回（ABA）**。无稳定副本/访问控制保证则UNKNOWN。本PR提出保全要求，不实现缓存/复制脚本。
动作前重新取得expected并比较。读后写业务状态需消费者既有版本CAS/事务权威；无该能力不以新账本模拟原子性，不提供分布式事务、不自动联动#297、不改unlock/task advance。
逻辑只读不等于CLI宿主零文件副作用；首次初始化、缓存、日志行为留实施阶段核，不把源码读取当已证零写。

### D7. 历史兼容

- 不迁移/改写旧report/archive，不改现行JSON/rc；原检索/核验仍适用。历史可读不等于有推进资格。
- 缺spec_id/data_source/payload/可信回执/精确trace则展示原结果，当前消费UNKNOWN。原unsigned兼容不重标已认证。
- 本稿只静态读0.129.0源码，**无任何CLI版本已动态验收**。后续样例记录准确CLI/contract/engine/corpus/平台/封包；声明版本不等于registry版本，不承诺宿主已可用。
- 已知版本按批准矩阵核形状语义；未知组合/历史缺字段不猜默认。实际支持条目由后续实施复验补。

### D8. 待裁与生效门

| 未批准项 | 拟议默认/承接 |
|---|---|
| 回执渠道/保管/签署key的信任来源 | 未定则UNKNOWN；属主/维护与消费责任方沿既有政策批准，不新增身份 |
| 技术匹配可放行的业务动作 | 只交结论，无动作权限；由业务责任方另授权对象/步骤 |
| 自动推进/unlock、缺绑定/旧PASS放宽 | 不纳本PR，属主另裁且独立实现评审 |
| 无回执离线消费与方案B字段 | 暂不支持；先证需求再批最小JSON兼容变更 |
| 活库/Git dirty/外部当前测量、CAS及信任变化 | 独立消费合同，不靠新watcher/账本顺带实现 |

ADR合入/发布和技术MATCHED_PASS都不使上述边界生效。实现与可重复真样例亦需独立授权；本设计PR不声称#310第一阶段已完成。

### D9. 后续可重复样例合同（全部NOT_RUN）

后续获准实施席在隔离工作区执行，固定准确CLI；先独立取得同一冻结SQLite副本S、材料M和精确判据N的expected来源，再用现有submit/prepare/run取得两次真实PASS R1/R2。未自然PASS则该反例前提未成立，保留失败，不伪造或重试到绿。保留完整原回执、原report捕获、archive字节。submit/prepare/run是写操作，不在本PR执行。

只读调用形状（占位值必须换真实ID/路径；无新命令；不能用latest）：

```text
ygl-trees verify report <R1> --json
ygl-trees verify trace <spec_id> --spec-version <N> --json
ygl-trees verify archive verify <R1-archive.yglverify.zip> --json
ygl-trees verify archive verify <R2-archive.yglverify.zip> --json
```

| ID | 场景 | 期待（不是实测结果） | 状态 |
|---|---|---|---|
| A01 | R1原报告/可信回执/R1归档＋独立S/M expected | MATCHED_PASS，仅冻结对象 | NOT_RUN |
| A02 | 旧commit/材料或当前输入变更 | MISMATCH；无测量映射UNKNOWN | NOT_RUN |
| A03 | 缺可信原回执或原report捕获 | UNKNOWN，两份分别有效不作配对 | NOT_RUN |
| A04 | 同S/N两次真PASS，R1报告配R2有效归档 | R1原摘要不匹配，MISMATCH | NOT_RUN |
| A05 | 同run_id换report载荷并重算自报hash | 原捕获不符MISMATCH，无原捕获UNKNOWN | NOT_RUN |
| A06 | rc0但FAIL/NEEDS-MATERIAL/ERROR | NOT_PASS，原结论保留 | NOT_RUN |
| A07 | 破损/截断/archive_error/no-archive | INVALID或UNKNOWN，不用局部绑定 | NOT_RUN |
| A08 | 混用manifest/zip摘要、只比archive_id | 不匹配；按D4分对象 | NOT_RUN |
| A09 | 伪造subject/as_of/producer与Git SHA一致 | 非当前性认证，UNKNOWN | NOT_RUN |
| A10 | 输入变而schema同；扫描遗漏任务文件 | MISMATCH/覆盖UNKNOWN | NOT_RUN |
| A11 | 旧trace缺失/版本变/未知CLI组合 | 无latest回退，UNKNOWN/拒绝 | NOT_RUN |
| A12 | 缺/撤销key或unsigned历史报告 | 不放宽原信任，来源不足UNKNOWN | NOT_RUN |
| A13 | 核验后换report/archive/目标，包括ABA | 无稳定性保证UNKNOWN/失效 | NOT_RUN |
| A14 | 消费前后node/task/受控输入 | 无推进；宿主副作用另测，不承诺零写 | NOT_RUN |

每例原回执记录准确CLI/平台、获准位置、expected来源、S/M/N身份、run/原report绑定、archive输出、四类hash、UTC/rc/overall、消费判定和未验证项。期望表不能当证据。

## 后果

- 正面：零新产品字段/账本/watcher，优先原回执阻断R1/R2互换，同时补外部report可变的独立缺口。
- 代价：丢来源或只有两个各自有效文件时，不能得到可推进结论；这是真实证明缺口，不绕过。
- 限制：只证明冻结对象固定判据结论，不证明外部事实真实、未来仍有效、操作者有权或业务已完成。
- 推迟：方案B、信任政策、真实版本样例、当前Git/活库映射、CAS/自动推进和跨机实施；后续另获范围/运行授权，本ADR不替批准。

### 源码依据（钉上述基线；阅读不是测试）

- S1：[report读取](../../packages/ops/tools/src/verify-cmds.ts#L2277-L2291)、[run过程rc](../../packages/ops/tools/src/verify-cmds.ts#L1917-L1918)。
- S2：[原run回执](../../packages/ops/tools/src/verify-cmds.ts#L1858-L1897)、[明确run归档回执](../../packages/ops/tools/src/verify-cmds.ts#L2351-L2362)。
- S3：[archive verify CLI输出](../../packages/ops/tools/src/verify-cmds.ts#L2304-L2319)。
- S4：[归档核验和折叠](../../packages/ops/tools/src/archive.ts#L437-L552)、[manifest](../../packages/ops/tools/src/archive.ts#L34-L50)。
- S5：[精确trace](../../packages/ops/tools/src/verify-cmds.ts#L2788-L2825)。
- S6：[producer/report](../../packages/verify/core/src/contract.ts#L475-L521)。
- S7：[注册/导入签名核验](../../packages/ops/tools/src/verify-cmds.ts#L2158-L2227)、[现行签名契约](../verify-contract.md)。
- S8：[canonical payload](../../packages/verify/core/src/engine.ts#L1538-L1545)。

本稿不替代现行三JSON契约；相对源码链接方便review，未来源码变动时按准确版本重新核对。
