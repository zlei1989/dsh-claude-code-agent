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
    expect(result.context.messages[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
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

    expect(result.context.messages).toHaveLength(0)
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

  it('records a degradation for cache_control on message content blocks', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: {} }] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'ok', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'next', cache_control: { type: 'ephemeral' } },
        ] },
        { role: 'assistant', content: [{ type: 'text', text: 'done', cache_control: { type: 'ephemeral' } }] },
      ],
    }, testModel())

    expect(result.degrade).toEqual([
      expect.objectContaining({ field: 'messages.cache_control' }),
      expect.objectContaining({ field: 'messages.cache_control' }),
      expect.objectContaining({ field: 'messages.cache_control' }),
    ])
  })

  it('records a degradation for top-level metadata', () => {
    const result = toPiRequest({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'hi' }],
      metadata: { user_id: 'u_1' },
    }, testModel())

    expect(result.degrade).toEqual([expect.objectContaining({ field: 'metadata' })])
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
