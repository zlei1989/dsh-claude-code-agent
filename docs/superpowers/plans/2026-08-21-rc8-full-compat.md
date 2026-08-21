# dsh-claude-code-agent 兼容 rc.8 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 dsh-claude-code-agent 在上游 rc.8 与 fork（rebase 到 rc.8 后）两个宿主上提供完整 Claude Code 内核功能（认领、网关、内核选择 UI、重启可恢复）。

**Architecture:** 插件自带"rc.8 基底 + turn-driver seam"的 agent-loop 构建（tsup 内联，`ctx.plugin()` 挂载，组合层禁用 stock 行）；`agentDefaultKernel` 内联自供；内核 RPC 改插件自有 loopback HTTP 端点；网关改深导入 llm-pi-ai 源文件；向宿主 `KNOWN_SESSION_EVENT_TYPES` 注册插件事件词汇。

**Tech Stack:** TypeScript / cordis / vitest / tsup / pnpm / PowerShell。

**Spec:** `docs/superpowers/specs/2026-08-21-rc8-full-compat-design.md`（计划按 spec 论证，执行者需先读）。

## Global Constraints

- 涉及两个仓库：fork `<deepseek-harness 仓库根目录>`、插件 `<dsh-claude-code-agent 仓库根目录>`。上游 checkout `<deepseek-harness-upstream 仓库根目录>` 只读（作为 merge 源与 E2E 宿主）。
- `KernelId = 'deepseek' | 'claude-code'`；`DEFAULT_KERNEL = 'deepseek'`；settings 命名空间字符串 `agent-default-kernel`——逐字不变（存量 settings 文档兼容）。
- tsup host 构建：`external` 保持 `[/^@deepseek-ai\//, '@anthropic-ai/claude-agent-sdk']`；仅 `@deepseek-ai/dsh-agent-loop` 与 `@deepseek-ai/dsh-turn-driver` 进 `noExternal`。
- 不得运行时 monkey-patch 宿主任何类；`instanceof` 白名单仅 `instanceof Error`。
- 每个任务 TDD：先写失败测试 → 验证失败 → 最小实现 → 验证通过 → 提交。
- 提交信息格式：`<type>: <subject>`（仓库现状风格，如 `feat: client kernel seat and settings row`）。

---

### Task A1: deepseek-harness 合并上游 rc.8

**Files:**
- Modify（fork 仓库，冲突面）: `packages/core/agent-loop/src/agent.ts`、`packages/host/apiproxy/src/`（内核 RPC 相关若干文件）、`packages/llm/llm-pi-ai/src/`（catalog/discovery 相关）

**Interfaces:**
- Produces: 合并后 fork 的 `agent-loop` = rc.8 代码 + turn-driver seam（供 Task A2/A3 与最终打包使用）

- [ ] **Step 1: 登记上游远程并取 rc.8 提交**

```powershell
Set-Location <deepseek-harness 仓库根目录>
git remote add upstream https://github.com/deepseek-ai/deepseek-harness.git
git fetch upstream
git log --oneline -1 141eb6fef8   # 确认：Merge pull request #2783 (release/dsh-0.1.0-rc.8)
```

- [ ] **Step 2: 合并**

```powershell
git status --short   # 仅剩既有未跟踪的 docs/superpowers/*（可先 stash 或保留，勿提交混入）
git merge 141eb6fef8
```

预期冲突文件（已在调研中定位）：
- `packages/core/agent-loop/src/agent.ts`
- `packages/host/apiproxy/src/index.ts`、`api-proxy.ts`、`api/sessions.ts`、`api/sessions.schema.ts`、`api/host.ts`、`api/rpc-map.ts`、`fetch/handler.ts`、`fetch/client.ts`
- `packages/llm/llm-pi-ai/src/`（catalog.ts、discovery.ts 等）
- `pnpm-lock.yaml`（以 `pnpm install` 重生成，不手解）

- [ ] **Step 3: 冲突解决原则**

- `agent-loop/src/agent.ts`：**保留 rc.8 全部行为**（中断消息挽救、请求重建等），在 rc.8 结构上重放 seam。seam 的完整形态以 fork 当前 `agent.ts` 为准（对照基线），要点清单：
  1. 新增 import：`TURN_DRIVER_EVENT`、`TurnDriver`、`TurnDriverHost`（来自 `@deepseek-ai/dsh-turn-driver`）
  2. `PreparedStep` 的 `enter` 分支带 `claimed: readonly UserMessage[]`；`preStep()` 返回时透传 `claimed`
  3. `proposeRequestConfig(turn, step, signal)` 从 `buildRequest` 拆出（seed 配置 + `agent/request` 瀑布），提案失败暂存 `proposalFailure`、在消息持久化后重抛
  4. `turn()` 第 0 步边界（`phase.step === 0`）且提案成功时：构造 `TurnDriverHost`（`agent/ctx/session/setStep`），瀑布派发 `TURN_DRIVER_EVENT`；有 driver 认领则执行之，`turnEnds = outcome.endReason`，`outcome.stop` 时 `return false`，否则 `break`；未认领走原生步骤
  5. `step(assembly, firstProposed)` 首迭代消费提案、后续迭代重新提案（恢复 retry 路由契约）
- `apiproxy`：保留 rc.8 结构，重放 fork 的内核 RPC 增量（`agentDefaultKernel` 注入、`session.kernel`/`session.selectKernel` 方法与 schema、`host.describe` 的 `defaultKernel` 字段、`defaultKernelSelection` defaults 接线）。语义存档见 spec 附录 C，逐字对齐。
- `llm-pi-ai`：保留 rc.8 结构，重放 fork 提交 `f69050cf`（Anthropic 模型列表发现）。
- 其余 fork 独有文件（turn-driver、agent-default-kernel、kernel-claude-code、messages-gateway、ui-kernel-selection、web-app 行、docs）无冲突。

- [ ] **Step 4: 安装与构建**

```powershell
pnpm install
pnpm --filter @deepseek-ai/dsh-turn-driver --filter @deepseek-ai/dsh-agent-loop --filter @deepseek-ai/dsh-agent-default-kernel --filter @deepseek-ai/dsh-host-apiproxy --filter @deepseek-ai/dsh-llm-pi-ai run build
```

预期：全部构建成功，`packages/core/{turn-driver,agent-loop}/lib` 存在。

- [ ] **Step 5: 定向测试**

```powershell
pnpm --filter @deepseek-ai/dsh-agent-loop exec vitest run
pnpm --filter @deepseek-ai/dsh-turn-driver exec vitest run
pnpm --filter @deepseek-ai/dsh-agent-default-kernel exec vitest run
```

预期：全绿，其中 `turn-driver.spec.ts` 三例证明 seam 在 rc.8 基底上工作。

- [ ] **Step 6: 提交**

```powershell
git add -A
git commit -m "Merge upstream dsh 0.1.0-rc.8 into deepseek-harness"
```

---

### Task A2: fork agent-loop 的 LlmError 结构守卫

**Files:**
- Modify: `<deepseek-harness 仓库根目录>\packages\core\agent-loop\src\agent.ts`

**Interfaces:**
- Consumes: Task A1 的合并结果
- Produces: 跨模块副本安全的 `isLlmError` 守卫（打包护栏依赖此形态，见 Task B1）

**背景：** vendored loop 在插件树内运行时，其 `@deepseek-ai/dsh-llm` 可能解析到与宿主不同的模块实例；`error instanceof LlmError` 跨副本恒 false。rc.8 的 `LlmError` 自设 `this.name = 'LlmError'` 且必带 `failure`（`packages/llm/llm/src/index.ts:83-109`）。审计结论：agent-loop 全部源码仅以下 2 处需改（其余 `instanceof` 均为 `instanceof Error`，全局安全）。

- [ ] **Step 1: 写失败测试（可选先行验证）**

fork 的 agent-loop 测试不覆盖跨副本场景；本任务行为在单副本下等价，测试策略 = 既有套件回归 + Task B1 的打包审计。跳过新测试的理由记录于提交信息。

- [ ] **Step 2: 实施修改（两处 + 一个helper）**

`agent.ts` 顶部（`requestProposal` 函数之后）新增：

```ts
/**
 * Cross-module-copy LlmError guard: this loop may run vendored inside an
 * external plugin whose `@deepseek-ai/dsh-llm` resolves to a different module
 * instance than the host's, so `instanceof` cannot be trusted. `LlmError`
 * stamps `this.name = 'LlmError'` and always carries `failure`.
 */
function isLlmError(error: unknown): error is LlmError {
  return error instanceof Error && error.name === 'LlmError' && 'failure' in error
}
```

第一处（`turn()` 的 catch，错误归一化，约行 351）：

```ts
// before
        error: error instanceof LlmError
          ? error.failure
          : { message: errorChain(error), code: 'UNKNOWN' },
// after
        error: isLlmError(error)
          ? error.failure
          : { message: errorChain(error), code: 'UNKNOWN' },
```

第二处（`buildRequest` 的 `prepareCall` catch，约行 502）：

```ts
// before
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
// after
      if (!isLlmError(error) || error.code !== 'NO_ADAPTER') throw error
```

- [ ] **Step 3: 回归测试 + 审计自查**

```powershell
Set-Location <deepseek-harness 仓库根目录>
pnpm --filter @deepseek-ai/dsh-agent-loop exec vitest run
Select-String -Path packages\core\agent-loop\src\*.ts -Pattern 'instanceof\s+(?!Error\b)[A-Za-z_$]'
```

预期：测试全绿；Select-String 无输出（除 `instanceof Error` 外无其他 instanceof）。

- [ ] **Step 4: 提交**

```powershell
git add packages/core/agent-loop/src/agent.ts
git commit -m "fix(agent-loop): cross-module-copy LlmError guards for vendored deployments"
```

---

### Task B1: 插件构建管线（pack 脚本 + 依赖 + tsup + 打包）

**Files:**
- Modify: `scripts/pack-fork-deps.ps1`、`package.json`、`tsup.config.ts`
- Delete: `.fork-deps/deepseek-ai-dsh-agent-default-kernel-*.tgz`、`.fork-deps/deepseek-ai-dsh-api-remotes-*.tgz`、`.fork-deps/deepseek-ai-dsh-host-apiproxy-*.tgz`、`.fork-deps/deepseek-ai-dsh-llm-pi-ai-*.tgz`（含旧 rc.5 turn-driver tgz）
- Create（脚本产物）: `.fork-deps/deepseek-ai-dsh-turn-driver-0.1.0-rc.8.tgz`、`.fork-deps/deepseek-ai-dsh-agent-loop-0.1.0-rc.8.tgz`

**Interfaces:**
- Consumes: Task A1/A2 的 fork 构建产物（`lib/`）
- Produces: 插件可 import 的 `@deepseek-ai/dsh-agent-loop`（默认导出 `AgentLoop` 类、`Config` 类型）与 `@deepseek-ai/dsh-turn-driver`（`TURN_DRIVER_EVENT`、类型）；tsup 内联这两个包进 `lib/index.js`

- [ ] **Step 1: 重写 `scripts/pack-fork-deps.ps1`**

```powershell
# Packs the fork's seam packages (turn-driver, agent-loop) into .fork-deps/.
# The agent-loop build carries the turn-driver seam on an rc.8 base; no npm
# build ships it. Requires the fork (rebased onto the target upstream) built.
$ErrorActionPreference = 'Stop'
$fork = '<deepseek-harness 仓库根目录>'
$out = Join-Path (Split-Path $PSScriptRoot -Parent) '.fork-deps'
New-Item -ItemType Directory -Force $out | Out-Null

# Cross-module identity audit: the vendored loop runs against host-resolved
# module copies, so `instanceof` against harness classes is forbidden outside
# the global Error constructor.
$loopSrc = Join-Path $fork 'packages\core\agent-loop\src'
$violations = Get-ChildItem $loopSrc -Filter *.ts |
  Select-String -Pattern 'instanceof\s+(?!Error\b)[A-Za-z_$]'
if ($violations) {
  $violations | ForEach-Object { Write-Host "AUDIT FAIL: $($_.Path):$($_.LineNumber): $($_.Line.Trim())" }
  throw 'agent-loop src contains instanceof outside `instanceof Error`; audit cross-module identity before packing'
}

$packages = @(
  'packages/core/turn-driver',
  'packages/core/agent-loop'
)
foreach ($p in $packages) {
  $dir = Join-Path $fork $p
  if (-not (Test-Path (Join-Path $dir 'lib'))) {
    throw "$p is not built (no lib/). Build it in the fork first: pnpm --filter <pkg> build"
  }
  Push-Location $dir
  try { pnpm pack --pack-destination $out } finally { Pop-Location }
}
Get-ChildItem $out -Filter *.tgz | Select-Object -ExpandProperty Name
```

- [ ] **Step 2: 清理退役 tgz 并执行打包**

```powershell
Set-Location <dsh-claude-code-agent 仓库根目录>
Remove-Item .fork-deps\*.tgz
pnpm run pack:fork-deps
```

预期输出恰为两个 tgz：`deepseek-ai-dsh-agent-loop-<version>.tgz`、`deepseek-ai-dsh-turn-driver-<version>.tgz`（version 以 rebase 后 fork 的 package.json 为准，预期 `0.1.0-rc.8`；若不同，后续步骤按实际文件名替换）。

- [ ] **Step 3: 更新 `package.json` devDependencies（精确 diff）**

```diff
-    "@deepseek-ai/dsh-agent-default-kernel": "file:.fork-deps/deepseek-ai-dsh-agent-default-kernel-0.1.0-rc.5.tgz",
-    "@deepseek-ai/dsh-api-remotes": "file:.fork-deps/deepseek-ai-dsh-api-remotes-0.1.0-rc.5.tgz",
-    "@deepseek-ai/dsh-host-apiproxy": "file:.fork-deps/deepseek-ai-dsh-host-apiproxy-0.1.0-rc.5.tgz",
+    "@deepseek-ai/dsh-agent-loop": "file:.fork-deps/deepseek-ai-dsh-agent-loop-0.1.0-rc.8.tgz",
+    "@deepseek-ai/dsh-api-remotes": "0.1.0-rc.8",
...
-    "@deepseek-ai/dsh-llm-pi-ai": "file:.fork-deps/deepseek-ai-dsh-llm-pi-ai-0.1.0-rc.5.tgz",
+    "@deepseek-ai/dsh-llm-pi-ai": "0.1.0-rc.8",
...
-    "@deepseek-ai/dsh-turn-driver": "file:.fork-deps/deepseek-ai-dsh-turn-driver-0.1.0-rc.5.tgz",
+    "@deepseek-ai/dsh-turn-driver": "file:.fork-deps/deepseek-ai-dsh-turn-driver-0.1.0-rc.8.tgz",
+    "@deepseek-ai/dsh-tools": "0.1.0-rc.8",
```

peerDependencies diff：

```diff
-    "@deepseek-ai/dsh-agent-default-kernel": "^0.1.0-rc.5",
-    "@deepseek-ai/dsh-api-remotes": "^0.1.0-rc.5",
-    "@deepseek-ai/dsh-host-apiproxy": "^0.1.0-rc.5",
-    "@deepseek-ai/dsh-llm-pi-ai": "^0.1.0-rc.5",
+    "@deepseek-ai/dsh-llm-pi-ai": "^0.1.0-rc.8",
```

- [ ] **Step 4: `tsup.config.ts` 加 noExternal（host 目标）**

```diff
     external: [/^@deepseek-ai\//, '@anthropic-ai/claude-agent-sdk'],
+    noExternal: ['@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-turn-driver'],
```

- [ ] **Step 5: 安装 + 构建 + 验证内联**

```powershell
pnpm install
Test-Path node_modules\@deepseek-ai\dsh-llm-pi-ai\src\config.ts   # 预期 True（npm rc.8 发布包含 src/）
pnpm run build
Select-String -Path lib\index.js -Pattern "agent/turn-driver" -List   # 预期有匹配（seam 已内联）
```

预期：安装成功、构建成功、lib/index.js 含 seam 事件名。若 npm rc.8 的 llm-pi-ai 未发布 `src/`，回退：devDep 暂保留 fork tgz 形态并记录阻塞。

- [ ] **Step 6: 提交**

```powershell
git add scripts/pack-fork-deps.ps1 package.json pnpm-lock.yaml tsup.config.ts .fork-deps
git commit -m "build: vendor rc.8-based seam agent-loop and turn-driver; retire four fork tarballs"
```

---

### Task B2: `src/host/default-kernel.ts`（内联默认内核服务）

**Files:**
- Create: `src/host/default-kernel.ts`
- Test: `tests/default-kernel.spec.ts`

**Interfaces:**
- Consumes: `@deepseek-ai/dsh-settings`（`installSettingsSection`/`settingsNamespace`）、`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-session`（类型）
- Produces: `KernelId`、`DEFAULT_KERNEL`、`AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE`、`AgentDefaultKernel` 接口、`provideDefaultKernel(ctx, entry?)`、`resolveSessionKernel(session)`；cordis `Context.agentDefaultKernel` 与 `SessionEventMap['kernel/select']` 的类型增强（Task B4/B5/C1 均依赖）

- [ ] **Step 1: 写失败测试**

`tests/default-kernel.spec.ts`（bench 沿用 fork `agent-default-kernel.spec.ts` 的 `MemorySettings` 模式）：

```ts
/** 内联默认内核服务：组合条目、settings 分层、会话日志内核解析。 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import {
  AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, DEFAULT_KERNEL,
  provideDefaultKernel, resolveSessionKernel,
} from '../src/host/default-kernel.ts'

/** 最小真实设置提供者：一份内存文档，始终可写。 */
class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown> = {}
  get writable(): boolean { return true }
  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }
  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
    return Promise.resolve()
  }
}

describe('provideDefaultKernel', () => {
  it('resolves the composition entry, then the user layer over it', async () => {
    const ctx = new Context()
    const settingsFiber = ctx.plugin(MemorySettings)
    await settingsFiber.await()
    const service = provideDefaultKernel(ctx)
    expect(service.currentSelection()).toBe(DEFAULT_KERNEL)
    await service.saveSelection('claude-code')
    expect(service.currentSelection()).toBe('claude-code')
    await ctx.fiber.dispose()
  })

  it('honours the composition entry override', async () => {
    const ctx = new Context()
    provideDefaultKernel(ctx, 'claude-code')
    expect(ctx.agentDefaultKernel.currentSelection()).toBe('claude-code')
    await ctx.fiber.dispose()
  })

  it('keeps the composition entry when no settings provider is mounted', async () => {
    const ctx = new Context()
    const service = provideDefaultKernel(ctx, 'claude-code')
    await service.saveSelection('deepseek')   // 无提供者：静默 no-op
    expect(service.currentSelection()).toBe('claude-code')
    await ctx.fiber.dispose()
  })

  it('exposes the service on ctx.agentDefaultKernel', async () => {
    const ctx = new Context()
    provideDefaultKernel(ctx)
    expect(ctx.agentDefaultKernel.currentSelection()).toBe(DEFAULT_KERNEL)
    await ctx.fiber.dispose()
  })
})

describe('resolveSessionKernel', () => {
  it('returns undefined for a session without kernel events', () => {
    const session = Session.create(SessionId('k-empty'))
    session.append('turn/start', { turn: 1 })
    expect(resolveSessionKernel(session)).toBeUndefined()
  })

  it('returns the last kernel event among several', () => {
    const session = Session.create(SessionId('k-many'))
    session.append('kernel/select', { kernel: 'claude-code' })
    session.append('turn/start', { turn: 1 })
    session.append('kernel/select', { kernel: 'deepseek' })
    expect(resolveSessionKernel(session)).toBe('deepseek')
  })
})
```

- [ ] **Step 2: 运行验证失败**

```powershell
pnpm exec vitest run tests/default-kernel.spec.ts
```

预期：FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/host/default-kernel.ts`**

```ts
/**
 * 内联默认内核服务：settings 持久化的新会话默认内核（`agentDefaultKernel`），
 * 会话内核解析（`resolveSessionKernel`），以及 KernelId 词汇与
 * `kernel/select` 会话事件的类型增强。语义逐字对齐 fork 的
 * `@deepseek-ai/dsh-agent-default-kernel`（见 spec 附录 B），改为
 * `ctx.provide` 结构注册，不继承 Service 类以规避跨模块类同一性问题。
 * @module dsh-claude-code-agent/host/default-kernel
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import type { KernelId } from '../shared/kernel.ts'

export type { KernelId }

/** 新会话（未显式选择内核）的默认内核。 */
export const DEFAULT_KERNEL: KernelId = 'deepseek'

/** 承载默认内核选择的设置命名空间。 */
export const AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE = settingsNamespace('agent-default-kernel')

/** 存储与组合的默认内核设置。 */
export interface AgentDefaultKernelSettings {
  kernel: KernelId
}

export const AGENT_DEFAULT_KERNEL_SETTINGS_SCHEMA: z<AgentDefaultKernelSettings> = z.object({
  kernel: z.union(['deepseek', 'claude-code'] as const).default(DEFAULT_KERNEL),
})

/** `ctx.agentDefaultKernel` 的服务表面。 */
export interface AgentDefaultKernel {
  /** 实时默认内核（settings 用户层 → 组合条目）。 */
  currentSelection(): KernelId
  /** 持久化默认内核；无 settings 提供者时静默 no-op。 */
  saveSelection(next: KernelId): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 新建会话（未显式选择内核时）的默认内核选择。 */
    agentDefaultKernel: AgentDefaultKernel
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * 会话级内核选择：该会话回合驱动器的持久化事实。只由插件的内核端点
     * 追加；空会话没有该事件，按 `agent-default-kernel` 设置的实时默认值解析。
     */
    'kernel/select': { kernel: KernelId }
  }
}

/**
 * 提供 `agentDefaultKernel` 服务。同名重复 provide 会抛错——组合层须保证
 * 没有其它提供者（插件 bundle patch 已禁用 fork 的同名行）。
 */
export function provideDefaultKernel(ctx: Context, entry?: KernelId): AgentDefaultKernel {
  let source: () => AgentDefaultKernelSettings = () => ({ kernel: entry ?? DEFAULT_KERNEL })
  installSettingsSection(ctx, AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, AGENT_DEFAULT_KERNEL_SETTINGS_SCHEMA,
    { kernel: entry ?? DEFAULT_KERNEL }, {
      setSource: (current) => { source = current },
      onChange: () => {},
    })
  const service: AgentDefaultKernel = {
    currentSelection: () => source().kernel,
    saveSelection: async (next) => {
      await ctx.get('settings')?.replace(AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, { kernel: next })
    },
  }
  ctx.provide('agentDefaultKernel', service)
  return service
}

/**
 * 解析会话当前内核：日志里最后一个 `kernel/select` 事件，或没有时的
 * `undefined`（由调用方回退到默认内核）。
 */
export function resolveSessionKernel(session: Session): KernelId | undefined {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events.at(i)
    if (event?.type === 'kernel/select') return event.data.kernel
  }
  return undefined
}
```

- [ ] **Step 4: 创建 `src/shared/kernel.ts`（host/client 共享的零依赖词汇）**

```ts
/** 回合内核标识：原生 DeepSeek 循环或 Claude Code 驱动器。 */
export type KernelId = 'deepseek' | 'claude-code'
```

- [ ] **Step 5: 运行验证通过**

```powershell
pnpm exec vitest run tests/default-kernel.spec.ts
pnpm run typecheck
```

预期：4+2 例通过；typecheck 通过。

- [ ] **Step 6: 提交**

```powershell
git add src/host/default-kernel.ts src/shared/kernel.ts tests/default-kernel.spec.ts
git commit -m "feat: inline agentDefaultKernel service and kernel/select vocabulary"
```

---

### Task B3: `src/host/session-vocabulary.ts`（持久化白名单注册）

**Files:**
- Create: `src/host/session-vocabulary.ts`
- Test: `tests/session-vocabulary.spec.ts`

**Interfaces:**
- Consumes: `ctx.root.baseUrl`（boot 设置的 profile 目录 URL）
- Produces: `PLUGIN_SESSION_EVENT_TYPES`、`registerSessionVocabulary(ctx): Promise<void>`（Task B5 在 `apply()` 最先调用）

- [ ] **Step 1: 写失败测试**

`tests/session-vocabulary.spec.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PLUGIN_SESSION_EVENT_TYPES, registerInto, registerSessionVocabulary } from '../src/host/session-vocabulary.ts'

describe('registerInto', () => {
  it('adds every plugin event type idempotently', () => {
    const catalog = { KNOWN_SESSION_EVENT_TYPES: new Set<string>(['turn/start']) }
    expect(registerInto(catalog)).toBe(true)
    expect(registerInto(catalog)).toBe(true)
    for (const type of PLUGIN_SESSION_EVENT_TYPES) {
      expect(catalog.KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
    }
    expect(catalog.KNOWN_SESSION_EVENT_TYPES.size).toBe(1 + PLUGIN_SESSION_EVENT_TYPES.length)
  })

  it('returns false for a foreign module shape', () => {
    expect(registerInto({})).toBe(false)
    expect(registerInto({ KNOWN_SESSION_EVENT_TYPES: Object.freeze([]) })).toBe(false)
  })
})

describe('registerSessionVocabulary', () => {
  it('resolves the repo-anchored dsh-session copy without throwing', async () => {
    const ctx = new Context()
    await expect(registerSessionVocabulary(ctx)).resolves.toBeUndefined()
    // 与实现同法推导仓库锚点的目录模块，断言注册生效。
    const req = createRequire(import.meta.url)
    const manifest = req.resolve('@deepseek-ai/dsh-session/package.json')
    const href = pathToFileURL(join(dirname(manifest), 'lib', 'known-event-types.js')).href
    const mod = await import(href) as { KNOWN_SESSION_EVENT_TYPES: ReadonlySet<string> }
    for (const type of PLUGIN_SESSION_EVENT_TYPES) {
      expect(mod.KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
    }
    await ctx.fiber.dispose()
  })
})
```

注：该测试依赖 devDep `@deepseek-ai/dsh-session`@rc.8 的产物布局（`lib/known-event-types.js`）；文件头部补充导入 `import { createRequire } from 'node:module'`、`import { dirname, join } from 'node:path'`、`import { pathToFileURL } from 'node:url'`。

- [ ] **Step 2: 运行验证失败**

```powershell
pnpm exec vitest run tests/session-vocabulary.spec.ts
```

预期：FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/host/session-vocabulary.ts`**

```ts
/**
 * 会话词汇注册：把插件写入会话日志的自定义事件类型登记进宿主的
 * KNOWN_SESSION_EVENT_TYPES（持久化【读】路径的白名单），保证含这些事件
 * 的会话重启后可恢复。append 写路径不校验类型；线协议对未知类型宽容。
 * @module dsh-claude-code-agent/host/session-vocabulary
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

/** 插件写入会话日志的自定义事件类型。 */
export const PLUGIN_SESSION_EVENT_TYPES = ['kernel/select', 'claude-code/session', 'claude-code/tasks'] as const

type MutableStringSet = { add(value: string): void }

/** 若 candidate 是已知事件目录模块则注册全部词汇；返回是否注册成功。 */
export function registerInto(candidate: unknown): boolean {
  const set = (candidate as { KNOWN_SESSION_EVENT_TYPES?: unknown } | null)?.KNOWN_SESSION_EVENT_TYPES
  if (typeof (set as MutableStringSet | undefined)?.add !== 'function') return false
  for (const type of PLUGIN_SESSION_EVENT_TYPES) (set as MutableStringSet).add(type)
  return true
}

/** 经 createRequire 锚点解析 dsh-session 的 known-event-types 产物 URL。 */
function knownTypesHref(req: ReturnType<typeof createRequire>): string | undefined {
  try {
    const manifest = req.resolve('@deepseek-ai/dsh-session/package.json')
    return pathToFileURL(join(dirname(manifest), 'lib', 'known-event-types.js')).href
  } catch {
    return undefined
  }
}

/**
 * 注册两处锚点的模块副本：插件自身锚点（发布安装时即宿主副本——profile
 * 树下无更近的 @deepseek-ai/*，上行解析到 fallback）与 profile 目录锚点
 * （link 开发时插件锚定在仓库，与宿主模块不同实例）。任一缺席都不是错误
 * （fork 宿主的目录里本就有这些类型）；全部缺席才 warn。
 */
export async function registerSessionVocabulary(ctx: Context): Promise<void> {
  const anchors: ReturnType<typeof createRequire>[] = [createRequire(import.meta.url)]
  const baseUrl = ctx.root.baseUrl ?? ctx.baseUrl
  if (typeof baseUrl === 'string' && baseUrl.length > 0) {
    anchors.push(createRequire(new URL('dsh-claude-code-agent.noop.js', baseUrl)))
  }
  const seen = new Set<string>()
  let registered = false
  for (const anchor of anchors) {
    const href = knownTypesHref(anchor)
    if (href === undefined || seen.has(href)) continue
    seen.add(href)
    try {
      if (registerInto(await import(href))) registered = true
    } catch {
      // 缺席非错误（见函数头注释）
    }
  }
  if (!registered) {
    ctx.logger?.warn('dsh-claude-code-agent: KNOWN_SESSION_EVENT_TYPES not found; sessions with kernel events may refuse to load after restart')
  }
}
```

- [ ] **Step 4: 运行验证通过**

```powershell
pnpm exec vitest run tests/session-vocabulary.spec.ts
pnpm run typecheck
```

预期：3 例通过；typecheck 通过。

- [ ] **Step 5: 提交**

```powershell
git add src/host/session-vocabulary.ts tests/session-vocabulary.spec.ts
git commit -m "feat: register plugin session-event vocabulary into host persistence catalog"
```

---

### Task B4: `src/host/kernel-api.ts`（会话内核 HTTP 端点）

**Files:**
- Create: `src/host/kernel-api.ts`
- Test: `tests/session-kernel-api.spec.ts`

**Interfaces:**
- Consumes: `resolveSessionKernel`/`KernelId`（Task B2）、`isLoopbackRequest`（`./fence`）、`ctx.agents.get(sessionId)`、`ctx.agentDefaultKernel`、`ctx.webServer.register`
- Produces: `KERNEL_API_PREFIX = '/api/claude-code'`、`applyKernelApi(ctx)`；端点语义（Task C1 的客户端 fetch 对齐此包络）：
  - `GET {prefix}/sessions/:id/kernel` → 200 `{ current: KernelId }` / 404 `{ error: { code: 'session-not-found', message } }`
  - `PUT {prefix}/sessions/:id/kernel` `{ kernel }` → 200 `{ current }` / 400 `bad-request` / 404 `session-not-found` / 409 `kernel-switch-unavailable`
  - 非回环 403；未知路径 404；其它方法 405

- [ ] **Step 1: 写失败测试**

`tests/session-kernel-api.spec.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyKernelApi, KERNEL_API_PREFIX } from '../src/host/kernel-api.ts'
import { provideDefaultKernel } from '../src/host/default-kernel.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

function bench(session: Session): { handler: Handler; ctx: Context } {
  const ctx = new Context()
  let registered: Handler | undefined
  ctx.provide('webServer', {
    register: (entry: { kind: string; path: string; handler: Handler }) => {
      if (entry.path === KERNEL_API_PREFIX) registered = entry.handler
      return () => {}
    },
    port: 1234,
  })
  ctx.provide('agents', { get: (id: SessionId) => (id === session.id ? { session } : undefined) })
  provideDefaultKernel(ctx)
  applyKernelApi(ctx)
  if (registered === undefined) throw new Error('kernel api route not registered')
  return { handler: registered, ctx }
}

function fakeReq(method: string, url: string, body?: string): IncomingMessage {
  const stream = new Readable({
    read() {
      if (body !== undefined) this.push(body)
      this.push(null)
    },
  })
  return Object.assign(stream, {
    method,
    url,
    headers: { host: '127.0.0.1:1234' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

function fakeRes(): { res: ServerResponse; status: () => number; json: () => any } {
  let status = 0
  let text = ''
  const res = {
    writeHead(code: number) { status = code; return res },
    end(body?: string) { text = body ?? ''; return res },
  } as unknown as ServerResponse
  return { res, status: () => status, json: () => JSON.parse(text) }
}

describe('kernel api', () => {
  it('GET resolves the default kernel for a session without kernel events', async () => {
    const { handler } = bench(Session.create(SessionId('k-get')))
    const out = fakeRes()
    await handler(fakeReq('GET', '/api/claude-code/sessions/k-get/kernel'), out.res)
    expect(out.status()).toBe(200)
    expect(out.json()).toEqual({ current: 'deepseek' })
  })

  it('GET 404s for a non-live session', async () => {
    const { handler } = bench(Session.create(SessionId('k-live')))
    const out = fakeRes()
    await handler(fakeReq('GET', '/api/claude-code/sessions/k-ghost/kernel'), out.res)
    expect(out.status()).toBe(404)
    expect(out.json().error.code).toBe('session-not-found')
  })

  it('PUT appends kernel/select on a blank session and GET reads it back', async () => {
    const session = Session.create(SessionId('k-put'))
    const { handler } = bench(session)
    const out = fakeRes()
    await handler(fakeReq('PUT', '/api/claude-code/sessions/k-put/kernel', JSON.stringify({ kernel: 'claude-code' })), out.res)
    expect(out.status()).toBe(200)
    expect(out.json()).toEqual({ current: 'claude-code' })
    const back = fakeRes()
    await handler(fakeReq('GET', '/api/claude-code/sessions/k-put/kernel'), back.res)
    expect(back.json()).toEqual({ current: 'claude-code' })
  })

  it('PUT rejects a session with history as kernel-switch-unavailable', async () => {
    const session = Session.create(SessionId('k-hist'))
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const { handler } = bench(session)
    const out = fakeRes()
    await handler(fakeReq('PUT', '/api/claude-code/sessions/k-hist/kernel', JSON.stringify({ kernel: 'claude-code' })), out.res)
    expect(out.status()).toBe(409)
    expect(out.json().error.code).toBe('kernel-switch-unavailable')
  })

  it('PUT rejects an invalid kernel id', async () => {
    const { handler } = bench(Session.create(SessionId('k-bad')))
    const out = fakeRes()
    await handler(fakeReq('PUT', '/api/claude-code/sessions/k-bad/kernel', JSON.stringify({ kernel: 'gpt' })), out.res)
    expect(out.status()).toBe(400)
    expect(out.json().error.code).toBe('bad-request')
  })

  it('rejects non-loopback callers', async () => {
    const { handler } = bench(Session.create(SessionId('k-fence')))
    const out = fakeRes()
    const req = fakeReq('GET', '/api/claude-code/sessions/k-fence/kernel')
    ;(req.socket as { remoteAddress: string }).remoteAddress = '10.0.0.2'
    await handler(req, out.res)
    expect(out.status()).toBe(403)
  })
})
```

- [ ] **Step 2: 运行验证失败**

```powershell
pnpm exec vitest run tests/session-kernel-api.spec.ts
```

预期：FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/host/kernel-api.ts`**

```ts
/**
 * 会话内核 HTTP 端点（loopback）：替代 fork apiproxy 的 session.kernel /
 * session.selectKernel RPC，使内核选择 UI 在任意宿主上可用。仅服务活
 * agent（客户端只对当前打开的会话调用，打开即活；fork RPC 的冷恢复语义
 * 在此有意省略）。
 * @module dsh-claude-code-agent/host/kernel-api
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isLoopbackRequest } from './fence'
import { resolveSessionKernel } from './default-kernel'
import type { KernelId } from '../shared/kernel.ts'

/** 端点路由前缀（与网关同级挂在 webServer 上）。 */
export const KERNEL_API_PREFIX = '/api/claude-code'

const KERNEL_ROUTE = /^\/sessions\/([^/]+)\/kernel$/

/** fork apiproxy 的内核锁定守卫：日志含任一 user/message 或 turn/start 即有历史。 */
function sessionHasHistory(session: Session): boolean {
  return session.events.some(event => event.type === 'user/message' || event.type === 'turn/start')
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) throw new Error('payload too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function isKernelId(value: unknown): value is KernelId {
  return value === 'deepseek' || value === 'claude-code'
}

/** 注册会话内核端点：GET 读当前内核；PUT 在无历史会话上切换内核。 */
export function applyKernelApi(ctx: Context): void {
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      sendJson(res, 403, { error: { code: 'forbidden', message: 'loopback only' } })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.startsWith(KERNEL_API_PREFIX)
      ? url.pathname.slice(KERNEL_API_PREFIX.length)
      : url.pathname
    const match = KERNEL_ROUTE.exec(path)
    if (match === null) {
      sendJson(res, 404, { error: { code: 'not-found', message: 'unknown kernel api path' } })
      return
    }
    const sessionId = decodeURIComponent(match[1]!) as SessionId
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      sendJson(res, 404, { error: { code: 'session-not-found', message: `session "${sessionId}" is not live` } })
      return
    }
    if (req.method === 'GET') {
      const current = resolveSessionKernel(agent.session) ?? ctx.agentDefaultKernel.currentSelection()
      sendJson(res, 200, { current })
      return
    }
    if (req.method === 'PUT') {
      let body: unknown
      try {
        body = JSON.parse(await readBody(req, 64 * 1024))
      } catch {
        sendJson(res, 400, { error: { code: 'bad-request', message: 'invalid JSON body' } })
        return
      }
      const kernel = (body as { kernel?: unknown }).kernel
      if (!isKernelId(kernel)) {
        sendJson(res, 400, { error: { code: 'bad-request', message: 'kernel must be "deepseek" or "claude-code"' } })
        return
      }
      if (sessionHasHistory(agent.session)) {
        sendJson(res, 409, {
          error: { code: 'kernel-switch-unavailable', message: `session "${sessionId}" has conversation history; its kernel is fixed` },
        })
        return
      }
      agent.session.append('kernel/select', { kernel })
      sendJson(res, 200, { current: kernel })
      return
    }
    sendJson(res, 405, { error: { code: 'method-not-allowed', message: 'GET or PUT' } })
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: KERNEL_API_PREFIX, handler }),
    'dsh-claude-code-agent: kernel api route',
  )
}
```

- [ ] **Step 4: 运行验证通过**

```powershell
pnpm exec vitest run tests/session-kernel-api.spec.ts
pnpm run typecheck
```

预期：6 例通过；typecheck 通过。

- [ ] **Step 5: 提交**

```powershell
git add src/host/kernel-api.ts tests/session-kernel-api.spec.ts
git commit -m "feat: loopback session-kernel endpoints replacing fork kernel RPCs"
```

---

### Task B5: 接线（kernel.ts + index.ts + cordis.patch.yml）与 vendored loop 集成测试

**Files:**
- Modify: `src/host/kernel.ts`、`src/host/index.ts`、`cordis.patch.yml`
- Create: `tests/mock-adapter.ts`、`tests/seamed-loop-claim.spec.ts`

**Interfaces:**
- Consumes: Task B1（vendored loop 可 import）、B2（`provideDefaultKernel`/`resolveSessionKernel`）、B3（`registerSessionVocabulary`）、B4（`applyKernelApi`）
- Produces: 插件完整 `apply()` 装配；组合层 patch（下游 profile 无需改动）

- [ ] **Step 1: 复制 mock-adapter（测试基件）**

创建 `tests/mock-adapter.ts`——逐字复制 fork `packages/core/agent-loop/tests/mock-adapter.ts`（119 行，含 `MockAdapter`/`textResponse`/`maxTokensResponse`/`toolCallResponse`），仅保留文件头注明来源。

- [ ] **Step 2: 写失败测试（集成：vendored loop + 认领路由，不触碰 SDK）**

`tests/seamed-loop-claim.spec.ts`：

```ts
/** Vendored agent-loop 与内核路由的端到端集成（假 driver，不触碰 Claude Agent SDK）。 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { TURN_DRIVER_EVENT } from '@deepseek-ai/dsh-turn-driver'
import type { TurnBodyOutcome, TurnDriverDecision } from '@deepseek-ai/dsh-turn-driver'
import { provideDefaultKernel, resolveSessionKernel } from '../src/host/default-kernel.ts'
import { MockAdapter, textResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter, defaultKernel: 'deepseek' | 'claude-code' = 'deepseek'): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  provideDefaultKernel(ctx, defaultKernel)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/** 与 src/host/kernel.ts 同一谓词的路由器（假 driver 捕获 decision）。 */
function kernelRouter(ctx: Context, runs: TurnDriverDecision[]): void {
  ctx.on(TURN_DRIVER_EVENT, async (payload, next) => {
    const kernel = resolveSessionKernel(payload.host.session) ?? ctx.agentDefaultKernel.currentSelection()
    if (kernel !== 'claude-code') return next()
    return async (_host, decision): Promise<TurnBodyOutcome> => {
      runs.push(decision)
      return { endReason: { kind: 'completed' }, stop: false }
    }
  })
}

function wake(agent: Agent): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
}

describe('vendored agent-loop kernel routing', () => {
  it('hands the turn to the claiming driver for a claude-code session', async () => {
    const adapter = new MockAdapter([textResponse('native')])
    const ctx = await harness(adapter)
    const runs: TurnDriverDecision[] = []
    kernelRouter(ctx, runs)
    const agent = ctx.agentLoop.create(SessionId('seam-claim'), { provider: 'mock', model: 'mock' })
    agent.session.append('kernel/select', { kernel: 'claude-code' })
    wake(agent)
    await waitForIdle(ctx, agent)
    expect(runs).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
    expect(agent.session.events.some(e => e.type === 'assistant/message')).toBe(false)
    expect(agent.session.events.at(-1)?.type).toBe('turn/end')
    await ctx.fiber.dispose()
  })

  it('runs the native step for a deepseek session', async () => {
    const adapter = new MockAdapter([textResponse('hello')])
    const ctx = await harness(adapter)
    const runs: TurnDriverDecision[] = []
    kernelRouter(ctx, runs)
    const agent = ctx.agentLoop.create(SessionId('seam-native'), { provider: 'mock', model: 'mock' })
    wake(agent)
    await waitForIdle(ctx, agent)
    expect(runs).toHaveLength(0)
    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.events.some(e => e.type === 'assistant/message')).toBe(true)
    await ctx.fiber.dispose()
  })

  it('claims a blank session when the host default kernel is claude-code', async () => {
    const adapter = new MockAdapter([textResponse('native')])
    const ctx = await harness(adapter, 'claude-code')
    const runs: TurnDriverDecision[] = []
    kernelRouter(ctx, runs)
    const agent = ctx.agentLoop.create(SessionId('seam-default'), { provider: 'mock', model: 'mock' })
    wake(agent)
    await waitForIdle(ctx, agent)
    expect(runs).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})
```

- [ ] **Step 3: 运行验证失败**

```powershell
pnpm exec vitest run tests/seamed-loop-claim.spec.ts
```

预期：FAIL——若 vendored loop 未内联或缝缺失，认领用例的 `runs` 为空、`adapter.requests` 为 1（原生路径）；这正是本测试要防的回归形态。

- [ ] **Step 4: 改 `src/host/kernel.ts` 导入（精确 diff）**

```diff
 import type { Context } from '@deepseek-ai/cordis'
 import type { Agent } from '@deepseek-ai/dsh-agent'
 import type {} from '@deepseek-ai/dsh-host-webserver'
-import type {} from '@deepseek-ai/dsh-agent-default-kernel'
-import { resolveSessionKernel } from '@deepseek-ai/dsh-agent-default-kernel'
+import { resolveSessionKernel } from './default-kernel'
 import { TURN_DRIVER_EVENT } from '@deepseek-ai/dsh-turn-driver'
```

模块 JSDoc 中“空会话按 `agent-default-kernel` 默认值”表述不变（服务仍在，只是改由本插件提供）。

- [ ] **Step 5: 重写 `src/host/index.ts`**

```ts
/**
 * dsh-claude-code-agent — host half：一个 Cordis 插件同时承载 Claude Code
 * 内核认领（agent/turn-driver）与 Anthropic-messages 代理网关
 * （/api/v1/messages，仅回环）。turn-driver seam 由插件内联的
 * agent-loop（rc.8 基底 + seam）提供；组合层已禁用 stock agent-loop 行。
 * 真实凭据由网关在服务端解析，绝不进入 SDK 子进程环境。
 */
import type { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Config as AgentLoopConfig } from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyKernelClaim } from './kernel'
import { createMessagesGateway } from './gateway'
import { bridge } from './bridge'
import { isLoopbackRequest } from './fence'
import { provideDefaultKernel } from './default-kernel'
import { registerSessionVocabulary } from './session-vocabulary'
import { applyKernelApi } from './kernel-api'
import type { KernelId } from '../shared/kernel.ts'

export const name = 'dsh-claude-code-agent'

export const inject = ['llm', 'webServer', 'agents', 'sessions', 'tools', 'systemPrompt']

/** 插件配置：内核认领开关 + 网关路由参数 + 默认内核 + vendored loop 透传。 */
export interface Config {
  /** `auto` 在会话内核为 claude-code 时认领回合；`off` 永不认领。 */
  mode?: 'auto' | 'off'
  /** 代理网关基地址；缺省按 `http://127.0.0.1:<webServer.port>/api` 推导。 */
  gatewayBaseURL?: string
  /** 网关路由前缀；默认 `/api/v1/messages`。 */
  gatewayPath?: string
  /** 最大缓冲的 JSON 请求体字节数。 */
  maxRequestBodyBytes?: number
  /** 新会话默认内核（组合条目缺省；settings 用户层实时覆盖）。 */
  defaultKernel?: KernelId
  /** 透传给内联 agent-loop 的配置（替代被禁用的 stock 行；其自身 schema 严格校验）。 */
  agentLoop?: AgentLoopConfig
}

export const Config: z<Config> = z.object({
  mode: z.union(['auto', 'off'] as const).default('auto'),
  gatewayBaseURL: z.string(),
  gatewayPath: z.string().default('/api/v1/messages'),
  maxRequestBodyBytes: z.natural().min(1).default(8 * 1024 * 1024),
  defaultKernel: z.union(['deepseek', 'claude-code'] as const),
  agentLoop: z.any(),
})

export async function apply(ctx: Context, config: Config): Promise<void> {
  // 必须先于任何会话 resume（含下方 loop 挂载的 configured agents）。
  await registerSessionVocabulary(ctx)
  provideDefaultKernel(ctx, config.defaultKernel)
  // 内联的 seam 版 agent-loop：stock 行已被 bundle patch 禁用。
  ctx.plugin(AgentLoop, config.agentLoop ?? { agents: [] })
  applyKernelClaim(ctx, { mode: config.mode ?? 'auto', gatewayBaseURL: config.gatewayBaseURL })
  applyKernelApi(ctx)

  const path = config.gatewayPath ?? '/api/v1/messages'
  const maxRequestBodyBytes = config.maxRequestBodyBytes ?? 8 * 1024 * 1024
  const gateway = createMessagesGateway(ctx)
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    await bridge(req, res, gateway, maxRequestBodyBytes)
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path, handler }),
    'dsh-claude-code-agent: /api/v1/messages route',
  )
}
```

- [ ] **Step 6: 更新 `cordis.patch.yml`**

```yaml
# dsh-claude-code-agent — bundle patch layer.
#
# 插件内联"rc.8 基底 + turn-driver seam"的 agent-loop 与 agentDefaultKernel
# 服务：stock 行在两宿主上统一让位（fork 宿主上的同名行同样禁用，单一路径）。
# factory 槽位独占 / 同名服务 provide 排他，禁用是挂载前提。
- id: agent-loop
  disabled: true
- id: agent-default-kernel
  disabled: true
- insert:
    - id: dsh-claude-code-agent
      name: dsh-claude-code-agent
```

- [ ] **Step 7: 全量验证**

```powershell
pnpm run build
pnpm exec vitest run
pnpm run typecheck
```

预期：构建成功；全部测试绿（含新的 3 例集成测试——证明 vendored loop 已内联且 seam 工作；若 Step 3 时 Task B1 已完成，此处应直接通过）；typecheck 通过。附加核查：

```powershell
Select-String -Path src -Pattern 'agent-default-kernel|api-remotes|host-apiproxy' -Recurse
```

预期：仅剩 `default-kernel.ts` 的命名空间字符串与本任务注释，无任何包导入。

- [ ] **Step 8: 提交**

```powershell
git add src/host/kernel.ts src/host/index.ts cordis.patch.yml tests/mock-adapter.ts tests/seamed-loop-claim.spec.ts
git commit -m "feat: mount vendored seam agent-loop inside the plugin; wire default kernel, vocabulary, and kernel api"
```

---

### Task B6: 网关深导入切换

**Files:**
- Modify: `src/host/gateway.ts:25`

**Interfaces:**
- Consumes: Task B1 的 npm rc.8 `@deepseek-ai/dsh-llm-pi-ai`（含 `src/config.ts` 与 `resolveProfiles`，签名与 fork 逐字一致）

- [ ] **Step 1: 改导入路径**

```diff
-import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/config'
+import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/src/config.ts'
```

- [ ] **Step 2: 验证**

```powershell
pnpm exec vitest run tests/gateway.spec.ts
pnpm run typecheck
```

预期：既有 13 例在 npm rc.8 的 `resolveProfiles` 上全绿；typecheck 通过。

- [ ] **Step 3: 提交**

```powershell
git add src/host/gateway.ts
git commit -m "fix: resolve llm-pi-ai profiles through the src deep import available on every host"
```

---

### Task C1: 客户端 fetch 层 `src/client/kernel-api.ts`

**Files:**
- Create: `src/client/kernel-api.ts`
- Test: `tests/kernel-api.spec.ts`（新）

**Interfaces:**
- Consumes: Task B4 的端点包络；`KernelId`（`src/shared/kernel.ts`）
- Produces: `getSessionKernel(sessionId)`、`putSessionKernel(sessionId, kernel)`、`KernelApiRequestError`（带 `.code`，Task C2 组件依赖）

**背景：** `kernel-settings-store.ts` 是纯状态机（`deriveKernelState`/`accept`，无任何 RPC 调用），**本任务不改动它**；RPC 调用点集中在 `index.ts`（seatLoad/settingsLoad）与 `KernelSelect.tsx`（choose），由 Task C2 处理。

- [ ] **Step 1: 写失败测试**

`tests/kernel-api.spec.ts`：

```ts
import { describe, expect, it, vi, afterEach } from 'vitest'
import { getSessionKernel, putSessionKernel, KernelApiRequestError } from '../src/client/kernel-api.ts'

function stubFetchSequence(steps: { status: number; body: unknown }[]): void {
  const impl = vi.fn()
  for (const step of steps) {
    impl.mockResolvedValueOnce({
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      json: () => Promise.resolve(step.body),
    } as Response)
  }
  vi.stubGlobal('fetch', impl)
}

describe('client kernel api', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('getSessionKernel returns the current kernel', async () => {
    stubFetchSequence([{ status: 200, body: { current: 'claude-code' } }])
    await expect(getSessionKernel('s1')).resolves.toEqual({ current: 'claude-code' })
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/claude-code/sessions/s1/kernel')
  })

  it('getSessionKernel throws KernelApiRequestError with the server code', async () => {
    stubFetchSequence([{ status: 404, body: { error: { code: 'session-not-found', message: 'gone' } } }])
    await expect(getSessionKernel('s1')).rejects.toMatchObject({ code: 'session-not-found' })
  })

  it('putSessionKernel sends the kernel and returns the view', async () => {
    stubFetchSequence([{ status: 200, body: { current: 'deepseek' } }])
    await expect(putSessionKernel('s1', 'deepseek')).resolves.toEqual({ current: 'deepseek' })
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? []
    expect(url).toBe('/api/claude-code/sessions/s1/kernel')
    expect((init as RequestInit).method).toBe('PUT')
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ kernel: 'deepseek' })
  })

  it('putSessionKernel surfaces kernel-switch-unavailable', async () => {
    stubFetchSequence([{ status: 409, body: { error: { code: 'kernel-switch-unavailable', message: 'fixed' } } }])
    const failure = await putSessionKernel('s1', 'claude-code').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(KernelApiRequestError)
    expect((failure as KernelApiRequestError).code).toBe('kernel-switch-unavailable')
  })
})
```

- [ ] **Step 2: 运行验证失败**

```powershell
pnpm exec vitest run tests/kernel-api.spec.ts
```

预期：FAIL（`src/client/kernel-api.ts` 不存在）。

- [ ] **Step 3: 实现 `src/client/kernel-api.ts`**

```ts
/**
 * 客户端内核端点 fetch 层：与宿主 kernel-api 的包络对齐（spec §6）。
 * @module dsh-claude-code-agent/client/kernel-api
 */
import type { KernelId } from '../shared/kernel.ts'

export interface SessionKernelView {
  current: KernelId
}

/** 服务端 `{ error: { code, message } }` 包络的 Error 形态（保留 code 供 UI 分派）。 */
export class KernelApiRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'KernelApiRequestError'
  }
}

async function callKernelApi(url: string, init?: RequestInit): Promise<SessionKernelView> {
  const res = await fetch(url, init)
  const body = await res.json() as Partial<SessionKernelView> & { error?: { code?: string; message?: string } }
  if (!res.ok) {
    throw new KernelApiRequestError(body.error?.code ?? 'unknown', body.error?.message ?? `HTTP ${res.status}`)
  }
  return { current: body.current as KernelId }
}

/** 读会话当前内核（宿主解析 kernel/select → 默认内核）。 */
export function getSessionKernel(sessionId: string): Promise<SessionKernelView> {
  return callKernelApi(`/api/claude-code/sessions/${encodeURIComponent(sessionId)}/kernel`)
}

/** 切换会话内核（有历史时宿主 409 kernel-switch-unavailable）。 */
export function putSessionKernel(sessionId: string, kernel: KernelId): Promise<SessionKernelView> {
  return callKernelApi(`/api/claude-code/sessions/${encodeURIComponent(sessionId)}/kernel`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kernel }),
  })
}
```

- [ ] **Step 4: 运行验证通过**

```powershell
pnpm exec vitest run tests/kernel-api.spec.ts
pnpm run typecheck
```

预期：4 例通过；typecheck 通过。

- [ ] **Step 5: 提交**

```powershell
git add src/client/kernel-api.ts tests/kernel-api.spec.ts
git commit -m "feat: client fetch layer over loopback kernel endpoints"
```

---

### Task C2: 客户端组件与入口接线（KernelSelect / index.ts）

**Files:**
- Modify: `src/client/KernelSelect.tsx`、`src/client/index.ts`
- Test: `tests/kernel-select.spec.tsx`

**Interfaces:**
- Consumes: Task C1 的 fetch 层（`getSessionKernel`/`putSessionKernel`/`KernelApiRequestError`）
- Produces: 无 fork RPC 类型的客户端（`api.sessions.kernel/selectKernel`、`api.host.describe().defaultKernel` 全部移除）；`KernelSelectInjected` 收窄为 `{ hooks, load }`（不再注入 `api`）

**背景：** `KernelRow.tsx` 的 `select` 已走标准 `api.settings.update`（**不改**）；`kernel-settings-store.ts` 为纯状态机（**不改**）。改动集中在三处 RPC 调用与一处 props 收窄。

- [ ] **Step 1: 更新组件测试（RPC mock → fetch mock）**

`tests/kernel-select.spec.tsx`：删除 `api.sessions` faked wire，改用 Task C1 同款 `stubFetchSequence`（`vi.stubGlobal('fetch', ...)`）：
- 展示/切换成功用例：GET → `{ current }`；PUT → 200 `{ current: target }` 后再 GET。
- `kernel-switch-unavailable` toast 用例：PUT → 409 `{ error: { code: 'kernel-switch-unavailable', message: 'fixed' } }`，断言 toast 文案为 `fixed`。
- 锁定用例不变（`useSession(snapshot => snapshot.blank)` 驱动，与网络层无关）。

- [ ] **Step 2: 运行验证失败**

```powershell
pnpm exec vitest run tests/kernel-select.spec.tsx
```

预期：FAIL（组件仍走 `api.sessions.*`，fetch mock 拦截不到）。

- [ ] **Step 3: 改 `src/client/KernelSelect.tsx`（三处精确 diff）**

imports：

```diff
 import { useEffect, useRef, useState } from 'react'
-import type { IApiClient, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
+import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
 import { IconCheckOutline16, IconWarningOutline16, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
 import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
 // Type-only: pulls the ui-conversation SlotMap merge (input.right list).
 import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
+import { putSessionKernel } from './kernel-api.ts'
 import type { KernelSettingsStore } from './kernel-settings-store.ts'
```

`KernelSelectInjected`（收窄，不再注入 sessions API）：

```diff
 export interface KernelSelectInjected {
-  api: Pick<IApiClient, 'sessions'>
   hooks: {
     /** The kernel settings store bound as useKernel by the renderer. */
     kernel: KernelSettingsStore
   }
   /** Load the current kernel state from session.kernel. */
   load: (sessionId: SessionId) => Promise<void>
 }
```

组件签名与 `choose`：

```diff
-export function KernelSelect({ sessionId, api, useKernel, useSession, load }: KernelSelectProps) {
+export function KernelSelect({ sessionId, useKernel, useSession, load }: KernelSelectProps) {
```

```diff
   const choose = (target: Kernel['id']): void => {
     setOpen(false)
     if (target === current) return
-    void api.sessions.selectKernel({ sessionId, kernel: target }).then(({ result }) => {
-      if (result.ok) {
-        void load(sessionId)
-        return
-      }
+    void putSessionKernel(sessionId, target).then(() => {
+      void load(sessionId)
+    }).catch((error: unknown) => {
       toastSeq.current += 1
-      setToast({ seq: toastSeq.current, text: result.error.message })
+      setToast({ seq: toastSeq.current, text: error instanceof Error ? error.message : String(error) })
     })
   }
```

- [ ] **Step 4: 改 `src/client/index.ts`（三处精确 diff）**

imports（新增 fetch 层）：

```diff
 import { KernelSelect } from './KernelSelect'
 import type { KernelSelectInjected } from './KernelSelect'
+import { getSessionKernel } from './kernel-api.ts'
 import { KernelRow } from './KernelRow'
```

`seatLoad`（会话内核读取改 fetch 端点）：

```diff
   const seatLoad = async (sessionId: SessionId): Promise<void> => {
-    const { result } = await api.sessions.kernel({ sessionId })
-    if (!result.ok) return
-    accept(seatStore, result.value.current)
+    try {
+      const { current } = await getSessionKernel(sessionId)
+      accept(seatStore, current)
+    } catch {
+      // 端点不可用（会话未活/路由未挂）：保持既有快照。
+    }
   }
```

`selectInjected`（不再传 api）：

```diff
   const selectInjected = (): KernelSelectInjected => ({
-    api,
     hooks: { kernel: seatStore },
     load: seatLoad,
   })
```

`settingsLoad`（默认内核读取改标准 settings RPC；写路径 `api.settings.update` 不变）：

```diff
   const settingsLoad = async (): Promise<void> => {
-    const { result } = await api.host.describe({})
-    if (!result.ok) return
-    accept(settingsStore, result.value.defaultKernel)
+    const { result } = await api.settings.describe({})
+    if (!result.ok) return
+    const view = result.value.namespaces.find(ns => ns.ns === 'agent-default-kernel')
+    const current = ((view?.value ?? {}) as { kernel?: 'deepseek' | 'claude-code' }).kernel ?? 'deepseek'
+    accept(settingsStore, current)
   }
```

模块 JSDoc 中“reads session.kernel and switches through session.selectKernel”改为“reads and switches the session kernel through the plugin's loopback kernel endpoints”。

- [ ] **Step 5: 运行验证通过**

```powershell
pnpm exec vitest run
pnpm run typecheck
pnpm run build
```

预期：全套测试绿（含组件用例）、typecheck 通过、client bundle 构建成功。

- [ ] **Step 6: 提交**

```powershell
git add src/client/KernelSelect.tsx src/client/index.ts tests/kernel-select.spec.tsx
git commit -m "feat: client kernel seat and settings row over fetch endpoints and standard settings RPC"
```

---

### Task D1: README 与维护契约

**Files:**
- Modify: `README.md`

- [ ] **Step 1: 改写以下各节（要点，保留既有结构与语气）**

1. **Requirement**：改为“支持上游 `>= 0.1.0-rc.8` 与 deepseek-harness fork（rc.8 基线）。turn-driver seam、`agentDefaultKernel`、内核端点均由插件自带；不再依赖 fork 的 in-tree 内核设施。”删除“loud failure 是设计”的表述。
2. **Configuration** 表新增两行：`defaultKernel`（新会话默认内核，组合条目缺省，settings `agent-default-kernel` 命名空间实时覆盖）、`agentLoop`（透传给内联 agent-loop 的配置，替代原 `agent-loop` 行；曾 patch 该行的用户改配到本键）。
3. **Composition 说明**：插件 bundle patch 会禁用 stock `agent-loop` 与 fork `agent-default-kernel` 行（factory 槽位独占 / 同名服务排他），两宿主一致。
4. **Development**：`pack:fork-deps` 现仅打 `turn-driver` 与 `agent-loop` 两个 tgz，且带 `instanceof` 白名单审计；四个 tgz 已退役。
5. **维护契约**（新节）：每个上游 rc 版本 → fork merge 上游 → fork 构建 → `pack:fork-deps` → 对齐 devDeps/peerDeps → `pnpm test` + 双宿主 E2E 清单。
6. **已知限制**：`dsh-llm-pi-ai/src/config.ts` 深导入要求宿主进程可加载 TS（tsx dev 流程满足）；npm 安装的 plain-node dsh 暂不支持（届时回退方案：恢复 fork llm-pi-ai tgz）。

- [ ] **Step 2: 提交**

```powershell
git add README.md
git commit -m "docs: rc.8 support matrix, vendored seam notes, and maintenance contract"
```

---

### Task D2: 双宿主 E2E 验证

**Files:** 无（验证清单；结果记录于提交信息/PR 描述）

- [ ] **Step 1: 全量仓内验证**

```powershell
Set-Location <dsh-claude-code-agent 仓库根目录>
pnpm test
```

预期：typecheck + vitest 全绿。

- [ ] **Step 2: rc.8 宿主 boot 验证（原始错误消失）**

```powershell
Set-Location <deepseek-harness-upstream 仓库根目录>
node --import tsx/esm apps/cli/src/bin.ts web --port=3101
```

预期：boot 成功，无 `pending (waiting for service: agentDefaultKernel)`；`agentLoop` 服务由插件提供（stock 行已禁用）。注意：此 boot 会把 `~/.dsh/profiles/node_modules` fallback 指向上游闭包（预期行为，Step 4 会指回）。

- [ ] **Step 3: rc.8 功能清单（浏览器 http://127.0.0.1:3101）**

1. 新建会话 → composer 内核座位显示 DeepSeek → 切换 **Claude Code**（空会话可切）。
2. 发送消息（需 anthropic-messages 路由凭据）→ SDK 驱动回合：工具卡片/todo/thinking 投影出现；网关日志可见 `/api/v1/messages` 命中。
3. 同会话再发一条 → 内核已锁定（历史守卫），切换入口拒绝并提示 `kernel-switch-unavailable`。
4. **重启 dsh → 重新打开该会话 → 恢复成功**（Piece 5 生效；内核仍为 Claude Code）。
5. 新建 DeepSeek 会话发消息 → 原生 loop 行为与 stock rc.8 一致（中断/重试/工具调用回归）。

- [ ] **Step 4: fork 宿主回归**

```powershell
Set-Location <deepseek-harness 仓库根目录>
node --import tsx/esm apps/cli/src/bin.ts web --port=3099
```

预期：boot 成功（fork 的 `agent-loop`/`agent-default-kernel` 行被禁用、插件接管；fork apiproxy 等 `agentDefaultKernel` 按 inject 时序拿到插件提供的服务）。重复 Step 3 清单。

- [ ] **Step 5: 记录结果并提交（如有修复）**

把双宿主清单结果写入提交信息或跟踪 issue；发现的回归各起独立任务修复。

---

## Self-Review 记录

- **Spec 覆盖**：§4 Piece 1 → Task A1/A2/B1/B5；§5 Piece 2 → Task B2；§6 Piece 3 → Task B4/C1/C2；§7 Piece 4 → Task B1/B6；§8 Piece 5 → Task B3/B5（apply 最先调用）；§9 依赖/配置 → Task B1/B5/D1；§10 测试 → 各任务 + D2；§11 维护契约 → Task D1。
- **类型一致性**：`KernelId` 唯一定义于 `src/shared/kernel.ts`（host 经 `default-kernel.ts` 再导出）；端点包络 `{ current }` / `{ error: { code, message } }` 在 B4（宿主）与 C1（客户端）逐字一致；`TurnDriverDecision`/`TurnBodyOutcome` 来自内联的 `dsh-turn-driver`。
- **已验证的外部事实**：cordis `provide` root isolate 全局可见、同名抛错；`installSettingsSection` 签名；`resolveProfiles` 两仓签名逐字一致；`SettingsApi.describe` 响应形状（`namespaces[].value`）；`sessionEventSchema` 宽容透传；`Session.append` 无 `ignorable` 入口；`KNOWN_SESSION_EVENT_TYPES` 运行时可变 Set。
