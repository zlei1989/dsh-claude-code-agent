/**
 * dsh-claude-code-agent — host half：一个 Cordis 插件同时承载 Claude Code
 * 内核认领（agent/turn-driver）与 Anthropic-messages 代理网关
 * （/api/v1/messages，仅回环）。turn-driver seam 由插件内联的
 * agent-loop（rc.8 基底 + seam）提供；组合层已禁用 stock agent-loop 行。
 * 真实凭据由网关在服务端解析，绝不进入 SDK 子进程环境。
 */
import type { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Config as AgentLoopConfig } from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyKernelClaim } from './kernel'
import { createMessagesGateway } from './gateway'
import { bridge } from './bridge'
import { isLoopbackRequest } from './fence'
import { provideDefaultKernel } from './default-kernel'
import { registerSessionVocabulary } from './session-vocabulary'
import { applyKernelApi } from './kernel-api'
import type { KernelId } from '../shared/kernel.ts'

export const name = 'dsh-claude-code-agent'

export const inject = ['llm', 'webServer', 'agents', 'sessions', 'tools', 'systemPrompt']

/** 插件配置：内核认领开关 + 网关路由参数 + 默认内核 + vendored loop 透传。 */
export interface Config {
  /** `auto` 在会话内核为 claude-code 时认领回合；`off` 永不认领。 */
  mode?: 'auto' | 'off'
  /** 代理网关基地址；缺省按 `http://127.0.0.1:<webServer.port>/api` 推导。 */
  gatewayBaseURL?: string
  /** 网关路由前缀；默认 `/api/v1/messages`。 */
  gatewayPath?: string
  /** 最大缓冲的 JSON 请求体字节数。 */
  maxRequestBodyBytes?: number
  /** 新会话默认内核（组合条目缺省；settings 用户层实时覆盖）。 */
  defaultKernel?: KernelId
  /** 透传给内联 agent-loop 的配置（替代被禁用的 stock 行；其自身 schema 严格校验）。 */
  agentLoop?: AgentLoopConfig
}

export const Config: z<Config> = z.object({
  mode: z.union(['auto', 'off'] as const).default('auto'),
  gatewayBaseURL: z.string(),
  gatewayPath: z.string().default('/api/v1/messages'),
  maxRequestBodyBytes: z.natural().min(1).default(8 * 1024 * 1024),
  defaultKernel: z.union(['deepseek', 'claude-code'] as const),
  agentLoop: z.any(),
})

/**
 * 插件入口：注册会话词汇（必须先于任何会话 resume）→ 提供默认内核服务 →
 * 挂载内联 agent-loop → 注册内核认领与内核端点，最后把代理网关挂上
 * webServer（仅回环 fence 内放行）。
 * @param ctx - 宿主上下文（inject 已保证 llm/webServer/agents 等服务）。
 * @param config - 经 Config schema 规范化后的组合条目配置。
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  // 必须先于任何会话 resume（含下方 loop 挂载的 configured agents）。
  await registerSessionVocabulary(ctx)
  provideDefaultKernel(ctx, config.defaultKernel)
  // 内联的 seam 版 agent-loop；stock 行已被 bundle patch 禁用。
  ctx.plugin(AgentLoop, config.agentLoop ?? { agents: [] })
  applyKernelClaim(ctx, { mode: config.mode ?? 'auto', gatewayBaseURL: config.gatewayBaseURL })
  applyKernelApi(ctx)

  const path = config.gatewayPath ?? '/api/v1/messages'
  const maxRequestBodyBytes = config.maxRequestBodyBytes ?? 8 * 1024 * 1024
  const gateway = createMessagesGateway(ctx)
  // 网关 HTTP 处理器：先过回环 fence（非回环 403，凭据面不外露），再交给
  // bridge 完成 node:http ↔ WHATWG fetch 的桥接。
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      // 非回环来源被 fence 拒绝：真实凭据只在服务端解析，绝不外发。
      ctx.logger('gateway').warn('rejected non-loopback request (remote=%s host=%s)', req.socket.remoteAddress ?? 'unknown', req.headers.host ?? 'none')
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    await bridge(req, res, gateway, maxRequestBodyBytes, ctx.logger('gateway'))
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path, handler }),
    'dsh-claude-code-agent: /api/v1/messages route',
  )
  // 关键状态变更：插件装配完成，摘要一行配置供排障定位。
  ctx.logger('dsh-claude-code-agent').info('plugin ready: mode=%s gatewayPath=%s defaultKernel=%s', config.mode ?? 'auto', path, config.defaultKernel ?? 'deepseek')
}
