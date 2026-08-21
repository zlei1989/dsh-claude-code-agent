/**
 * `claude-code-agent-run` conversation definition：把 Claude Code 内核投影的
 * subagent 事件族（driver 侧产生）折叠为每个 Agent 调用一份的 hidden Chat 数据
 * 节点。节点不在对话流里单独渲染——它是 keyed `tool.call.toolview` Agent 卡片
 * 的数据载体，卡片经 `agentRunNodeKey(callId)` 从 Chat 快照按 key 查询。
 *
 * 生命周期：`tool/call`（Agent/Task）开启上下文并解析调用参数；`agent-progress`
 * 刷新实时进度；`agent-text` 追加深度 1 的叙述块；`agent-end` 落定终态。同步
 * Agent 的终态由卡片直接读 root 调用的 tool/result（meta 携带 AgentOutput），
 * 本节点主要承载后台运行的进度与终态。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  ChatConversationViewNode, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// 仅类型：driver 投影的 agent-progress/agent-text/agent-end 会话事件。
import type {} from '../shared/events'

/** 本 definition 的 Context kind（conversation Context key 的组成段）。 */
export const AGENT_RUN_KIND = 'claude-code-agent-run'

/** 一次 subagent 运行的实时进度快照。 */
export interface AgentRunProgress {
  readonly totalTokens: number
  readonly toolUses: number
  readonly durationMs: number
  readonly lastToolName?: string
}

/** Agent 卡片消费的一份运行数据（hidden Chat 节点的 data）。 */
export interface AgentRunData {
  readonly callId: string
  /** 线上工具名（'Agent'；旧名 'Task'）。 */
  readonly toolName: string
  readonly description: string
  readonly prompt?: string
  readonly subagentType?: string
  readonly status: 'running' | 'completed' | 'failed' | 'stopped'
  /** 最近一次进度或终态用量（latest wins）。 */
  readonly progress?: AgentRunProgress
  /** 终态摘要（task_notification 的 summary）。 */
  readonly summary?: string
  /** 深度 1 子 agent 的叙述块流（到达序）。 */
  readonly texts: readonly ContentBlock[]
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Claude Code 内核 subagent 运行数据（hidden，供 keyed Agent 卡片查询）。 */
    'claude-code-agent-run': AgentRunData
  }
}

/** 内部状态：比节点数据少一个 callId（identity 由 Context 持有）。 */
export type AgentRunState = Omit<AgentRunData, 'callId'>

/**
 * Agent 卡片按 callId 定位 hidden 数据节点的快照 key。与 client runtime 的
 * `conversationContextKey(kind, id)` 同式（`${kind.length}:${kind}${id}`）——本插件
 * 在浏览器侧只做类型级依赖，运行时值一律本地实现（浏览器模块表不含运行时包）。
 */
export function agentRunNodeKey(callId: string): string {
  return `${AGENT_RUN_KIND.length}:${AGENT_RUN_KIND}${callId}`
}

/** 解析 tool/call 的 arguments JSON；畸形时按空对象降级（宁缺毋滥）。 */
function parseArguments(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/** 读取参数对象里的非空字符串字段；缺失或空串时返回 undefined（宁缺毋滥）。 */
function stringField(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Claude Code 内核 subagent 运行的事件→节点折叠 definition。 */
export const agentRunDefinition: ConversationNodeDefinition<AgentRunState> = {
  kind: AGENT_RUN_KIND,
  target: 'chat',
  /** 事件匹配：主线 Agent/Task 调用开启节点，agent-* 事件更新同一节点。 */
  match: (event) => {
    if (event.type === 'tool/call'
      && (event.data.name === 'Agent' || event.data.name === 'Task')) {
      return { id: String(event.data.callId), role: 'start' }
    }
    if (event.type === 'claude-code/agent-progress'
      || event.type === 'claude-code/agent-text'
      || event.type === 'claude-code/agent-end') {
      return { id: event.data.callId, role: 'update' }
    }
    return null
  },
  /** start：从 Agent/Task 调用参数解析 description/prompt/subagent_type 种子状态。 */
  start: (_context, match) => {
    if (match.event.type !== 'tool/call') throw new Error('agent-run start requires tool/call')
    const args = parseArguments(match.event.data.arguments)
    return {
      toolName: match.event.data.name,
      description: stringField(args, 'description') ?? '',
      ...(stringField(args, 'prompt') === undefined ? {} : { prompt: stringField(args, 'prompt') }),
      ...(stringField(args, 'subagent_type') === undefined ? {} : { subagentType: stringField(args, 'subagent_type') }),
      status: 'running',
      texts: [],
    }
  },
  /** update：progress 刷新指标、text 追加叙述、end 落定终态（均 latest-wins）。 */
  update: (context, match) => {
    const state = context.state
    const event = match.event
    if (event.type === 'claude-code/agent-progress') {
      const data = event.data
      return {
        ...state,
        progress: {
          totalTokens: data.totalTokens,
          toolUses: data.toolUses,
          durationMs: data.durationMs,
          ...(data.lastToolName === undefined ? {} : { lastToolName: data.lastToolName }),
        },
        ...(data.summary === undefined ? {} : { summary: data.summary }),
      }
    }
    if (event.type === 'claude-code/agent-text') {
      return { ...state, texts: [...state.texts, ...event.data.blocks] }
    }
    if (event.type === 'claude-code/agent-end') {
      const data = event.data
      const totals: AgentRunProgress | undefined = data.totalTokens === undefined
        || data.toolUses === undefined || data.durationMs === undefined
        ? state.progress
        : {
          totalTokens: data.totalTokens,
          toolUses: data.toolUses,
          durationMs: data.durationMs,
        }
      return {
        ...state,
        status: data.status,
        ...(data.summary === undefined ? {} : { summary: data.summary }),
        ...(totals === undefined ? {} : { progress: totals }),
      }
    }
    return state
  },
  /** buildViewNode：产出 hidden Chat 节点（key 即卡片查询用的 agentRunNodeKey）。 */
  buildViewNode: (context): ChatConversationViewNode | null => {
    if (context.start === undefined) return null
    return {
      key: context.key,
      kind: AGENT_RUN_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: context.start.event.seq,
      location: context.start.location,
      visibility: 'hidden',
      data: { callId: context.id, ...context.state },
    }
  },
}
