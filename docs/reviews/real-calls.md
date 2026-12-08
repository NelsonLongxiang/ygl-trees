---
name: real-calls
description: G3 真调用门登记表（roadmap #96 G3）
kind: 参考
---

# 真调用登记表（G3）

> 判据：工具/MCP 类判据须有**一次真实往返**，`tools/list` 出现不算（`release.md:68`）。校验 `node scripts/real-calls.mjs --check`（发版窗口可加 `--require-registered --record <path> --json` 强制非空并落盘含 `registry_sha256` 的可审计回执，另支持 `--file <path>` 与 `--min-registered <N>`；`--record` 禁止指向登记表本身，读表异常同样覆写 `ok: false` 回执，用法错误 `rc=2` 不落盘，归档时须同时核验退出码与回执）。
> 每条五件：判据 / 工具 / 往返 / rc / 反证。

判红：只写 `tools/list`；以「应该/按文档」代替实返；反证写「无」；`rc` 非裸数字（管道取码）。

## 登记条目

追加于此。本表只建格式与校验器，**不代填未实跑的判据**。

### 例：MCP `agent brief`

- **判据**：返回所请求项目的下一步。
- **工具**：`mcp__ygl__trees` `{domain:"agent",action:"brief"}`
- **往返**：返回 `{"current_project":"<项目>",…}`（发布记录原文）。
- **rc**：0
- **反证**：`current_project` 与请求不符则不成立。
