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
