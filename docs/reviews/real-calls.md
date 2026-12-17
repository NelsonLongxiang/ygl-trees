---
name: real-calls
description: G3 真调用门登记表（roadmap #96 G3）
kind: 参考
---

# 真调用登记表（G3）

> 判据：工具/MCP 类判据须有**一次真实往返**，`tools/list` 出现不算（`release.md:68`）。校验 `node scripts/real-calls.mjs --check`（发版窗口可加 `--require-registered --commit <40-hex-sha> --record <path> --json` 强制非空、核对至少 `max(1, minRegistered)` 条有效活跃条目绑定本次完整候选 SHA 并落盘含 `registry_sha256` 的可审计回执，另支持 `--file <path>` 与 `--min-registered <N>`；`--record` 禁止指向登记表本身，读表异常同样覆写 `ok: false` 回执，用法错误 `rc=2` 不落盘，归档时须同时核验退出码与回执）。
> 每条五件：判据 / 工具 / 往返 / rc / 反证。

判红：只写 `tools/list`；以「应该/按文档」代替实返；五件任一空字段；反证写「无」；`rc` 非裸数字（管道取码）；指定 `--commit` 时缺少绑定该完整 SHA 的有效活跃条目。

## 登记条目

追加于此。本表只建格式与校验器，**不代填未实跑的判据**。

### MCP `agent brief` 返回所请求的项目（#96）

候选 SHA `337df2d1b67d07f8a028af56dca57e6a4db413fd`。使用该提交构建的 CLI，经 stdio MCP 调用。

- **判据**：显式请求项目时，`current_project` 与 `project.name` 均返回该项目。请求不存在的项目时返回 `project not found`。
- **工具**：MCP `tools/call` 调用 `trees`，参数为 `domain: "agent"`、`action: "brief"`、`params.project`。
- **往返**：2026-12-14T01:36:16.272Z 正例返回 `g3-selected-project`，`selection_source: "flag"`。2026-12-14T01:36:16.565Z 反例返回 `{"rc":1,"error":"project not found: g3-missing-project"}`。 [请求与响应字段摘录](real-calls/96-2026-12-14/round-trips.json) · [校验回执](real-calls/96-2026-12-14/receipt.json) [完整 stdio 回执](real-calls/96-2026-12-14/stdio-capture.json) 保留两轮请求及响应信封。正例响应中的 `workspace` 和 `db` 路径已脱敏。回执 SHA-256 为 `595a03a760f019a1ab57a00bc742e9531a7a5cb5a21615fd5628d064a925b6bd`。
- **rc**：0（正例，MCP 成功应答）；反例 1（错误载荷）。
- **反证**：正例项目字段不匹配，或反例成功并回落到默认项目，均使本条不成立。

### 例：MCP `agent brief`

- **判据**：返回所请求项目的下一步。
- **工具**：`mcp__ygl__trees` `{domain:"agent",action:"brief"}`
- **往返**：返回 `{"current_project":"<项目>",…}`（发布记录原文）。
- **rc**：0
- **反证**：`current_project` 与请求不符则不成立。
