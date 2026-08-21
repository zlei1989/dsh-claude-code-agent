/**
 * pi-ai 统一事件流 → Anthropic SSE 序列化：帧形状逐字节断言、
 * stop_reason/usage 映射、流中错误与无主收尾。
 */

import { describe, expect, it } from 'vitest'
import type { AssistantMessage, AssistantMessageEvent, Usage } from '@earendil-works/pi-ai'
import { UpstreamError, collectMessage, mapStopReason, mapUsage, toAnthropicMessage, toAnthropicSseFrames } from '../src/host/convert/respond'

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
