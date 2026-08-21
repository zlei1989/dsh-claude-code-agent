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
