# AGENTS.md — ygl-trees

ygl-trees 是面向 AI Agent 的研究工作台 CLI（研究 → 产出 → 知识复用 + 科技树模型），基于 Cordis 框架构建。任何 Agent 进入本仓库前先读完此文件。

**核心铁律**：改 `packages/` 前读 [packages/AGENTS.md](packages/AGENTS.md)（包级纪律）与 [docs/conventions.md](docs/conventions.md)；改 schema 前读 [docs/spec.md](docs/spec.md)；每个版本的决策证据链在 [docs/plan.md](docs/plan.md) 执行记录里。

## 仓库布局

```
vendor/           DSH fork 框架全家桶（用户裁定框架级一致性，pnpm workspace 管理）
  cordis/           @deepseek-ai/cordis 4.0.5（修复 rc.11 时序）
  cosmokit/         @deepseek-ai/cosmokit 1.8.6
  schemastery/      @deepseek-ai/schemastery 3.18.5
  timer/            @deepseek-ai/cordis-plugin-timer 1.1.7 **已启用**（base bundle 第 4 插件；ctx.timer 生命周期托管定时器，webui serve 心跳在用）
  loader/ include/ group/ hmr/ logger-console/（五件可用弹药，等需求接入）

packages/         领域模块（库代码，可被 apps 组合；pnpm workspace 成员，各带 package.json 依赖图）
  core/             基础层（db/orm/text/fmt/types/entities/container）
  research/         研究域（query→source→evidence→claim→produce）
  techtree/         科技树域（nodes/edges/conditions/eval gates/closure）
  knowledge/        知识域（kb/skills/match）
  ops/              运维域（config/pgsync/jobs/agent/rels/webui + OpsService：ctx.ops.evalClaim/assessEvidence/semanticRank，0.86 服务化）
  web/              Web 域（app：React 客户端静态资源 openStatic/resolveDistRoot；0.86 删壳服务，无 ctx 挂载）
  （Cordis 服务定义在 core/database/src/plugin.ts（ctx.database + eventbus→ctx.emit 桥）与 ops/tools/src/plugin.ts（ctx.ops））

apps/             应用入口（workspace 包：各带 package.json 声明依赖图）
  cli/              CLI 应用（@ygl/cli；src/bin.ts 即可执行文件：shebang+自执行，rc 契约在此；profile-boot/startup-diagnostics/process-shutdown/plugin 同 DSH）
  web/              React 富客户端（xyflow 树视图，spec R13.5；唯一前端，dist 由 webui serve 托管）

（发布单元 = 仓库根 ygl-trees：dist/ 运行时从根 node_modules 解析，根 package.json 须保留 dist 用到的运行时依赖——包内声明是依赖图真相，根声明是发布面需求，两者并存）

benchmarks/       性能基准套件（bench.js 按用户路径调度 startup / research-write / knowledge-search / techtree-index 四个模块 + README，pnpm bench）
tests/            vitest 单测
skills/           专属 Agent Skills（junction 到 .agents/skills/）
docs/             文档体系
examples/         demo.sh 端到端回归脚本
tmp/              临时脚本与数据（gitignored）
```

## 命令

```bash
pnpm install              # pnpm workspace（vendor/* + packages/*/* + apps/*）
pnpm build                # tsc -> dist/ + tsdown -> dist/bundle/（压缩入口与按需分块）
pnpm test:unit            # vitest 单测
pnpm test                 # 依次：gate:g12 → build → unit → demo（跑 bundle 发布产物）→ contract:audit → readme:verify → skills:audit → ratchet（构建先行：单测依赖发布产物）
pnpm bench                # 性能基准（先 build；结果落 tmp/bench-results.json）
pnpm pack:check           # 发布就绪门禁：打包 → 隔离安装 → 真实驱动发布产物
pnpm readme:verify        # 文档真值门禁：README 命令示例逐条跑并断言退出码
pnpm skills:audit         # 技能真值门禁：skills/*/SKILL.md 命令字面量逐条实跑，CLI 拒收命令形状（未知组/子命令/参数）即红
pnpm ratchet              # 度量棘轮：bundle/前端体积/冷启动只降不升（基线 ratchet-baseline.json）
pnpm test:rust            # M13-1b 二进制 parity：cargo test（44 例冻结语料：37 例报告投影 + 7 例构造期拒绝；canonical 向量 + CLI 契约）
pnpm verify:run           # 验证器组合入口：submit → prepare → run（rc 只表达过程，判定在报告）
pnpm contract:audit       # 契约体检（158 项）：幂等 / duplicate / 坏引用点名 / 用法 rc=2 / JSON 通道 / 舰队材料 / schema parity
pnpm smoke:bun            # Bun 运行时探针（当前 Windows 受阻，见 docs/bun-compat.md）
```

**入口**：`bin` 指向 `dist/bundle/bin.cjs`；整个 `dist/bundle/`（入口及按需分块）必须一起交付，不能只复制入口。tsdown 压缩保留类/函数名，版本与帮助路径不加载 TypeORM。开发路径 = `dist/apps/cli/src/bin.js`（tsc 树）。demo/bench 优先测发布产物；bundle 字节棘轮统计整个运行时目录，基线数值与容差不因拆块放宽。

**测试纪律**：提交前 `pnpm test` 全绿（严格校验退出码——管道 grep 会掩盖 demo 失败，0.30 教训）。demo 断言数以运行时实测为准（README 收口记录，不在此硬编码——0.84 评审教训）。新功能必须有 demo 断言或单测；改命令面后 `pnpm readme:verify` 与 `pnpm skills:audit` 也要绿。

## 架构（Cordis 框架）

本项目使用 [Cordis](https://github.com/cordiverse/cordis) 框架（vendored 在 `vendor/cordis/`），获得：

- **运行时服务发现** — `ctx.database`、`ctx.research` 等按名访问
- **多服务生命周期** — Services 随 Context 启动/停止，自动资源清理
- **事件驱动组合** — `ctx.on()/emit()` 跨域事件
- **动态插件加载** — `ygl.bundle.json` 声明组合 + 用户层 `$YGL_HOME/ygl.user.bundle.json`（R14）；由 apps/cli/src/bin.ts 按声明加载
- **时空可组合性** — 子 Context 隔离、作用域嵌套

```typescript
// packages/core/database/src/plugin.ts（ops/tools 同模式）
export class DatabaseService extends Service { ... }   // ctx.database
export class OpsService extends Service { ... }        // ctx.ops（evalClaim/assessEvidence/semanticRank）
export function apply(ctx: Context, config) { ... }    // apps 经 ctx.plugin() 组合
```

## Agent API 契约（冻结）

| 面 | 契约 |
|---|---|
| 退出码 | `0` 成功（含重复）· `1` 运行错误/404 · `2` 用法错误 |
| --json | 写=单 JSON 对象（重复带 `duplicate:true`）；读=数组/对象 |
| --json 错误路径 | 失败也机器可读：stdout 单对象 `{"error":"<msg>"}`；rc 承载类别（1 运行/2 用法）；人类用法文本只在非 json 模式输出 |
| 写入幂等 | 同内容重跑返回已存在行 rc=0；`--force` 保留重复 |
| 字段命名 | 一律 snake_case，冻结；改字段名 = 破坏性变更；camelCase 泄漏视为违约（contract 5 断言） |

## 数据模型

- SQLite 默认 / 可选单一 PG（永不双写）；PG 单向导出（sync 镜像 / migrate 迁移）；`synchronize` 永久 false
- Schema 走 `PRAGMA user_version`（**当前 v16**：claims.scope、verifier_instances/runs、patrol_checks/findings、claims.channel、events.seq/level、content_hash；以 `PRAGMA user_version` 实测为准，`SCHEMA_VERSION` 单一来源）；`synchronize` 永久 false
- 加表九触点 → [docs/conventions.md](docs/conventions.md) §一
- TypeORM 边界（读走 ORM，写走事务化服务）→ [docs/conventions.md](docs/conventions.md) §五

## 决策链

```
docs/spec.md           需求规格 R1-R14 + 验收标准
docs/roadmap.md        路线图：三段主题 + 顺序 + 依赖 + 出口条件（裁定入口 #94；执行记录不在此）
docs/plan.md           现行里程碑（M11+）+ 执行记录；M1–M10 → docs/plan-archive-2026-10-20.md；0.7–0.40 执行记录 → docs/plan-archive-2026-10-23.md；0.41–0.45 与 0.96–0.113.x → docs/plan-archive-2026-10-26.md；M11/M12（0.93–0.95）→ docs/plan-archive-2026-10-27.md；M13（0.96–0.116）→ docs/plan-archive-2026-10-28.md；#158–#171 在途记录 → docs/plan-archive-2026-11-09.md；0.126–0.128 与 #234/#276/#282/#285/#288/#293/#295/#303 已结记录 → docs/plan-archive-2026-12-05.md；0.129–0.130 发布候选与 #202/#203/#209/#286 Windows 诊断记录 → docs/plan-archive-2026-12-06.md
docs/CHANGELOG-archive-2026-10-20.md / -2026-10-23.md  CHANGELOG 历史归档（0.94− / 0.111.1−；归档按拆分日期命名）
docs/conventions.md    数据模型应用规范
docs/pg-compat.md      PG：镜像/迁移 + B8 单一 PG 业务后端（永不双写）、W1 永久边界（L2 双写已取消）
docs/layout.md         目录层级规划
docs/webui-design.md   WebUI 方案（React 客户端 + SSE 实时通道；内嵌 dashboard 已退役）
docs/release.md        发布流程（pack:check 门禁 / pnpm publish 纪律 / Windows shim 陷阱）
docs/bun-compat.md     Bun 目标运行时兼容方案（Windows 受阻，含最小复现与迁移清单）
docs/plugin-authoring.md  用户插件编写指南（契约 / profile / config-enable / 故障排查）
CHANGELOG.md           逐版本聚合
```

## env 命名约定（0.76）

| 属性 | 含义 | 用途 |
|---|---|---|
| `env.ctx` | **fmt 输出上下文**（json/color/quiet） | 所有输出函数的第一个参数 |
| `env.cordis` | **Cordis Context**（服务/事件/生命周期） | ctx.database / ctx.timer / ctx.emit |

**不要混淆**：`env.ctx.json` 是输出模式标志；`env.cordis` 是 Cordis 运行时。
用户插件拿到的是 `env.cordis`（可以 ctx.on 监听事件）；输出用 `env.ctx`。

## 开发规则

1. **Schema 变更**：SCHEMA_SQL + 实体同 commit；bump SCHEMA_VERSION；走九触点
2. **写命令**：必须走 writes/treeWrites（事务化服务）
3. **FTS 双写**：基表 + 影子表同事务
4. **临时文件**：`<repo>/tmp/`（gitignored）
5. **README 健康**：每版本收口前过一遍
6. **技能维护**：skills/ 随命令面变更同步
7. **vendor 管理**（2026-10-26 退役终态，属主授权接管落地）：vendor 家族包版本与 `vendor/upstream.json` 上游基线**精确对齐**（fork 期 `-alpha.N` 后缀已去），家族内 `@deepseek-ai/*` 依赖改用**与在库副本/上游基线相干的 npm range**（`workspace:~` 为历史合法形）；vendor/* 仍在 pnpm workspace（可脱离待清理轨，S7 `track:false`）——判定面见 verify meta R6（charter §4.4 v1.4）
8. **tooling 登记时序（#92 结构式核验）**：改动 `verify/meta.json` tooling[] 登记的文件时，**先 `node scripts/meta-tooling.mjs --reregister <path> --reason "<why>" --actor <who>` 再 commit**（或同提交携带记录）——记录若晚于文件改动提交落地，`--audit --against-git` 判红（变迁提交时刻账本核验，事后补登不被接受；多次编辑一次提交合法，账本链式可达即可）
