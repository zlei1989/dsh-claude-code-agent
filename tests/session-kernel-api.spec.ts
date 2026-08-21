import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyKernelApi, KERNEL_API_PREFIX } from '../src/host/kernel-api'
import { provideDefaultKernel } from '../src/host/default-kernel'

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
