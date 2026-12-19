---
description: "Spec-driven deterministic verifier core: seven checker types, $vu pipeline refs, scope witness, verdict folding, corpus harness"
kind: "package-reference"
---

# @ygl/verify-core

M13 **spec-validator** 的 TS 参考实现：把「业务专家的一段话 + 附件」冻结成可重放的验证规范（spec），
在数据源上跑出可审计的报告（report），零人工确认。

契约真相在 [`docs/verify-contract.md`](../../../docs/verify-contract.md)（现行契约 1.4，语料版本以 `corpus/manifest.json` 为准，经 `src/contract.ts` 的 `CORPUS_VERSION` 提供）；
设计叙事在 [`docs/spec-validator.md`](../../../docs/spec-validator.md)。

## 这是什么

- **七型 checker 闭集**：`sql | sql-pair | count | exists | file | command | agent`
  （前五型属 fact 层、强制 scope witness；`command` 是执行事实；`agent` 需 review 层，封包默认拒绝）
- **判定折叠**：`FAIL > NEEDS-MATERIAL > ERROR > PASS`，只算 `role=assert`；`source` 不参与折叠
- **防空洞**：零扫描→NEEDS-MATERIAL；无 WHERE 且无 `scope_sql`→ERROR；无 assert 的规范构造期拒绝
- **比较契约**：`CompareSpec` 单一形状（exact 无 ε / tolerance 0<ε / unit 只属 window / range 用上下界；
  币种按最小单位整数比较，禁浮点直比；NULL 默认 error）
- **确定性**：`as_of` 必须锚定；SQL 里的 `now()/CURRENT_TIMESTAMP` 构造期拒绝；`$` 占位不展开
- **管线**：`$vu:<id>` 引用（仅 `count.from` 与 `sql-pair` 侧），拓扑执行 + 环检测 + 失败级联

## 用法

```ts
import { runVerify, SqliteRunner } from "@ygl/verify-core";

const runner = new SqliteRunner("case.sqlite");     // 只读 + PRAGMA query_only
const report = await runVerify(spec, { runner, submissionDir: "attachments/", commandAllowlist: ["node"] });
console.log(report.overall, report.summary);        // 判定在报告里，不在退出码里
```

## 语料（corpus）

红队案例用 `case.json` 的 `expect_throw: "<regex>"` 表达「必须被拒绝」（不写期望报告）；每条红队案例各自钉住拒绝理由，门禁不做 join 匹配。

`corpus/cases/<case>/` 每例含 `case.json`（元数据/标签/失败沉淀 `rule_id` 与 `origin`）、`db.sql`（SQLite 种子，文本可 review）、
`spec.json`、`expected-report.json`（**期望投影**：overall/summary/verdict/witness 口径）。
`corpus/policies/<policy>.json` 存放 Tree Contract 1.3 策略组语料（`policy_id`、`rule_ids`、`provenance`、`tree_spec` 与正反 `scenarios`），随 `corpus/cases/**` 一并冻结进 `corpus/manifest.json`。每个场景显式提供全部叶子的五值判定，负例以 `negative_witness`（`leaf`、`verdict`）钉住实际执行的失败或基础设施阻塞叶子。
`corpus/run.ts` 逐例物化数据库、跑引擎、与期望投影比对——七型各有至少一例，
`tests/corpus.spec.ts` 把这条门禁钉住。

> 判定权威：本包的 TS 引擎是唯一判定权威（#94 裁定第 2 项，2026-12-18）；Rust 引擎 [`rust/yglverify`](../../../rust/yglverify/README.md) 当前非权威，其结果不作判定依据，判定规则升级先只改 TS。
> 跨实现 parity 是待恢复项，不是必过门禁：`tests/rust-parity.spec.ts` / `tests/seal-parity.spec.ts` 无 Rust 二进制时 skip（`YGL_REQUIRE_RUST=1` 可把缺二进制变红），`pnpm test:rust`（`cargo test`，含 `corpus_parity`）需手工执行；canonical 向量 `corpus/canonical/vectors.json` 仍是两边的共享输入。恢复条件见 [docs/verify-contract.md §3](../../../docs/verify-contract.md)。

## 状态

- 契约 1.4；语料版本与冻结文件清单见 `corpus/manifest.json`，`ygl-trees verify self-check` 的 `corpus-cases` 与 `corpus-policies` 环逐例实跑。
- 引擎 + SQLite runner（`src/engine.ts`、`src/sqlite-runner.ts`）、canonical JSON（JCS 子集，`src/canonical.ts`）、prepare 流水线（P0–P5，`src/prepare.ts`）、封包与签名（`src/signature.ts`，见 [docs/verify-signing.md](../../../docs/verify-signing.md)）、仓库准入（`src/meta.ts`）。
- 命令面在 CLI 的 `verify` 命令组（submit / prepare / run / report / trace / archive / meta / self-check 等），MCP 经 `verify` 工具调用同一条管线。
- Rust 二进制在 [`rust/yglverify`](../../../rust/yglverify/README.md)：非权威实现，继续排队（#94 裁定第 2 项）。
