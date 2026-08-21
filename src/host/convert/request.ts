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
  metadata?: unknown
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
  // 顶层 metadata 仅 anthropic 上游可用，丢弃并记降级
  if (body.metadata !== undefined) {
    degrade.push({ field: 'metadata', reason: 'metadata 对非 anthropic 上游不可用，已丢弃' })
  }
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
        if (block.cache_control !== undefined) {
          degrade.push({ field: 'messages.cache_control', reason: '缓存断点对非 anthropic 上游不可用，已丢弃' })
        }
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
        if (block.cache_control !== undefined) {
          degrade.push({ field: 'messages.cache_control', reason: '缓存断点对非 anthropic 上游不可用，已丢弃' })
        }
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
