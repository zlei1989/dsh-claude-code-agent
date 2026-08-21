/**
 * Claude Code 内核认领：当会话内核为 `claude-code` 时认领 `agent/turn-driver`
 * 回合，由官方 Claude Agent SDK 驱动整个回合主体。内核是显式状态（会话日志的
 * `kernel/select` 事件，空会话按 `agent-default-kernel` 默认值），与所选模型
 * 完全无关；SDK 子进程始终指向 DSH 代理网关，真实凭据由网关在服务端解析，
 * 绝不进入子进程环境。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { resolveSessionKernel } from './default-kernel'
import { TURN_DRIVER_EVENT } from '@deepseek-ai/dsh-turn-driver'
import type { TurnDriver } from '@deepseek-ai/dsh-turn-driver'
import { runClaudeCodeTurn } from './driver'

/** 内核认领的配置切片（合并插件的 Config 拥有完整 schema）。 */
export interface KernelClaimConfig {
  /** `auto` 在会话内核为 claude-code 时认领回合；`off` 永不认领。 */
  mode: 'auto' | 'off'
  /** 代理网关基地址；缺省按 `http://127.0.0.1:<webServer.port>/api` 推导。 */
  gatewayBaseURL?: string
}

/**
 * 注册 `agent/turn-driver` 认领监听器。
 * @param ctx - 宿主上下文（llm、webServer、agentDefaultKernel 已由 inject 保证）。
 * @param config - 内核认领配置切片。
 */
export function applyKernelClaim(ctx: Context, config: KernelClaimConfig): void {
  const logger = ctx.logger('claude-code')
  // agent → 该 agent 已解析的 Claude Code 会话 id（runClaudeCodeTurn 跨回合 resume 用）。
  const cache = new WeakMap<Agent, string>()
  ctx.on(TURN_DRIVER_EVENT, async (payload, next): Promise<TurnDriver | undefined> => {
    if (config.mode === 'off') {
      // 关键分支：配置显式关闭内核认领，原生 loop 接管所有回合。
      logger.debug('mode is off; turn passes to the native loop')
      return next()
    }
    // 内核是显式状态：会话日志里最后一个 kernel/select 事件，空会话回退到
    // 实时默认值。与所选模型的线协议无关——模型可以任意选择。
    const kernel = resolveSessionKernel(payload.host.session) ?? ctx.agentDefaultKernel.currentSelection()
    if (kernel !== 'claude-code') {
      // 关键分支：会话内核（kernel/select 或默认值）不是 claude-code。
      logger.debug('session kernel is %s; turn passes to the native loop', kernel)
      return next()
    }
    const gatewayBaseURL = config.gatewayBaseURL ?? `http://127.0.0.1:${ctx.webServer.port}/api`
    if (config.gatewayBaseURL === undefined && !Number.isInteger(ctx.webServer.port)) {
      // 配置错误：SDK 子进程没有可指向的网关地址，认领无法进行。
      logger.error('webServer has no listening port (port=%s) and no gatewayBaseURL is configured', String(ctx.webServer.port))
      throw new Error('dsh-claude-code-agent: webServer has no listening port and no gatewayBaseURL is configured')
    }
    // 关键分支：认领回合驱动权，本回合交由 Claude Agent SDK 驱动。
    logger.debug('claiming turn-driver for session=%s', payload.host.session.id)
    return (host, decision) => runClaudeCodeTurn(host, decision, { ctx, cache, gatewayBaseURL })
  })
}
