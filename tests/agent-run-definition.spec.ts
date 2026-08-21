// @vitest-environment jsdom
/**
 * `claude-code-agent-run` conversation definition 的折叠语义：Agent/Task 的
 * tool/call 开启上下文，agent-progress/agent-text/agent-end 事件折叠进一份
 * hidden Chat 数据节点，供 keyed Agent 卡片按 callId 查询。
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {
  ChatConversationViewNode, ConversationMatch, ConversationNodeContext,
} from '@deepseek-ai/dsh-client-runtime/client'
import {
  AGENT_RUN_KIND, agentRunDefinition, type AgentRunData, type AgentRunState,
} from '../src/client/agent-run-definition'

function at(seq: number, type: string, data: unknown): SessionEvent {
  return { type, seq, time: seq * 1000, data } as SessionEvent
}

function startMatch(event: SessionEvent): ConversationMatch {
  return { event, view: undefined, role: 'start', location: { kind: 'unresolved' } }
}

function updateMatch(event: SessionEvent): ConversationMatch {
  return { event, view: undefined, role: 'update', location: { kind: 'unresolved' } }
}

type Ctx = ConversationNodeContext<AgentRunState>

function ctxStub(id: string, start?: ConversationMatch): Ctx {
  return {
    key: `21:claude-code-agent-run${id}`,
    kind: AGENT_RUN_KIND,
    id,
    matches: start === undefined ? [] : [start],
    start,
    state: undefined,
    current: new Map(),
  }
}

function withState(ctx: Ctx, state: AgentRunState): Ctx & { readonly state: AgentRunState } {
  return { ...ctx, state }
}

function build(ctx: Ctx): ChatConversationViewNode | null {
  return (agentRunDefinition.buildViewNode?.(ctx) ?? null) as ChatConversationViewNode | null
}

const noPrevious = { previous: () => undefined }

function agentCall(callId: string, args: object, name = 'Agent'): SessionEvent {
  return at(1, 'tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) })
}

describe('agentRunDefinition', () => {
  it('Agent 的 tool/call 开启运行态节点，从参数解析 description/prompt/subagent_type', () => {
    const event = agentCall('call-1', { description: 'Research foo', prompt: 'Find foo', subagent_type: 'Explore' })
    const matched = agentRunDefinition.match(event)
    expect(matched).toEqual({ id: 'call-1', role: 'start' })

    const start = startMatch(event)
    const state = agentRunDefinition.start(ctxStub('call-1'), start, noPrevious)
    const node = build(withState(ctxStub('call-1', start), state))
    expect(node).not.toBeNull()
    expect(node?.kind).toBe(AGENT_RUN_KIND)
    expect(node?.target).toBe('chat')
    expect(node?.visibility).toBe('hidden')
    const data = node?.data as AgentRunData
    expect(data).toMatchObject({
      callId: 'call-1',
      toolName: 'Agent',
      description: 'Research foo',
      prompt: 'Find foo',
      subagentType: 'Explore',
      status: 'running',
      texts: [],
    })
  })

  it('旧名 Task 的 tool/call 同样开启节点；非 Agent 工具不匹配', () => {
    const task = agentCall('call-2', { description: 'd', prompt: 'p' }, 'Task')
    expect(agentRunDefinition.match(task)).toEqual({ id: 'call-2', role: 'start' })
    const bash = agentCall('call-3', { command: 'ls' }, 'Bash')
    expect(agentRunDefinition.match(bash)).toBeNull()
    expect(agentRunDefinition.match(at(2, 'todo/write', { todos: [] }))).toBeNull()
  })

  it('agent-progress 刷新进度（latest wins），agent-text 追加叙述块', () => {
    const event = agentCall('call-1', { description: 'Research foo', prompt: 'Find foo' })
    const start = startMatch(event)
    const base = ctxStub('call-1', start)
    let state = agentRunDefinition.start(ctxStub('call-1'), start, noPrevious)
    state = agentRunDefinition.update(withState(base, state), updateMatch(at(2, 'claude-code/agent-progress', {
      callId: 'call-1', taskId: 'task-1', totalTokens: 1234, toolUses: 3, durationMs: 42000, lastToolName: 'Read',
    })))
    state = agentRunDefinition.update(withState(base, state), updateMatch(at(3, 'claude-code/agent-progress', {
      callId: 'call-1', taskId: 'task-1', totalTokens: 2000, toolUses: 4, durationMs: 50000,
    })))
    state = agentRunDefinition.update(withState(base, state), updateMatch(at(4, 'claude-code/agent-text', {
      callId: 'call-1', blocks: [{ type: 'text', text: 'working' }],
    })))
    state = agentRunDefinition.update(withState(base, state), updateMatch(at(5, 'claude-code/agent-text', {
      callId: 'call-1', blocks: [{ type: 'reasoning', text: 'thinking' }],
    })))

    const data = build(withState(base, state))?.data as AgentRunData
    expect(data.status).toBe('running')
    expect(data.progress).toEqual({ totalTokens: 2000, toolUses: 4, durationMs: 50000 })
    expect(data.texts).toEqual([
      { type: 'text', text: 'working' },
      { type: 'reasoning', text: 'thinking' },
    ])
  })

  it('agent-end 落定终态、摘要与用量', () => {
    const event = agentCall('call-1', { description: 'Research foo', prompt: 'Find foo' })
    const start = startMatch(event)
    const base = ctxStub('call-1', start)
    let state = agentRunDefinition.start(ctxStub('call-1'), start, noPrevious)
    state = agentRunDefinition.update(withState(base, state), updateMatch(at(2, 'claude-code/agent-end', {
      callId: 'call-1', taskId: 'task-1', status: 'completed', summary: 'Found foo',
      totalTokens: 2000, toolUses: 4, durationMs: 50000,
    })))
    const data = build(withState(base, state))?.data as AgentRunData
    expect(data).toMatchObject({
      status: 'completed',
      summary: 'Found foo',
      progress: { totalTokens: 2000, toolUses: 4, durationMs: 50000 },
    })
  })

  it('缺 start 的上下文不产出节点（跨窗口迟到的更新）', () => {
    const node = build(withState(ctxStub('call-ghost'), {
      toolName: 'Agent', description: 'd', status: 'running', texts: [],
    }))
    expect(node).toBeNull()
  })
})
