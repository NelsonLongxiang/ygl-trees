# @ygl/verify-core changelog


本文件记录 **契约版本** 与 **语料版本** 的演进差异。ygl-trees 主仓 CHANGELOG 记产品版本；这里只记「验证器语义」的变更，
因为报告的可重放性依赖这两个版本号，而它们与产品版本不是同一根时间轴。

## contract_version 1.6 + corpus_version 1.8（2026-12-19，#518 S19：VU 依赖与短路；#94 优先 5 选 A）

- **新增形态 `vu[].requires?: { vu, when }[]`（只改 TS；Rust 未跟，按 #94「Rust 非权威」继续排队）**：
  1. 一条 `requires` 指向本 spec 里另一个 VU 及其须给出的结论（四值闭集之一）。任一条不满足 → **本单元不执行**。
  2. 被短路的单元判 **`NEEDS-MATERIAL`**（不新增第五个 verdict）：它是「本次无法给出结论」而非「不通过」，所以不会把一次没跑的验证报成 FAIL。`evidence.short_circuited = { by, expected, got, all_unmet }` 点名是哪个上游触发的；链式短路逐级传播。`witness` 如实为零扫描面。
  3. `requires` 同时是排序边：被依赖者先执行（`topoOrder`）。不带 `requires` 的 spec 不加任何边，排序逐项不变。
  4. 形状校验逐条点名：引用未知单元 / 自依赖 / `when` 不在闭集 / `requires` 成环 / 非数组。
- **版本门（fail-closed）**：1.1–1.4 的 spec 携带 `requires` → `version_shape` 入口拒跑，点名出问题的 VU 与「bump the spec to 1.6」。这一半必须先于语义落地：引擎对 VU 的未知键不设防，只加字段不设门会让新形态被静默冻结进旧版本的字节。
- **版本序与合并前提**：1.5 是 #518 S18（VU 标签与负责人，#572）的增量，另片合入；S18 先把语料升到 `1.7`（67 → 69 例），所以本片取 **`1.8`**。S18 认领与开 PR 在先，本片在其后合入；合并时须：① 在 `KNOWN_CONTRACT_VERSIONS` 与各 `isContractAtLeastN` 补 `"1.5"`；② 在两片用例的并集（71 例）上重新 `freeze.mjs --write`——上面的 digest 只覆盖本片独立冻结的结果。
- **向后兼容**：不带 `requires` 的 1.1–1.4 spec 结论与字节不变；既有 67 例历史语料字节零变更。
- **语料差异（只增不改，67 例 → 69 例，digest `8944fc3b…` → `45a472bb…`）**：
  - 新增 `requires-short-circuit-1_6`（FAIL：V1 违规行 FAIL → V2 短路 NEEDS-MATERIAL → V3 链式短路；overall 仍 FAIL）；
  - 新增 `red-requires-1_4`（THROW：declared 1.4 携带 `vu[].requires`）。
- **参数化（同属优先 5 第二片的另一半）本版不做**：它改的是「冻结」这一核心性质，有四个决定须先定（参数来源、是否进 `payload_sha256`、防被检方选参数绕过、只能进字面量位置），建议拆成独立一片评审。

## contract_version 1.4 + corpus_version 1.6（2026-12-18，#518 S8：失败沉淀规则与策略组入语料）

- **只改 TS（契约 1.4 语义不变，所有既有 53 例历史语料字节零变更）**：
  1. 将 2026-12-18 `#518` 与 `#289` 评审 FAIL 判词（`#535`、`#537`、`#538`、`#539`、`#540`、`#541`）按 7 类失败模式沉淀为编号规则 `FD-01`–`FD-07`（带 `origin` 来历、正反例 SQLite 夹具与 `1.4` 谓词 AST spec），增补 14 例至 `corpus/cases/`（53 例 → 67 例）：
     - `FD-01`（`#535`）：公开契约窄请求端点守卫、CLI 混合端点响应对齐与入口能力宣告；
     - `FD-02`（`#537` / `#540`）：合成基线零冲突与生成产物（`types.generated.ts` / `verify/meta.json`）哈希同步；
     - `FD-03`（`#538` #1/#2）：D1/D2 同名 schema 单一事实源收敛与最高版本并列输出头 `conflict` 判定；
     - `FD-04`（`#538` #3/#4）：提交知识单调性（已提交意图后续拒收不误报 `not_committed`）与查前超限校验一致 `rc=2`；
     - `FD-05`（`#539`）：响应联合分支判别隔离与受限查询/错误视图原生敏感字段非披露；
     - `FD-06`（`#540` #1/#2）：删项目历史保管读权隔离（N04）与受管关闭期在途事务排空；
     - `FD-07`（`#541`）：重构故障/安全边界覆盖（快照留存失败零副本泄漏与 HTTP 服务端 `commandAllowlist` / `422` 映射）。
  2. 新增 `corpus/policies/`（Tree Contract 1.3 策略组语料 3 组 10 场景：`PG-01` 顺序合成闸 `seq` + `warn`、`PG-02` 快照留存故障切换 `first_decisive`、`PG-03` 公开契约与双后端 `quorum(2)` 发布闸），纳入 `corpus/manifest.json` 冻结集，并接入 `verify self-check` 的 `corpus-policies` 环（CLI 注入 `verify-tree.ts` 实跑 Tree 1.3 验证与阻断投影）。
  3. #545 评审返修：策略组场景必须显式声明全部叶子判定，负例通过 `negative_witness` 钉住实际执行的业务 FAIL 或 INFRA_BLOCKED 叶子；测试覆盖期望投影错误、负例或版本缺失，以及重冻后自洽降级。digest `1c8323b7ceb951b4…`（209 文件）→ `8944fc3b247983c5…`（268 文件）。

## contract_version 1.4 + corpus_version 1.5（2026-12-18，#518 第二片：count/exists 谓词空扫描域一致性）

- **TS + Rust 双引擎同步收紧（契约 1.4）**：
  1. `CONTRACT_VERSION` 升至 `"1.4"`，`KNOWN_CONTRACT_VERSIONS` 扩为 `["1.1", "1.2", "1.3", "1.4"]`；1.4 继承 1.3 全部形态（`glob`/`not-glob`、pragma、derived、views）与安全守卫（`isolationRefusal`、`snapshot_views`、`input_errors`），1.1/1.2/1.3 旧契约行为零变化。
  2. 在 `contract_version: "1.4"` 下，`count`（含 `count.against`）与 `exists` 的谓词形态复用 `renderScan` / `render_scan` 的 `scan` 条件计算扫描域行数作为 `witness.rows_scanned`（`where` 不进 scope），`rows_matched` 记实际命中数。
  3. 明确错误优先级：`ERROR`（构造错误、查询失败、`count.against` 右值为 NULL 或非有限数、非有限目标值）优先于空扫描域；其后 `rows_scanned === 0` 一律在检查器内直接判 `NEEDS-MATERIAL`（无论 `op` 或 `expect=true/false` 原本会判 `PASS` 还是 `FAIL`），非空扫描域正常按声明比较。
- **语料差异（只增不改，47 例 → 53 例）**：
  - 新增 6 例：`count-scan-empty`、`count-scan-nonempty`、`count-against-empty-scan-null-priority`、`exists-scan-empty`、`exists-scan-nonempty`、`count-exists-legacy-1_3-compat`（全部 47 例历史语料字节零变更）。
  - digest `5647e288b0e8c142…`（185 文件）→ `1c8323b7ceb951b4…`（209 文件）。

## contract_version 1.3 + corpus_version 1.4（2026-12-10，#460 评审追补：as_of 字符串形态规范化）

- **Rust 侧对齐 JS（TS 侧零改动）**：`contract.rs` 给 `AsOfRef` 加自定义 Deserialize——
  `as_of` 为**纯字符串**（快照时刻）时规范化成 `{kind:"snapshot", value}`（kind 照 JS
  `contract.ts` 的唯一合法取值）；对象形态原样。JS prepare 可冻结出字符串形态 `as_of`，
  已冻结 spec 不能改写，故 Rust 读入面规范化。
- **语料差异（只增不改）**：46 例 → **47 例**（+`asof-string-form`：`as_of` 纯字符串形态）。
  digest `f20d96ca4cea7a25…`（181 文件）→ `5647e288b0e8c142…`（185 文件）。

## contract_version 1.3 + corpus_version 1.3（2026-12-10，#1469 票面②：中文 panic 修复 + 叶子 where 规范化）

- **Rust 侧对齐 JS（两处，TS 侧零改动）**：
  1. `compare.rs` 的 `is_iso_date_only` / `is_iso_datetime_tz` 开头加 `!s.is_ascii() → false`
     短路——合法 ISO 日期必然纯 ASCII；修复 `op:"in"` 携带中文字符串数组时的
     `end byte index 4 is not a char boundary` panic。
  2. `contract.rs` 给 `PredicateGroup` 加自定义 Deserialize：读到**叶子条件**
     `{col,op,value}`（无 `{op,conditions[]}` 组）时规范化为 `{op:"and", conditions:[叶子]}`
     ——JS prepare 可冻结出叶子形态 `where`，已冻结 spec 不能改写，故 Rust 读入面规范化。
- **语料差异（只增不改）**：44 例 → **46 例**（+`predicate-in-chinese`：中文 in 列表，
  中性词「甲类/乙类」；+`predicate-leaf-where`：叶子 where 形态）。digest
  `683766f1077bb2c0…`（173 文件）→ `f20d96ca4cea7a25…`（181 文件）。
- **双实现**：`rust-parity.spec.ts`（YGL_REQUIRE_RUST=1）与 `corpus_parity.rs` 对 46 例
  整份报告逐字节 parity 全绿；cargo test 全套绿（含两新例）。
- 版本闸：1.1/1.2 spec 在 1.3 引擎下行为不变（版本集合闸 `KNOWN_CONTRACT_VERSIONS`）。


## contract_version 1.2 + corpus_version 1.2（2026-10-21，右值可引用列）

- **形状变更（可选，向后兼容）**：
  1. `PredicateCondition.value` 新增 `{ "col": "<column>" }` —— **同表**列对列比较；跨表引用在构造期拒绝
     （`spec_error: "cross_table_col"`，指路 `sql-pair`）；`is null` / `is not null` 不接受 `{col}`
     （`null_rhs_for_null_op`）。
  2. `count` 新增 `against: { from, col, agg }` —— 右值取另一张表的**单值标量**；`agg` **必填**
     （`max|min|sum|count`，缺省 → `missing_agg`）。理由是「spec 有效性只许依赖 schema，不许随数据漂移」：
     默认 max 会在策略表意外多行时静默取值，而「多行才拒绝」是数据依赖判据。`agg` 作用在空表/全 NULL 上
     → 右值 NULL → `ERROR`；**`count` 是 agg 家族里唯一不会产 NULL 的**（空表 → 0）。
  3. 构造期错误统一走新设 `evidence.spec_error` 封闭码表：
     `cross_table_col` / `missing_column` / `missing_agg` / `null_rhs_for_null_op` / `version_shape`。
     四值 verdict 骨架**不变**——新增第五值会破坏报告消费者、WebUI、Rust parity 与 evaluator 协议。
  4. 观测面：形态一的逐行两侧值进 `evidence.compared_rows`（采样 ≤5 行 `{left,right}`，渲染带
     `ORDER BY rowid` 保证确定性）+ `evidence.compared_total`（**无条件出现**，消费者可区分「3 行」与
     「3/N 采样」）；形态二进 `evidence.compared: {left,right}`。`ScopeWitness` 四字段不变。
- **版本闸**：1.1 spec 在 1.2 引擎下行为不变；声明 1.1 却携带 1.2 形态 → 入口 `version_shape` 拒跑。
  `report.contract_version` 取 `spec.contract_version`（1.1 spec 的报告仍写 1.1）。
- **双实现**：Rust `contract.rs` / `predicate.rs` / `engine.rs` 同版实现；`rust-parity.spec.ts` 与
  `corpus_parity.rs` 对 44 例整份报告逐字节 parity 全绿。
- **语料差异**：33 例 → **44 例**（+8 正向/行为例：`count-against-pass/fail`、`col-ref-pass/fail`、
  `against-null`、`type-mixed`、`agg-variants`、`count-against-missing-agg`；+3 构造拒绝例：
  `red-cross-table-col`、`red-null-rhs-for-null-op`、`red-version-shape`）。digest
  `ee1a0a1d6dddcfcd…`（129 文件）→ `683766f1077bb2c0…`（173 文件）。
- **冻结锚点（0.108.0 补，1.2 同一语料版本内表示层变更）**：manifest 的 `entries` 改记 **git blob 内容哈希**
  （`git hash-object -w --path` 过滤 + `git cat-file blob`，免疫 `core.autocrlf` 配置），运行时锚由
  `corpus-freeze.spec` 断言「盘上字节 == manifest」；新增 `attributes_sha256` 把 `.gitattributes` 纳入保护集。
  两种锚法得到同一 digest `683766f1…`，故 `corpus_version` 不升（案例语义与字节均未变，纯观测锚强化）。
- **gate 内生效的形状校验**：`selfcheck` 的契约/语料版本期望同步 1.2；`corpus-freeze` 断言新 manifest。

## contract_version 1.1 + corpus_version 1.1（2026-10-20，封包签名）

- **形状变更（可选字段，向后兼容）**：报告 `verifier` 增 `signature`（base64）/ `signing_scheme`（`"ed25519"`）/
  `public_key_fingerprint`（`sha256(32 字节公钥)` 小写 hex）。字段缺省表示该构建未签名（open 模式或 legacy 封包）。
  因为「字段集合冻结」的机械守卫（`tests/shape.spec.ts`）认报告形状，新增字段必须升 `contract_version`——升到 `1.1`。
- **封包 footer 扩展**：`format_version` / `engine_sha256` / `alg` / `key_id` / `signature`；无 `format_version` 的旧封包
  按 legacy unsigned 读。签名输入 = `JCS(去掉 signature 的 footer)`（`alg`/`key_id` 在输入内）。
- **语料差异**：33 份 `cases/*/spec.json` 的 `contract_version` 由 `"1.0"` 升 `"1.1"`（语义零变化），
  digest `388604230680f9…` → `4cac21b4f5bc3edd…`（129 文件）。

| 时点 | digest | 说明 |
|---|---|---|
| v1.0 冻结 | `388604230680f9606635caf1d55403703347097ef0337a1aba8337fdaaa076f0` | 129 文件，spec `contract_version: "1.0"` |
| v1.1（本次） | `4cac21b4f5bc3edd…` | 129 文件，逐文件仅 `contract_version` 字段 1.0→1.1；案例与语义零变化 |
| v1.2（本次） | `683766f1077bb2c0…` | 173 文件：+11 个 1.2 案例（8 行为/构造 + 3 红队），33 个既有案例逐字节不变；契约与语料版本同步升 1.2 |
| v1.1（0.104.0 重冻，LF 基） | `ee1a0a1d6dddcfcd…` | 同上 129 文件；**行尾规范化**——该清单此前在 `core.autocrlf=true` 的工作树上冻结（`cases/**` 为 CRLF 字节），与脚本直写 LF 的 `canonical/vectors.json` 混在同一清单里，导致 LF 检出（CI/Linux/新 clone）`corpus-digest` 必红。0.104.0 起 `.gitattributes` 固定语料 `eol=lf`，本行取代上一行的 digest 权威性（内容语义未变，`corpus_version` 仍 1.1）。 |

## contract_version 1.0 + corpus_version 1.0（2026-10-19，冻结）

冻结依据：docs/verify-contract.md 顶部三条冻结条件全部满足——① 评审席 fdc757f6（direct-30389fca）与 302cb119
（direct-7510b90f）两轮意见收敛至 PASS；② 七型 checker 形状齐且 corpus 每型 ≥1 案例（129 文件 / 33 案例）；
③ contract_version 钉 1.0 并在此记账。fdc757f6 于 direct-fbb67580 持闸放行（独立复跑 79/79、digest 三方一致、
篡改探针红→绿）。

### 相对 v0.5 的语义变更（不兼容项）

1. **契约版本守卫**：`runVerify` 入口拒绝 `contract_version !== "1.0"` 的 spec（`unsupported contract_version`）。
   旧 0.4 spec 不再"大概能跑"——形状变了必须升版重出。语料内 33 个 spec.json 同批把 `contract_version` 从 `"0.4"` 升到 `"1.0"`。
2. **`sealed.review` 默认 false**：M13-1 冻结的是 fact 层，agent 复核随 M13-1b 进入；prepare 不再硬编码 true。
3. **prepare 拒 agent 型**：M13-1 闭集为 fact 五型（sql / sql-pair / count / exists / file），agent 型在 P2 直接拒绝
   （`agent checkers are out of scope for M13-1 (fact-only closed set)`），`requires_execution` 一并拒绝。
4. **`as_of` 必由调用方给**：PrepareOptions.asOf 变必填，不再回退 `now()`（快照口径容不得"现在"）。
5. **window 偏移归一**：`toEpochMs` 走 `withOffsetMinutes`，`+08` / `+0800` / `+08:00` 三种写法同一结论（r10 F2）。
6. **canonical 只接受纯对象**：`Date`/`Map`/类实例直接抛错（此前会静默序列化成 `{}`，r10 F6）。
7. **谓词形态新增 `scan`（扫描域）**：`where` 只描述判据、只进 find；`scan` 描述「看哪一批」、进 find 与 scope 两侧。`witness.rows_scanned` 口径随之定为**域内检查过的行数**（此前 find 与 scope 共用同一 WHERE，干净批的扫描面恒为 0，fact 型 PASS 被空洞守卫打成 NEEDS-MATERIAL——端到端实测暴露）。`scan` 是**新增可选字段**，不写它的既有 spec 语义不变（扫描面 = 整表）。
8. **数字口径写明为 ES `Number::toString` 形态**（含 `1e+21`/`1e-7`），并明确三条相对 RFC 8785 的有意偏离：
   字符串 NFC 归一、对象 `undefined` 整键省略、只接受纯对象（r10 F4）。

### 语料 digest 差异（须可追溯）

| 时点 | digest | 说明 |
|---|---|---|
| 0c03d01（v0.5 快照） | `74659809c8939dc313dcf9fd202a9c0acf33e3af5fb20f9b6ad03f94a629feea` | 129 文件，spec 内 `contract_version: "0.4"` |
| v1.0 冻结 | `388604230680f9606635caf1d55403703347097ef0337a1aba8337fdaaa076f0` | 129 文件，逐文件仅 `contract_version` 字段 0.4→1.0；**案例数与案例语义零变化** |

改判依据：语料冻结守卫按文件哈希比对（`corpus/freeze.mjs`），任何字段微调都会改 digest——所以版本钉定必须配一张
"差在哪儿"的表，否则后人只看到两个哈希，不知道是"语义变了"还是"版本号写了进去"。

### 记账纪律

- `corpus/` 只增不改：新增案例随时可以；改已冻结案例 = 必须升 `corpus_version` 并在此记差异。
- `freeze.mjs --write` 只在作者席执行；评审席与 CI 只跑校验（`node corpus/freeze.mjs`，有漂移 rc=1）。
- 契约形状变更（字段增删/语义翻转）走 `contract_version` 1.0 → 1.1；只改文档表述不改哈希的不升版，但要在此记一行。
