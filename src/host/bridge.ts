import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * 把 node:http 请求/响应桥接为 WHATWG Request/Response，交给网关工厂，
 * 并把响应体逐块流回。响应流保持打开直到上游结束，SSE 因此原样透传。
 * @param req - 入站 node:http 请求。
 * @param res - 出站 node:http 响应。
 * @param handler - 接收 WHATWG Request、返回 WHATWG Response 的网关工厂。
 * @param maxBodyBytes - 最大缓冲的请求体字节数；超限应答 413。
 * @returns 请求体读取与响应体转发完成后结算。
 */
export async function bridge(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: Request) => Promise<Response>,
  maxBodyBytes: number,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://gateway.invalid')
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.append(name, value)
    }
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > maxBodyBytes) {
      res.writeHead(413)
      res.end('request body too large')
      return
    }
    chunks.push(buf)
  }
  const body = Buffer.concat(chunks)
  const method = req.method ?? 'GET'
  const canHaveBody = method !== 'GET' && method !== 'HEAD'
  const request = new Request(url, {
    method,
    headers,
    ...(canHaveBody && body.length > 0 ? { body: body as BodyInit } : {}),
  })
  const response = await handler(request)
  const responseHeaders: Record<string, string> = {}
  response.headers.forEach((value, name) => { responseHeaders[name] = value })
  res.writeHead(response.status, responseHeaders)
  if (response.body === null) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!res.write(value)) {
      await new Promise<void>(resolve => res.once('drain', resolve))
    }
  }
  res.end()
}
