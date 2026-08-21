/**
 * 客户端内核端点 fetch 层：与宿主 kernel-api 的包络对齐（spec §6）。
 * @module dsh-claude-code-agent/client/kernel-api
 */
import type { KernelId } from '../shared/kernel.ts'

export interface SessionKernelView {
  current: KernelId
}

/** 服务端 `{ error: { code, message } }` 包络的 Error 形态（保留 code 供 UI 分支）。*/
export class KernelApiRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'KernelApiRequestError'
  }
}

/**
 * 调用内核端点并把响应统一解包：非 2xx 时把服务端 `{ error: { code,
 * message } }` 包络转成 KernelApiRequestError（保留 code 供 UI 分支）。
 * @param url - 端点 URL（GET/PUT 由 init 决定）。
 * @param init - fetch 初始化（PUT 携带 JSON body）。
 * @returns 会话内核视图（`{ current }`）。
 * @throws KernelApiRequestError 服务端应答非 2xx 时；网络层失败时抛原始 fetch 错误。
 */
async function callKernelApi(url: string, init?: RequestInit): Promise<SessionKernelView> {
  const res = await fetch(url, init)
  const body = await res.json() as Partial<SessionKernelView> & { error?: { code?: string; message?: string } }
  if (!res.ok) {
    throw new KernelApiRequestError(body.error?.code ?? 'unknown', body.error?.message ?? `HTTP ${res.status}`)
  }
  return { current: body.current as KernelId }
}

/** 读会话当前内核（宿主解析 kernel/select，缺省回落默认内核）。*/
export function getSessionKernel(sessionId: string): Promise<SessionKernelView> {
  return callKernelApi(`/api/claude-code/sessions/${encodeURIComponent(sessionId)}/kernel`)
}

/** 切换会话内核（有历史时宿主返回 409 kernel-switch-unavailable）。*/
export function putSessionKernel(sessionId: string, kernel: KernelId): Promise<SessionKernelView> {
  return callKernelApi(`/api/claude-code/sessions/${encodeURIComponent(sessionId)}/kernel`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kernel }),
  })
}
