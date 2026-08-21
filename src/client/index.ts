/**
 * 内核选择插件，浏览器端：在 composer 的 `conversation.input.right`
 * 列表占据一个内核座位。内核是会话每个回合运行的回合驱动器——原生循环
 * （DeepSeek）或驱动 Claude Agent SDK 的 Claude Code 内核。内核是显式
 * 状态，与模型无关：座位经插件的回环内核端点读取和切换会话内核，绝不
 * 触碰模型。
 * General 设置行显示新会话的默认内核，并写入 `agent-default-kernel`
 * settings 段。
 */
import type { ConnectionHandle, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
// 仅类型：引入 locale 插件的 Context 合并（ctx.locale）。
import type {} from '@deepseek-ai/dsh-client-locale/client'
// 仅类型：settings 槽位类型（本包注册一个 General 行）。
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// 仅类型：引入 ctx.remote 合并与转发事件键表面（settings 失效依赖该
// 白名单）到本程序中。
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
// 仅类型：引入 conversation SlotMap 合并（'conversation.input.right' 条目）。
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { AgentRunCard } from './AgentRunCard'
import { agentRunDefinition } from './agent-run-definition'
import { KernelSelect } from './KernelSelect'
import type { KernelSelectInjected } from './KernelSelect'
import { getSessionKernel } from './kernel-api'
import { KernelRow } from './KernelRow'
import type { KernelRowInjected } from './KernelRow'
import { en, enAgent, zh, zhAgent } from './locales'
import { STYLES } from './styles'
import {
  createKernelSettingsStore, accept,
} from './kernel-settings-store'

export type { KernelSelectInjected, KernelSelectProps } from './KernelSelect'
export type { KernelRowInjected, KernelRowProps } from './KernelRow'
export type { KernelSettingsState, KernelSettingsStore } from './kernel-settings-store'
export { agentRunDefinition, agentRunNodeKey, AGENT_RUN_KIND } from './agent-run-definition'
export type { AgentRunData, AgentRunProgress } from './agent-run-definition'
export { AgentRunCard } from './AgentRunCard'
export type { AgentRunCardProps, AgentToolCallOwnerProps } from './AgentRunCard'

/** 必需服务（cordis fiber inject）。 */
export const inject = ['slots', 'locale', 'connection', 'remote', 'conversationEvents']

/**
 * 客户端插件主体：注册 composer 内核座位与 General 设置行。
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: ClientContext): void {
  // 插件自有样式：一个 <style> 标签，卸载时移除（web boot loader
  // 认领带 data-plugin 的标签）。
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.setAttribute('data-plugin', 'dsh-claude-code-agent')
    tag.textContent = STYLES
    document.head.appendChild(tag)
    return () => {
      if (tag.parentNode !== null) tag.parentNode.removeChild(tag)
    }
  }, 'dsh-claude-code-agent: styles')

  const connection = ctx.get('connection') as ConnectionHandle
  const api = connection.api

  // ── Composer 座位（会话级）──────────────────────────────────────
  const seatStore = createKernelSettingsStore()

  /** 拉取会话当前内核并写入座位 store；端点不可用（会话未活/路由未挂）时保留既有快照。 */
  const seatLoad = async (sessionId: SessionId): Promise<void> => {
    try {
      const { current } = await getSessionKernel(sessionId)
      accept(seatStore, current)
    } catch {
      // 端点不可用（会话未活/路由未挂）：保留既有快照。
    }
  }

  const selectInjected = (): KernelSelectInjected => ({
    hooks: { kernel: seatStore },
    load: seatLoad,
  })
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'kernel-select',
    order: 0,
    inject: selectInjected,
  }, KernelSelect))

  // ── 设置行（根级）──────────────────────────────────────────────
  ctx.effect(() => ctx.locale.register('settings.kernel', { zh, en }), 'ui-kernel-selection: settings row dictionaries')

  const settingsStore = createKernelSettingsStore()

  /** 从 settings describe 读回 agent-default-kernel 段的默认内核并写入设置行 store。 */
  const settingsLoad = async (): Promise<void> => {
    const { result } = await api.settings.describe({})
    if (!result.ok) return
    const view = result.value.namespaces.find(ns => ns.ns === 'agent-default-kernel')
    const current = ((view?.value ?? {}) as { kernel?: 'deepseek' | 'claude-code' }).kernel ?? 'deepseek'
    accept(settingsStore, current)
  }

  const kernelInjected = (): KernelRowInjected => ({
    hooks: { kernel: settingsStore },
    load: settingsLoad,
    // 默认内核是独立的设置段：写 agent-default-kernel，绝不触碰模型。
    select: async (kernel: 'deepseek' | 'claude-code'): Promise<string | undefined> => {
      let response
      try {
        response = await api.settings.update({
          ns: 'agent-default-kernel',
          patch: { kernel },
        })
      } catch (error) {
        // 传输层拒绝而非应答；调用方必须能说明这一点，而非行静默回弹。
        return error instanceof Error ? error.message : String(error)
      }
      if (!response.result.ok) return response.result.error.message
      // 从宿主实时默认值重新推导，使行反映已保存的内核，无需等待
      // settings/document-updated 刷新。
      await settingsLoad()
      return undefined
    },
  })

  // order -19 在升序导航中恰好位于 Permission 行 -20 的下方。
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'kernel',
    order: -19,
    locale: 'settings.kernel',
    inject: kernelInjected,
  }, KernelRow))

  // ── Subagent 接入：Claude Code 内核的 Agent 工具 ─────────────────
  // driver 投影的 agent-* 事件折叠为 hidden 数据节点；Agent/Task 键的原子工具
  // 视图把通用行替换为运行卡片（进度/叙述/终态报告），嵌套子调用树由
  // ToolCallTree 自动挂在卡片下方。
  ctx.conversationEvents.register(agentRunDefinition)
  ctx.effect(() => ctx.locale.register('claude-code-agent', { zh: zhAgent, en: enAgent }), 'dsh-claude-code-agent: agent card dictionaries')
  ctx.slots.inject('tool.call.toolview', function* () {
    yield ctx.slots.register({
      name: 'tool.call.toolview', key: 'Agent', locale: 'claude-code-agent',
    }, AgentRunCard)
    yield ctx.slots.register({
      name: 'tool.call.toolview', key: 'Task', locale: 'claude-code-agent',
    }, AgentRunCard)
  })
}
