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

const KERNEL_ROUTE = /^\/sessions\/([^/]+)\/kernel$/

/** fork apiproxy 的内核锁定判定：日志含任一 user/message 或 turn/start 即有历史。*/
function sessionHasHistory(session: Session): boolean {
  return session.events.some(event => event.type === 'user/message' || event.type === 'turn/start')
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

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

function isKernelId(value: unknown): value is KernelId {
  return value === 'deepseek' || value === 'claude-code'
}

/** 注册会话内核端点：GET 读当前内核；PUT 在无历史会话上切换内核。*/
export function applyKernelApi(ctx: Context): void {
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      sendJson(res, 403, { error: { code: 'forbidden', message: 'loopback only' } })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.startsWith(KERNEL_API_PREFIX)
      ? url.pathname.slice(KERNEL_API_PREFIX.length)
      : url.pathname
    const match = KERNEL_ROUTE.exec(path)
    if (match === null) {
      sendJson(res, 404, { error: { code: 'not-found', message: 'unknown kernel api path' } })
      return
    }
    const sessionId = decodeURIComponent(match[1]!) as SessionId
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      sendJson(res, 404, { error: { code: 'session-not-found', message: `session "${sessionId}" is not live` } })
      return
    }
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
        sendJson(res, 400, { error: { code: 'bad-request', message: 'invalid JSON body' } })
        return
      }
      const kernel = (body as { kernel?: unknown }).kernel
      if (!isKernelId(kernel)) {
        sendJson(res, 400, { error: { code: 'bad-request', message: 'kernel must be "deepseek" or "claude-code"' } })
        return
      }
      if (sessionHasHistory(agent.session)) {
        sendJson(res, 409, {
          error: { code: 'kernel-switch-unavailable', message: `session "${sessionId}" has conversation history; its kernel is fixed` },
        })
        return
      }
      agent.session.append('kernel/select', { kernel })
      sendJson(res, 200, { current: kernel })
      return
    }
    sendJson(res, 405, { error: { code: 'method-not-allowed', message: 'GET or PUT' } })
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: KERNEL_API_PREFIX, handler }),
    'dsh-claude-code-agent: kernel api route',
  )
}
