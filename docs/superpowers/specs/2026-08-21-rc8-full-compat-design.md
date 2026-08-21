# dsh-claude-code-agent 对上游 rc.8 的完整兼容设计

日期：2026-08-21 · 状态：待审阅 · 作者：与用户的协作设计

## 1. 背景与问题

`dsh-claude-code-agent` 把 Claude Code 内核（Claude Agent SDK 回合驱动 + Anthropic-messages 代理网关 + 内核选择 UI）带给 DeepSeek Harness。它依赖一组只存在于 fork（`deepseek-harness`）的 seam：

| seam | fork | 上游 rc.8 |
|---|---|---|
| `agent/turn-driver` 认领瀑布（agent-loop 体内） | ✅ | ❌ 无任何等价物 |
| `agentDefaultKernel` 服务（`agent-default-kernel` core 包） | ✅ | ❌ 无此包 |
| `session.kernel` / `session.selectKernel` RPC（apiproxy 内建） | ✅ | ❌ 且无外部 RPC 注册缝 |
| `kernel/select` 等自定义会话事件（持久化目录） | ✅（已生成进 `known-event-types.ts`） | ❌ 未注册事件的会话**重启后拒绝加载** |
| `dsh-llm-pi-ai/config` 导出（`resolveProfiles`） | ✅ | ❌ 但 `./src/*` 导出内含同签名函数 |
| `conversation.input.right` 槽位 | ✅ | ✅ |

在上游 rc.8 上挂载本插件，boot 以 `pending (waiting for service: agentDefaultKernel)` 失败——README 声明这是有意的响亮失败。

**目标**：插件在 **上游 rc.8 与 fork 两个宿主**上提供**完整功能**（内核认领、网关、内核选择 UI、回合投影、重启恢复），两宿主一条代码路径。

**非目标**：不改变 fork 的 in-tree 内核设施本身；不向上游提交 PR；不支持 rc.8 之前的上游版本。

## 2. 已否决的方案

| 方案 | 否决原因 |
|---|---|
| 对象集成/继承：静态继承 `ReactLoopAgent` | 包 exports 只有 `.`/`./invariant`/`./package.json`，类不可达（`ERR_PACKAGE_PATH_NOT_EXPORTED`） |
| 子类化 `AgentLoop` + 代理包装 Agent | 补丁点在 `ReactLoopAgent.turn()` 私有方法体中段，`AgentLoop` 层无每回合回调；且 `prepare()` 把**未包装实例**直接塞进 `ctx.agents` 注册表，web UI 经注册表旁路代理 |
| 运行时 monkey-patch 原型 | 同样要重写 `turn()` 方法体（无类型检查/无测试守护）；需探针 agent；`#private` 化或打包改名会静默失效 |
| 自实现 Agent factory（重写 loop 外壳） | ~700 行生命周期（FactoryOwnership/scope/注册表/维护态），fork 当年开缝正是为避免此 |
| llm 中间件 shim | 一步=一次完整 SDK 任务：无原生工具卡片（否则被二次执行）、steer 等整轮、权限/todo/thinking UI 退化——不是完整兼容 |
| 会话内核状态放 sidecar 存储 | 与 fork 语义分叉（内核是显式会话日志状态）；丢失随会话导出性；需双路径 |

## 3. 总体设计

上游 agent-loop 与 fork 的差异已逐行核对：fork = 上游 + `turn()` 第 0 步边界前的认领瀑布（约 50 行）+ 提案重构。设计核心：**把 seam 补丁维护在 fork 仓库（git 级继承，合并冲突显式），构建产物（tgz）由插件打包携带**，而不是在运行时做任何对象级 hack。

```text
上游 rc.8 ──(git merge，冲突显式)──> deepseek-harness（agent-loop = rc.8 + seam）
                                          │ pnpm pack（构建产物）
                                          ▼
                          插件 .fork-deps/*.tgz（devDependency）
                                          │ tsup noExternal 内联
                                          ▼
                          插件 lib/index.js（单文件，自含 loop + turn-driver）
                                          │ boot 时组合层 + apply()
                                          ▼
        ┌─ 禁用 stock `agent-loop` 行（插件 bundle patch，两宿主一致）
        └─ ctx.plugin(AgentLoop, config.agentLoop) → 提供 agentLoop 服务、注册 factory
```

### 3.1 五个工作件（Piece）

1. **vendored seamed agent-loop**：fork rebase 到 rc.8 后打包 `dsh-agent-loop`；插件 tsup 构建时内联进 `lib/index.js`；`apply()` 内 `ctx.plugin()` 挂载；组合层禁用 stock 行。
2. **`agentDefaultKernel` 内联**：插件自供该服务（`ctx.provide`，不继承 Service 类），禁用 fork 的同名行。
3. **kernel RPC → 插件自有 HTTP 端点 ×2**（会话内核读/写），默认内核读写改走标准 `settings.describe` / `settings.update` RPC。
4. **网关深导入**：`@deepseek-ai/dsh-llm-pi-ai/config` → `@deepseek-ai/dsh-llm-pi-ai/src/config.ts`（两宿主同签名）。
5. **会话词汇注册**：向**宿主那份** `KNOWN_SESSION_EVENT_TYPES` 注册 `kernel/select`、`claude-code/session`、`claude-code/tasks`，保证含自定义事件的会话在 rc.8 上重启后可恢复。

## 4. Piece 1：vendored seamed agent-loop

### 4.1 前置：deepseek-harness rebase 到 rc.8

fork = 上游 rc.5+ + 3 个特性提交（`f69050cf` llm-pi-ai Anthropic 列表、`321e5700` docs、`1f09135c` 内核插件+网关）。上游 rc.5→rc.8 共 648 个提交。rebase/merge 冲突面集中在：`packages/core/agent-loop/src/agent.ts`（seam vs rc.8 的 `step()` 中断挽救与提案重构）、`packages/host/apiproxy`、`packages/llm/llm-pi-ai`。rebase 后 fork 的 agent-loop 即"rc.8 基底 + seam"，本设计不再另行维护补丁文件。

### 4.2 跨模块同一性（关键约束）

vendored loop 在插件树内运行时，它的 `@deepseek-ai/*` 导入会解析到**与宿主不同的模块副本**（link 开发时解析到插件仓库 `node_modules`，发布安装时解析到 profile 的 `.pnpm`）。经对 fork agent-loop 全部源码的逐文件审计（`grep instanceof`）：`agent.ts` 仅 2 处 `instanceof LlmError`（行 351 错误归一化、行 502 `NO_ADAPTER` 判定——错误均由宿主 llm 服务抛出，`LlmError` 类却来自 loop 自己的副本，跨副本时 `instanceof` 恒 false）；`index.ts` 仅 `instanceof Error`（全局构造器，安全）；`tool-calls.ts`、`runtime-context.ts` 零 `instanceof`。其余导入均为函数/常量/类型（`Inbox`、`agentEvents`、`createScope`、`canonicalHeader`、`errorChain`、`SessionId` 等），无跨副本语义。

**对策**：fork 的 agent-loop 源码把这 2 处 `instanceof` 改为结构守卫。rc.8 的 `LlmError` 构造时自设 `this.name = 'LlmError'` 且必有非空 `code` 与 `failure`（dsh-llm/src/index.ts:83-109），守卫形如 `error instanceof Error && error.name === 'LlmError'`（实现时以 rebase 后源码的精确形状为准）。对 fork 宿主无行为变化；对 rc.8 + link 开发场景保证正确。

**审计护栏**：`scripts/pack-fork-deps.ps1` 增加一步——对 fork agent-loop 源码 `grep instanceof`，只允许 `Error`/`LlmError` 白名单，出现新 `instanceof` 即报错中止打包（每次 rebase 强制人工审计）。

### 4.3 打包与内联

- `scripts/pack-fork-deps.ps1` 的包列表从 5 个减为 2 个：`packages/core/turn-driver`、`packages/core/agent-loop`（rebase 后的 fork 构建）。`agent-default-kernel`、`host/apiproxy`、`api/remotes`、`llm-pi-ai` 四个 tgz 全部退役（见 Piece 2/3/4）。
- 插件 `devDependencies` 新增 `"@deepseek-ai/dsh-agent-loop": "file:.fork-deps/deepseek-ai-dsh-agent-loop-<ver>.tgz"`。
- `tsup.config.ts`（host 目标）：`noExternal: ['@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-turn-driver']`——两个包**内联**进 `lib/index.js`；其余 `@deepseek-ai/*` 保持 external（运行时按宿主解析）。发布形态零变化（无新增 runtime 依赖，`file:` 仅存在于 devDependencies）。
- `dsh-turn-driver` 必须内联：它是纯类型 + 事件名字符串常量，瀑布派发按**字符串事件名**匹配，无模块同一性要求；内联后 rc.8 上无需解析该包。

### 4.4 挂载与组合层

插件 `src/host/index.ts`：

```ts
import AgentLoop from '@deepseek-ai/dsh-agent-loop'

export const inject = ['llm', 'webServer', 'agents', 'sessions', 'tools', 'systemPrompt']

export function apply(ctx: Context, config: Config): void {
  registerSessionVocabulary(ctx)                       // Piece 5，必须先于任何 resume
  provideDefaultKernel(ctx, config.defaultKernel)      // Piece 2
  ctx.plugin(AgentLoop, config.agentLoop ?? { agents: [] })
  applyKernelClaim(ctx, ...)
  // 网关注册（不变）
}
```

- `inject` 移除 `agentDefaultKernel`（自己提供，不能等自己）；新增 `agents`/`sessions`/`tools`/`systemPrompt`——它们是两宿主都有的 base 服务，作用是**排序**：保证 `ctx.plugin(AgentLoop)` 挂载时 loop 的 `static inject` 立即可满足。boot 审计只查 loader 行，loop 作为子纤维在 boot 期间激活即可（消费方都是懒取 `ctx.agentLoop`）。
- cordis `provide` 默认注册在 root isolate（全局可见），所以子挂载的 `agentLoop` 服务对全树可见；同名重复注册会抛错——stock 行必须禁用。上游仓库已有同构先例：`examples/agent-spine-demo` 以 `ctx.plugin(AgentDefaultModelConfig, {...})`、`ctx.plugin(SessionTitleService, config)` 在插件内挂载带 `static inject`/`static Config` 的 Service 类。
- 插件 `cordis.patch.yml`（bundle 层，两宿主一致）：

```yaml
- id: agent-loop
  disabled: true            # stock 行让位（factory 槽位独占）
- id: agent-default-kernel
  disabled: true            # fork 行让位（rc.8 上无此 id，静默跳过）
- insert:
    - id: dsh-claude-code-agent
      name: dsh-claude-code-agent
```

- 插件 Config 新增 `agentLoop?: { agents?: [...]; maxParallelToolCalls?: number }`——原 `agent-loop` 行的配置入口（`agents: []` 默认与 base 一致）。文档说明：曾 patch `agent-loop` 行配置的用户改配到本插件的 `agentLoop` 键。
- fork 宿主：fork 自带的 agent-loop 行同样被禁用、由本插件的 vendored 副本接管（rebase 后两者内容相同，行为零变化）。

### 4.5 认领瀑布（不变）

loop 在 `turn()` 第 0 步边界提交前发射 `agent/turn-driver` 瀑布，payload `{ agent, host: TurnDriverHost, decision: TurnDriverDecision }`；插件 `kernel.ts` 的监听器逻辑不变（`resolveSessionKernel ?? ctx.agentDefaultKernel.currentSelection()`，非 `claude-code` 则 `next()`）。`TurnDriverHost`/`TurnDriverDecision`/`TurnBodyOutcome` 类型逐字沿用 fork `dsh-turn-driver`（见附录 A）。

## 5. Piece 2：`agentDefaultKernel` 内联

fork 的实现仅 ~60 行（附录 B 逐字存档），内联进插件 `src/host/default-kernel.ts`：

- `KernelId = 'deepseek' | 'claude-code'`、`DEFAULT_KERNEL = 'deepseek'`、`AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE = settingsNamespace('agent-default-kernel')` 逐字沿用（存量 settings 文档无损）。
- `provideDefaultKernel(ctx, entry?)`：`installSettingsSection(ctx, NS, SCHEMA, { kernel: entry ?? DEFAULT_KERNEL }, { setSource, onChange })` 后 `ctx.provide('agentDefaultKernel', { currentSelection, saveSelection })`。
  - 不用 `class extends Service`：`ctx.provide` 是纯结构操作，彻底规避类同一性问题（cordis Service 基类跨副本无 `instanceof` 风险，但无必要引入）。
  - `installSettingsSection` 内部 `ctx.inject(['settings'], …)` 软依赖——无 settings 提供者时 `saveSelection` 静默 no-op（沿用 fork 语义）。
  - 同名服务重复 `provide` 会抛错 → 依赖 §4.4 禁用 fork 行；fork 的 apiproxy 硬注入 `agentDefaultKernel`，cordis 按 inject 排序，apiproxy 等插件激活后拿到服务（提供者存在，不会挂死 boot）。
- `resolveSessionKernel(session)` 内联（反向扫描最后一个 `kernel/select`），`kernel.ts` 改从本模块导入；移除 `@deepseek-ai/dsh-agent-default-kernel` 依赖。
- `kernel/select` 的 `SessionEventMap` 增强（`declare module '@deepseek-ai/dsh-session/types'`）移入本模块（官方增强模式，`interface` 合并）。
- 插件 Config 新增 `defaultKernel?: KernelId`（组合条目缺省，沿用 fork 的 Config 语义）。

## 6. Piece 3：kernel RPC → 插件自有 HTTP 端点

### 6.1 端点（host，复用网关的回环围栏与 bridge）

| 端点 | 语义 |
|---|---|
| `GET /api/claude-code/sessions/:id/kernel` | 活 agent（`ctx.agents.get`）→ `{ current: resolveSessionKernel(session) ?? agentDefaultKernel.currentSelection() }`；无活 agent → 404 `{ error: { code: 'session-not-found' } }` |
| `PUT /api/claude-code/sessions/:id/kernel` `{ kernel }` | 活 agent → `sessionHasHistory` 守卫（日志含任一 `user/message`/`turn/start` → 409 `{ error: { code: 'kernel-switch-unavailable' } }`）→ `session.append('kernel/select', { kernel })` → `{ current }` |

- 与 fork RPC 的**有意分歧**：fork 的 `agentFor` 会冷恢复会话；本端点**仅服务活 agent**（客户端只对当前打开的会话调用，打开即活）。冷会话读内核的场景不存在于客户端路径。`agent-busy`（subagent 会话）守卫：fork 经 `dsh-api-remotes` 的 resolver 判定 subagent 路由；本设计不依赖该包，实现时先查 `agents` 注册表是否暴露血缘/owner 信息——有则保留 `agent-busy` 语义（409），无则省略该守卫（对 subagent 会话切换内核无实际意义，也无害）。
- 回环围栏与 `isLoopbackRequest` 复用；路由注册与网关同机制（`ctx.webServer.register`，`ctx.effect` 包裹）。

### 6.2 客户端改造

- `KernelSelect.tsx` / `kernel-settings-store.ts`：`api.sessions.kernel/selectKernel` → 同源 `fetch` 上述端点；响应包络 `{ current }` / `{ error: { code, message } }`，错误码词汇不变（`kernel-switch-unavailable` toast 行为不变）。
- 默认内核：**读**改 `settings.describe`（读 `agent-default-kernel` 命名空间视图，标准 RPC，rc.8 已确认存在；响应视图形状以 rc.8 `SettingsApi.describe` 为准，实现时核对）；**写**维持 `settings.update`（现状已用，不变）。`api.host.describe` 的 `defaultKernel` 字段是 fork 扩展，rc.8 没有，弃用该读取路径。
- `KernelId` 类型不再从 `@deepseek-ai/dsh-agent-default-kernel/types` 导入，插件客户端自定义同名联合类型。
- 移除 `@deepseek-ai/dsh-api-remotes`、`@deepseek-ai/dsh-host-apiproxy` 依赖（fork RPC 类型来源）。

## 7. Piece 4：网关深导入

`src/host/gateway.ts`：

```ts
// before
import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/config'
// after
import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/src/config.ts'
```

- `resolveProfiles(providers): Map<string, ResolvedPiAiProviderProfile>` 签名 fork rc.5 与 rc.8 **逐字一致**（rc.8 仅新增可选字段 `maxRequestImageBytes` 等，不影响调用方）。`ResolvedPiAiProviderProfile.piProvider.getModels()`（`id`/`baseUrl`/`api`）与 `apiKeyEnv` 两侧同形；`api` 词表 `'openai-completions' | 'openai-responses' | 'anthropic-messages'` 两侧一致。
- fork 包同样有 `./src/*` 导出 → 同一导入路径两宿主通用。
- **运行时约束**：深导入指向 `.ts` 源文件，要求宿主进程能加载 TS（两个 checkout 的 dev 流程均经 `node --import tsx/esm` 运行，满足）。npm 安装的 dsh（plain node 跑 `lib/bin.js`）不支持此路径——本插件当前仅以 `link:` 本地分发，该场景出现时回退方案是保留 fork llm-pi-ai tgz（构建产物为 plain JS，目录发散风险限于 anthropic 路由的稳定条目）。
- **目录一致性**：网关经 `resolveProfiles` 解析模型事实时会用到 llm-pi-ai 内置 catalog（省略 `models` 的路由取 catalog 默认值）。发布安装时深导入解析到 fallback（宿主自身副本），与宿主 catalog 锁步；link 开发时解析到插件仓库的 devDep 副本，与 fork 宿主 rc.5 catalog 存在理论发散——限于 anthropic-messages 路由（网关只服务该协议），其 catalog 条目稳定，风险可接受。
- `peerDependencies` 的 `@deepseek-ai/dsh-llm-pi-ai` 改指上游 `^0.1.0-rc.8`（devDependencies 同步换 npm rc.8），fork tgz 退役。
- 深导入是 `./src/*` 通配导出覆盖的**公开**路径（上游 package.json 明示），非私有绕路；上游演进时由 `pnpm test`（类型检查 + 网关 13 例）守护。

## 8. Piece 5：会话词汇注册（重启可恢复性）

### 8.1 约束事实

- `Session.append` 运行时不校验事件类型（TS 层约束）；apiproxy 的 `sessionEventSchema` 线协议是宽容透传（`type: z.string()`，`data: z.unknown()`）——客户端投影对未知事件安全。
- **但**持久化读路径（`session-persistence` coordinator.ts:1063）拒绝 `KNOWN_SESSION_EVENT_TYPES` 之外且未带 `ignorable` 信封标记的事件（`SessionFormatUnsupportedError`，会话拒绝重建）。`Session.append` **不支持**写入 `ignorable` 标记；`KNOWN_SESSION_EVENT_TYPES` 是生成文件，上游注明"仓库外插件事件的注册面暂缓，直到有消费者"——本设计即成为该消费者。
- 本插件写入的自定义事件：`kernel/select`（Piece 3）、`claude-code/session`、`claude-code/tasks`（driver.ts 现状）。在 rc.8 上不处理则：含这些事件的会话**重启后无法恢复**。

### 8.2 注册机制

`src/host/session-vocabulary.ts`（新）：

1. 直接 `import('@deepseek-ai/dsh-session/known-event-types')` 注册自身副本（发布安装时这**就是**宿主副本——profile 树下无更近的 `@deepseek-ai/*`，上行解析到 fallback）。
2. link 开发场景（插件经 `link:` 锚定在仓库，宿主模块在 fallback），自身副本 ≠ 宿主副本：经 `createRequire(new URL(ctx.root.baseUrl ?? ctx.baseUrl))` **以 profile 目录为锚**二次解析 `@deepseek-ai/dsh-session`，定位其 `known-event-types` 产物并注册——profile 锚定的解析必达 fallback（宿主副本）。解析/注册失败打 `logger.warn` 不致命（容错路径：fork 宿主目录里本就有这些类型）。
3. 注册内容：`['kernel/select', 'claude-code/session', 'claude-code/tasks']`，对两个副本分别 `Set.add`（`ReadonlySet` 仅 TS 门面，运行时可变；幂等）。
4. 在 `apply()` 最先执行（§4.4），早于 vendored loop 挂载（configured agents 的 boot 期 resume）与一切用户会话 resume。

### 8.3 风险与守护

- 上游未来若固化该 Set（如 Object.freeze 包装/内联进 coordinator），`Set.add` 静默无效或抛错 → E2E 的"重启恢复"用例（§10）会响亮暴露；届时升级到 `ignorable` 信封方案（需上游支持）或重评。
- `declare module` 的 TS 增强（Piece 2/5）只影响编译面，与模块副本无关。

## 9. 依赖与配置变化汇总

**移除**（fork tgz ×4）：`@deepseek-ai/dsh-agent-default-kernel`、`@deepseek-ai/dsh-host-apiproxy`、`@deepseek-ai/dsh-api-remotes`、`@deepseek-ai/dsh-llm-pi-ai`（devDependencies 的 file: 条目）。
**保留**（fork tgz ×1 + 新增 ×1）：`@deepseek-ai/dsh-turn-driver`（保留，devDep）、`@deepseek-ai/dsh-agent-loop`（新增，devDep）——均被 tsup 内联，不进 runtime 依赖。
**peerDependencies**：`dsh-llm-pi-ai` 改 `^0.1.0-rc.8`（npm）；删除 `dsh-agent-default-kernel`、`dsh-api-remotes`、`dsh-host-apiproxy` 条目；其余不变。
**插件 Config 新增**：`defaultKernel?: KernelId`、`agentLoop?: { agents?; maxParallelToolCalls? }`。
**插件 `cordis.patch.yml`**：新增两行禁用（`agent-loop`、`agent-default-kernel`），insert 不变。
**README**：Requirement 节改写（支持 rc.8+ 与 fork；fork 需 rebase 到 rc.8 基线）；新增"维护契约"节（§11）；删除"loud failure 是设计"的表述（改为自动兼容）。

## 10. 测试与验证

### 10.1 单元/集成（vitest，仓内，`pnpm test` 必过）

| 测试 | 内容 |
|---|---|
| `kernel-claim.spec.ts`（改） | mock 面不变（真 Context + 真 Session + 手工瀑布）；`ctx.provide('agentDefaultKernel', stub)` 仍可用；新增走内联 `provideDefaultKernel` 的用例 |
| `default-kernel.spec.ts`（新） | 内联服务：组合条目缺省、settings 源切换后 `currentSelection` 读实时值、`saveSelection` 经 settings.replace、无 settings 提供者时静默 |
| `session-kernel-api.spec.ts`（新） | 两端点：活 agent 读/写、无活 agent 404、含历史 409 `kernel-switch-unavailable`、空会话切换后 `resolveSessionKernel` 命中 |
| `session-vocabulary.spec.ts`（新） | 对假 Set 锚点注册三类型（幂等）；解析失败 warn 不抛 |
| `gateway.spec.ts`（不改逻辑） | 在 npm rc.8 的 `resolveProfiles` 上重跑 13 例（验证 Piece 4） |
| `seamed-loop-claim.spec.ts`（新，集成） | 真 Context 挂真实 vendored `AgentLoop`（mock llm/tools/systemPrompt）+ 真 Session：`kernel/select = claude-code` 的会话发消息 → 测试监听器返回的假 driver 被执行、原生 step 未执行、`turn/end` 正确；deepseek 会话 → 原生路径不变（rc.8 行为回归） |
| `kernel-select.spec.tsx` / `kernel-settings-store.spec.ts`（改） | RPC mock 改 fetch mock；错误码/toast 行为不变；默认内核读路径改 settings.describe |

### 10.2 双宿主 E2E（脚本化 + 人工清单）

1. **rc.8**：上游 CLI boot `web` profile → boot 成功（原始错误消失）；新建会话切 claude-code 内核发消息 → SDK 驱动回合（网关收到 `/api/v1/messages`，工具卡片/todo 投影出现）；**重启 → 恢复该会话成功**（Piece 5 生效）；deepseek 会话原生行为回归。
2. **fork**：fork CLI 同清单回归（vendored loop 接管后行为不变）。
3. `pnpm test`（typecheck + vitest）全绿。

## 11. 维护契约（写入 README）

每个上游 rc 版本：

1. `deepseek-harness` merge/rebase 上游（冲突面预期：agent-loop/apiproxy/llm-pi-ai）；
2. fork 内 `pnpm build`；`pack:fork-deps` 重打 2 个 tgz（**instanceof 审计护栏**自动跑）；
3. 插件 devDeps 指向新 tgz，peerDeps 对齐上游版本；
4. `pnpm test` + 双宿主 E2E 清单。

## 12. 风险登记

| 风险 | 等级 | 缓解 |
|---|---|---|
| fork rebase 到 rc.8 的冲突工作量（648 提交差） | 中 | fork 仅 3 个特性提交；冲突面已定位到 3 个包；一次性工作 |
| vendored loop 跨模块副本引入新的同一性问题 | 低 | 已审计仅 `LlmError instanceof`；打包脚本强制每次 rebase 重审计 |
| 上游固化 `KNOWN_SESSION_EVENT_TYPES` 致注册失效 | 低 | E2E 重启恢复用例守护；失败响亮可检测 |
| 深导入 `./src/config.ts` 被上游重构 | 低 | 属 `./src/*` 公开导出；`pnpm test` 类型检查即暴露 |
| 禁用 fork 行后 fork apiproxy 等 `agentDefaultKernel` 的激活时序 | 低 | cordis inject 排序保证（提供者存在）；fork E2E 验证 boot |
| 用户曾 patch `agent-loop` 行配置 | 低 | README 迁移说明（改配插件 `agentLoop` 键） |
| 子挂载 loop 在 boot 期短暂 pending | 低 | 消费方懒取 `ctx.agentLoop`；插件 inject 已排序 |

## 附录 A：`dsh-turn-driver` 类型存档（fork，逐字）

```ts
export const TURN_DRIVER_EVENT = 'agent/turn-driver' as const

export interface TurnDriverHost {
  readonly agent: Agent
  readonly ctx: Context
  readonly session: Session
  setStep(step: number): void
}

export interface TurnDriverDecision {
  readonly turn: number
  readonly step: number
  readonly route: LlmCallConfig
  readonly claimed: readonly UserMessage[]
  readonly assembly: PromptAssembly
  readonly signal: AbortSignal
}

export interface TurnBodyOutcome {
  endReason: TurnEndReason
  stop: boolean
}

export type TurnDriver = (host: TurnDriverHost, decision: TurnDriverDecision) => Promise<TurnBodyOutcome>
```

瀑布事件（`declare module '@deepseek-ai/cordis'` 的 `Events`）：`'agent/turn-driver'(this: Scoped<Agent>, payload: { agent: Agent; host: TurnDriverHost; decision: TurnDriverDecision }, next: () => Promise<TurnDriver | undefined>): Promise<TurnDriver | undefined>`。

## 附录 B：`agent-default-kernel` 存档（fork，逐字要点）

```ts
export type KernelId = 'deepseek' | 'claude-code'
export const DEFAULT_KERNEL: KernelId = 'deepseek'
export const AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE = settingsNamespace('agent-default-kernel')

// SessionEventMap 增强（declare module '@deepseek-ai/dsh-session/types'）：
//   'kernel/select': { kernel: KernelId }

// 服务（本设计改为 ctx.provide 内联，不继承 Service）：
//   super(ctx, 'agentDefaultKernel')
//   installSettingsSection(ctx, NS, z.object({ kernel: z.union(['deepseek','claude-code']).default(DEFAULT_KERNEL) }),
//     { kernel: config.kernel ?? DEFAULT_KERNEL }, { setSource, onChange: () => {} })
//   currentSelection(): KernelId
//   saveSelection(next): ctx.get('settings')?.replace(NS, { kernel: next })   // 无提供者时静默

export function resolveSessionKernel(session: Session): KernelId | undefined {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events.at(i)
    if (event?.type === 'kernel/select') return event.data.kernel
  }
  return undefined
}
```

## 附录 C：fork apiproxy 内核 RPC 语义存档（HTTP 端点对齐基准）

- `session.kernel`：`resolveSessionKernel(agent.session) ?? defaultKernelSelection?.() ?? DEFAULT_KERNEL`。
- `session.selectKernel`：`sessionHasHistory`（日志含任一 `user/message`/`turn/start`）→ `kernel-switch-unavailable`（details `{ sessionId }`）；否则 `session.append('kernel/select', { kernel })`。
- 会话解析：活 agent → subagent 路由 `agent-busy`；冷会话 → 冷恢复；查无 → `session-not-found`（本设计简化为仅活 agent，见 §6.1）。
