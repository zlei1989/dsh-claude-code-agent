/**
 * bridge —— node:http ↔ WHATWG fetch 的纯桥接层。位于 webServer 路由与
 * 网关工厂之间：不解析业务，只负责协议形状转换、请求体缓冲（带 413
 * 上限）与响应体逐块泵送（SSE 因此原样透传）。异常经可选 logger 记录后
 * 原样上抛，由 webServer 层结算。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Logger } from '@deepseek-ai/cordis'

/**
 * 把 node:http 请求/响应桥接为 WHATWG Request/Response，交给网关工厂，
 * 并把响应体逐块流回。响应流保持打开直到上游结束，SSE 因此原样透传。
 * 客户端断开经 AbortController 反映到 Request.signal，并同步取消响应体泵。
 * @param req - 入站 node:http 请求。
 * @param res - 出站 node:http 响应。
 * @param handler - 接收 WHATWG Request、返回 WHATWG Response 的网关工厂。
 * @param maxBodyBytes - 最大缓冲的请求体字节数；超限应答 413。
 * @param logger - 可选日志面（缺省静默）：超限与桥接异常经它记录。
 * @returns 请求体读取与响应体转发完成后结算。
 */
export async function bridge(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: Request) => Promise<Response>,
  maxBodyBytes: number,
  logger?: Logger,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://gateway.invalid')
  const method = req.method ?? 'GET'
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
      // 超限请求在此终结：网关（fetch 面）看不到它，必须在这里留痕。
      logger?.warn('request body over limit (%d > %d bytes): %s %s', size, maxBodyBytes, method, url.pathname)
      res.writeHead(413)
      res.end('request body too large')
      return
    }
    chunks.push(buf)
  }
  const body = Buffer.concat(chunks)
  const canHaveBody = method !== 'GET' && method !== 'HEAD'
  // 客户端 socket 关闭（含正常完成后的收尾）即 abort；已完成的流对此免疫，
  // 中途断开的流由此把取消传到上游 fetch / pi-ai。同时取消响应体泵：
  // 否则永不结束的流会让 read() 悬置，bridge 无法结算。
  const abort = new AbortController()
  let bodyReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  res.on('close', () => {
    abort.abort()
    // 流已出错时 cancel() 按 WHATWG 规范会拒绝；未处理的拒绝在 Node ≥15 默认下会让进程崩溃，故吞掉。
    void bodyReader?.cancel().catch(() => undefined)
  })
  const request = new Request(url, {
    method,
    headers,
    signal: abort.signal,
    ...(canHaveBody && body.length > 0 ? { body: body as BodyInit } : {}),
  })
  let response: Response
  try {
    response = await handler(request)
  } catch (error) {
    // 网关处理器异常：记录方法/路径与堆栈后原样上抛，交由 webServer 层兜底。
    logger?.error('gateway handler failed: %s %s\n%s', method, url.pathname, error instanceof Error ? (error.stack ?? error.message) : String(error))
    throw error
  }
  const responseHeaders: Record<string, string> = {}
  response.headers.forEach((value, name) => { responseHeaders[name] = value })
  res.writeHead(response.status, responseHeaders)
  if (response.body === null) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  bodyReader = reader
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(value)) {
        await new Promise<void>(resolve => res.once('drain', resolve))
      }
    }
  } catch (error) {
    // 泵送中断（上游流被切断/客户端异常断开）：记录后上抛，由上层结算。
    logger?.error('response pump failed: %s %s (status %d)\n%s', method, url.pathname, response.status, error instanceof Error ? (error.stack ?? error.message) : String(error))
    throw error
  }
  res.end()
}
