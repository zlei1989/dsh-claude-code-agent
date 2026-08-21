/**
 * 内联默认内核服务：settings 持久化的新会话默认内核（`agentDefaultKernel`），
 * 会话内核解析（`resolveSessionKernel`），以及 KernelId 词汇与
 * `kernel/select` 会话事件的类型增强。语义逐字对齐 fork 的
 * `@deepseek-ai/dsh-agent-default-kernel`（见 spec 附录 B），改为
 * `ctx.provide` 结构注册，不继承 Service 类以规避跨模块类同一性问题。
 * @module dsh-claude-code-agent/host/default-kernel
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import type { KernelId } from '../shared/kernel.ts'

export type { KernelId }

/** 新会话（未显式选择内核）的默认内核。*/
export const DEFAULT_KERNEL: KernelId = 'deepseek'

/** 承载默认内核选择的设置命名空间。*/
export const AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE = settingsNamespace('agent-default-kernel')

/** 存储与组合的默认内核设置。*/
export interface AgentDefaultKernelSettings {
  kernel: KernelId
}

export const AGENT_DEFAULT_KERNEL_SETTINGS_SCHEMA: z<AgentDefaultKernelSettings> = z.object({
  kernel: z.union(['deepseek', 'claude-code'] as const).default(DEFAULT_KERNEL),
})

/** `ctx.agentDefaultKernel` 的服务表面。*/
export interface AgentDefaultKernel {
  /** 实时默认内核（settings 用户层 → 组合条目）。*/
  currentSelection(): KernelId
  /** 持久化默认内核；无 settings 提供者时静默 no-op。*/
  saveSelection(next: KernelId): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 新建会话（未显式选择内核时）的默认内核选择。*/
    agentDefaultKernel: AgentDefaultKernel
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * 会话级内核选择：该会话回合驱动器的持久化事实。只由插件的内核端点
     * 追加；空会话没有该事件，按 `agent-default-kernel` 设置的实时默认值解析。
     */
    'kernel/select': { kernel: KernelId }
  }
}

/**
 * 提供 `agentDefaultKernel` 服务。同名重复 provide 会抛错——组合层须保证
 * 没有其它提供者（插件 bundle patch 已禁用 fork 的同名行）。
 */
export function provideDefaultKernel(ctx: Context, entry?: KernelId): AgentDefaultKernel {
  let source: () => AgentDefaultKernelSettings = () => ({ kernel: entry ?? DEFAULT_KERNEL })
  installSettingsSection(ctx, AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, AGENT_DEFAULT_KERNEL_SETTINGS_SCHEMA,
    { kernel: entry ?? DEFAULT_KERNEL }, {
      setSource: (current) => { source = current },
      onChange: () => {},
    })
  const service: AgentDefaultKernel = {
    currentSelection: () => source().kernel,
    saveSelection: async (next) => {
      // installSettingsSection 经 ctx.inject(['settings']) 挂载命名空间；
      // cordis 4.0.1 的纤维 _reload() 先等待一个前导微任务才执行回调，
      // 故冲刷一个事件轮次：紧跟 provideDefaultKernel 的写入仍落在已注册的命名空间上。
      await Promise.resolve()
      await ctx.get('settings')?.replace(AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, { kernel: next })
    },
  }
  ctx.provide('agentDefaultKernel', service)
  return service
}

/**
 * 解析会话当前内核：日志里最后一个 `kernel/select` 事件，或没有时的
 * `undefined`（由调用方回退到默认内核）。
 */
export function resolveSessionKernel(session: Session): KernelId | undefined {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events.at(i)
    if (event?.type === 'kernel/select') return event.data.kernel
  }
  return undefined
}
