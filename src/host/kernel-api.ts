/**
 * 会话内核 HTTP 端点（loopback）：替代 fork apiproxy 的 session.kernel /
 * session.selectKernel RPC，使内核选择 UI 在任意宿主上可用。仅服务活
 * agent（客户端只对当前打开的会话调用，打开即活；fork RPC 的冷态复读语义
 * 在此有意省略）。
 * @module dsh-claude-code-agent/host/kernel-api
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isLoopbackRequest } from './fence'
import { resolveSessionKernel } from './default-kernel'
import type { KernelId } from '../shared/kernel.ts'

/** 端点路由前缀（与网关同级挂在 webServer 上）。*/
export const KERNEL_API_PREFIX = '/api/claude-code'

/** 会话内核路由：前缀之下的 `/sessions/:sessionId/kernel`。 */
const KERNEL_ROUTE = /^\/sessions\/([^/]+)\/kernel$/

/** fork apiproxy 的内核锁定判定：日志含任一 user/message 或 turn/start 即有历史。*/
function sessionHasHistory(session: Session): boolean {
  return session.events.some(event => event.type === 'user/message' || event.type === 'turn/start')
}

/** 以 JSON 应答并结束响应（错误包络与正常视图共用同一出口）。 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * 读取并拼接请求体到字符串；超过 maxBytes 抛错（调用方按 bad-request 应答）。
 * @param req - 入站请求。
 * @param maxBytes - 缓冲上限（字节）。
 * @returns UTF-8 解码后的完整请求体。
 */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) throw new Error('payload too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 值域守卫：kernel 字段只接受两个已知内核 id。 */
function isKernelId(value: unknown): value is KernelId {
  return value === 'deepseek' || value === 'claude-code'
}

/** 注册会话内核端点：GET 读当前内核；PUT 在无历史会话上切换内核。*/
export function applyKernelApi(ctx: Context): void {
  const logger = ctx.logger('kernel-api')
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      // 非回环来源被 fence 拒绝：内核状态属于本机会话，不对外暴露。
      logger.warn('rejected non-loopback request (remote=%s)', req.socket.remoteAddress ?? 'unknown')
      sendJson(res, 403, { error: { code: 'forbidden', message: 'loopback only' } })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.startsWith(KERNEL_API_PREFIX)
      ? url.pathname.slice(KERNEL_API_PREFIX.length)
      : url.pathname
    const match = KERNEL_ROUTE.exec(path)
    if (match === null) {
      logger.debug('unknown kernel api path: %s', url.pathname)
      sendJson(res, 404, { error: { code: 'not-found', message: 'unknown kernel api path' } })
      return
    }
    const sessionId = decodeURIComponent(match[1]!) as SessionId
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      logger.debug('session %s is not live', sessionId)
      sendJson(res, 404, { error: { code: 'session-not-found', message: `session "${sessionId}" is not live` } })
      return
    }
    // 请求入口：方法与会话 id 标识本次调用（composer 座位/设置行发出）。
    logger.info('request: %s session=%s', req.method, sessionId)
    if (req.method === 'GET') {
      const current = resolveSessionKernel(agent.session) ?? ctx.agentDefaultKernel.currentSelection()
      sendJson(res, 200, { current })
      return
    }
    if (req.method === 'PUT') {
      let body: unknown
      try {
        body = JSON.parse(await readBody(req, 64 * 1024))
      } catch {
        logger.debug('rejected malformed JSON body (session=%s)', sessionId)
        sendJson(res, 400, { error: { code: 'bad-request', message: 'invalid JSON body' } })
        return
      }
      const kernel = (body as { kernel?: unknown }).kernel
      if (!isKernelId(kernel)) {
        logger.debug('rejected invalid kernel id (session=%s)', sessionId)
        sendJson(res, 400, { error: { code: 'bad-request', message: 'kernel must be "deepseek" or "claude-code"' } })
        return
      }
      if (sessionHasHistory(agent.session)) {
        // 关键分支：有历史的会话内核已锁定——历史在当前内核下产生，切换
        // 会导致投影不一致，409 是权威边界（UI 置灰只是展示层提示）。
        logger.warn('kernel switch rejected: session=%s has conversation history', sessionId)
        sendJson(res, 409, {
          error: { code: 'kernel-switch-unavailable', message: `session "${sessionId}" has conversation history; its kernel is fixed` },
        })
        return
      }
      agent.session.append('kernel/select', { kernel })
      // 关键状态变更：会话内核切换落日志，后续回合由新内核认领。
      logger.info('kernel switched: session=%s kernel=%s', sessionId, kernel)
      sendJson(res, 200, { current: kernel })
      return
    }
    logger.debug('rejected %s; only GET or PUT', req.method)
    sendJson(res, 405, { error: { code: 'method-not-allowed', message: 'GET or PUT' } })
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: KERNEL_API_PREFIX, handler }),
    'dsh-claude-code-agent: kernel api route',
  )
}
