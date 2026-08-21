// @vitest-environment jsdom
/**
 * AgentRunCard：keyed `tool.call.toolview` 的 Agent/Task 卡片。调用参数与结果
 * 来自 owner 的 block；实时进度、终态与叙述流来自 hidden 的
 * `claude-code-agent-run` 数据节点（useSession 按 key 查询）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ConversationSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { AgentRunCard, type AgentRunCardProps } from '../src/client/AgentRunCard'
import { AGENT_RUN_KIND, agentRunNodeKey, type AgentRunData } from '../src/client/agent-run-definition'
import { zhAgent } from '../src/client/locales'

afterEach(cleanup)

const t: AgentRunCardProps['t'] = ((key: string, params?: Record<string, unknown>) => {
  const template = zhAgent[key as keyof typeof zhAgent] as string
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as AgentRunCardProps['t']

function runBlock(callId: string, args: object = { description: 'Research foo', prompt: 'Find foo' }): ToolCallBlock {
  return {
    callId, name: 'Agent', argsRaw: JSON.stringify(args),
    turn: 1, step: 1, time: 1000, callView: null, subCalls: [],
  }
}

function settleBlock(
  callId: string,
  content: string,
  over: { isError?: boolean; meta?: unknown; args?: object } = {},
): ToolCallBlock {
  const args = over.args ?? { description: 'Research foo', prompt: 'Find foo' }
  return {
    kind: 'tool-result', seq: 5, time: 2000, callId,
    call: { name: 'Agent', argsRaw: JSON.stringify(args) }, callTime: 1000,
    content: [{ type: 'text', text: content }],
    isError: over.isError ?? false,
    ...(over.meta === undefined ? {} : { meta: over.meta }),
    callView: null, resultView: null, subCalls: [],
  } as ToolCallBlock
}

function useSessionWith(run: AgentRunData | undefined, callId: string): SnapshotSelectorHook<ConversationSnapshot> {
  return ((select: (s: ConversationSnapshot) => unknown) => select({
    chat: {
      nodes: {
        get: (key: string) => {
          if (run === undefined || key !== agentRunNodeKey(callId)) return undefined
          return {
            key, kind: AGENT_RUN_KIND, id: run.callId, target: 'chat',
            anchorSeq: 1, location: { kind: 'unresolved' }, visibility: 'hidden', data: run,
          }
        },
      },
    },
  } as unknown as ConversationSnapshot)) as SnapshotSelectorHook<ConversationSnapshot>
}

function bench(block: ToolCallBlock, run?: AgentRunData) {
  const props = {
    callId: block.callId,
    toolName: 'Agent',
    block,
    openFile: () => {},
    useSession: useSessionWith(run, block.callId),
    sessionId: 's1',
    useProjection: undefined,
    t,
  } as unknown as AgentRunCardProps
  return render(<AgentRunCard {...props} />)
}

describe('AgentRunCard', () => {
  it('运行中：标题、description 与实时进度指标', () => {
    bench(runBlock('call-1'), {
      callId: 'call-1', toolName: 'Agent', description: 'Research foo', prompt: 'Find foo',
      status: 'running', progress: { totalTokens: 2000, toolUses: 4, durationMs: 50000 }, texts: [],
    })
    expect(screen.getByText('子代理')).toBeTruthy()
    expect(screen.getByText('Research foo')).toBeTruthy()
    expect(screen.getByText('2K tok · 4 次调用 · 0:50')).toBeTruthy()
    expect(screen.getByText('运行中')).toBeTruthy()
  })

  it('同步完成：展示结果报告与 meta 统计', () => {
    bench(settleBlock('call-1', '最终报告：找到了 foo', {
      meta: {
        agentId: 'a1', status: 'completed', totalTokens: 2000, totalToolUseCount: 4, totalDurationMs: 50000,
      },
    }))
    expect(screen.getByText('已完成')).toBeTruthy()
    expect(screen.getByText('2K tok · 4 次调用 · 0:50')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('最终报告：找到了 foo')).toBeTruthy()
  })

  it('后台完成：async_launched 后由数据节点的 agent-end 落定，展示 summary', () => {
    bench(
      settleBlock('call-1', '已在后台启动', {
        meta: { agentId: 'a1', status: 'async_launched', description: 'Research foo', prompt: 'Find foo', outputFile: '/tmp/o' },
      }),
      {
        callId: 'call-1', toolName: 'Agent', description: 'Research foo', prompt: 'Find foo',
        status: 'completed', summary: 'Found foo',
        progress: { totalTokens: 3000, toolUses: 6, durationMs: 62000 }, texts: [],
      },
    )
    expect(screen.getByText('已完成')).toBeTruthy()
    expect(screen.getByText('3K tok · 6 次调用 · 1:02')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('Found foo')).toBeTruthy()
    // 后台占位文本不作为报告展示
    expect(screen.queryByText('已在后台启动')).toBeNull()
  })

  it('失败：错误状态与结果首行', () => {
    bench(settleBlock('call-1', '权限不足\n无法读取', { isError: true }))
    expect(screen.getByText('失败')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText(/权限不足/)).toBeTruthy()
  })

  it('已停止：回合收尾补发的 stopped 落定', () => {
    bench(runBlock('call-1'), {
      callId: 'call-1', toolName: 'Agent', description: 'Research foo', prompt: 'Find foo',
      status: 'stopped', texts: [],
    })
    expect(screen.getByText('已停止')).toBeTruthy()
  })

  it('数据节点缺失时降级为 block 自身信息（参数解析 + 结果文本）', () => {
    bench(settleBlock('call-9', 'plain report', { args: { description: 'Fallback desc', prompt: 'p' } }))
    expect(screen.getByText('Fallback desc')).toBeTruthy()
    expect(screen.getByText('已完成')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('plain report')).toBeTruthy()
  })

  it('展开后展示子 agent 叙述流（text 与 reasoning 块）', () => {
    bench(runBlock('call-1'), {
      callId: 'call-1', toolName: 'Agent', description: 'Research foo', prompt: 'Find foo',
      status: 'running',
      texts: [
        { type: 'text', text: 'working on it' },
        { type: 'reasoning', text: 'plan first' },
      ],
    })
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('working on it')).toBeTruthy()
    expect(screen.getByText('plan first')).toBeTruthy()
  })
})
