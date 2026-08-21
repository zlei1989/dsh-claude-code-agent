/**
 * Anthropic-messages 代理网关：经 llm-pi-ai settings 段的连接解析、
 * 凭据替换、协议校验、头剥离与 SSE 透传。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createMessagesGateway } from '../src/host/gateway'

/** 一条路由的连接事实（gateway 经 `resolveProfiles` 反查后返回的形态）。 */
interface LlmPiAiConnection {
  baseURL: string
  apiKeyEnv?: string
  api: string
}

/** 解析 DSH 侧凭据的 credentials 替身。 */
function credentials(byRef: Record<string, { value: string; source: string }> | undefined) {
  return {
    resolve: (ref: { valueOf: () => string }) => {
      const name = ref.valueOf()
      return Promise.resolve(byRef?.[name])
    },
  }
}

function upstreamResponse(init?: { status?: number; body?: BodyInit; headers?: Record<string, string> }): Response {
  return new Response(init?.body ?? 'upstream', {
    status: init?.status ?? 200,
    ...init?.headers === undefined ? {} : { headers: init.headers },
  })
}

let fetchMock: ReturnType<typeof vi.fn>

function harness(
  connection?: LlmPiAiConnection,
  creds?: Record<string, { value: string; source: string }>,
  deps?: { stream?: unknown; warn?: (message: string) => void },
) {
  const ctx = new Context()
  // gateway 内部经 `resolveProfiles` 从 settings 的 `llm-pi-ai` 段解析连接事实，
  // 因此替身 settings 服务返回一条 hand-declared anthropic-messages 路由。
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

function gatewayRequest(init?: {
  provider?: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
}): Request {
  return new Request('http://dsh.internal/api/v1/messages', {
    method: init?.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      ...init?.provider === undefined ? {} : { 'x-dsh-provider': init.provider },
      ...init?.headers,
    },
    ...init?.method === 'GET' ? {} : { body: JSON.stringify(init?.body ?? { model: 'claude-sonnet-4-5', messages: [] }) },
  })
}

/** 默认连接事实：anthropic-messages 协议。 */
function anthropicConnection(init?: Partial<LlmPiAiConnection>): LlmPiAiConnection {
  return { baseURL: 'https://example.test', api: 'anthropic-messages', ...init }
}

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('messages gateway', () => {
  it('forwards a POST to the route baseURL/v1/messages with the resolved credential', async () => {
    fetchMock.mockResolvedValue(upstreamResponse({ body: 'data: {"type":"ok"}\n\n' }))
    const gateway = harness(
      anthropicConnection({ baseURL: 'https://api.deepseek.com/anthropic', apiKeyEnv: 'DSH_DS_API_KEY' }),
      { DSH_DS_API_KEY: { value: 'real-key', source: 'memory' } },
    )

    const response = await gateway(gatewayRequest({ provider: 'anthropic' }))

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input] = fetchMock.mock.calls[0] as [Request]
    expect(input.url).toBe('https://api.deepseek.com/anthropic/v1/messages')
    expect(input.headers.get('authorization')).toBe('Bearer real-key')
    expect(input.headers.get('x-dsh-provider')).toBeNull()
  })

  it('does not double-append /v1 when the route baseURL already ends in /v1', async () => {
    fetchMock.mockResolvedValue(upstreamResponse())
    const gateway = harness(anthropicConnection({ baseURL: 'https://gateway.example/api/v1' }))

    await gateway(gatewayRequest({ provider: 'anthropic' }))

    const [input] = fetchMock.mock.calls[0] as [Request]
    expect(input.url).toBe('https://gateway.example/api/v1/messages')
  })

  it('falls back to the ambient environment when the credential seam is absent', async () => {
    const prior = process.env.DSH_CC_FALLBACK_KEY
    process.env.DSH_CC_FALLBACK_KEY = 'env-key'
    try {
      fetchMock.mockResolvedValue(upstreamResponse())
      const gateway = harness(anthropicConnection({ baseURL: 'https://example.test', apiKeyEnv: 'DSH_CC_FALLBACK_KEY' }))

      await gateway(gatewayRequest({ provider: 'anthropic' }))

      const [input] = fetchMock.mock.calls[0] as [Request]
      expect(input.headers.get('authorization')).toBe('Bearer env-key')
    } finally {
      if (prior === undefined) delete process.env.DSH_CC_FALLBACK_KEY
      else process.env.DSH_CC_FALLBACK_KEY = prior
    }
  })

  it('answers 400 when the request body has no model', async () => {
    const gateway = harness(anthropicConnection())

    const response = await gateway(gatewayRequest({ provider: 'anthropic', body: { messages: [] } }))

    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 400 when the provider header is missing', async () => {
    const gateway = harness(anthropicConnection({ apiKeyEnv: 'DSH_CC_TEST_KEY' }))

    const response = await gateway(gatewayRequest())

    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 404 when the route resolves no connection facts', async () => {
    const gateway = harness()

    const response = await gateway(gatewayRequest({ provider: 'anthropic' }))

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 404 when the model is not found in the provider profile', async () => {
    const gateway = harness(anthropicConnection())

    const response = await gateway(gatewayRequest({ provider: 'anthropic', body: { model: 'nonexistent-model', messages: [] } }))

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 404 when the provider is not in the resolved profiles', async () => {
    const gateway = harness(anthropicConnection())

    const response = await gateway(gatewayRequest({ provider: 'unknown-provider' }))

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 401 when a named credential reference cannot be resolved anywhere', async () => {
    delete process.env.DSH_CC_ABSENT_KEY
    const gateway = harness(anthropicConnection({ apiKeyEnv: 'DSH_CC_ABSENT_KEY' }))

    const response = await gateway(gatewayRequest({ provider: 'anthropic' }))

    expect(response.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 405 for a non-POST method', async () => {
    const gateway = harness(anthropicConnection())

    const response = await gateway(gatewayRequest({ provider: 'anthropic', method: 'GET' }))

    expect(response.status).toBe(405)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('streams an SSE response body through untouched', async () => {
    const frames = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n')
    fetchMock.mockResolvedValue(new Response(frames, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }))
    const gateway = harness(anthropicConnection({ baseURL: 'https://example.test/anthropic' }))

    const response = await gateway(gatewayRequest({ provider: 'anthropic' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const body = await response.text()
    expect(body).toBe(frames)
  })

  it('keeps the caller authorization when the route names no credential reference', async () => {
    fetchMock.mockResolvedValue(upstreamResponse())
    const gateway = harness(anthropicConnection({ baseURL: 'https://example.test/anthropic' }))

    await gateway(gatewayRequest({ provider: 'anthropic', headers: { authorization: 'Bearer caller-key' } }))

    const [input] = fetchMock.mock.calls[0] as [Request]
    expect(input.headers.get('authorization')).toBe('Bearer caller-key')
  })

  it('answers 400 for invalid JSON body', async () => {
    const gateway = harness(anthropicConnection())

    const response = await gateway(new Request('http://dsh.internal/api/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-provider': 'anthropic' },
      body: 'not-json',
    }))

    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 400 when the model is not a string', async () => {
    const gateway = harness(anthropicConnection())

    const response = await gateway(gatewayRequest({ provider: 'anthropic', body: { model: 123, messages: [] } }))

    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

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

  it('warns once including anthropic-beta when the betas header is present', async () => {
    const warn = vi.fn()
    const stream = vi.fn(async function* () {
      yield { type: 'done', reason: 'stop', message: piEventMessage() }
    })
    const gateway = harness(openaiConnection, undefined, { stream: stream as never, warn })

    await gateway(gatewayRequest({
      provider: 'anthropic',
      headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
    }))

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('anthropic-beta')
  })
})
