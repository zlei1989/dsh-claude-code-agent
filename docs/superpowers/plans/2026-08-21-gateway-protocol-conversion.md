# 网关协议自动转换实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `/api/v1/messages` 网关把非 anthropic-messages 路由经 pi-ai 运行时做协议适配，claude-code 内核因此可跑在任何 pi-ai 支持的 provider 上。

**Architecture:** anthropic-messages 路由保持现有透传；其余路由进入适配分支：`request.ts` 把 Anthropic 请求体转成 pi `Context`+`SimpleStreamOptions`，调 `profile.piProvider.streamSimple` 拿统一事件流，`respond.ts` 把事件流序列化为 Anthropic SSE（非流式时缓冲组装成单个 Message JSON）。bridge 增加 AbortController 把客户端断开传给上游。

**Tech Stack:** TypeScript (ESM, strict)、`@earendil-works/pi-ai@^0.82.1`、`@deepseek-ai/cordis`、vitest、pnpm。

**Spec:** `docs/superpowers/specs/2026-08-21-gateway-protocol-conversion-design.md`

## Global Constraints

- 包管理用 pnpm（`pnpm@11.9.0`）；安装依赖只允许 `pnpm add` / 手改 package.json 后 `pnpm install`。
- 验证命令：`pnpm run typecheck` 与 `pnpm vitest run <spec>`；完整门禁是 `pnpm run test`（typecheck + vitest run）。
- 代码风格跟随现有仓库：2 空格缩进、单引号、**不用分号**、导出的函数/模块带中文 JSDoc（`@param`/`@returns`）。
- anthropic-messages 透传路径的行为一字不改（现有 `tests/gateway.spec.ts` 全部用例必须继续通过）。
- 凭据只经 `resolveApiKey` 在服务端解析，绝不进入 SDK 子进程环境（现有安全模型）。
- pi-ai 只 import type 与值自 `@earendil-works/pi-ai` 根导出；cordis 的 `Context` 与 pi 的 `Context` 同名冲突时，pi 的一律写作 `PiContext`。

---

### Task 1: request.ts — system/messages/tools 转换

**Files:**
- Create: `src/host/convert/request.ts`
- Test: `tests/convert-request.spec.ts`
- Modify: `package.json`（dependencies 增加一行）

**Interfaces:**
- Consumes: pi-ai 类型 `Model<Api>`、`Context as PiContext`、`Message`、`Usage`、`TSchema`（全部 `import type` 自 `@earendil-works/pi-ai`）。
- Produces（Task 2/6 依赖）:
  - `class ConversionError extends Error`
  - `interface Degradation { field: string; reason: string }`
  - `interface AnthropicMessagesRequest`（见下方实现）
  - `interface PiRequest { context: PiContext; options: SimpleStreamOptions; degrade: Degradation[] }`
  - `toPiRequest(body: AnthropicMessagesRequest, model: Model<Api>): PiRequest`
  - 内部助手（本任务实现，Task 2 复用）：`replayUsage()`、`toSystemPrompt()`、`toImageContent()`、`toToolResult()`、`toTools()`

- [ ] **Step 1: 加依赖**

`package.json` 的 `dependencies` 里加一行（与 fork 的 dsh-llm-pi-ai 所依赖的版本对齐）：

```json
    "@anthropic-ai/claude-agent-sdk": "0.3.220",
    "@earendil-works/pi-ai": "^0.82.1"
```

Run: `pnpm install`
Expected: lockfile 更新，无新增副本（`node_modules/.pnpm` 里仍只有一个 `@earendil-works+pi-ai@0.82.*` 目录）。

- [ ] **Step 2: 写失败测试**

创建 `tests/convert-request.spec.ts`：

```ts
/**
 * Anthropic Messages 请求 → pi Context 转换：system、消息块、tools。
 */

import { describe, expect, it } from 'vitest'
import type { Model, Api } from '@earendil-works/pi-ai'
import { ConversionError, toPiRequest } from '../src/host/convert/request'

/** 测试用模型：openai-completions 路由。 */
function testModel(init?: Partial<Model<Api>>): Model<Api> {
  return {
    id: 'deepseek-chat', name: 'DeepSeek', api: 'openai-completions', provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536, maxTokens: 8192, ...init,
  } as Model<Api>
}

describe('toPiRequest messages', () => {
  it('converts string system and text messages', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      system: 'be brief',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      ],
    }, testModel())

    expect(result.context.systemPrompt).toBe('be brief')
    expect(result.context.messages).toHaveLength(2)
    expect(result.context.messages[0]).toMatchObject({ role: 'user', content: 'hi' })
    expect(result.context.messages[1]).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'hello' }] })
  })

  it('splits tool_result blocks into pi ToolResultMessage and resolves toolName', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { cmd: 'ls' } }] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'ok', is_error: false },
          { type: 'text', text: 'next' },
        ] },
      ],
    }, testModel())

    expect(result.context.messages).toHaveLength(3)
    expect(result.context.messages[0]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_1', name: 'Bash', arguments: { cmd: 'ls' } }],
    })
    expect(result.context.messages[1]).toMatchObject({
      role: 'toolResult', toolCallId: 'call_1', toolName: 'Bash', isError: false,
      content: [{ type: 'text', text: 'ok' }],
    })
    expect(result.context.messages[2]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'next' }] })
  })

  it('drops unsigned thinking blocks with a degradation, keeps signed ones', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [{ role: 'assistant', content: [
        { type: 'thinking', thinking: 'signed', signature: 'sig_abc' },
        { type: 'thinking', thinking: 'unsigned' },
      ] }],
    }, testModel())

    const assistant = result.context.messages[0]
    expect(assistant).toMatchObject({ content: [{ type: 'thinking', thinking: 'signed', thinkingSignature: 'sig_abc' }] })
    expect(result.degrade).toEqual([expect.objectContaining({ field: 'thinking' })])
  })

  it('converts base64 images and drops url images with a degradation', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'image', source: { type: 'url', url: 'https://example.test/x.png' } },
      ] }],
    }, testModel({ input: ['text', 'image'] }))

    expect(result.context.messages[0]).toMatchObject({
      content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
    })
    expect(result.degrade).toEqual([expect.objectContaining({ field: 'image' })])
  })

  it('drops images entirely when the model takes text only', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ] }],
    }, testModel())

    expect(result.context.messages[0]).toMatchObject({ content: [] })
    expect(result.degrade).toEqual([expect.objectContaining({ field: 'image' })])
  })

  it('joins system block arrays and degrades cache_control', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      system: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'hi' }],
    }, testModel())

    expect(result.context.systemPrompt).toBe('a\nb')
    expect(result.degrade).toEqual([expect.objectContaining({ field: 'system.cache_control' })])
  })

  it('passes tools through with their JSON schema', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } }],
    }, testModel())

    expect(result.context.tools).toEqual([
      { name: 'Bash', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
    ])
  })

  it('throws ConversionError for unknown block types and missing messages', () => {
    expect(() => toPiRequest({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: [{ type: 'server_tool_use' }] }],
    }, testModel())).toThrow(ConversionError)

    expect(() => toPiRequest({ model: 'deepseek-chat' } as never, testModel())).toThrow(ConversionError)
  })
})
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm vitest run tests/convert-request.spec.ts`
Expected: FAIL（`Cannot find module '../src/host/convert/request'`）

- [ ] **Step 4: 写实现**

创建 `src/host/convert/request.ts`：

```ts
/**
 * Anthropic Messages 请求 → pi-ai Context/StreamOptions 转换。
 *
 * 网关适配分支的请求侧：claude-code SDK 发来 Anthropic Messages 请求体，
 * 本模块把它转成 pi-ai 的统一 `Context` 与 `SimpleStreamOptions`，并收集
 * 转换中丢弃/降级的字段清单（调用方负责日志告警，每请求一条）。
 *
 * 规则要点：user 消息里的 tool_result 块拆成独立的 pi ToolResultMessage
 * （toolName 由此前 assistant 消息的 tool_use 反查）；历史 thinking 块仅
 * 保留带 signature 的；图片仅支持 base64；不认识的块类型抛 ConversionError
 * （网关映射为 400）。
 *
 * @module dsh-claude-code-agent/convert/request
 */

import type {
  Api, AssistantMessage, Context as PiContext, ImageContent, Message, Model,
  SimpleStreamOptions, TextContent, ThinkingContent, ThinkingLevel, ThinkingLevelMap,
  Tool, ToolCall, ToolResultMessage, TSchema, Usage,
} from '@earendil-works/pi-ai'

/** Anthropic 内容块的最小结构：按 `type` 分派，其余字段按需读取。 */
export interface AnthropicContentBlock {
  type: string
  text?: string
  thinking?: string
  signature?: string
  data?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: string | AnthropicContentBlock[]
  is_error?: boolean
  source?: { type: string; media_type?: string; data?: string; url?: string }
  cache_control?: unknown
}

/** Anthropic Messages 请求体的最小结构（仅网关读取的字段）。 */
export interface AnthropicMessagesRequest {
  model: string
  messages: Array<{ role: 'user' | 'assistant'; content: string | AnthropicContentBlock[] }>
  system?: string | AnthropicContentBlock[]
  tools?: Array<{ name: string; description?: string; input_schema?: Record<string, unknown>; cache_control?: unknown }>
  tool_choice?: { type: 'auto' | 'any' | 'tool' | 'none'; name?: string }
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  stream?: boolean
  thinking?: { type: 'enabled' | 'disabled'; budget_tokens?: number }
}

/** 一次转换中丢弃/降级的字段。 */
export interface Degradation {
  field: string
  reason: string
}

/** 请求体形状或块类型不被支持时抛出；网关映射为 400。 */
export class ConversionError extends Error {}

/** 转换产物：pi 调用所需的全部输入 + 降级清单。 */
export interface PiRequest {
  context: PiContext
  options: SimpleStreamOptions
  degrade: Degradation[]
}

/** 历史回放 assistant 消息的运行期字段占位（不参与计费）。 */
function replayUsage(): Usage {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** system：字符串直转；块数组拼接 text，cache_control 断点记降级。 */
function toSystemPrompt(system: AnthropicMessagesRequest['system'], degrade: Degradation[]): string | undefined {
  if (system === undefined) return undefined
  if (typeof system === 'string') return system
  if (system.some(block => block.cache_control !== undefined)) {
    degrade.push({ field: 'system.cache_control', reason: '缓存断点对非 anthropic 上游不可用，已丢弃' })
  }
  return system.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}

/** 图片块：仅 base64 source 可转；url 或模型不收图片时记降级并丢弃。 */
function toImageContent(block: AnthropicContentBlock, model: Model<Api>, degrade: Degradation[]): ImageContent | undefined {
  const source = block.source
  if (source?.type === 'base64' && typeof source.data === 'string' && model.input.includes('image')) {
    return { type: 'image', data: source.data, mimeType: source.media_type ?? 'image/png' }
  }
  degrade.push({
    field: 'image',
    reason: source?.type === 'base64' ? `模型 ${model.id} 不接受图片输入，已丢弃` : '仅支持 base64 图片，已丢弃',
  })
  return undefined
}

/** tool_result 块 → 独立 pi ToolResultMessage；toolName 由 tool_use 反查表给出。 */
function toToolResult(
  block: AnthropicContentBlock,
  toolNames: ReadonlyMap<string, string>,
  model: Model<Api>,
  degrade: Degradation[],
): ToolResultMessage {
  const raw = block.content
  const parts: AnthropicContentBlock[] = typeof raw === 'string'
    ? [{ type: 'text', text: raw }]
    : Array.isArray(raw) ? raw : []
  const content: (TextContent | ImageContent)[] = []
  for (const part of parts) {
    if (part.type === 'text') content.push({ type: 'text', text: part.text ?? '' })
    else if (part.type === 'image') {
      const image = toImageContent(part, model, degrade)
      if (image !== undefined) content.push(image)
    } else {
      throw new ConversionError(`unsupported tool_result content block type "${part.type}"`)
    }
  }
  return {
    role: 'toolResult',
    toolCallId: block.tool_use_id ?? '',
    toolName: toolNames.get(block.tool_use_id ?? '') ?? '',
    content,
    isError: block.is_error === true,
    timestamp: Date.now(),
  }
}

/** tools：input_schema 是 JSON Schema，与 typebox 兼容，直转。 */
function toTools(body: AnthropicMessagesRequest, degrade: Degradation[]): Tool[] | undefined {
  if (body.tools === undefined) return undefined
  return body.tools.map(tool => {
    if (tool.cache_control !== undefined) {
      degrade.push({ field: 'tools.cache_control', reason: '工具定义上的缓存断点对非 anthropic 上游不可用，已丢弃' })
    }
    return {
      name: tool.name,
      description: tool.description ?? '',
      parameters: (tool.input_schema ?? { type: 'object', properties: {} }) as TSchema,
    }
  })
}

/**
 * 把 Anthropic Messages 请求体转成 pi 调用输入。
 * @param body - 网关已解析 JSON 的请求体（model 字段已被网关读过）。
 * @param model - 路由解析出的 pi Model（携带 api/compat/thinkingLevelMap/modalities）。
 * @returns pi Context、SimpleStreamOptions 与降级清单。
 * @throws ConversionError 请求体形状或块类型不被支持时。
 */
export function toPiRequest(body: AnthropicMessagesRequest, model: Model<Api>): PiRequest {
  if (!Array.isArray(body.messages)) throw new ConversionError('missing messages array')
  const degrade: Degradation[] = []
  const toolNames = new Map<string, string>()
  const messages: Message[] = []

  for (const message of body.messages) {
    const blocks: AnthropicContentBlock[] = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content
    if (message.role === 'user') {
      // user 消息可能混合 text/image 与 tool_result：tool_result 是 pi 的独立
      // 消息，遇到它先把已攒的 text/image 落盘为一条 UserMessage。
      let parts: (TextContent | ImageContent)[] = []
      const flushUser = (): void => {
        if (parts.length === 0) return
        messages.push({ role: 'user', content: parts, timestamp: Date.now() })
        parts = []
      }
      for (const block of blocks) {
        switch (block.type) {
          case 'text':
            parts.push({ type: 'text', text: block.text ?? '' })
            break
          case 'image': {
            const image = toImageContent(block, model, degrade)
            if (image !== undefined) parts.push(image)
            break
          }
          case 'tool_result':
            flushUser()
            messages.push(toToolResult(block, toolNames, model, degrade))
            break
          default:
            throw new ConversionError(`unsupported user content block type "${block.type}"`)
        }
      }
      flushUser()
    } else if (message.role === 'assistant') {
      const content: (TextContent | ThinkingContent | ToolCall)[] = []
      for (const block of blocks) {
        switch (block.type) {
          case 'text':
            content.push({ type: 'text', text: block.text ?? '' })
            break
          case 'thinking':
            if (typeof block.signature === 'string' && block.signature.length > 0) {
              content.push({ type: 'thinking', thinking: block.thinking ?? '', thinkingSignature: block.signature })
            } else {
              degrade.push({ field: 'thinking', reason: '无签名的历史 thinking 块对非 anthropic 上游不可用，已丢弃' })
            }
            break
          case 'redacted_thinking':
            content.push({ type: 'thinking', thinking: '', redacted: true, thinkingSignature: block.data ?? '' })
            break
          case 'tool_use': {
            const name = block.name ?? ''
            if (block.id !== undefined) toolNames.set(block.id, name)
            content.push({ type: 'toolCall', id: block.id ?? '', name, arguments: (block.input ?? {}) as Record<string, unknown> })
            break
          }
          default:
            throw new ConversionError(`unsupported assistant content block type "${block.type}"`)
        }
      }
      const replay: AssistantMessage = {
        role: 'assistant', content,
        api: model.api, provider: model.provider, model: model.id,
        usage: replayUsage(), stopReason: 'stop', timestamp: Date.now(),
      }
      messages.push(replay)
    } else {
      throw new ConversionError(`unsupported message role "${String((message as { role?: unknown }).role)}"`)
    }
  }

  const systemPrompt = toSystemPrompt(body.system, degrade)
  const tools = toTools(body, degrade)
  return {
    context: {
      ...systemPrompt === undefined ? {} : { systemPrompt },
      messages,
      ...tools === undefined ? {} : { tools },
    },
    options: toOptions(body, model, degrade),
    degrade,
  }
}
```

> 注意：上面的 `toOptions(...)` 由 Task 2 提供。本任务 Step 4 先在文件底部放一个最小桩，
> 让 typecheck 与测试通过；Task 2 会把它替换为完整实现：

```ts
// Task 2 替换为完整的 options 组装（maxTokens/thinking/tool_choice/降级）。
function toOptions(_body: AnthropicMessagesRequest, _model: Model<Api>, _degrade: Degradation[]): SimpleStreamOptions {
  return { maxTokens: 4096 }
}
```

同时删掉顶部暂时未用的 `ThinkingLevel`/`ThinkingLevelMap` 导入（Task 2 会加回来）。

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm vitest run tests/convert-request.spec.ts && pnpm run typecheck`
Expected: 8 个用例全 PASS，typecheck 无错误。

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-lock.yaml src/host/convert/request.ts tests/convert-request.spec.ts
git commit -m "feat: anthropic-to-pi request converter (messages, system, tools)"
```

---

### Task 2: request.ts — options 组装与降级清单

**Files:**
- Modify: `src/host/convert/request.ts`（替换 Task 1 的 `toOptions` 桩；顶部恢复 `ThinkingLevel`/`ThinkingLevelMap` 导入）
- Test: `tests/convert-request.spec.ts`（追加 describe 块）

**Interfaces:**
- Consumes: Task 1 的 `toPiRequest`/`Degradation`/`AnthropicMessagesRequest`；pi 的 `SimpleStreamOptions`（含 `reasoning?: ThinkingLevel`）、`Model.thinkingLevelMap`（`ThinkingLevelMap`，`null` 表示该档不支持）。
- Produces（Task 6 依赖）：`toPiRequest` 返回的 `options` 现在携带 `maxTokens`、`cacheRetention: 'short'`、可选 `temperature`、可选 `reasoning`，openai-completions 路由上可选 `toolChoice`（经 `(options as Record<string, unknown>).toolChoice` 注入，pi 的 openai-completions/openai-responses 实现读取 `options.toolChoice`）。

- [ ] **Step 1: 写失败测试**

在 `tests/convert-request.spec.ts` 末尾追加：

```ts
describe('toPiRequest options', () => {
  it('maps max_tokens with a 4096 default and sets cacheRetention short', () => {
    const withCap = toPiRequest({ model: 'm', messages: [], max_tokens: 8192 }, testModel())
    expect(withCap.options.maxTokens).toBe(8192)
    expect(withCap.options.cacheRetention).toBe('short')

    const withoutCap = toPiRequest({ model: 'm', messages: [] }, testModel())
    expect(withoutCap.options.maxTokens).toBe(4096)
  })

  it('maps temperature and degrades top_p / stop_sequences', () => {
    const result = toPiRequest({
      model: 'm', messages: [], temperature: 0.5, top_p: 0.9, stop_sequences: ['END'],
    }, testModel())

    expect(result.options.temperature).toBe(0.5)
    expect(result.degrade).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'top_p' }),
      expect.objectContaining({ field: 'stop_sequences' }),
    ]))
  })

  it('maps enabled thinking to reasoning effort and notes budget loss', () => {
    const result = toPiRequest({
      model: 'm', messages: [], thinking: { type: 'enabled', budget_tokens: 10000 },
    }, testModel())

    expect(result.options.reasoning).toBe('high')
    expect(result.degrade).toEqual([expect.objectContaining({ field: 'thinking.budget_tokens' })])
  })

  it('falls back to a supported effort when thinkingLevelMap vetoes high', () => {
    const result = toPiRequest(
      { model: 'm', messages: [], thinking: { type: 'enabled' } },
      testModel({ thinkingLevelMap: { high: null, medium: 'medium' } }),
    )

    expect(result.options.reasoning).toBe('medium')
  })

  it('degrades thinking when the route supports no effort level', () => {
    const result = toPiRequest(
      { model: 'm', messages: [], thinking: { type: 'enabled' } },
      testModel({ thinkingLevelMap: { high: null, medium: null, low: null } }),
    )

    expect(result.options.reasoning).toBeUndefined()
    expect(result.degrade).toEqual([expect.objectContaining({ field: 'thinking' })])
  })

  it('maps tool_choice only on openai-completions routes', () => {
    const forced = toPiRequest({
      model: 'm', messages: [], tool_choice: { type: 'tool', name: 'Bash' },
    }, testModel())
    expect((forced.options as Record<string, unknown>).toolChoice).toEqual({
      type: 'function', function: { name: 'Bash' },
    })

    const any = toPiRequest({ model: 'm', messages: [], tool_choice: { type: 'any' } }, testModel())
    expect((any.options as Record<string, unknown>).toolChoice).toBe('required')

    const other = toPiRequest(
      { model: 'm', messages: [], tool_choice: { type: 'auto' } },
      testModel({ api: 'openai-responses' as Api }),
    )
    expect((other.options as Record<string, unknown>).toolChoice).toBeUndefined()
    expect(other.degrade).toEqual([expect.objectContaining({ field: 'tool_choice' })])
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run tests/convert-request.spec.ts`
Expected: 新 describe 的 6 个用例 FAIL（桩只给了 `maxTokens: 4096`）。

- [ ] **Step 3: 替换桩为完整实现**

在 `src/host/convert/request.ts` 顶部把 `ThinkingLevel`/`ThinkingLevelMap` 加回 pi-ai 的 import type 列表，然后删掉桩函数，替换为：

```ts
/** thinking 启用时的 effort 选档：优先 high，map 标记不支持（null）则顺次退档。 */
function pickReasoning(map: ThinkingLevelMap | undefined): ThinkingLevel | undefined {
  if (map === undefined) return 'high'
  for (const level of ['high', 'medium', 'low'] as const) {
    if (map[level] !== null) return level
  }
  return undefined
}

/** Anthropic tool_choice → OpenAI toolChoice（仅 openai-completions 路由调用）。 */
function toToolChoice(choice: NonNullable<AnthropicMessagesRequest['tool_choice']>): unknown {
  switch (choice.type) {
    case 'auto': return 'auto'
    case 'none': return 'none'
    case 'any': return 'required'
    case 'tool': return { type: 'function', function: { name: choice.name ?? '' } }
  }
}

/**
 * 组装 pi SimpleStreamOptions。top_p/stop_sequences 是 pi-ai 不透传的字段，
 * 记降级丢弃；thinking 按 thinkingLevelMap 折算为 effort 档位；tool_choice
 * 仅 openai-completions 路由映射（pi 的 responses 系同样读 toolChoice，留作后续）。
 */
function toOptions(body: AnthropicMessagesRequest, model: Model<Api>, degrade: Degradation[]): SimpleStreamOptions {
  const options: SimpleStreamOptions = {
    maxTokens: body.max_tokens ?? 4096,
    cacheRetention: 'short',
  }
  if (body.temperature !== undefined) options.temperature = body.temperature
  if (body.top_p !== undefined) {
    degrade.push({ field: 'top_p', reason: 'pi-ai 不透传 top_p，已丢弃' })
  }
  if (body.stop_sequences !== undefined) {
    degrade.push({ field: 'stop_sequences', reason: 'pi-ai 不透传 stop_sequences，已丢弃' })
  }
  if (body.thinking?.type === 'enabled') {
    const reasoning = pickReasoning(model.thinkingLevelMap)
    if (reasoning === undefined) {
      degrade.push({ field: 'thinking', reason: '该路由不支持 thinking，已丢弃' })
    } else {
      options.reasoning = reasoning
      if (body.thinking.budget_tokens !== undefined) {
        degrade.push({ field: 'thinking.budget_tokens', reason: '映射为 effort 档位，预算粒度丢失' })
      }
    }
  }
  if (body.tool_choice !== undefined) {
    if (model.api === 'openai-completions') {
      ;(options as Record<string, unknown>).toolChoice = toToolChoice(body.tool_choice)
    } else {
      degrade.push({ field: 'tool_choice', reason: `仅 openai-completions 路由支持映射，${model.api} 已丢弃` })
    }
  }
  return options
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run tests/convert-request.spec.ts && pnpm run typecheck`
Expected: 14 个用例全 PASS，typecheck 无错误。

- [ ] **Step 5: Commit**

```bash
git add src/host/convert/request.ts tests/convert-request.spec.ts
git commit -m "feat: request converter stream options and degradation list"
```

---

### Task 3: respond.ts — pi 事件流 → Anthropic SSE 序列化器

**Files:**
- Create: `src/host/convert/respond.ts`
- Test: `tests/convert-respond.spec.ts`

**Interfaces:**
- Consumes: pi 的 `AssistantMessageEvent`（闭联合集：`start/text_*/thinking_*/toolcall_*/done/error`，各带 `contentIndex`；`done` 带 `message`，`error` 带 `error`）、`Usage`、`AssistantMessage`。
- Produces（Task 4/6 依赖）:
  - `mapStopReason(reason: StopReason): 'end_turn' | 'max_tokens' | 'tool_use'`（`error`/`aborted` 归一到 `'end_turn'`，实际不可达）
  - `mapUsage(usage: Usage): Record<string, number>`（`input_tokens`/`output_tokens`，非零时附 `cache_read_input_tokens`/`cache_creation_input_tokens`）
  - `toAnthropicSseFrames(events: AsyncIterable<AssistantMessageEvent>, model: string): AsyncGenerator<string>`——产出 `event: ...\ndata: ...\n\n` 帧串
  - `toAnthropicSse(events, model): ReadableStream<Uint8Array>`——帧生成器的字节流包装

- [ ] **Step 1: 写失败测试**

创建 `tests/convert-respond.spec.ts`：

```ts
/**
 * pi-ai 统一事件流 → Anthropic SSE 序列化：帧形状逐字节断言、
 * stop_reason/usage 映射、流中错误与无主收尾。
 */

import { describe, expect, it } from 'vitest'
import type { AssistantMessage, AssistantMessageEvent, Usage } from '@earendil-works/pi-ai'
import { mapStopReason, mapUsage, toAnthropicSseFrames } from '../src/host/convert/respond'

function zeroUsage(init?: Partial<Usage>): Usage {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...init,
  }
}

/** 构造测试用 AssistantMessage 骨架。 */
function piMessage(init?: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: 'assistant', content: [], api: 'openai-completions', provider: 'deepseek',
    model: 'deepseek-chat', usage: zeroUsage(), stopReason: 'stop', timestamp: 0, ...init,
  }
}

async function* eventsOf(...events: AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  yield* events
}

/** 收集帧串并把随机 message id 归一化为 msg_test，便于逐字节断言。 */
async function collect(events: AsyncIterable<AssistantMessageEvent>): Promise<string> {
  let out = ''
  for await (const frame of toAnthropicSseFrames(events, 'deepseek-chat')) out += frame
  return out.replace(/msg_[0-9a-f]{32}/g, 'msg_test')
}

describe('toAnthropicSseFrames', () => {
  it('serializes a text turn byte-exactly', async () => {
    const out = await collect(eventsOf(
      { type: 'start', partial: piMessage() },
      { type: 'text_start', contentIndex: 0, partial: piMessage() },
      { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: piMessage() },
      { type: 'text_end', contentIndex: 0, content: 'hi', partial: piMessage() },
      { type: 'done', reason: 'stop', message: piMessage({ usage: zeroUsage({ input: 12, output: 3 }) }) },
    ))

    expect(out).toBe([
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","model":"deepseek-chat","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":12,"output_tokens":3}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n'))
  })

  it('serializes tool calls with input_json deltas', async () => {
    const partial = piMessage({ content: [{ type: 'toolCall', id: 'call_1', name: 'Bash', arguments: {} }] })
    const out = await collect(eventsOf(
      { type: 'start', partial },
      { type: 'toolcall_start', contentIndex: 0, partial },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{"cmd"', partial },
      { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'call_1', name: 'Bash', arguments: { cmd: 'ls' } }, partial },
      { type: 'done', reason: 'toolUse', message: piMessage() },
    ))

    expect(out).toContain('"content_block":{"type":"tool_use","id":"call_1","name":"Bash","input":{}}')
    expect(out).toContain('"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\""}')
    expect(out).toContain('"stop_reason":"tool_use"')
  })

  it('serializes thinking blocks without signature deltas', async () => {
    const out = await collect(eventsOf(
      { type: 'start', partial: piMessage() },
      { type: 'thinking_start', contentIndex: 0, partial: piMessage() },
      { type: 'thinking_delta', contentIndex: 0, delta: 'hmm', partial: piMessage() },
      { type: 'thinking_end', contentIndex: 0, content: 'hmm', partial: piMessage() },
      { type: 'done', reason: 'stop', message: piMessage() },
    ))

    expect(out).toContain('"content_block":{"type":"thinking","thinking":""}')
    expect(out).toContain('"delta":{"type":"thinking_delta","thinking":"hmm"}')
    expect(out).not.toContain('signature_delta')
  })

  it('maps mid-stream errors to an anthropic error frame and closes', async () => {
    const out = await collect(eventsOf(
      { type: 'start', partial: piMessage() },
      { type: 'error', reason: 'error', error: piMessage({ stopReason: 'error', errorMessage: 'boom' }) },
    ))

    expect(out).toContain('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"boom"}}')
    expect(out).not.toContain('message_stop')
  })

  it('closes with an error frame when the stream ends without a terminal event', async () => {
    const out = await collect(eventsOf(
      { type: 'start', partial: piMessage() },
      { type: 'text_delta', contentIndex: 0, delta: 'x', partial: piMessage() },
    ))

    expect(out).toContain('"message":"upstream stream ended without a terminal event"')
  })
})

describe('mapStopReason / mapUsage', () => {
  it('maps pi stop reasons to anthropic stop reasons', () => {
    expect(mapStopReason('stop')).toBe('end_turn')
    expect(mapStopReason('length')).toBe('max_tokens')
    expect(mapStopReason('toolUse')).toBe('tool_use')
  })

  it('includes cache token counts only when non-zero', () => {
    expect(mapUsage(zeroUsage({ input: 5, output: 2 }))).toEqual({ input_tokens: 5, output_tokens: 2 })
    expect(mapUsage(zeroUsage({ input: 5, output: 2, cacheRead: 3, cacheWrite: 4 }))).toEqual({
      input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4,
    })
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run tests/convert-respond.spec.ts`
Expected: FAIL（`Cannot find module '../src/host/convert/respond'`）

- [ ] **Step 3: 写实现**

创建 `src/host/convert/respond.ts`：

```ts
/**
 * pi-ai 统一事件流 → Anthropic SSE 序列化。
 *
 * 网关适配分支的响应侧：pi 的 contentIndex 与 Anthropic 块索引 1:1
 * （同 dsh-llm-pi-ai toStreamChunks 的模式）。toolcall 的 id/name 在
 * toolcall_start 时从 partial 的内容块取出；pi 的 toolcall_delta 本来就是
 * raw JSON 串，直接映射为 input_json_delta。thinking 块不发 signature_delta
 * （非 anthropic 上游给不出签名，请求侧已记降级）。流中错误与无主收尾都
 * 收敛为 Anthropic error 帧，保证 SDK 看到的总是合法流。
 *
 * @module dsh-claude-code-agent/convert/respond
 */

import type { AssistantMessage, AssistantMessageEvent, StopReason, Usage } from '@earendil-works/pi-ai'

/** pi stopReason → Anthropic stop_reason；error/aborted 归一到 end_turn（实际不可达）。 */
export function mapStopReason(reason: StopReason): 'end_turn' | 'max_tokens' | 'tool_use' {
  switch (reason) {
    case 'stop': return 'end_turn'
    case 'length': return 'max_tokens'
    case 'toolUse': return 'tool_use'
    default: return 'end_turn'
  }
}

/** pi usage → Anthropic usage；cache 字段仅在非零时出现（pi 报 0 而非缺省）。 */
export function mapUsage(usage: Usage): Record<string, number> {
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    ...usage.cacheRead > 0 ? { cache_read_input_tokens: usage.cacheRead } : {},
    ...usage.cacheWrite > 0 ? { cache_creation_input_tokens: usage.cacheWrite } : {},
  }
}

/** 一条 SSE 帧。 */
function frame(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * 把 pi 事件流翻译成 Anthropic SSE 帧串。首个事件前补 message_start；
 * done 收尾为 message_delta + message_stop；error 与无主收尾收敛为 error 帧。
 * @param events - 一个 assistant 回合的 pi 事件流。
 * @param model - 回显给 SDK 的模型名（Anthropic 请求体里的原样 model）。
 * @returns SSE 帧串的异步生成器。
 */
export async function* toAnthropicSseFrames(
  events: AsyncIterable<AssistantMessageEvent>,
  model: string,
): AsyncGenerator<string> {
  const messageId = `msg_${crypto.randomUUID().replaceAll('-', '')}`
  let started = false
  const ensureStart = function* (): Generator<string> {
    if (started) return
    started = true
    yield frame('message_start', {
      type: 'message_start',
      message: {
        id: messageId, type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
  }

  for await (const event of events) {
    yield* ensureStart()
    switch (event.type) {
      case 'start':
        break
      case 'text_start':
        yield frame('content_block_start', { type: 'content_block_start', index: event.contentIndex, content_block: { type: 'text', text: '' } })
        break
      case 'text_delta':
        yield frame('content_block_delta', { type: 'content_block_delta', index: event.contentIndex, delta: { type: 'text_delta', text: event.delta } })
        break
      case 'text_end':
        yield frame('content_block_stop', { type: 'content_block_stop', index: event.contentIndex })
        break
      case 'thinking_start':
        yield frame('content_block_start', { type: 'content_block_start', index: event.contentIndex, content_block: { type: 'thinking', thinking: '' } })
        break
      case 'thinking_delta':
        yield frame('content_block_delta', { type: 'content_block_delta', index: event.contentIndex, delta: { type: 'thinking_delta', thinking: event.delta } })
        break
      case 'thinking_end':
        yield frame('content_block_stop', { type: 'content_block_stop', index: event.contentIndex })
        break
      case 'toolcall_start': {
        const block = event.partial.content[event.contentIndex]
        const toolCall = block?.type === 'toolCall' ? block : undefined
        yield frame('content_block_start', {
          type: 'content_block_start', index: event.contentIndex,
          content_block: { type: 'tool_use', id: toolCall?.id ?? '', name: toolCall?.name ?? '', input: {} },
        })
        break
      }
      case 'toolcall_delta':
        yield frame('content_block_delta', { type: 'content_block_delta', index: event.contentIndex, delta: { type: 'input_json_delta', partial_json: event.delta } })
        break
      case 'toolcall_end':
        yield frame('content_block_stop', { type: 'content_block_stop', index: event.contentIndex })
        break
      case 'done':
        yield frame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: mapStopReason(event.reason), stop_sequence: null },
          usage: mapUsage(event.message.usage),
        })
        yield frame('message_stop', { type: 'message_stop' })
        return
      case 'error':
        yield frame('error', { type: 'error', error: { type: 'api_error', message: event.error.errorMessage ?? `upstream stream ${event.reason}` } })
        return
    }
  }
  yield frame('error', { type: 'error', error: { type: 'api_error', message: 'upstream stream ended without a terminal event' } })
}

/**
 * 帧生成器的字节流包装：迭代异常（如流被切断）也收敛为 error 帧后关闭。
 * @param events - 一个 assistant 回合的 pi 事件流。
 * @param model - 回显给 SDK 的模型名。
 * @returns 可直接作为 WHATWG Response body 的 SSE 字节流。
 */
export function toAnthropicSse(events: AsyncIterable<AssistantMessageEvent>, model: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const frames = toAnthropicSseFrames(events, model)
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const item of frames) controller.enqueue(encoder.encode(item))
      } catch (error) {
        controller.enqueue(encoder.encode(frame('error', {
          type: 'error',
          error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) },
        })))
      } finally {
        controller.close()
      }
    },
    async cancel() {
      await frames.return(undefined)
    },
  })
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run tests/convert-respond.spec.ts && pnpm run typecheck`
Expected: 7 个用例全 PASS，typecheck 无错误。

- [ ] **Step 5: Commit**

```bash
git add src/host/convert/respond.ts tests/convert-respond.spec.ts
git commit -m "feat: pi event stream to anthropic SSE serializer"
```

---

### Task 4: respond.ts — 非流式组装（collectMessage / toAnthropicMessage）

**Files:**
- Modify: `src/host/convert/respond.ts`（追加）
- Test: `tests/convert-respond.spec.ts`（追加 describe 块）

**Interfaces:**
- Consumes: Task 3 的 `mapStopReason`/`mapUsage`、pi `AssistantMessage`/`AssistantMessageEvent`。
- Produces（Task 6 依赖）:
  - `class UpstreamError extends Error`
  - `collectMessage(events: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessage>`——迭代到 `done` 返回 message；`error`/无主收尾抛 UpstreamError
  - `toAnthropicMessage(message: AssistantMessage, model: string): Record<string, unknown>`——单个 Anthropic Message JSON

- [ ] **Step 1: 写失败测试**

在 `tests/convert-respond.spec.ts` 末尾追加（同文件顶部的 `piMessage`/`eventsOf`/`zeroUsage` 直接复用）：

```ts
describe('non-streaming assembly', () => {
  it('collects the done message and converts it to an anthropic message', async () => {
    const done = piMessage({
      content: [
        { type: 'text', text: 'hi' },
        { type: 'toolCall', id: 'call_1', name: 'Bash', arguments: { cmd: 'ls' } },
      ],
      usage: zeroUsage({ input: 10, output: 4 }),
      stopReason: 'toolUse',
    })
    const message = await collectMessage(eventsOf(
      { type: 'start', partial: piMessage() },
      { type: 'done', reason: 'toolUse', message: done },
    ))

    const out = toAnthropicMessage(message, 'deepseek-chat') as Record<string, unknown>
    expect(out).toMatchObject({
      type: 'message', role: 'assistant', model: 'deepseek-chat',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'tool_use', id: 'call_1', name: 'Bash', input: { cmd: 'ls' } },
      ],
      stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 4 },
    })
    expect(String(out.id)).toMatch(/^msg_[0-9a-f]{32}$/)
  })

  it('throws UpstreamError on error events and on terminal-less streams', async () => {
    await expect(collectMessage(eventsOf(
      { type: 'error', reason: 'error', error: piMessage({ stopReason: 'error', errorMessage: 'boom' }) },
    ))).rejects.toThrow(UpstreamError)

    await expect(collectMessage(eventsOf(
      { type: 'start', partial: piMessage() },
    ))).rejects.toThrow(UpstreamError)
  })
})
```

并把文件顶部的 import 行改为：

```ts
import { UpstreamError, collectMessage, mapStopReason, mapUsage, toAnthropicMessage, toAnthropicSseFrames } from '../src/host/convert/respond'
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run tests/convert-respond.spec.ts`
Expected: FAIL（`UpstreamError`/`collectMessage`/`toAnthropicMessage` 未导出）。

- [ ] **Step 3: 写实现**

在 `src/host/convert/respond.ts` 末尾追加：

```ts
/** 非流式路径的上游失败：error 事件或流在无终态时结束。 */
export class UpstreamError extends Error {}

/**
 * 迭代 pi 事件流到终态，返回完整的 AssistantMessage（非流式请求用）。
 * @param events - 一个 assistant 回合的 pi 事件流。
 * @returns done 事件携带的完整消息。
 * @throws UpstreamError 收到 error 事件，或流在没有终态事件时结束。
 */
export async function collectMessage(events: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessage> {
  for await (const event of events) {
    if (event.type === 'done') return event.message
    if (event.type === 'error') throw new UpstreamError(event.error.errorMessage ?? `upstream stream ${event.reason}`)
  }
  throw new UpstreamError('upstream stream ended without a terminal event')
}

/**
 * 完整 AssistantMessage → 单个 Anthropic Message JSON（stream:false 的响应）。
 * thinking 块不带 signature（与流式一致的降级）；toolCall 的 parsed arguments
 * 直接作为 tool_use 的 input。
 * @param message - collectMessage 收齐的完整消息。
 * @param model - 回显给 SDK 的模型名。
 * @returns Anthropic Messages API 的响应 JSON 对象。
 */
export function toAnthropicMessage(message: AssistantMessage, model: string): Record<string, unknown> {
  return {
    id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
    type: 'message',
    role: 'assistant',
    model,
    content: message.content.map(block => {
      switch (block.type) {
        case 'text': return { type: 'text', text: block.text }
        case 'thinking': return { type: 'thinking', thinking: block.thinking }
        case 'toolCall': return { type: 'tool_use', id: block.id, name: block.name, input: block.arguments }
      }
    }),
    stop_reason: mapStopReason(message.stopReason),
    stop_sequence: null,
    usage: mapUsage(message.usage),
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run tests/convert-respond.spec.ts && pnpm run typecheck`
Expected: 9 个用例全 PASS，typecheck 无错误。

- [ ] **Step 5: Commit**

```bash
git add src/host/convert/respond.ts tests/convert-respond.spec.ts
git commit -m "feat: non-streaming anthropic message assembly"
```

---

### Task 5: bridge.ts — 客户端断开经 AbortController 传到 handler

**Files:**
- Modify: `src/host/bridge.ts`
- Test: `tests/bridge.spec.ts`（追加用例；沿用该文件已有的 fake req/res 写法）

**Interfaces:**
- Consumes: 无（独立改动）。
- Produces（Task 6 依赖）：网关 handler 收到的 WHATWG `Request.signal` 会在底层 socket 关闭时 abort；无论是透传分支还是适配分支都可以直接挂用。

- [ ] **Step 1: 读现有测试，写失败测试**

先读 `tests/bridge.spec.ts`，沿用其中的 req/res 伪造方式，在文件末尾追加一个用例（如果现有 fake `res` 不是 EventEmitter，按下面写法换一个最小的）：

```ts
it('aborts the request signal when the client socket closes mid-response', async () => {
  const req = Readable.from(['{}']) as IncomingMessage
  req.url = '/api/v1/messages'
  req.method = 'POST'
  req.headers = { 'content-type': 'application/json' }
  const res = Object.assign(new EventEmitter(), {
    writeHead: () => res,
    write: () => true,
    end: () => undefined,
  }) as unknown as ServerResponse

  let signal: AbortSignal | undefined
  const done = bridge(req, res, (request) => {
    signal = request.signal
    // 永不结束的响应体：模拟流式响应中途客户端断开。
    return Promise.resolve(new Response(new ReadableStream({ start: () => undefined })))
  }, 1024)
  await new Promise(resolve => setImmediate(resolve))

  res.emit('close')
  expect(signal?.aborted).toBe(true)
  await done
})
```

> 若 `tests/bridge.spec.ts` 已有等价的 fake res（EventEmitter 化），直接复用它的构造器，只保留断言部分。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run tests/bridge.spec.ts`
Expected: 新用例 FAIL（`signal.aborted` 为 false / signal 永不动）。

- [ ] **Step 3: 写实现**

在 `src/host/bridge.ts` 构造 WHATWG Request 的位置（现第 43–47 行）改为：

```ts
  const body = Buffer.concat(chunks)
  const method = req.method ?? 'GET'
  const canHaveBody = method !== 'GET' && method !== 'HEAD'
  // 客户端 socket 关闭（含正常完成后的收尾）即 abort；已完成的流对此免疫，
  // 中途断开的流由此把取消传到上游 fetch / pi-ai。
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  const request = new Request(url, {
    method,
    headers,
    signal: abort.signal,
    ...(canHaveBody && body.length > 0 ? { body: body as BodyInit } : {}),
  })
```

同时更新模块顶部 JSDoc 加一句：`客户端断开经 AbortController 反映到 Request.signal。`

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run tests/bridge.spec.ts && pnpm run typecheck`
Expected: 全部 PASS（含既有用例），typecheck 无错误。

- [ ] **Step 5: Commit**

```bash
git add src/host/bridge.ts tests/bridge.spec.ts
git commit -m "feat: propagate client disconnect to gateway request signal"
```

---

### Task 6: gateway.ts — 适配分支接线

**Files:**
- Modify: `src/host/gateway.ts`
- Test: `tests/gateway.spec.ts`（追加 describe 块；现有 12 个用例必须原样通过）

**Interfaces:**
- Consumes:
  - Task 1/2：`toPiRequest(body, model)`、`ConversionError`、`PiRequest`（`src/host/convert/request.ts`）
  - Task 3/4：`toAnthropicSse(events, model)`、`collectMessage(events)`、`toAnthropicMessage(message, model)`、`UpstreamError`（`src/host/convert/respond.ts`）
  - Task 5：`request.signal`（客户端断开时 abort）
  - 现有：`resolveApiKey(ctx, apiKeyEnv)`、`resolveProfiles(raw.providers)` 返回的 `ResolvedPiAiProviderProfile`（`piProvider: Provider`，其 `streamSimple(model, context, options)` 来自 pi 的 `Provider` 接口；`getModels()` 条目即 pi `Model`）
- Produces:
  - `createMessagesGateway(ctx, deps?)`——新增可选第二参 `deps: { stream?: GatewayStream; warn?: (message: string) => void }`：
    ```ts
    /** 网关可调用的 pi 流式面；生产默认走 profile.piProvider.streamSimple。 */
    export type GatewayStream = (
      profile: ResolvedPiAiProviderProfile,
      model: Model<Api>,
      context: PiContext,
      options: SimpleStreamOptions,
    ) => AsyncIterable<AssistantMessageEvent>
    ```
    `deps.warn` 缺省回退到 `ctx.logger('gateway').warn`（cordis 裸 Context 自带 logger 服务，已验证）。deps 仅测试注入用。

- [ ] **Step 1: 写失败测试**

在 `tests/gateway.spec.ts` 末尾追加（文件顶部的 `harness`/`gatewayRequest`/`credentials` 助手直接复用；注意 `harness` 现在接受 api 为 `openai-completions` 的连接，原有「404 非 anthropic」用例由本任务的改动改写——见 Step 3 说明）：

```ts
describe('protocol conversion branch', () => {
  const openaiConnection = { baseURL: 'https://api.deepseek.com', api: 'openai-completions' }

  function piEventMessage(init?: Record<string, unknown>) {
    return {
      role: 'assistant', content: [], api: 'openai-completions', provider: 'deepseek',
      model: 'claude-sonnet-4-5',
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: 0, ...init,
    }
  }

  it('converts non-anthropic routes through the injected stream instead of forwarding', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'start', partial: piEventMessage() }
      yield { type: 'text_start', contentIndex: 0, partial: piEventMessage() }
      yield { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: piEventMessage() }
      yield { type: 'text_end', contentIndex: 0, content: 'hi', partial: piEventMessage() }
      yield { type: 'done', reason: 'stop', message: piEventMessage() }
    })
    const gateway = harness(openaiConnection, undefined, { stream: stream as never })

    const response = await gateway(gatewayRequest({ provider: 'anthropic' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(stream).toHaveBeenCalledTimes(1)
    const body = await response.text()
    expect(body).toContain('event: message_start')
    expect(body).toContain('"model":"claude-sonnet-4-5"')
    expect(body).toContain('"type":"text_delta","text":"hi"')
    expect(body).toContain('event: message_stop')
  })

  it('passes resolved credentials and the request signal into stream options', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'done', reason: 'stop', message: piEventMessage() }
    })
    const gateway = harness(
      { ...openaiConnection, apiKeyEnv: 'DSH_DS_API_KEY' },
      { DSH_DS_API_KEY: { value: 'real-key', source: 'memory' } },
      { stream: stream as never },
    )

    await gateway(gatewayRequest({ provider: 'anthropic' }))

    const [, , , options] = stream.mock.calls[0] as unknown as [unknown, unknown, unknown, { apiKey?: string; signal?: AbortSignal }]
    expect(options.apiKey).toBe('real-key')
    expect(options.signal).toBeInstanceOf(AbortSignal)
  })

  it('answers 400 when the body cannot be converted', async () => {
    const stream = vi.fn()
    const gateway = harness(openaiConnection, undefined, { stream: stream as never })

    const response = await gateway(gatewayRequest({
      provider: 'anthropic',
      body: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: [{ type: 'server_tool_use' }] }] },
    }))

    expect(response.status).toBe(400)
    expect(stream).not.toHaveBeenCalled()
  })

  it('answers 502 when the stream setup throws', async () => {
    const stream = vi.fn(() => { throw new Error('no api implementation') })
    const gateway = harness(openaiConnection, undefined, { stream: stream as never })

    const response = await gateway(gatewayRequest({ provider: 'anthropic' }))

    expect(response.status).toBe(502)
  })

  it('assembles a single anthropic message for stream:false bodies', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'done', reason: 'stop', message: piEventMessage({ content: [{ type: 'text', text: 'hi' }] }) }
    })
    const gateway = harness(openaiConnection, undefined, { stream: stream as never })

    const response = await gateway(gatewayRequest({
      provider: 'anthropic',
      body: { model: 'claude-sonnet-4-5', messages: [], stream: false },
    }))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json')
    const json = await response.json() as Record<string, unknown>
    expect(json).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] })
  })

  it('warns once per request with the degradation list', async () => {
    const warn = vi.fn()
    const stream = vi.fn(async function* () {
      yield { type: 'done', reason: 'stop', message: piEventMessage() }
    })
    const gateway = harness(openaiConnection, undefined, { stream: stream as never, warn })

    await gateway(gatewayRequest({
      provider: 'anthropic',
      body: {
        model: 'claude-sonnet-4-5', messages: [],
        system: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }],
        top_p: 0.9,
      },
    }))

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('system.cache_control')
    expect(warn.mock.calls[0]?.[0]).toContain('top_p')
  })
})
```

同时把 `harness` 助手改为透传第三参（deps）：

```ts
function harness(
  connection?: LlmPiAiConnection,
  creds?: Record<string, { value: string; source: string }>,
  deps?: { stream?: unknown; warn?: (message: string) => void },
) {
  const ctx = new Context()
  ctx.provide('settings', {
    get: () => connection === undefined ? undefined : ({
      providers: {
        anthropic: {
          api: connection.api,
          baseURL: connection.baseURL,
          ...(connection.apiKeyEnv === undefined ? {} : { apiKeyEnv: connection.apiKeyEnv }),
          models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet', contextWindow: 200000, maxTokens: 4096 }],
        },
      },
    }),
  } as never)
  if (creds !== undefined) ctx.provide('credentials', credentials(creds) as never)
  return createMessagesGateway(ctx, deps as never)
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run tests/gateway.spec.ts`
Expected: 新 describe 用例 FAIL（适配分支不存在，非 anthropic 仍 404）；同时旧的
`answers 404 when the route speaks a non-anthropic-messages protocol` 用例此时仍 PASS——
它在 Step 4 被移除。

- [ ] **Step 3: 写实现**

对 `src/host/gateway.ts` 做三处改动：

1. 顶部 import 追加：

```ts
import type { AssistantMessageEvent, Api, Context as PiContext, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { ConversionError, toPiRequest } from './convert/request'
import { UpstreamError, collectMessage, toAnthropicMessage, toAnthropicSse } from './convert/respond'
import type { PiAiProviderProfile, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
```

（原有的 `import type { PiAiProviderProfile, ResolvedPiAiProviderProfile } ...` 一行随之删除合并。）

2. `resolveConnection` 的返回里带出 `profile` 与 `model` 本体（适配分支要调 pi）：

```ts
function resolveConnection(
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>,
  provider: string,
  model: string,
): { baseURL: string; apiKeyEnv?: string; api: string; profile: ResolvedPiAiProviderProfile; model: Model<Api> } | undefined {
  const profile = profiles.get(provider)
  if (profile === undefined) return undefined
  const resolved = profile.piProvider.getModels().find(entry => entry.id === model)
  if (resolved === undefined) return undefined
  const baseURL = resolved.baseUrl
  if (!baseURL) return undefined
  return {
    baseURL,
    ...profile.apiKeyEnv === undefined ? {} : { apiKeyEnv: String(profile.apiKeyEnv) },
    api: resolved.api,
    profile,
    model: resolved,
  }
}
```

3. `createMessagesGateway` 换签名并加适配分支。完整替换现有函数：

```ts
/** 网关可调用的 pi 流式面；生产默认走 profile.piProvider.streamSimple，测试注入替身。 */
export type GatewayStream = (
  profile: ResolvedPiAiProviderProfile,
  model: Model<Api>,
  context: PiContext,
  options: SimpleStreamOptions,
) => AsyncIterable<AssistantMessageEvent>

/** 网关的可注入依赖：仅测试使用；缺省全部走生产路径。 */
export interface GatewayDeps {
  stream?: GatewayStream
  warn?: (message: string) => void
}

/**
 * 构建处理 `POST /api/v1/messages` 的 fetch 处理器：解析路由、替换真实
 * 凭据。anthropic-messages 路由以流式请求体与流式响应透传；其余协议经
 * pi-ai 运行时做请求/响应双向转换（见 convert/request、convert/respond）。
 * @param ctx - 携带 `settings` 与可选 `credentials` 的宿主上下文。
 * @param deps - 测试注入面；缺省走 piProvider.streamSimple 与 ctx.logger。
 * @returns 绑定到该上下文的 WHATWG fetch 处理器。
 */
export function createMessagesGateway(ctx: Context, deps?: GatewayDeps): (request: Request) => Promise<Response> {
  const stream: GatewayStream = deps?.stream ?? ((profile, model, context, options) => profile.piProvider.streamSimple(model, context, options))
  const warn = deps?.warn ?? ((message: string) => { ctx.logger('gateway').warn(message) })
  return async (request) => {
    if (request.method !== 'POST') {
      return new Response('method not allowed', { status: 405 })
    }
    const provider = request.headers.get(PROVIDER_HEADER)
    if (provider === null || provider.length === 0) {
      return new Response(`missing ${PROVIDER_HEADER} header`, { status: 400 })
    }
    // （settings 读取与 resolveProfiles 段保持现有实现，逐字不变）
    const settings = ctx.get('settings')
    const raw = settings?.get(settingsNamespace('llm-pi-ai')) as
      { providers?: Record<string, PiAiProviderProfile> } | undefined
    const profiles = raw === undefined ? undefined : resolveProfiles(raw.providers)
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return new Response('invalid JSON body', { status: 400 })
    }
    const model = (body as { model?: unknown } | null)?.model
    if (typeof model !== 'string' || model.length === 0) {
      return new Response('missing model in request body', { status: 400 })
    }
    const connection = profiles === undefined ? undefined : resolveConnection(profiles, provider, model)
    if (connection === undefined) {
      return new Response(
        `no connection facts for provider "${provider}" model "${model}"; the claude-code kernel needs an anthropic-messages route`,
        { status: 404 },
      )
    }
    const apiKey = await resolveApiKey(ctx, connection.apiKeyEnv)
    if (connection.apiKeyEnv !== undefined && apiKey === undefined) {
      return new Response(
        `no API key for provider "${provider}"; store ${connection.apiKeyEnv} through the credentials service or export it in the launching environment`,
        { status: 401 },
      )
    }
    if (connection.api !== ANTHROPIC_MESSAGES_API) {
      return convertUpstream(request, body, connection, apiKey, model, stream, warn)
    }
    // 为上游 provider 重建请求：保留调用方的头（Anthropic 请求元数据、
    // betas），丢弃 harness 路由头，并替换凭据使真实密钥不进入 SDK 子进程。
    // 未命名凭据引用的路由保留调用方自身的 auth 头。
    const headers = new Headers(request.headers)
    headers.delete(PROVIDER_HEADER)
    if (apiKey !== undefined) {
      headers.set('authorization', `Bearer ${apiKey}`)
    }
    headers.set('user-agent', attributionHeaders()['user-agent'] ?? 'deepseek-harness')
    const upstream = new Request(upstreamMessagesUrl(connection.baseURL), {
      method: request.method,
      headers,
      body: JSON.stringify(body),
    })
    // 响应体是 ReadableStream；webserver bridge 逐块流回，SSE 因此原样透传。
    // request.signal 在客户端断开时 abort（bridge 接线），顺带取消上游 fetch。
    return fetch(upstream, { signal: request.signal })
  }
}

/** 网关适配分支共享的连接事实。 */
type ConvertConnection = NonNullable<ReturnType<typeof resolveConnection>>

/**
 * 非 anthropic-messages 路由的协议适配：请求体经 convert/request 转 pi 输入，
 * 事件流经 convert/respond 转 Anthropic SSE；stream:false 时缓冲组装成单个
 * Message JSON。转换失败 400，流式 setup 失败 502，流中失败收敛为 SSE error 帧。
 */
async function convertUpstream(
  request: Request,
  body: unknown,
  connection: ConvertConnection,
  apiKey: string | undefined,
  model: string,
  stream: GatewayStream,
  warn: (message: string) => void,
): Promise<Response> {
  let piRequest
  try {
    piRequest = toPiRequest(body as Parameters<typeof toPiRequest>[0], connection.model)
  } catch (error) {
    if (error instanceof ConversionError) {
      return new Response(`cannot convert request for ${connection.model.api}: ${error.message}`, { status: 400 })
    }
    throw error
  }
  if (piRequest.degrade.length > 0) {
    warn(`protocol conversion for ${connection.model.provider}/${model} degraded: ${piRequest.degrade.map(item => item.field).join(', ')}`)
  }
  const options: SimpleStreamOptions = {
    ...piRequest.options,
    ...apiKey === undefined ? {} : { apiKey },
    signal: request.signal,
  }
  let events: AsyncIterable<AssistantMessageEvent>
  try {
    events = stream(connection.profile, connection.model, piRequest.context, options)
  } catch (error) {
    return new Response(`upstream stream setup failed: ${error instanceof Error ? error.message : String(error)}`, { status: 502 })
  }
  if ((body as { stream?: boolean }).stream === false) {
    try {
      const message = await collectMessage(events)
      return Response.json(toAnthropicMessage(message, model))
    } catch (error) {
      if (error instanceof UpstreamError) {
        return new Response(`upstream failed: ${error.message}`, { status: 502 })
      }
      throw error
    }
  }
  return new Response(toAnthropicSse(events, model), {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}
```

模块顶部 JSDoc 的第 8–9 行「校验路由协议为 anthropic-messages，最后把请求转发」一段更新为：anthropic-messages 透传、其余协议经 pi-ai 适配的说明。

4. 删除 `tests/gateway.spec.ts` 里已失效的用例 `answers 404 when the route speaks a non-anthropic-messages protocol`（非 anthropic 现在走进适配，该行为由新 describe 覆盖）。

- [ ] **Step 4: 跑全部网关测试**

Run: `pnpm vitest run tests/gateway.spec.ts && pnpm run typecheck`
Expected: 旧用例（减去被删的 404 用例）+ 新 6 用例全 PASS，typecheck 无错误。

- [ ] **Step 5: 跑全仓门禁**

Run: `pnpm run test`
Expected: typecheck + 全部 spec PASS。

- [ ] **Step 6: Commit**

```bash
git add src/host/gateway.ts tests/gateway.spec.ts
git commit -m "feat: convert non-anthropic gateway routes through pi-ai"
```

---

### Task 7: 实测验证与文档

**Files:**
- Modify: `README.md`（追加「协议转换」小节）

**Interfaces:**
- Consumes: 前 6 个任务的全部产物。
- Produces: 无新代码接口。

- [ ] **Step 1: 全量门禁**

Run: `pnpm run test`
Expected: typecheck + 全部 spec PASS。

- [ ] **Step 2: 真实链路实测（人工/半自动）**

构建并注册插件后，在 DSH 里配置一条 deepseek（openai-completions）路由，新建 claude-code 内核会话发一条会触发工具调用的消息：

```bash
pnpm run build
pnpm run register
```

然后在 GUI（http://127.0.0.1:3088）：
1. settings 的 `llm-pi-ai` 段配置 `deepseek` provider（`apiKeyEnv` 指向凭据）；凭据经 credentials seam 存入。
2. 新会话选 claude-code 内核，模型选 deepseek 路由的模型。
3. 发「列出当前目录文件」一类必然触发 Bash 工具调用的消息。
Expected: 回复正常流式到达；工具调用回合完整（tool_use → tool_result → 后续文本）；日志里至多一条降级警告，且无转换错误。

若实测发现 SDK 对 SSE 时序有额外要求（如缺 `ping` 帧、usage 字段缺失报错），回到 Task 3 的序列化器修正并补字节级用例。

- [ ] **Step 3: README 小节**

在 `README.md` 的网关相关段落追加：

```markdown
### 协议转换

网关收到的始终是 Anthropic Messages 协议。路由的线协议为 `anthropic-messages` 时
请求原样透传；其余协议（`openai-completions`、`openai-responses` 等 pi-ai 支持的
全部协议）经 pi-ai 运行时自动双向转换：请求体转为 pi 统一上下文，上游事件流转回
Anthropic SSE。转换中的能力降级（cache_control 丢弃、thinking 无签名、tool_choice
仅 openai-completions 映射等）会在宿主日志中按请求聚合告警一次。
```

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: gateway protocol conversion section"
```

---

## Self-Review 记录

- **Spec 覆盖**：全部放行（Task 6 分支无白名单）、本插件归属（Task 1 依赖）、日志告警（Task 6 warn）、非流式（Task 4+6）、请求映射表（Task 1/2）、响应映射表（Task 3/4）、错误语义（Task 3/4/6）、abort 接线（Task 5+6）、测试策略四项（Task 1–6 单测 + Task 7 实测）、依赖变化（Task 1）、README（Task 7）。spec 的「演进方向（上游化）」是 non-goal，无任务，合理。
- **占位符扫描**：无 TBD/TODO；每个代码步骤含完整代码。Task 5 Step 1 允许复用现有 fake（含完整回退写法），不算占位符。
- **类型一致性**：`toPiRequest`/`PiRequest`/`Degradation`/`ConversionError`（Task 1/2 定义，Task 6 消费）；`toAnthropicSseFrames`/`toAnthropicSse`/`mapStopReason`/`mapUsage`（Task 3），`collectMessage`/`toAnthropicMessage`/`UpstreamError`（Task 4），`GatewayStream`/`GatewayDeps`（Task 6）——签名在各任务间逐字一致。pi 类型名以 0.82.1 的 `dist/types.d.ts` 核对过（`ToolCall.type === 'toolCall'`、`Usage.cost` 必填、`ThinkingLevelMap` 的 null 语义、`Provider.streamSimple` 签名）。
