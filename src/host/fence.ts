import type { IncomingMessage } from 'node:http'

const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * 只接受来自回环地址、且 Host 为回环名的请求。真实凭据由网关在服务端解析，
 * SDK 子进程是唯一合法来源；Host 检查补上 DNS-rebinding 防线。
 * @param req - 待判定的入站请求。
 * @returns 远端为回环地址且 Host 为回环名时为 true。
 */
export function isLoopbackRequest(req: IncomingMessage): boolean {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? '')) return false
  const host = req.headers.host
  if (host === undefined) return false
  const hostname = host.replace(/:\d+$/, '').replace(/^\[/, '').replace(/\]$/, '')
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}
