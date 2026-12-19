---
name: verify-contract
description: verify 三 JSON 契约（material/spec/report）现行版本与冻结规则
kind: 规范
---

# verify 三 JSON 契约（D0 · 草案 v0.2）

> M13-1 的第一步：契约先行。三个 JSON 是唯一接口真相——TS 参考实现、Rust 二进制、黄金语料都只认这三个形状。
> **冻结条件**：①评审席 direct-30389fca（fdc757f6）与 direct-7510b90f（302cb119）两份意见收敛；②**七型 checker 形状齐**（sql / sql-pair / count / exists / file / command / agent，corpus 每型 ≥1 案例）；③`contract_version` 钉为 `1.0` 并在 CHANGELOG 记。冻结后任何变更走 `contract_version` 自增。

## 0c. 契约 1.5 增量（2026-12-19，#518 优先 4，#94 选 A）

- VU 新增可选 `tags` / `owner`，规则见 §1 字段铁律；1.1–1.4 行为零变化。
- 不改 `verify list` 的列与筛选。
- 语料冻结至 `1.7`（67 → 69 例）：`vu-metadata-1_5`、`red-vu-metadata-1_4`。

## 0b. 契约 1.4 增量（2026-12-18，#518 第二片）

- **已落地：`count`/`exists` 谓词形态的空扫描域一致性**（见 §2.1）。TS 与 Rust 两端统一先按同一 `renderScan` 产出的 `predicate.scan` 计算扫描域行数作为 `witness.rows_scanned`（`predicate.where` 不进 scope），`witness.rows_matched` 记实际命中行数。
- **判定与错误优先级**：`ERROR > NEEDS-MATERIAL > PASS/FAIL`。构造错、查询错、`count.against` 右值为 NULL 或非有限数等均先判 `ERROR`；其后只要扫描域为空（`rows_scanned === 0`），直接判 `NEEDS-MATERIAL`（无论 `op`/`value`/`against` 或 `expect=true/false`）；非空扫描域再按声明条件判 `PASS`/`FAIL`。
- **版本门与向后兼容**：引擎支持 `1.1 / 1.2 / 1.3 / 1.4`（1.5 自 §0c 起），未知版本（如 `1.6`）入口拒跑 `unsupported contract_version`。`1.1 / 1.2 / 1.3` 既有契约保持原扫描口径和既有冻结报告逐字节不变；`1.4` 继承 `1.3` 全部形态与安全守卫（`glob`/`not-glob`、pragma、derived、views、`isolationRefusal`、`snapshot_views`、`input_errors`）。
- **增量语料**：语料冻结至 `1.5`（47 → 53 例，已有 47 例零改动），新增覆盖 `count`/`exists` 空扫描域、非空域零命中/有命中、`count.against` NULL 错误优先级与 `1.3` 向后兼容。

## 0a. 契约 1.3 增量（2026-11-11，属主「批准 1.3 范围」，#80 / #232）

1.3 的范围分三次落地，本节随每次合并补全。完成标准与关单条件见 #80 正文。

- **已落地：谓词 op 新增 `glob` / `not-glob`**（见 §1.5）。渲染成 SQLite 原生 `GLOB` / `NOT GLOB`，TS 与 Rust 两个引擎跑同一句 SQL；不引入正则，也不引入自定义函数。共享向量在 `packages/verify/core/tests/fixtures/predicate-glob.json`，覆盖 #232 的路径语法：绝对路径、`..` 段、反斜杠、控制字符、空段、单一包前缀。两个引擎必须渲染出逐字节相同的 SQL、命中同样的行、拒绝同样的条件。向量不在语料里，所以 `corpus_version` 不变。
- **版本门**：引擎能跑 1.1 / 1.2 / 1.3。声明 1.1 或 1.2 却用了 `glob` / `not-glob` → 入口 `version_shape` 拒跑，并点名要升到 1.3。未知版本 → `unsupported contract_version`。
- **prepare 盖最小够用的版本**：spec 用到 1.3 形态才盖 `1.3`，否则照旧盖 `1.2`（`BASELINE_CONTRACT_VERSION`）。所以不用新形态的 spec 与 1.2 引擎冻出的字节一致，旧引擎照样能跑。旧引擎遇到 1.3 spec 会点名拒绝，不会静默跑。
- **消费仓引擎下限**（meta）：按默认盖的版本（1.2 → 0.107.0）取，不随引擎能跑的最高版本平白抬高。
- **顺带补齐的 parity**：Rust 引擎此前不检查条件 op 的闭集，会把任意 op 字符串拼进 SQL；TS 在 #19 已经堵上。1.3 起 Rust 同样拒绝，错误文字与 TS 一致。
- **已落地：只读 pragma 来源**（第二部分 a）。`predicate.from` 可以写成 `{ "pragma": "<名>", "arg": "<表>" }`，渲染成 `pragma_<名>('<表>')`。
  - 白名单：`table_info`、`table_xinfo`、`index_list`、`foreign_key_list`（`arg` 是快照里的表）；`index_info`、`index_xinfo`（`arg` 是索引名）；`user_version`（不带 `arg`）。各自的列固定，写在契约常量 `PRAGMA_SOURCES` 里，两个引擎、prepare、run 共用这一张表。
  - 白名单外的 pragma（`writable_schema`、`foreign_keys` 等）在 prepare P2 和渲染器两处都拒绝。把 pragma 写成表名（`from: "pragma_x"`）同样拒绝：SQLite 会把 `pragma_x` 当作表值函数，这条路一开就绕过了白名单。
  - prepare 用快照探针核对 `arg` 指向的表确实存在，并按该 pragma 的固定列核对 `select`、`where` 里用到的列。
  - witness 统计 pragma 自己的行数（如 `pragma_table_info('orders')` 3 行），所以结构检查不会被零扫描规则降级。
  - 这些 pragma 返回的列里，有五个是 SQLite 不允许裸写的保留字：`from`、`notnull`、`table`、`to`、`unique`（契约常量 `QUOTED_IDENTS`）。渲染器只给这五个加双引号，其余标识符照旧裸写。1.3 之前用到这五个名字的判据本来就会报错，所以没有哪个能跑的判据会因此改变渲染结果。
  - 共享向量：`packages/verify/core/tests/fixtures/predicate-pragma.json`（12 例、9 条拒绝）。
- **已落地：派生表与 spec 视图**（第二部分 b，裁定 ② ③）。
  - **派生表**：`predicate.from` 可以写成 `{ "derived": <谓词> }`，渲染成 `(<内层 findSql>) AS derived`。外层读内层的输出列：`select` 的列名（去掉表限定）和聚合别名；同表限定写 `derived.<列>`。可以嵌套，最多 4 层（`MAX_DERIVED_DEPTH`）。仍是同一套机械 AST，不引入手写 SQL。
  - **视图**：spec 顶层 `views: [{ "name": "<snake_case>", "predicate": <谓词> }]`，按声明顺序创建。`from: "<视图名>"` 引用它。名字须匹配 `^[a-z][a-z0-9_]*$`，不以 `sqlite_` / `pragma_` 开头，不重名，也不能与快照里的任何对象同名（否则临时视图会遮住它）。视图只能读快照表、pragma 来源、派生表和**声明在它之前**的视图。spec 冻结时这组名字一起冻结，就是它的词表。
  - **快照里存的视图一律不执行**：它的 SQL 是数据产出方写的。prepare 探针列出它们的名字，`from` 指向其中之一 → P2 点名拒绝，改为声明 spec 视图。1.3 spec 在 run 时还会再查一遍：谓词来源、sql-pair 的 `table` 侧、`count.against.from`、视图、手写 sql 的 FROM/JOIN，任何一处读到快照视图 → `snapshot_view` 拒跑。1.2 spec 行为不变。
  - **只在内存里执行**：用到派生表或视图的 spec 在 run 开始时隔离——快照仍以只读方式打开，`temp_store` 设为 MEMORY 并读回确认（不是 2 就 `isolation_unavailable` 拒跑），视图建成 TEMP VIEW，然后重新 `query_only`。run 结束时重算快照文件的 sha256，必须与建视图之前相同，否则 `snapshot_changed` 拒绝出报告。没有派生表和视图的 spec 不走这条路，1.2 行为与 witness 逐字节不变。
  - **为什么不用 `:memory:` 连接 + `ATTACH` 快照**（11-11 设计稿里的写法）：实测在这种连接上 `pragma_user_version` 读到的是空内存库的 0，而且这个表函数不收 schema 参数，等于让 1.3 的 pragma 来源静默答错。改用"快照只读连接 + 内存临时库"：视图与派生表的中间结果都只在内存里，快照文件从打开方式上就写不了，结束时再用 sha256 证明没变。
  - **红队断言**（裁定 ②）：prepare P2 拒绝任何一处字符串里出现快照自身路径（`--db` 的绝对路径）的候选或视图；1.3 spec 的手写 `sql` / `scope_sql` 去掉注释和字符串字面量后出现 `ATTACH`、`DETACH` 或 `file:` → run 拒跑（`snapshot_reference`）。机械谓词从构造上产生不了这些文本。
  - **构造面输入**：视图放在候选文件的信封里，`{ "views": [...], "candidates": [...] }`；`verify prepare` 与 `verify lint-candidates` 读同一个文件。作业端点 `POST /api/verify/prepare` 收可选的 `views` 字段。
  - 共享向量：`packages/verify/core/tests/fixtures/predicate-derived.json`（6 个派生表用例、3 个视图、3 个读视图用例、11 条拒绝）。
- **已落地：归档采集器 `verify collect archive`**（第三部分，#232）。
  - `verify collect archive <file.tgz|file.tar> --out <snapshot.sqlite> [--max-entries N] [--max-bytes N] [--max-path N]`：只读输入，写一份新的 SQLite 快照；`--out` 已存在就拒绝（rc 1）。快照写出来就是 rc 0，**含错误行也是**——读失败是观测数据，不是过程错误。用法错 rc 2。
  - **确定性**：按流顺序在内存里建行，最后 `VACUUM INTO` 落盘；同一输入在同一引擎上得到逐字节相同的快照。
  - **只有原始观测，没有判定列**（没有 `ok` / `changed` / `invalid`）：
    - `archive_meta(key, value)`：`collector`（`archive@1`）、`input_name`（只记文件名）、`input_sha256`、`input_bytes`、`compression`（`gzip` / `none`）、三个上限、`entries`、`errors`。
    - `archive_entries`：每个 tar 头一行，按流顺序，PAX `x`/`g`、GNU `L`/`K` 头也各占一行，所以孤悬的扩展头看得见。列：`seq`、`header_offset`、`path`（生效路径：PAX `path` > GNU 长名 > ustar 前缀/名字，按 UTF-8 解码，非法字节成 U+FFFD）、`path_hex`（原始字节）、`header_name`、`typeflag`（原样字符，NUL 记空串）、`size`、`mode`、`linkname`、`payload_sha256`（无载荷的类型为空）、`header_checksum_ok`、`pax_keys`（作用于该行的 PAX 键，排序后逗号连接）、`path_occurrence`（同一路径在此之前出现的次数 + 1；AST 没有 GROUP BY，"不得重复"就写成 `path_occurrence > 1` 即违规）。
    - `archive_errors(seq, header_offset, kind, detail, raw_hex)`：`kind` 取 `unreadable`、`empty_input`、`malformed_input`（gzip 数据损坏）、`not_tar`、`truncated`（gzip 或 tar）、`malformed_header`（含头校验和不对、size/mode 不是数字、PAX 记录格式错）、`orphan_pax`、`missing_end`、`bound_entries`、`bound_bytes`、`bound_path`。会让后续流不可靠的错误出现后就停止采集，之前的行保留。
  - **有上限**：默认 10 万个头、1 GiB 解压后载荷、4096 字节路径，记在 `archive_meta`。gunzip 带 `maxOutputLength`，解压炸弹变成一行 `bound_bytes`，不会把进程撑爆。
- **已落地：读不到的输入不得按空集判 PASS**（#80 第 7 条）。契约常量 `COLLECT_ERROR_TABLES = ["archive_errors"]`。1.3 spec 的快照里这些表有行时，每个本会 PASS 的 assert 单元改判 **ERROR**，`evidence.input_errors` 列出表与行数，`reason` 为 `input_errors: N row(s) in archive_errors — …`。FAIL 与 NEEDS-MATERIAL 不变。"没有输入"（合法但空的归档）由已有的零扫描规则判 NEEDS-MATERIAL。TS 与 Rust 同规则、同文字；1.2 spec 不受影响。
- **可运行示例**：`examples/verify-archive-collect/`（#232 全部用例，`make-archives.mjs` 逐字节造输入；CLI 测试跑同一份材料、候选与评审）。

## 0. 契约 1.2 增量（2026-10-21）

1.1 之上新增「右值可引用列」两类形态：同表列对列 `{col}`、`count.against` 单值标量（`agg` 必填）。
1.1 spec 兼容运行；1.1 声明却携带 1.2 形态 → 入口 `version_shape` 拒跑。报告增
`compared_rows`/`compared_total`/`compared` 观测面与 `evidence.spec_error` 封闭码表；语料 33→44 例
（digest `ee1a0a1d…`→`683766f1…`）。逐条设计与迁移记录见
[CHANGELOG 0.107.0](../CHANGELOG.md)；可发现性命令（`verify example` / `--checker` 等）属命令面，
不改变三 JSON 形状。


## 1. 规范文件（spec，`.yglverify.json`）

```json
{
  "contract_version": "1.0",
  "spec_id": "vs_7f3a…",
  "spec_version": 3,
  "title": "FBA 头程运费对账",
  "domain": "logistics.freight",
  "created": "2026-10-20T09:00:00.000Z",
  "runtime_min": "1.0",
  "verifier": { "engine_version": "0.1.0", "corpus_version": "1" },
  "as_of": { "kind": "snapshot", "value": "2026-10-19T22:40:00.000Z" },
  "vu": [
    {
      "id": "V1", "role": "source", "title": "圈定本批账单", "severity": "S2",
      "source_clause": "本批 2026-10 头程账单（verbatim）",
      "checker": { "type": "sql", "sql": "SELECT id, order_id, amount FROM freight_invoices WHERE batch='2026-10'" },
      "expected_from": { "kind": "runtime-query", "note": "当前态查询" },
      "outputs": { "rows": "rowset" }
    },
    {
      "id": "V2", "role": "assert", "title": "账单金额与应付一致", "severity": "S1",
      "source_clause": "每张运费发票金额与对应订单应付金额一致（verbatim）",
      "checker": {
        "type": "sql-pair",
        "left":  { "from": "$V1.rows", "key": "order_id", "value": "amount" },
        "right": { "table": "purchase_orders", "key": "id", "value": "payable_amount" },
        "compare": { "mode": "tolerance_abs", "value": 0.01, "currency": "CNY", "scale": 2, "cardinality": "1:1", "null": "error" }
      },
      "expected_from": { "kind": "material-extract", "source_id": "src_…", "anchor": "报价基准.xlsx·Sheet1·R5C3", "quote": "2.35 元/kg（verbatim 复读）" }
    }
  ],
  "attachments": [
    { "role": "baseline",   "path": "attachments/报价基准.xlsx", "sha256": "…", "mime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "size": 18234 },
    { "role": "submission", "path": "attachments/账单截图.png", "sha256": "…", "mime": "image/png", "size": 90211 }
  ],
  "sealed": { "review": false }
}
```

**字段铁律**

- `role`：`assert` 参与总判定；`source` **不参与折叠**（PASS-by-construction；取数失败=ERROR 级联到引用它的下游）、不进 summary 分母，且必须被至少一个下游 `$vu:<id>.out` 引用（否则空转，构造拒绝）。管线引用统一命名空间 **`$vu:<vu-id>`**（r3 意见 b：避免 PG 占位符 `$1`/`$$`、金额 `$50` 被误认）。
- `severity` ∈ `S1|S2|S3`：构造阶段按判据语气赋值（必须/不得→S1，应→S2，建议→S3），自审只可上调；**不改变 overall 数学**，只影响呈现顺序与处置优先级（**NEEDS-MATERIAL 自动开 task**；首版 FAIL 只进报告例外清单、不自动开——与 md 决策表 E 一致，R9）。
- `tags` / `owner`（**契约 1.5**，可选）：`tags` 为小写 slug 数组（`^[a-z0-9][a-z0-9._-]{0,63}$`，只定语法），`owner` 为非空字符串。仅 1.5 允许，1.1–1.4 携带即 `version_shape` 拒跑并点名升版。报告 `vu[]` 逐字投影（未声明不出现）；与 `severity` 同侧，不进 `verdict`/`overall`/`summary`。
- **checker 形状互斥**：`checker` 是**标签联合**——`type` 决定其余键。`sql-pair` 的每一侧是 **`from`（rowset 引用）或 `table`（基表）二选一，不得并存**（fdc757f6 ①）；`from` 在位时 `key`/`value` 指 rowset 列名，`table` 无意义。
- **count 形状闭合**（评审 R2）：`count` 的集合来源 **`from`（上游 `$Vx` 行集）或 `sql`（业务数据源单语句）二选一，不得并存、不得缺失**；`from` 在位时 `scanned = 上游行数`、`matched = 计数`；`sql` 在位时 `scanned = 源表行数`。占位绑定语法：`from` 写 `"$vu:V1"`（行集）或 `"$vu:V1.rows"`（同义），引擎按 `$vu:` 命名空间解析；`sql` 文本内不支持占位展开。
- **`scope_sql`**（评审 r3 追补，已反灌契约）：`sql` 型找违规时用于证明「扫的是本批范围」的旁路查询——必须返回**单行单列非负整数**（通常是 `select count(*) …`），引擎取其值作为 `rows_scanned`；多行/多列/非整数 → **ERROR**（N1）。无 `scope_sql` 时回退源表行数，且要求 `sql` 自带 WHERE。
- **CompareSpec**（评审 B5 + R7 单一形状）`compare`：`mode ∈ exact|tolerance_abs|tolerance_rel|window|subset|superset|range|regex`；`currency`+`scale` 必填则按最小单位整数比较（禁浮点直比）；`cardinality ∈ 1:1|1:N|N:1`（默认 1:1，重复键→ERROR 点名；`1:N` 须带 `agg`）；`null ∈ error|equal|ignore`（默认 error）。
  - **ε 规则**：`exact` **不带 ε**（带 `value` 即构造错误）；`tolerance_abs`/`tolerance_rel`/`window` 的 ε **必须 0 < ε**（ε=0 就是 exact，混用即空转）；`range` 用 `value`=下界、`value_max`=上界。
  - **相对容差分母（W3）**：`tolerance_rel` 判 |l−r| ≤ ε·|r|，**分母取期望侧 r**；r=0 时退化为 l==0。换分母等于换判据，属破坏性变更。
  - **时间字面量（W1b）**：`window` 只收纯日期 `YYYY-MM-DD` 或**带时区**的 datetime（`Z` / `±hh:mm`）；无时区时间戳构造期 ERROR。
  - **unit 只属 window**，取值 `d|h|s`；其余模式带 `unit` 即构造错误。
- `expected_from`：值三源之一——`material-extract`（带 `anchor` + **`quote` 原文复读**，锚点可机械核对）、`explicit`（专家显式给出）、`runtime-query`（运行时查询）；prepare 时冻结。
- **附件两阶段**（评审 B4）：`baseline` 在 submit 冻结（值进 spec）；`submission` 的字节在 run 时校验 `sha256`（同路径换内容=新附件行）；附件走 content-addressed blob（sha256/size/mime），不参与 FTS。
- **附件落点裁定**（评审 R3，冻结前置）：**新表 `attachments`**（走九触点：SCHEMA_SQL/实体/迁移/写服务/读服务/导出/清理/测试/文档），**不在 `sources` 增列**——`sources` 只按 `sha1(text)` 存 UTF-8 正文且 `url_hash` 重复早返回（`writes.ts:139,152`），没有二进制按字节入库的路径；把附件塞进 source 会让「同一路径换内容」静默复用旧行。spec 的 `attachments[].sha256` 即 `attachments.content_sha256` 的外部锚。
- `as_of`（评审 C2）：所有时间窗口与 `now()` 必须锚定——`kind: snapshot`（SQLite 用文件哈希，PG 用只读事务快照 id）。
- `sealed.review`：封包是否允许 review 层（默认 false；`--with-review` 置 true）。

## 1.5 谓词 AST（机械生成的唯一取数形态）

prepare 产出的 spec **只允许谓词 AST**，不允许手写 SQL（`authored:"manual"` 只在评审放行的存量/例外场景）。
引擎从**同一个 AST** 渲染 find 与 scope 两段查询，二者共享逐字相同的 WHERE 子句——这是"扫描面不可伪造"的实现方式。

```jsonc
{ "type": "sql", "fail_when": "rows>0",
  "predicate": {
    "from": "bills",
    "select": ["id", "batch"],
    "agg": [{"fn": "sum", "col": "amount_cents", "as": "total"}],
    "where": { "op": "and", "conditions": [
      { "col": "batch", "op": "=", "value": "2026-07" },
      { "op": "or", "conditions": [
        { "col": "bills.amount_cents", "op": ">", "value": 100000 },
        { "col": "status", "op": "in", "value": ["hold", "void"] }
      ]}
    ]}
  }}
```

- 条件 op 闭集：`= != > >= < <= in between is null is not null`，1.3 起加 `glob not-glob`；`in` 传非空数组，`between` 传两元素数组且**闭区间**（含两端）。
- **`glob` / `not-glob`（1.3）**：值是非空字符串模式，按 SQLite `GLOB` 语义匹配。
  - 大小写敏感；`*` 匹配任意串，`?` 匹配单个字符，`[...]` / `[^...]` 是字符类。
  - 没有转义符，反斜杠就是字面字符。
  - 不接受 `{col}` 右值，不做 ISO 时间规范化；NULL 对两种写法都不命中。
  - 路径语法检查的写法见 `packages/verify/core/tests/fixtures/predicate-glob.json`，例如 `*/../*`、`*//*`、``*[<U+0001>-<U+001F>]*``。
- **元素同型**（r8 F3）：`in` / `between` 的元素必须全为数字或全为字符串——混合类型在 PG 直接报错、在 SQLite 按类型序比较，结论不可移植；`is null` / `is not null` 带 `value` 是构造错误（不得静默忽略）。
- 组节点 `and|or|not` 可嵌套；`not` 内部按 AND 连接后整体取反。
- `agg` 支持 `count|sum|min|max`（count 可省略 col）；别名进报告，便于审计，且**别名必须唯一**（自动名 `count_all` 也在唯一性检查内）。
- **纯聚合形态**（r8 F1）：`agg` 非空时 `select` 必须为空数组——列与聚合混排需要 GROUP BY，而 AST 里没有 GROUP BY，渲染出的 `SELECT batch, SUM(x)` 在 PG 非法。纯聚合适用于总额对账：两侧都用 `agg:sum` 的 sql-pair 谓词侧比较总额。
- **sql-pair 的谓词侧**（r8 F1）：`{ "predicate": {...} }` 是最新形态，值列 = 该谓词唯一的 agg 列，key 缺省为常量 `"total"`；两侧都用谓词即"总额对总额"。谓词侧必须恰好一列 agg、且查询只产出一行。
- **count / exists 也接受谓词形态**（r8 F2）：`{"type":"count","predicate":{...},"op":"==","value":N}` 由引擎渲染 `SELECT count(*)`；`{"type":"exists","predicate":{...},"expect":true}` 渲染 `SELECT 1 ... WHERE`。手写 SQL 形态仍是评审例外，不属于机械生成面。
- **谓词形态的扫描域 `scan`**（1.0 定稿）：`Predicate.scan` 是「这次检查看哪一批数据」的域过滤（AND/OR/NOT），渲染进 `findSql` 与 `scopeSql` 两侧；`where` 只描述判据、只进 `findSql`。因此 `witness.rows_scanned` 的含义是**域内检查过的行数**，`rows_matched` 是命中判据的行数。把批次条件写进 `where` 会让干净批次扫出 0 行被判 NEEDS-MATERIAL（M13-1 端到端实测到的错误用法）。
- **零扫描判定**：fact 型 PASS 且 `rows_scanned === 0` → 降级 NEEDS-MATERIAL（「扫了 0 行」只能说明没数据，不能说明合规）。
- **时间字面量规范化**（r8 F4/F5）：带偏移的 ISO 时间（`+08:00` / `+0800` / `Z`）在渲染时统一折成 UTC `Z`——SQLite 里日期是字符串，`BETWEEN '+08:00'` 是字典序比较，与时间序不等价；折成 Z 后同一 spec 在任何机器上给同一结论，Rust 侧同口径。无时区的时间字面量仍拒绝（W1b）。
- 标识符守门：列名/表名只允许裸标识符（可 `表.列`），表达式与子查询一律构造期拒绝；字符串值按 `''` 转义。
- **找违规型（`fail_when:"rows>0"`）必须给 where**，否则整表非空就能冒充"扫过本批"。
- 渲染结果 `rendered.find_sql` / `rendered.scope_sql` 写进报告 evidence，与 witness 对账。
- `authored:"mechanical"` 的手写 sql 直接 ERROR（机械 spec 只能用 predicate）；手写 sql 形态必须自带 `scope_sql` 或 WHERE。

### Contract 1.2 下的元数据采集替代路径（1.3 起可直接用 pragma 来源）

需要检查 SQLite 列存在性，而 `predicate.from` 不能表达 `pragma_table_info(...)` 时，可先对静止、完整的源快照只读采集，将结果落成独立 evidence SQLite 的普通表，再用现有 count/exists/sql 谓词验证。可运行示例及 PASS/FAIL 归档回归见 [schema snapshot recipe](../examples/verify-schema-snapshot/README.md)。报告的快照 SHA 指采集后的证据库；原源库 SHA 保留在 `collection_source` 中，两者不可混淆。这个替代路径不开放手写 SQL、不执行源 view，不等于 #80 的契约 1.3 扩展已完成。

## 1.6 prepare 流水线（P0–P5，评审 302cb119 拍板条件）

构造面 = **模型只提议、机器只接受机械形态**。五阶段全在 `packages/verify/core/src/prepare.ts`，每阶段拒绝都进 `rejected[]`（带 `stage` 与原因），不静默丢。

| 阶段 | 门 | 失败后果 |
|---|---|---|
| **P0** 材料冻结 | 材料非空；`materials_sha256` 由调用方文本算出；命中 `knownMaterialHashes` 只记 diagnostic（v1 是提示不是拦截） | 空材料 → `needs-material` |
| **P1** 判据抽取 | `source_clause` 与 `anchor.quote` 都必须在冻结材料里**逐字**存在；`anchor.locator` 必须由 `material_index` 声明；带 `#` 片段的 locator 按 §1.6「子句覆盖」的定位语法解析（`#<子句 id>` 先解析为子句、`#line=<n>` 为物理行），必须命中且含 quote；含不可判词（应尽量/建议/合理/酌情/视情况/适当）→ 拒 | 记 `rejected[stage=P1]` |
| **P2** 翻译成 VU | 只允许**谓词 AST**（手写 `sql` 一律拒；count/exists 的 `sql` 形态也拒）；`$vu:` 只允许出现在 `count.from` 与 sql-pair 侧，谓词内出现 → 拒（金额字面量 `$50` 不误伤）；渲染不得含时间函数；schema 探针**全量**校验表/列（sql、sql-pair 双侧、count、exists）；agent 必须带非空 rubric；`requires_execution` 只属于 agent 型；compare 走同一 `validateCompareSpec` | 记 `rejected[stage=P2]` |
| **P3** 盲审 | 复用 run 期 `ReviewRunner`（`blind:true`）：三问 fid/decidable/not-vacuous 缺一不可，未知 verdict/同问矛盾/reject/unclear/引用别的 VU 的 ok/锚点非逐字 → 都不 ready；**上限 3 轮**，每轮新上下文，出现可冻候选即收敛 | 记 `rejected[stage=P3]`；无 reviewer → `error` |
| **P4** 红队门禁 | 由调用方注入（要真库/真附件/真对抗样本）；未注入**不落 ready**（CLI 可退化为"空库最小红队"） | 失败 → `error`，且**不落可冻结 spec**（`spec` 省略） |
| **P5** 冻版 | `as_of` 由调用方给（快照口径）；`attachments` 从 `material_index.files` 映射（带**文件级 sha256/size**，防同一文本不同二进制重放）；`spec_version` 由调用方递增；`engine_version`/`corpus_version` 取构建版本 | `ready` 才产出 frozen spec |

**发射集（0.110.1 口径）**：prepare 的 P2 闸放行 `sql` / `sql-pair` / `count` / `exists` / **`file`**（file 的构造面校验=glob/ignore 非通吃）；`command` / `agent` 的构造面仍关（P2 直接拒）。**file 的可冻结需随材料提交附件**：prepare 把 material 附件从 blob store stage 到临时目录，P4 红队在该 staging 上跑 file 检查器（带 `--attach` 的 file 候选可正常冻版）；无附件时给可操作 P4 诊断（提示 `verify submit --attach <file>`）。工作区侧文件检查仍可走 `verify run --submission`。七型是**引擎闭集**，不是构造面闭集——两者口径分开读（验证席回灌 ②；#18.2 订正：旧文「P2 直接拒 file」与实现不符）。

> **prepare 的 rc 口径（r11 R6）**：`verify prepare` 只有在 `verdict="ready"`（产出可冻结 spec）时 rc=0；`needs-material`（材料不足/自审不通过）与 `error`（调用方配置缺件，如无评审器/红队未过）都返回 **rc=1** —— 它们都没产出冻结件，CI 应视为失败。判定原因在 `--json` 的 `verdict`/`rejected[]`/`diagnostics[]` 里，不要从 rc 反推三态。`run` 同理：rc 只表达过程（FAIL 报告仍 rc=0），判定看报告 `overall`。
`verdict` 三态归因（fdc757f6 F2）：`needs-material` = **材料本身不足**；`error` = **调用方配置/环境问题**（缺 reviewer、缺红队、红队失败）；`ready` = 可冻结。CLI 按 verdict 分流，不靠 diagnostics 猜。

**子句覆盖（#34）**：判据不得静默消失，但子句范围由规则决定（不是豁免清单）。子句 = 匹配
`clause_pattern` 的行（第 1 捕获组为 id；默认 `^([A-Z]+[0-9]+) `）；模式随 `verify submit --clause-pattern`
冻结并参与 material_id。声明模式却零命中、同 id 重复覆盖、孤儿评审、非法豁免/行号豁免 → 覆盖问题
（prepare `error` / lint `ok:false`）；默认模式零命中 = 具名跳过（SKIP ≠ OK，`coverage_skipped:true`）。
定位语法 `#<id>` 先按子句解析、`#line=<n>` 为物理行；`prepare.json` 带 `clause_scope`，`--json` 带
`coverage`。**完整规则（豁免形状/覆盖算法/发布门禁/契约面等）见冻结附录
[reviews/verify-clause-coverage.md](reviews/verify-clause-coverage.md)。**


## 1.7 file 检查的排除集（`ignore`，0.98.0）

```jsonc
{ "type": "file", "glob": "*.pdf", "min": 2, "require": ["invoice.pdf"],
  "ignore": ["*.tmp", "draft/**"] }
```

- `ignore` 是相对提交物根（POSIX 分隔）的 glob 数组，`*` 不跨目录、`**/` 可匹配零层或任意层（与 CLI 的 walk 同实现）；`**` 单独作通配一切会被 P2 拒。
- 被排除的文件**不进扫描面**：`witness.rows_scanned`/`rows_matched` 只统计可见文件，`evidence.ignored` 记排除数量。这样"临时文件混进来"不会稀释分母。
- `require` 与 `sha256` 仍按**字面路径**校验——即使该路径被 ignore 命中，缺文件/哈希不符照样 FAIL（排除是缩小扫描面，不是豁免义务）。
- 全部文件被排除 → NEEDS-MATERIAL（`every file was excluded by ignore globs — nothing left to scan`），不判 PASS。
- 构造期拒绝：绝对路径、含 `..` 段、空字符串、通吃 glob。

## 1.8 CLI 的文件形态（构造面输入，0.98.0）

`verify prepare` 不做模型调用，构造面产物由调用方（agent）以文件注入。三种文件都是**单对象或裸数组都收**：

```jsonc
// --candidates：模型提议的判据（P1/P2 会逐条机械校验）
{ "candidates": [{
  "source_clause": "账单总额须等于申报总额。",              // 必须在材料里逐字出现
  "anchor": { "quote": "账单总额须等于申报总额。", "locator": "material.md#I1" },
  "checker": { "type": "sql-pair",
    "left":  { "predicate": { "from": "bills", "select": [], "agg": [{ "fn": "sum", "col": "amount_cents", "as": "total" }], "scan": { "op": "and", "conditions": [{ "col": "batch", "op": "=", "value": "2026-07" }] } } },
    "right": { "table": "declared", "key": "id", "value": "total" },
    "compare": { "mode": "exact", "currency": "CNY", "scale": 2 } },
  "expected_from": { "kind": "material-extract", "source_id": "materials", "quote": "…", "anchor": "material.md#I1" }
}]}
// --reviews：盲审结论。**按 source_clause 对齐**（vu_id 由 prepare 生成，不要自己写；写成
// 旧版嵌套 `[[{vu_id…}]]` 会一条都匹配不上 → 判"自审不完整"）。每候选三条 findings，缺一条即不完整。
{ "reviews": [{
  "source_clause": "账单总额须等于申报总额。",     // 必须与 --candidates 里该候选逐字相同
  "findings": [
    { "question": "faithful",    "verdict": "ok", "reason": "…", "anchor": { "quote": "账单总额须等于申报总额。", "locator": "material.md#I1" }, "checkpoint": "anchor-verbatim" },
    { "question": "decidable",   "verdict": "ok", "reason": "…", "anchor": { "quote": "…", "locator": "material.md#I1" } },
    { "question": "not-vacuous", "verdict": "ok", "reason": "…", "anchor": { "quote": "…", "locator": "material.md#I1" } }
  ]
}] }
// --db：schema 探针用的库（只读打开；也可用 --attachments 目录 + 空库）
// 1.3：--candidates 信封里可以再带 "views": [{ "name": "big_orders", "predicate": {…} }]（见 §0a）
```

- `--candidates`/`--reviews` 读不到/JSON 解析失败 → rc=1 并点名文件；`verdict` 三态见 §1.6。
- `--draft`（0.98.0）：只跑 P0–P5 给结论，**不写** `spec.json`/`prepare.json`/`trace.json`、不消耗 `spec_version`；rc 仍按 verdict（ready=0 / 非 ready=1）。用于「先看机器能不能接受这批候选」，避免试错污染版本号。
- 未知旗标一律 rc=2 并点名（`unknown flag for verify submit: --attachment`）——构造期静默比报错危险（`--attachment` 曾静默落成 `files: []`）。

## 2. 报告（report，`report.json`）

```json
{
  "contract_version": "1.0",
  "run_id": "run_3f9c…",
  "started": "2026-10-20T09:02:11.000Z",
  "finished": "2026-10-20T09:02:19.500Z",
  "verifier": {
    "mode": "sealed", "binary_sha256": "…", "engine_version": "0.1.0",
    "spec_version": 3, "corpus_version": "1", "sealed_review": false
  },
  "as_of": { "kind": "snapshot", "value": "2026-10-19T22:40:00.000Z" },
  "summary": { "pass": 2, "fail": 4, "needs_material": 1, "error": 0 },
  "overall": "FAIL",
  "reason": "V2/V3 FAIL (S1)",
  "vu": [
    {
      "id": "V2", "role": "assert", "verdict": "FAIL", "severity": "S1",
      "source_clause": "每张运费发票金额与对应订单应付金额一致（verbatim）",
      "witness": { "rows_scanned": 42, "rows_matched": 3, "sources": [{"table":"freight_invoices","rows":42},{"table":"purchase_orders","rows":38}], "schema_fingerprint": "sha256:…" },
      "evidence": { "violations": 3, "rows": [ { "order_id": "A-1001", "left": 1290.40, "right": 1204.00, "diff": 86.40 } ], "sort": "key_asc" },
      "guard": { "leniency_checks": ["not-same-source", "bounded-tolerance", "falsifiable", "has-where"] }
    }
  ],
  "exceptions": [ { "vu": "V2", "severity": "S1", "row_count": 3 } ],
  "payload_sha256": "sha256:…",
  "artifacts": { "attachment_sha256": ["…"] }
}
```

**铁律**

- `overall`（评审 B1）：`FAIL if 任一 assert=FAIL`；否则 `NEEDS-MATERIAL if 任一 assert=NEEDS-MATERIAL`；否则 `ERROR if 任一 assert=ERROR`；否则 `PASS`。**优先级 FAIL > NEEDS-MATERIAL > ERROR > PASS**；`summary` 以 assert 为分母，source 单列 trace。
- `witness`（评审 B2 + R1/R4）：**fact 型（sql/sql-pair/count/exists/file）必填**——类型层面 `VuResultFact.witness: ScopeWitness` 非可选；`agent`/`command` 型可选。逐型口径见 **§2.1**（不同型的「空范围」「零匹配」结论不同，禁止一刀切）。`schema_fingerprint` 与 prepare 冻结值不一致 → **ERROR**。

### 2.1 witness 语义表（评审 R1）

> 「零扫描 ⇒ NEEDS-MATERIAL」只对**找违规**语义成立。逐型定义如下；G2 语料按本表写 `expected-report.json`。fact 层 = `sql|sql-pair|count|exists|file`（类型上 `VuResultFact` 强制 witness）；`command`/`agent` 不属 fact 层。

| checker | `rows_scanned` 口径 | `rows_matched` 口径 | 空范围（scanned=0） | 零匹配（matched=0） | 依据字段 |
|---|---|---|---|---|---|
| `sql`（**谓词形态**，r11 R1） | **域内行数**：与 find 同一次渲染的 `scan` 域（无 scan 时 = 源表行数；find 判据 `where` 不进 scope） | 违规行数 | **NEEDS-MATERIAL** | **PASS**（无违规） | `predicate.scan`/`fail_when` |
| `sql`（**手写形态** + `scope_sql`） | `scope_sql` 返回的单行单列非负整数 | 违规行数 | **NEEDS-MATERIAL** | **PASS**（无违规） | `fail_when`/`scope_sql` |
| `sql`（**手写形态**，无 `scope_sql`） | 源表行数回退（构造守卫要求 sql 自带 WHERE，否则 ERROR） | 违规行数 | **NEEDS-MATERIAL** | **PASS**（无违规） | `fail_when` |
| `sql`（fail_when=rows==0，找缺失） | 源表行数合计 | 命中行数 | **NEEDS-MATERIAL** | **FAIL**（应存在） | `fail_when` |
| `sql-pair` | 两侧键并集数 | **违规对数**（与契约示例 `rows_matched:3` 对齐） | **NEEDS-MATERIAL**（无可比键） | **PASS 当且仅当 violations=0**；键集不相交 → **FAIL** | `compare`/`cardinality` |
| `count`（**谓词形态**，1.4） | **域内行数**：与 find 同一次渲染的 `scan` 域（无 scan 时 = 源表行数；`where` 不进 scope） | 命中计数结果 | **NEEDS-MATERIAL**（`ERROR` 如 `against` 右值 NULL 优先于空扫描域） | 由 `op`+`value`/`against` 判定（非空域下 0 本身是合法计数） | `predicate.scan`/`op`/`value`/`against` |
| `count`（from/sql 或 1.1–1.3 谓词） | 上游行数或源表行数 | 计数结果 | **NEEDS-MATERIAL** | 由 `op`+`value` 判定（0 本身是合法计数） | `op`/`value` |
| `exists`（**谓词形态**，1.4） | **域内行数**：与 find 同一次渲染的 `scan` 域（无 scan 时 = 源表行数；`where` 不进 scope） | 命中行数（0/1+） | **NEEDS-MATERIAL**（无论 `expect=true` 或 `false`，引擎检查器内直接判定） | `expect=true` → **FAIL**；`expect=false` → **PASS** | `predicate.scan`/`expect` |
| `exists`（手写 sql 或 1.1–1.3 谓词，expect=true） | 源表行数 | 命中行数（0/1+） | **NEEDS-MATERIAL**（引擎装配期降级，非检查器内判） | **FAIL** | `expect` |
| `exists`（手写 sql 或 1.1–1.3 谓词，expect=false） | 源表行数 | 命中行数 | **NEEDS-MATERIAL** | **PASS** | `expect` |
| `file` | 提交物文件总数 | glob 命中的文件数 | **NEEDS-MATERIAL**（目录为空） | `min`/`require` 缺省时 **PASS**；`min>0`/`require` 命中缺失 → **FAIL** | `min`/`max`/`require` |
| `command`（**执行事实，不属 fact 层**，不进 §2.1 折叠判据；见 md §6.1） | — | — | 仅以 `expect_exit`/`stdout_matches` 判 | 同左 | `expect_exit` |
| `agent` | —（review 层） | — | 缺凭证/无 review runner → **ERROR** | 由 rubric 判 | `rubric`/`pass_if` |

> **聚合对（sql-pair 双侧聚合，r9 E3）**：两侧都是谓词聚合时必须各自先算 scope——任一侧 `rows_scanned=0` → **NEEDS-MATERIAL**（批号打错/漏批时两侧 SUM 都是 NULL，「同构缺失」不能判相等）。谓词侧与 rowset 侧混用 → 构造期 **ERROR**（键空间不相交）。

> **count/exists 谓词形态的扫描面（1.0–1.3 冻结口径 → 1.4 收紧，#518 第二片 / r11 R2）**：1.1–1.3 契约下 `count`/`exists` 谓词形态沿用源表总行数作为 `rows_scanned`，保持已冻结语料与历史报告向后兼容。**契约 1.4** 起，`count`（含 `count.against`）与 `exists` 的谓词形态与 `sql` 谓词同口径：先以同一 `renderScan` 产出的 `pred.scan` 计算扫描域行数作为 `witness.rows_scanned`（`pred.where` 不进 scope），`rows_matched` 记实际命中数；**错误优先级 `ERROR > NEEDS-MATERIAL > PASS/FAIL`**（构造错、查询错、`count.against` 右值为 NULL 或非有限数等一律先判 `ERROR`），其后只要 `rows_scanned === 0` 即直接判 **NEEDS-MATERIAL**（无论期望成立还是不成立、无论 `expect=true/false`），非空扫描域再按 `op`/`expect` 正常判 `PASS`/`FAIL`。1.4 同时继承 1.3 全部形态（`glob`/`not-glob`、pragma、derived、views）与安全守卫（`isolationRefusal`、`snapshot_views`、`input_errors`）。

> **review 层字段口径**：`ReviewFinding.checkpoint` 是 rubric 检查点 id 的正式通道（reason 前缀 `rubric:<id>` 仅为兼容）；只有**同一 VU** 的 ok findings 能覆盖检查点（跨 VU 冒领按未覆盖处理）。`spec.materials_sha256` 给出时，run 会在开 review 前复核材料哈希，不一致 → ERROR（W15）。
>
> **锚点 locator 校验（W8）**：引擎保证 quote 在冻结材料里逐字复读、locator 非空；quote 是否落在 locator 指向的 span 内，需 prepare 阶段带 material_index 才可判，v1 在报告里标注 `anchor_locator_unverified`，M13-2 收敛。

> **file 型 v1 能力边界（裁定 A/B/C 之 B）**：只判**结构/签名/清单**类事实——文件存在性、命中数量、行数、sha256、页数。**不做 OCR、不做内容语义理解**（图片里的金额、PDF 里的条款都不读）。带内容级判据的用例在报告里标 `dim: "content-pending-M13-2"`，不得算作已覆盖。
- 证据行 **canonical 排序**（主键升序、NULL 置末）——否则「逐字重放」不成立。
- **规范化算法**（评审 R10）：报告与语料比对一律走 **JCS 子集**（RFC 8785）：①对象键按 UTF-16 码元升序 ②数字按 ECMAScript `Number::toString` 形态输出（含 `1e+21`/`1e-7`，`-0` 归一为 `0`），NaN/Infinity 拒绝——即 JCS 原口径，不用"定点小数"限制③时间统一 RFC 3339 UTC 毫秒 ④字符串 NFC ⑤数组保序。TS 与 Rust 必须共用同一 serializer——TS 实现是 `packages/verify/core/src/canonical.ts`（`canonicalStringify`/`canonicalTimestamp`），跨实现向量在 `packages/verify/core/corpus/canonical/vectors.json`（**只增不改**，改 = 升版本），Rust 侧必须逐条对上。对象里值为 `undefined` 的键视同不存在（与 `JSON.stringify` 的可选字段语义一致）；数组里的 `undefined` 拒绝。**相对 RFC 8785 的三条有意偏离**（r10 F4，均写进 vectors 与测试）：①字符串先做 NFC 再转义（JCS 要求原样，但我们的材料来自 OCR/多语言文档，不归一同一句话就有两种哈希）②对象里 `undefined` 整键省略（JCS 未定义，不省略则"字段在内存里有但没值"会让哈希随实现漂）③只接受纯对象（Date/Map/类实例直接拒绝，JCS 对它们没有通用投影——把 `Date` 序列化成 `{}` 是伪装成功）。
- `schema_fingerprint` **方言相关**：SQLite 按 `sqlite_master` 表名+规范化 DDL 元组排序哈希；PG 按 `information_schema.columns` 的 (table,column,type,notnull) 元组排序哈希。prepare 冻结的值只能与同方言 run 比对，跨方言比对一律 ERROR。
- `payload_sha256`：整份报告除该字段外的规范化哈希（import 前可校验文件未被手改，评审 B3）。
- 报告**不可变**：重跑生成新 `run_id`。

## 3. 语料条目（corpus，`corpus/<case>/`）

```
corpus/
  <case>/
    case.json          # { id, title, targets: ["sql","sql-pair",…], dialect: ["sqlite","pg"],
                       #   expect: "expected-report.json", tags: ["vacuous","tolerance-boundary","duplicate-key",…] }
    spec.json          # 被验证的规范（输入）
    db.sqlite          # fixture 数据库（sql 型用；PG 用 schema.sql + data.sql）
    attachments/       # file/agent 型用例的附件（含 sha256 清单）
    mock/              # agent 型：mock gateway 请求-响应对（录制回放）
    expected-report.json  # 期望报告（除 started/finished/run_id/binary_sha256/payload_sha256 外逐字比对；浮点 canonical 化）
```

**判定权威（契约 1.4 起，2026-12-18，[#94 属主裁定第 2 项](https://github.com/NelsonLongxiang/ygl-trees/issues/94#issuecomment-7833211438)）**：**TS 引擎（`packages/verify/core`）是唯一判定权威**；报告、语料期望投影、封包与 canonical 向量都以 TS 产出为准。**Rust 引擎（`rust/yglverify`）当前非权威，其结果不作判定依据**，继续排队。因此判定规则的升级（新契约版本、新算子、扫描域收紧等）**先只改 TS**，不要求同提交对齐 Rust。

> 上述裁定之前的目标仍是四向 parity（`{SQLite, PG} × {TS, Rust}` 逐字一致），现降为**待恢复项**，不再是必过门禁。当前实际门禁如实如下，本段与代码一致：
>
> - `packages/verify/core/tests/corpus.spec.ts`（TS 引擎对冻结语料逐例比对期望投影）与 `verify self-check` 的 `corpus-cases` / `corpus-policies` 环在 `pnpm test` 链内，**必过**。
> - `packages/verify/core/tests/rust-parity.spec.ts`、`seal-parity.spec.ts` 在无 `rust/yglverify/target/release/yglverify` 时 **skip**（SKIP ≠ OK，不计为通过）；只有显式设 `YGL_REQUIRE_RUST=1` 才把缺二进制变成红灯。`pnpm test:rust`（`cargo test`，含 `corpus_parity`）**不在 `pnpm test` 链内**，需手工执行。
> - 语料外已知 TS/Rust 分歧四处待修（`engine.ts` ↔ `engine.rs` 三处、`compare.ts` ↔ `compare.rs` 一处，清单见 #518 现状评估第 3 项），在 Rust 专项排期内核实并修复。
> - **恢复为必过门禁的条件**：轮到 Rust 专项时，① 先在相同冻结输入上修完上述分歧，② 执行完整 `pnpm test:rust` 与 `YGL_REQUIRE_RUST=1` 的 parity 全绿，③ 再把 parity 接进 `pnpm test` 必过门禁并回改本段。在此之前任何文档、评审或验收不得以 Rust 产出作为判定依据，也不得因 Rust 未对齐而阻塞已批准的 TS 契约升级。

**矩阵门禁（G2）**：七型 × 七域边界（空表/空集/全 NULL/重复键/容差边界/负值/大数/Unicode/时区窗口）至少各一条案例。
**红队门禁（G3）**：≥8 例故意松弛/错误规格必须 100% 被拒（恒真谓词、错列、同源期望、无 WHERE、全匹配 glob、含税误读）。

## 4. 命令面（M13-1 实现目标）

```
verify list
verify submit --title <t> --text <file|-> --attach <file>…          # 注册材料（baseline=source / submission=附件）
verify prepare <spec>                                               # 提取→翻译→自审（盲审 ≤3 轮，含红队）
verify run <spec> [--db file] [--pg url] [--attachments <dir>] [--json]
verify report <run_id> [--json]                                     # 复核历史报告
verify report import <report.json>                                  # 二进制跑回的报告入库（校验 binary_sha256/spec_version/payload_sha256）
verify trace <spec> [--json]                                        # 构造追溯（只读）
verify export <spec> --out <file>                                   # 构建原料 .yglverify.json
verify archive <run-id|spec-id> [--with materials|snapshot|binary|all] [--out <file>]
verify archive verify <file.yglverify.zip>                          # 重算归档全链
verify list --unarchived                                            # 跑过但没归档的 run
verify collect archive <file.tgz> --out <snapshot.sqlite> [--max-entries N] [--max-bytes N] [--max-path N]   # 1.3：归档原始观测 → 新快照
```

> 命令名唯一：`verify report import`（fdc757f6 ②，与设计文档 §8.5.1 同步；曾写作 `import-report`）。

**提交附件（0.101.0）**：`submit --attach <file>` 与 WebUI 上传共用同一写入函数——附件字节进**内容寻址仓** `$YGL_HOME/verify/blobs/<sha 前 2 位>/<sha256>`，`materials/<id>/material.json` 的 `files[]` 记 `{path,sha256,mime,size,stored,blob:true}`；归档时按 sha 取字节，不再依赖材料目录里的副本。去重免费：同一份文件重复提交只占一份磁盘。

**rc 契约**：`0`=跑完出报告（含 FAIL/NM/ERROR 结论）、`1`=运行错误、`2`=用法错误。判定在报告不在退出码。

**`--db` 语义（r15 P1-1）**：在 `verify` 组里 `--db <file>` 一律指**业务库快照**（run/prepare 的取数对象），工作区库固定是 `$YGL_HOME/ygl-trees.db`——verify 命令不会打开业务库做 ygl schema 迁移，也不写它；`run` 先复制快照再读，`data_source.sha256` 记的是**原始字节**。这是「证据可复核」的前提：任何会改写源库的路径都不该出现在验证链上。

**测量来源（#171 建议 3）**：`verify run` 与 `verify tree run` 可给 `--provenance <json文件>`，HTTP run 请求体用 `provenance` 对象。必填字符串为 `probe_sha256`（64 hex，可带 `sha256:`）、`platform`、`runtime`、`package_manager`（含版本）和非敏感 `identity`（角色/会话标识）。字段闭集，不收额外 token/环境字段；不读取主机凭证。这是调用方自报，不证明身份真实。报告 `data_source.producer` 保留归一内容，`data_source.provenance` 给出 `first/same/changed` 与基线 run/hash；基线是同 spec_id/spec_version 的第一份完整性有效且带来源的报告。连续用新来源运行不会自动消除 `changed`；曾给来源后省略也算变化。tree 将 changed 叶映射为 STALE 并向父传播，保留原 report_verdict，归档包含来源字段并参与 payload 哈希。历史上从未给来源时保留旧形状，不回写历史报告。

**`--no-archive`**：`run` 默认归档（契约 §7），`--no-archive` 跳过；归档失败不改写报告、但 rc=1（过程错误）。

**未知旗标**：verify 组每个动作有旗标白名单，未知旗标一律 rc=2 并点名（`unknown flag for verify run: --attachment`）——构造期静默比报错危险。

## 4.7 服务面（M13-2，0.100.0 → 0.102.4）

浏览器侧只读 + 材料草稿 + 附件上传 + 作业式 prepare/run，全部走 `$YGL_HOME/verify/*` 文件工件，不碰工作区库：

```
GET  /api/verify/specs | spec?id= | reports[?spec=] | report?run= | archives | materials | material?id=
PUT  /api/verify/blob?name=&mime=     # 原始字节入内容寻址仓（服务端算 sha256）
POST /api/verify/material             # {title,text,attachments:[{sha256,name}]}
POST /api/verify/prepare              # {material_id,candidates,reviews,snapshot_sha256,draft?,as_of?}   [--enable-verify-jobs]
POST /api/verify/run                  # {spec_id,snapshot_sha256,no_archive?}                            [--enable-verify-jobs]
```

- **id 一律白名单 `^[A-Za-z0-9_-]{1,128}$` + 解析后包含性断言**；越界与不存在都回 404（不区分，避免探测）。r18 P1 曾实测 `?run=../../leak` 读到 verify 根外文件。
- **归属口径**：验证器工件是 home 级，与 R16 项目选择正交——不套选择门、不按项目过滤。
- **附件两步**：先 PUT 字节入仓，再提交 sha256 引用；客户端不报哈希、不传路径。引用未入仓 blob → 400；单文件上限 64 MiB（按服务端实收字节计数，不信 `Content-Length`）；超限 413 JSON。
- **写端点头**：`POST /api/verify/material` 要求 `application/json`（否则 415）。
- **上传门**：serve 绑非回环地址时默认关（403），`YGL_VERIFY_ALLOW_UPLOAD=1` 开、`=0` 强制关；门的是端点本身，不是只藏 UI 按钮。
- **孤儿清理**：`blobs/.incoming/*.part` 在服务启动与每次上传前按 mtime 清 6 小时以上残留（断连/超限留下的半截文件）。
- **作业式 prepare/run 默认关闭**：`webui serve --enable-verify-jobs` 才开（否则 403）。执行面要求 JSON（415）、方法 POST（405），请求体上限同材料草稿。
- **请求体永不携带可执行面**：没有 argv/allowlist/路径；夹带 `submission_dir` 直接 400（目录树没有安全的 HTTP 来源，file 型检查器仍走 CLI/封包）。command 型白名单由 serve 启动时注入（`YGL_VERIFY_ALLOW_CMD`，未设置才默认 `node`；空串 = 显式空表，全禁，fail-closed）；不在白名单的 argv[0] 判 VU `ERROR`，而不是执行。
- **快照按内容寻址**：先 `PUT /api/verify/blob?name=snapshot.sqlite`，再传 `snapshot_sha256`（64 位小写 hex）；缺 blob 404，非法 sha 400。run 先把 blob 字节复制成临时快照再跑（裁定 A：只碰副本），报告 `data_source.source` 记 `blob:<sha12>`。
- **HTTP 状态只表达过程**：400 用法/422 快照不可读或引擎硬拒/404 找不到/415/413；判定结论在 body——prepare 的 `verdict`（`ready`/`needs-material`/`error`）、run 的 `overall`（PASS/FAIL 都 200）。归档默认做，失败记 `archive_error`（报告照落）。
- **构造记录（0.102.2 / 原子占位 0.102.4）**：ready 才写 `spec.json`/`prepare.json`/`trace.json`；未 ready 的尝试落同目录 `attempts/<ts>.json`。口径是「**成功记录以最后一次成功为准、失败尝试留档**」——`prepare.json` 不是不可变（同 spec 再准备成功会覆盖它，这正确），不可变的是「失败的补跑不许冲掉上一轮成功记录」这一条。`attempts` 用 `flag:"wx"` 原子占位，同毫秒第二个写者拿 EEXIST 续号 `-2`/`-3`（先 `existsSync` 再写的方案有 TOCTOU 窗口，已弃）。
  构造追溯载荷（`GET /api/verify/spec`）带 `attempts: [{file, created, verdict}]` 投影，正文仍只在盘上。**三个路径字段基准不同，脚本别混用**：①`attempts[].file` 是 `attempts/` 目录内的**文件名**（如 `2026-10-20T01-00-00-000Z.json`）；②HTTP prepare 响应的 `record` 是 **spec 目录相对**（`prepare.json` 或 `attempts/<ts>.json`）；③CLI `verify prepare --json` 的 `record` 是 **verify 根相对**（`specs/<id>/prepare.json` 或 `specs/<id>/attempts/<ts>.json`）。
- **as_of 双侧同校验，严格 ISO（0.102.3；0.102.4 收紧）**：HTTP `as_of` 与 CLI `--as-of` 走同一个归一函数。**接受**：纯日期 `2026-10-24`（按 UTC 00:00）、带显式时区的 datetime（`…Z`、`+08:00`、`+0800`——`±hh` 与引擎 `ISO_DATETIME_TZ` 同口径，偏移范围按 `±23:59` 接受）、1–9 位小数秒（**超过 3 位静默截断到毫秒**——存盘形态只有 `toISOString()` 一种，不保留亚毫秒）。**有意保留的宽容边界**（评审 r24 已确认无「该拒而放行」缺口）：纯日期按 UTC、小数秒截断、偏移上限 ±23:59。**拒绝**：无时区 datetime（`2026-10-24T10:00:00` 在本机 +08 与 CI UTC 会得到两个锚点）、空格分隔、非 ISO（`Jan 1 2026`）、非法日历（`2026-02-30` 被 Date 静默滚成 03-02 并以错误锚冻结——必须拒）。归一结果一律 `toISOString()`（偏移转为 UTC 存盘，同一个瞬间只有一种存盘形态）；不可解析/非字符串 → HTTP 400、CLI rc=2，且**不落盘、不消耗 spec_version**，HTTP 侧的校验在 material/blob/schema 任何 I/O 之前（缺材料 + 非法 as_of 报 400 而非 404）。语义依据：R13 要求 as_of 锚定冻结值，不可解析的时间锚会让报告变成不可对质。**必填（#171 建议 4）**：非 draft 的 prepare 必须显式给 as_of（快照所描述的时刻，如被验提交的时间）；未给 → CLI rc=2 / HTTP 400，同样先于任何 I/O、不落盘、不消耗版本。理由：默认取「冻结此刻」时，同一份材料换时间、换机器重新 prepare 会冻出不同的 spec（版本白涨、跨机器对不上）。`--draft` / `draft:true` 不冻结任何东西，仍可省略，此时回落到调用方（请求/命令）时刻。注意 as_of 比引擎的 `ISO_DATETIME_TZ` **更严**：引擎比对数据值时容忍空格分隔（数据里常见），as_of 是入参/旗标，空格形态有歧义，故拒——两边不一致是有意的，不是漂移。
- **构造面仍在 agent**：`candidates`/`reviews` 由 agent 提交，服务端只做 P0–P5 机械判定与冻版，绝不发明候选（缺数组 400）。

**注（W7）**：`scope_sql` / `sql` 的同表守卫依赖 FROM/JOIN 粗提取——对子查询、CTE、视图展开是尽力而为；提取不到时守卫静默跳过，不视为通过证据。prepare 阶段应以同一 predicate 模板生成两段查询（同源生成才是强保证，守卫只是兜底）。


## 4.5 review 层契约（B6 可验收形态）

review（agent 型）与 fact 型同样有可验收形状，不是"再问一次模型"：

```jsonc
// ReviewFinding（复核器必须逐条给出，缺一条即不通过）
{ "vu_id": "V2", "question": "faithful|decidable|not-vacuous",
  "verdict": "ok|reject|unclear", "reason": "…",
  "anchor": { "quote": "<材料原文逐字片段>", "locator": "p1 第 2 行 / sheet!B7" } }
```

机械判定（引擎侧，fail-closed）：

| 情形 | 结论 |
|---|---|
| 任一问 `reject` | FAIL |
| 任一问 `unclear` 或该问缺失 | NEEDS-MATERIAL |
| 同一问出现互相矛盾的结论 | NEEDS-MATERIAL |
| `faithful` 无 anchor、或引文在冻结材料里不能逐字复读 | NEEDS-MATERIAL / FAIL |
| rubric 检查点（`pass_if: all`）没有 `ok` findings 覆盖 | NEEDS-MATERIAL |
| 没有冻结材料文本（materialsText） | NEEDS-MATERIAL（盲审没有材料=没断言） |

盲审约束进接口类型：`ReviewRequest.blind` 是常量 `true`，请求体只含「冻结材料 + 待审 VU + 圈数」，**不含**构造理由、修订历史、历史结论。review 轮次建议 ≤3（§4.3）。

## 4.6 语料版本纪律（裁定 A/B/C 之 C）

- 每个 ygl-trees 版本 = 一次**冻结语料快照** + G2/G3/G4 全量跑（不按日历排期）。
- 语料**只增不改**：已冻结案例的文件内容是否定不得的（改了就再也证明不了旧版本行为）；要改 = 升 `corpus_version` 并在 CHANGELOG 记差异。
- `contract_version` 钉 `1.0` 时同时钉 `corpus_version`；此后二者各自独立自增，报告里两个版本号都记。
  （2026-10-20 起二者均为 `1.1`：contract 1.1 是封包签名身份字段，corpus 1.1 是 33 份 spec 随契约升版重铸。
  2026-10-21 起二者均为 `1.2`：contract 1.2 是「右值可引用列」两形态；corpus 1.2 是 44 例，既有 33 例逐字节不变，digest `683766f1…`（173
  2026-12-10 起二者均为 `1.3`：contract 1.3 收编版本集合闸（1.1/1.2 仍可跑）；corpus 1.3 是 46 例（+predicate-in-chinese、+predicate-leaf-where），既有 44 例逐字节不变，digest `f20d96ca…`（181 文件）。 文件，取代 1.1 的 `ee1a0a1d…`）。）
- **blob 双检（0.108.0，fdc757f6 0.103 裁定剩下的两件）**：`freeze.mjs` 不再按「这台机器磁盘上的字节」冻结，
  而是 `git hash-object -w --path=<repo 相对>` 让 git 按 `.gitattributes` 过滤出 blob、再 `git cat-file blob`
  取回内容算 sha256——**身份锚**，同一提交在任何 `core.autocrlf` 配置下同哈希（未提交的新文件也可算）。
  运行时锚留在门禁：`corpus-freeze.spec` 断言「工作树字节 sha256 == manifest 哈希」，配置回归导致 CRLF
  重写时两道哈希分叉、测试大声失败。`.gitattributes` 自身进保护集（manifest `attributes_sha256`），
  属性回归不再静默。当前 digest `683766f1…` 在两种锚法下一致，证明语料已是纯 LF 基。
- **EOL 纪律（0.104.0，发版席 BLOCK 修复）**：语料是**字节级**冻结产物（`freeze.mjs` 按磁盘字节算 sha256），而 Git 的 `core.autocrlf` 会让同一提交在不同检出行尾不同——曾出现「manifest 按 CRLF 冻结、canonical 按 LF 冻结」的混合清单，导致 CI/Linux/LF 检出上 `self-check` 与语料快照必红、tarball 内容随打包机漂移。修法：仓库根 `.gitattributes` 固定 `packages/verify/core/corpus/** text eol=lf`、`*.pdf -text`（二进制附件不得被当文本改写），并在统一 LF 基上重冻 manifest。**案例如今在任何检出上都逐字节一致**；`corpus_version` 仍为 `1.1`（案例语义零变化——仓库存储的 blob 本来就是 LF，变的是工作树行尾），`1.1` 的 digest 以 LF 基为准：`ee1a0a1d6dddcfcd…`（129 文件）。旧记录里的 `4cac21b4…` 是 CRLF 工作树误冻的产物，已被取代。
- 时间字面量纪律（W1b）：`window` 只接受「纯日期」或「带时区的 datetime」；`'2026-07-01 10:00:00'` 这类无时区时间戳构造期 ERROR（否则 Date.parse 按本机时区解释，换台机器窗口就漂）。
- 真实网关凭证在 M13-1b（封包 fact-only 闭环）之前**不接**：review/prepare 层的模型调用一律走注入接口，测试用假 runner。

## 5. 封包元数据（footer，评审 B3）

```
[engine 字节][spec 字节][footer]
footer = magic("YGLVF1") | offset(u64) | length(u64) |
         spec_sha256 | engine_version | corpus_version | build_sha256 | [signature]
build_sha256 = H(engine || spec)          # 不含 footer 自身（含自身即自指循环）
```

- build 完成同步登记 artifact（kind=verify-binary）：`{spec_id, spec_version, engine_version, corpus_version, platform, binary_sha256, build_at, signature?}`。
- `verify report import` 校验：binary_sha256 命中登记 ∧ spec_version 匹配 ∧ payload_sha256 一致；任一不符 → 拒绝并点名。
- 自检：`self-check` 重算三段并比对；`--expect <sha256>` 提供带外比对通道；可选 ed25519 签名（公钥带外分发）。

**1.0 实现形态（Rust `yglverify`，2026-10-20）**——上面是语义布局，实际字节是：

```
[engine 字节][spec json (JCS)][footer json (JCS)][footer_len: u32 LE]
footer = { magic:"YGLVF1", format_version:1, spec_offset, spec_length,
           spec_sha256, engine_sha256, build_sha256,
           engine_version, corpus_version,
           sig_alg:"ed25519", key_id, sig }          # 后三项可选；无 format_version = legacy unsigned
```

- `seal --spec <spec.json> --out <file>` 产出封包：拷贝当前开放的二进制 + 内嵌 spec + footer；**已封包的二进制拒绝二次 seal（rc=2）**。
- **legacy（无 `format_version`）读取纪律**：0.98.0 及以前的 footer 由 serde 序列化（字段序不是 JCS 字典序）、spec 也可能带缩进，因此「raw == JCS(parse)」规范形断言**只对 `format_version` 存在的 footer 与 spec 生效**；legacy 仍逐项校验 magic / 布局 / `spec_sha256` / `build_sha256`（若有 `engine_sha256` 也比），并按 **unsigned** 报告身份（`register` 记 `signature.signed=false`，绝不假称已验证）。
- `run` 解析顺序：先看自身是否封包 → 封包且给了 `--spec` 一律 **rc=2**（改规范必须重打二进制）；封包且没给 `--spec` 用内嵌规范，报告 `verifier.mode="sealed"`、`verifier.binary_sha256 = "sha256:" + H(整个封包文件)`；开放构建仍可 `--spec`（`mode="open"`、无 `binary_sha256`）。
- 篡改检测 fail-closed：spec 字节与 `spec_sha256` 不符、或 `engine||spec` 与 `build_sha256` 不符 → **rc=1 点名**；尾部结构是封包但校验不过时**不得**当开放构建继续跑（`looks_sealed` 判别）。
- `self-check` 在封包构建上多打一行 `sealed-spec: ok (<spec_id> v<n>, build <build_sha256>, corpus <version>)`；开放构建打 `sealed-spec: skip (open build)`。
- `verify register <sealed-binary>` 解析 footer 并复算两条哈希（spec_sha256 / build_sha256），写 `registrations/<key>.json`（spec_id/version、engine、corpus、platform、size）与 `binaries/<key>.bin` 副本；`<key>` 是去掉 `sha256:` 前缀的十六进制（冒号在 Windows 文件名非法）。
- `verify report import` 在登记命中时，若 `specs/<spec_id>/spec.json` 不在工作区，就从 `binaries/<key>.bin` 的封包里恢复内嵌 spec（报告 + 二进制是自描述包，工作区只是缓存）；随后 `verify archive --with binary` 可把登记/二进制一起收进归档并重算全链。
- **签名（1.1 起）**：签名输入 = `JCS(去掉 sig 的 footer)`；`sig_alg`/`key_id` 在签名输入内、`sig` 不在。
  `key_id = sha256(32 字节原始公钥)` 小写 hex。验签**认表不认报文**：`key_id` 必须命中 `docs/verify-signing.md` 密钥表且未 `retired_at`，
  签名必须验过；公钥不得只由报告/封包自带材料自证。轮换只增不换（旧 key 标 `retired_at` 保留）。
  `verify signature <sealed>` 验签（0=过，1=不过/不是封包，2=用法）；`register` 对签名构建先验签再登记，
  `report import` 对已登记签名构建重新验签并核对报告 `verifier.public_key_fingerprint`；验签失败一律 rc=1，不回落开放模式。
  细节与事故处置见 [verify-signing.md](./verify-signing.md)。

## 6. 状态

版本历史移到冻结附录 [reviews/verify-contract-status-log.md](reviews/verify-contract-status-log.md)（0.2–1.5 逐版记录），正文只维护现行 1.2 语义。

## 7. 归档包（`verify archive`，默认动作）

`verify run` 结束即归档（`--no-archive` 可关）；归档是**默认动作**，材料字节默认入包，快照与二进制按需。
报告保持不可变：归档身份写在工作区侧车 `$YGL_HOME/verify/archives/<run_id>.json`，不改写 `report.json`。

### 7.1 文件名规范

```
yglverify-<domain>-<slug>-v<spec_version>-<utcstamp>-r<run8>.yglverify.zip
```

| 段 | 语法 | 来源 |
|---|---|---|
| `domain` | `[a-z][a-z0-9]{1,15}`，非法/缺省 → `general` | `spec.domain` |
| `slug` | `[a-z0-9]+(-[a-z0-9]+)*`，≤40；折叠为空 → `s<spec_id 后 8 位>` | `spec.title` |
| `v<n>` | `\d{1,4}` | `spec.spec_version` |
| `utcstamp` | `\d{8}T\d{6}Z`（UTC 秒） | 归档创建时刻（不是 `as_of`） |
| `run8` | `[0-9a-f]{8}` | `run_id` hex 前 8 位 |

全 ASCII、无空格、≤120 字节；manifest 记 `filename`，`archive verify` 对改名只告警（身份在哈希不在名字）。

### 7.2 包内目录规范（唯一布局）

```
manifest.json
report.json
spec.json
prepare.json  (可选)
trace.json    (可选)
meta-bypass.json             (仅 --no-meta 旁路的构造件，role=meta-bypass；0.113.1)
submission-scan.json         (仅 run --submission 且有 file VU，role=submission-scan；0.113.2)
submission/<sha256>          (扫描命中的文件字节，内容寻址，role=submission-file；0.113.2)
materials/<material_id>/material.txt
materials/<material_id>/files/<sha12>-<safe-basename>
snapshot/<sha12>.sqlite      (仅 --with snapshot)
verifier/registration.json   (仅 --with binary 且存在登记)
verifier/binary/yglverify    (仅 --with binary 且存在字节)
```

**`submission-scan.json` 的归档形状（#28 → #27 方案 T1）**：归档里的扫描清单是工作区侧车
（`$YGL_HOME/verify/submission-scans/<run_id>.json`）的**白名单投影**，只有
`{run_id, spec_id?, scans[]: {vu_id, files, ignored, matched[]: {path, sha256, size}}}`；
侧车里的 `dir`（顶层与逐 scan，均为本机绝对路径）一律不进包，`matched[].path` 必须是相对
`--submission` 根的 POSIX 路径（绝对路径 / `..` 段 → 拒绝归档、点名）。因此同一份扫描在任何机器上
产出同一字节（§7.3），归档内 grep 不到本机路径；每个 `matched[].sha256` 对应一个 `submission/<sha256>`
条目，归档时重算哈希，字节已变即 fail-closed。

规则（违反 → 拒绝归档/拒绝校验）：顶层只允许固定名；空目录不建；POSIX `/`；深度 ≤4；全路径 ≤240、单段 ≤100；
包内名 ASCII 化（`[A-Za-z0-9._-]`，其它 → `_`，截断 60，Windows 保留名加 `_` 前缀），原文件名记 `items[].original_name`；
大小写不敏感 + NFC 冲突拒绝；禁 `..`/绝对路径/盘符/反斜杠/尾随点空格。

### 7.3 确定性

store-only zip（不压缩）、条目按路径字节序、mtime 固定 `1980-01-01T00:00:00Z`、外部属性 `0644`、无目录条目/extra/comment
→ 同输入同字节，`zip_sha256` 跨平台可复算。`archive_sha256 = sha256(canonical(manifest 去掉 archive_id/archive_sha256))`，
`archive_id = arc_<archive_sha256 前 12>`。
`manifest.created` 缺省取 `report.finished`（报告不可变 → 同一 run 反复归档字节相同）；显式 `created` 才改变文件名里的时间戳。
`buildArchive` 拒绝没有 `payload_sha256` 的报告（否则产出必然过不了 §7.4 链）。

### 7.4 校验链（`verify archive verify`）

条目路径规范 → 每条 item 的 sha256/size → `archive_sha256` 重算 → 未声明条目点名 →
`report.payload_sha256` 重算 → summary/overall **按 VU 结果重算**并与报告比 → `contract_version`/`corpus_version`/`spec_version`/`run_id` 一致 →
`materials_sha256` 与 spec 一致；`manifest.engine_version` 与 `report.verifier.engine_version` 一致。
任一环失败 rc=1 并点名文件；判定结论（PASS/FAIL）不在归档校验里表达。

树组普通报告只使用四值 VU：子节点的 `STALE`、`INFRA_BLOCKED`、`NEUTRALIZED` 投影为 `ERROR`；原树五值保留在 `tree.verdict` 和树报告中，叶的 `report_verdict` 不变。组报告 summary/overall 与归档校验共用同一折叠实现（`FAIL > NEEDS-MATERIAL > ERROR > PASS`），不能把 `PASS + INFRA_BLOCKED` 生成为普通 PASS，也不将 STALE 解释成 NEEDS-MATERIAL。历史报告和归档不回写。

### 7.5 rc 与默认策略

`archive` 成功 rc=0；run 时归档失败不改写报告但 rc=1（`--json` 带 `archive_error`）；`--no-archive` 仅跳过归档。
默认落点 `$YGL_HOME/verify/archives/<filename>`（`--out` 覆盖）——归档不写调用者 cwd，仓库不会被 `*.yglverify.zip` 污染。
`verify list --unarchived` 列出「有报告无侧车」的 run——不阻塞 run，但交付判据可要求为空。
**附件字节来源（0.101.0）**：`--with materials` 的附件从内容寻址仓按 `files[].sha256` 读取（`blob:true` 条目）；缺 blob 时抛 `attachment blob missing: <sha> (<path>) — the blob store was pruned or moved`，不产半包。旧工作区（`blob` 未标记）仍读 `materials/<id>/files/<stored>`。

**跨实现快照（r14 R1）**：`archive --with snapshot` 默认只认工作区里 retained 的快照（`$YGL_HOME/verify/snapshots/<sha>.sqlite`，sha 从报告 `data_source.sha256` 派生，统一 `sha256:<hex>` 形态）。Rust 直跑的报告没有 retained 快照，此时用 `--snapshot <db>` 显式交同一份字节：归档前按报告 sha 校验，不符 `--snapshot … does not match report.data_source.sha256 (report <a>, file <b>)` 直接拒，不产半包。

### 7.6 `verify self-check`（递归验证单入口）

```
verify self-check [--corpus <dir>] [--no-cases] [--limit N] [--json]
```

按「由便宜到贵」跑六环，映射递归验证层：

| 项 | 层 | 判据 | 缺数据时 |
|---|---|---|---|
| `environment` | L8 | node / platform / contract_version / corpus_version | — |
| `canonical-vectors` | L0 | `corpus/canonical/vectors.json` 逐例 `canonicalStringify(input) === expected` | skip |
| `corpus-digest` | L1 | 重算 `corpusDigest()`（cases/** + vectors.json）与 `manifest.json` 一致，漂移点名 changed/added/removed | skip |
| `shapes` | L3 | `corpus/shapes/*.shape.txt` 存在且每行符合 `path:type` | skip |
| `corpus-cases` | L2 | 实跑全部语料（含红队）并比对 expected 投影；`--no-cases` 显式关 | skip |
| `archives` | L6 | 逐侧车重算归档校验链（`archive verify` 同一实现） | skip |

`archives` 在**目录为空**时也报 SKIP（没有可验对象 ≠ 验过），只有真的逐包重算过才报 ok。

**SKIP 不等于 OK**：没有语料时报 SKIP 并在详情里说明缺少路径（`--corpus` / `YGL_VERIFY_CORPUS`），
不允许静默显示通过——发布产物不含 `corpus/`，这正是该命令在出厂形态下必须诚实的地方。
rc：全项非 fail → 0，任一项 fail → 1；`--json` 输出 `{ok, items[], environment}`。
