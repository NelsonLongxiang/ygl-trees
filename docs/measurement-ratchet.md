# 测量与棘轮（Measurement & Ratchet）

> 本文回答一个问题：**怎么让「不退化」变成机械事实，而不是每次发布前的口头承诺。**
> 直接来源是 claude.ai 两周三倍提速的复盘（2026-09-23）与本仓 0.30/0.84 两次「门禁绿但产品坏」的教训。

## 一、测量是第一步，不是第三步

性能/质量工作的顺序通常被写成「先改，再测」。复盘文章里最高杠杆的动作是把它反过来：

1. **先造测量点**（能重复、能比较、能进 CI）；
2. 再改；
3. 改完让测量点自己说话。

没有测量点的改动，只能靠评审席的记忆来守——而记忆不是门禁。
本仓已有的测量点：`pnpm test`（gate:g12 / build / unit / demo / contract / readme:verify / skills:audit / ratchet）、`pnpm readme:verify`（文档命令逐条真跑）、`node scripts/gate.js`（包结构）、`pnpm bench`（startup / research-write / knowledge-search / techtree-index 四条用户路径）。

## 二、棘轮（ratchet）：只降不升

`scripts/ratchet.mjs` + 仓库根 `ratchet-baseline.json`。指标四条：

| 指标 | 来源 | 容差 | 为什么选它 |
|---|---|---|---|
| `bundle_bytes` | `dist/bundle/bin.cjs` 字节数 | 2% | 发布产物的确定性度量；膨胀会直接变成启动与安装成本 |
| `web_dist_bytes` | `dist/apps/web/dist` 合计 | 2% | 前端资源只增不减是默认命运，必须显式认账 |
| `cold_start_ms` | `--version` 冷启动最小值（预热 2 次不计 + 7 次取最小；超容差时延迟 1.5s 复测一次取更优值） | 30% | 只抓大滑坡。取最小值而非中位数：启动耗时存在可达下界，负载尖峰只抬个别样本（实测同一 commit 在 464–634ms 间摆动，5 次中位数会被三五个尖峰顶穿 30% 容差），而真正的回归会把最小值一起抬上去。复测一次是因为这道闸排在四段门禁末尾，机器可能还在回收上一段负载：真实回归两次都慢，噪声只会命中一次。预热两次是必须的：干净检出首次触碰 bundle 被杀毒与磁盘冷缓存放大，否则同一 commit 在主树 held、在新 worktree regressed，闸门测的是路径新不新而非启动快不快 |
| `tree_run_ms` | 固定 4 层 × 64 叶树的 `verify tree run` 耗时最小值（Q4，#518 S15；隔离工作区建一次、冻结一次 spec，预热 2 次 + 7 次取最小；超容差延迟 1.5s 复测一次；子进程 cwd 是不带仓库标记的中性目录，TMPDIR 指向隔离 home 内的可写目录） | 30% | 契约 v1.2 附件 A 已裁定：V9 规模基线进 ratchet 第四轴，显式 `--write` 认账，按机器实测，不设裸 180s，沿用冷启动纪律。固定树与冻结 spec 让每次测量跑的是同一次确定性运行，测的是「最理想条件下一次树运行仍然要花多久」，不是机器忙闲。没有基线时探不到 CLI 只记 `seeded`（`value: null`、`reason: cli-unavailable`）；已有基线却测不了（例如版本串变了）判 `unavailable`、rc=1，闸门不能悄悄关掉 |

行为：

- **变好 → 提示收紧，基线不动**（0.105.0 订正）。此前变好会自动写回基线，代价是闸门自己修改被跟踪文件：`pnpm test`（以及任何跑它的发布钩子）会在发布过程中把树弄脏，`pnpm publish` 随即以 ERR_PNPM_GIT_UNCLEAN 拒绝。度量工具不得改变被测对象——收紧与否由操作员签名（`--write`），输出会写明「N 项比基线更紧，可 --write 锁定」；
- **变坏超容差 → rc=1**，要么优化，要么 `--write` 显式认账（基线更新进 diff，评审可见）；
- `--json` 给机器读，`pnpm test` 末段自动跑。

**刻意不测的东西**：单测总时长、demo 总时长。并行负载下它们测的是机器忙闲，不是产品快慢——复盘文章的口径是「flaky 或与墙钟不相关的 benchmark 直接 unship」。要测启动成本就用启动探针，不要用整机负载的副产品。

## 三、漂移守卫：结构一旦冻结，就只能按版本动

三处冻结件，各有机械守卫：

| 冻结件 | 守卫 | 变更通道 |
|---|---|---|
| 语料（`packages/verify/core/corpus/`） | `corpus/freeze.mjs` + `manifest.json`（129 文件 digest） | 只增不改；改=升 `corpus_version` 并写 CHANGELOG 差异表 |
| 契约字段（`VerifySpec`/`VerifyReport`） | `packages/verify/core/tests/shape.spec.ts`（字段路径+类型快照） | 1.0 内文不动；形状变更走 1.0→1.1 |
| 视觉 token（DESIGN.md） | `apps/web/tests/tokens.spec.ts`（13 色逐键 + 零裸 hex） | 改色只能从 DESIGN.md 起 |

三者的共同点：**守卫是「相等比较」，不是「人工复核」**。人审会累、会漏、会看走眼；相等比较不会。

## 三·补、基线里的 `method` 字段（r27 P3④）

基线 JSON 的每个度量项带 `method`，记录**这一版基线是用什么方法测出来的**：

| 度量 | `method` | 含义 |
|---|---|---|
| `bundle_bytes` | `stat-size-of-dist-bundle` | 单文件字节数 |
| `web_dist_bytes` | `sum-file-sizes-recursive` | 目录递归求和 |
| `cold_start_ms` | `warm2-min7-retry-once` | 预热 2 次、7 次取最小、超容差延迟 1.5s 复测一次 |
| `tree_run_ms` | `fixed-tree-warm2-min7-retry-once` | 固定 4 层 × 64 叶树建一次冻一次，预热 2 次、7 次取最小、超容差延迟 1.5s 复测一次 |

方法变了须经裁定重烘基线（`node scripts/ratchet.mjs --write --reason "<裁定号>: <增量归因>"`）。裁定号单列，用 `#<正整数>`、`d-<8–64 位十六进制编号>`、`direct-<8–64 位十六进制编号>` 或 `统筹裁定(MM-DD)`（月、日须为真实日历值，`99-99` 返回 2）；格式不符返回 2，校验格式不代替核实裁定。若不重烘，就是拿旧尺子的读数卡新尺子：0.104.0 的冷启动基线曾烘于 median-of-5（余量仅 14ms），改成 min-of-7 后同一 commit 会「莫名其妙」回归。字段让这种错自己显形，而不是留给人去回忆。

## 四、一次真实的反面教材（本仓）

0.84.0 门禁全绿发布，随后 demo 的 `agent log` 断言在 0.87.1 变红——因为 `claim link` 自动评估新增了事件，把树事件挤出了 200 条窗口。当时的门禁测的是「命令退出码」，没测「事件窗口里的形状」。修复不是加人肉检查，而是把断言改成对**语义**的检查（事件 kind 存在性）。

结论：**门禁要测「你会关心的那个东西」，而不是「最容易测的东西」。** 这就是为什么 ratchet 挑确定性度量、形状守卫生成字段快照，而不是笼统地「跑一遍看看」。

## 五、怎么加新的测量点

1. 找一个**失败模式**（不是找一个数字）；
2. 写一个能在失败时变红的探针；
3. 让探针在本地 `pnpm test` 能跑、CI 能跑、失败信息能指向修法；
4. 若它噪声大（并行/网络/时钟），先修测量方式，再上闸——噪声门禁最终会被 `--force` 绕过，等于没有。
