/**
 * bridge.ts 直接单元测试：覆盖通过真实 HTTP 无法触发的内部路径。
 */

import { describe, expect, it, vi } from 'vitest'
import { bridge } from '../src/host/bridge'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import type { ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

/** 创建一个可手动推送数据的 mock IncomingMessage。 */
function createMockReq(overrides: {
  url?: string | null
  method?: string | null
  headers?: Record<string, string | string[] | undefined>
  body?: Buffer
}): IncomingMessage {
  const socket = new Socket()
  const req = new IncomingMessage(socket)
  req.url = overrides.url ?? '/test'
  req.method = overrides.method ?? 'GET'
  req.headers = overrides.headers as Record<string, string | string[] | undefined>
  if (overrides.body !== undefined && overrides.body.length > 0) {
    req.push(overrides.body)
  }
  req.push(null) // 结束流
  return req
}

/** 创建一个 mock ServerResponse。 */
function createMockRes(): ServerResponse {
  const res = {
    writeHead: vi.fn(),
    end: vi.fn(),
    write: vi.fn().mockReturnValue(true),
    once: vi.fn().mockReturnThis(),
    on: vi.fn().mockReturnThis(),
    off: vi.fn().mockReturnThis(),
    headersSent: false,
  }
  return res as unknown as ServerResponse
}

describe('bridge (direct unit tests)', () => {
  it('handles array-valued headers correctly', async () => {
    const req = createMockReq({
      method: 'GET',
      headers: {
        accept: 'text/html',
        'set-cookie': ['cookie1=val1', 'cookie2=val2'],
      },
    })
    const res = createMockRes()
    let capturedCookies: string | null = null
    await bridge(req, res, async (request) => {
      capturedCookies = request.headers.get('set-cookie')
      return new Response('ok', { status: 200 })
    }, 1024)
    // set-cookie header 以逗号分隔合并
    expect(capturedCookies).toContain('cookie1=val1')
    expect(capturedCookies).toContain('cookie2=val2')
  })

  it('skips undefined header values', async () => {
    const req = createMockReq({
      method: 'GET',
      headers: {
        accept: 'text/html',
        'x-undef': undefined,
      },
    })
    const res = createMockRes()
    let capturedUndef: string | null = 'PRESENT'
    await bridge(req, res, async (request) => {
      capturedUndef = request.headers.get('x-undef')
      return new Response('ok', { status: 200 })
    }, 1024)
    expect(capturedUndef).toBeNull()
  })

  it('waits for drain when res.write returns false', async () => {
    const req = createMockReq({ method: 'GET' })
    let drainCallback: (() => void) | undefined
    const mockResponse = {
      writeHead: vi.fn(),
      end: vi.fn(),
      write: vi.fn().mockReturnValue(false),
      once(event: string, cb: () => void) {
        if (event === 'drain') drainCallback = cb
        return this
      },
      on() { return this },
      off() { return this },
      headersSent: false,
    }

    // 创建一个返回流式响应的 handler
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data'))
        controller.close()
      },
    })
    const handler = async () => new Response(stream, { status: 200 })

    const bridgePromise = bridge(req, mockResponse as unknown as ServerResponse, handler, 1024)

    // 让事件循环运行，然后触发 drain
    await new Promise(r => setTimeout(r, 10))
    if (drainCallback !== undefined) drainCallback()

    await bridgePromise
    expect(mockResponse.writeHead).toHaveBeenCalledWith(200, expect.any(Object))
  })

  it('aborts the request signal when the client socket closes mid-response', async () => {
    const req = Readable.from([Buffer.from('{}')]) as IncomingMessage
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
})
