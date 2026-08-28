/**
 * Claude Code 内核回合驱动器的 subagent 投影：带 `parent_tool_use_id` 的 SDK
 * 消息必须折叠为对应 Agent 调用下的 `tool/code-dispatch-*` 事件（嵌套执行树），
 * 绝不作为主会话的顶层 assistant/message、tool/call、step 事件泄漏；task 生命
 * 周期消息投影为 `claude-code/agent-*` 事件，驱动 Agent 卡片的进度与终态。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TurnDriverDecision, TurnDriverHost } from '@deepseek-ai/dsh-turn-driver'
import { runClaudeCodeTurn } from '../src/host/driver'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: queryMock,
  forkSession: vi.fn(),
}))

/** 构造一个脚本化的 SDK Query：依次产出消息，可关闭。 */
function scriptQuery(messages: unknown[]): AsyncIterable<unknown> & { close(): void } {
  return {
    async * [Symbol.asyncIterator]() {
      for (const message of messages) yield message
    },
    close: () => {},
  }
}

interface DriverRun {
  host: TurnDriverHost
  decision: TurnDriverDecision
  deps: { ctx: Context; cache: WeakMap<Agent, string>; gatewayBaseURL: string }
  ctx: Context
}

async function harness(sessionId: string): Promise<DriverRun> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  const session = (ctx.sessions as unknown as SessionStore).create(SessionId(sessionId))
  session.append('turn/start', { turn: 1 })
  const host: TurnDriverHost = {
    agent: {} as Agent,
    ctx,
    session,
    setStep: () => {},
  }
  const decision: TurnDriverDecision = {
    turn: 1,
    step: 1,
    route: { provider: 'mock', model: 'mock' },
    claimed: [createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })],
    assembly: { sections: [], contexts: [], tools: [], variables: {} },
    signal: new AbortController().signal,
  }
  return { host, decision, deps: { ctx, cache: new WeakMap(), gatewayBaseURL: 'http://127.0.0.1:1' }, ctx }
}

async function runTurn(run: DriverRun): Promise<void> {
  const outcome = await runClaudeCodeTurn(run.host, run.decision, run.deps)
  run.host.session.append('turn/end', { turn: 1, reason: outcome.endReason })
}

/** 主线 assistant 消息：一次 Agent 工具调用。 */
function mainAgentCall(callId: string, description = 'Research foo'): unknown {
  return {
    type: 'assistant',
    parent_tool_use_id: null,
    uuid: 'u-main-agent',
    session_id: 'claude-1',
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: callId,
        name: 'Agent',
        input: { description, prompt: 'Find foo', subagent_type: 'Explore' },
      }],
    },
  }
}

/** 子 agent 的 assistant 消息（parent_tool_use_id 指向其父调用）。 */
function subAssistant(parentToolUseId: string, blocks: unknown[], uuid: string): unknown {
  return {
    type: 'assistant',
    parent_tool_use_id: parentToolUseId,
    uuid,
    session_id: 'claude-1',
    message: { role: 'assistant', content: blocks },
  }
}

/** 子 agent 的 user 消息（tool_result 回包）。 */
function subUser(parentToolUseId: string, blocks: unknown[], uuid: string): unknown {
  return {
    type: 'user',
    parent_tool_use_id: parentToolUseId,
    uuid,
    session_id: 'claude-1',
    message: { role: 'user', content: blocks },
  }
}

function resultMessage(): unknown {
  return { type: 'result', subtype: 'success', is_error: false, session_id: 'claude-1', uuid: 'u-result' }
}

/** system/task_started：登记 taskId 与 Agent 调用的关联。 */
function taskStarted(taskId: string, toolUseId: string, uuid: string): unknown {
  return {
    type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId,
    description: 'Research foo', subagent_type: 'Explore', uuid, session_id: 'claude-1',
  }
}

describe('claude-code driver subagent projection', () => {
  it('把子 agent 的 tool_use/tool_result 折叠为 root Agent 调用下的 code-dispatch 事件', async () => {
    const run = await harness('drv-dispatch')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      subAssistant('call-agent-1', [
        { type: 'tool_use', id: 'call-read-1', name: 'Read', input: { file_path: '/x.ts' } },
      ], 'u-sub-1'),
      subUser('call-agent-1', [
        { type: 'tool_result', tool_use_id: 'call-read-1', content: 'file text' },
      ], 'u-sub-2'),
      {
        type: 'user', parent_tool_use_id: null, uuid: 'u-main-result', session_id: 'claude-1',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-agent-1', content: 'agent report' }] },
      },
      resultMessage(),
    ]))
    await runTurn(run)

    const events = run.host.session.events
    const start = events.find(event => event.type === 'tool/code-dispatch-start')
    expect(start?.type).toBe('tool/code-dispatch-start')
    if (start?.type !== 'tool/code-dispatch-start') throw new Error('unreachable')
    expect(start.data).toMatchObject({
      rootCallId: 'call-agent-1',
      parentCallId: 'call-agent-1',
      subCallId: 'call-read-1',
      name: 'Read',
      arguments: { file_path: '/x.ts' },
    })

    const settle = events.find(event => event.type === 'tool/code-dispatch')
    expect(settle?.type).toBe('tool/code-dispatch')
    if (settle?.type !== 'tool/code-dispatch') throw new Error('unreachable')
    expect(settle.data).toMatchObject({
      rootCallId: 'call-agent-1',
      parentCallId: 'call-agent-1',
      subCallId: 'call-read-1',
      isError: false,
      content: [{ type: 'text', text: 'file text' }],
    })
    await run.ctx.fiber.dispose()
  })

  it('子 agent 的内部调用不作为主 transcript 的顶层事件泄漏', async () => {
    const run = await harness('drv-clean')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      subAssistant('call-agent-1', [
        { type: 'text', text: 'inspecting' },
        { type: 'tool_use', id: 'call-read-1', name: 'Read', input: { file_path: '/x.ts' } },
      ], 'u-sub-1'),
      subUser('call-agent-1', [
        { type: 'tool_result', tool_use_id: 'call-read-1', content: 'file text' },
      ], 'u-sub-2'),
      resultMessage(),
    ]))
    await runTurn(run)

    const events = run.host.session.events
    // 子 agent 的调用不得成为顶层 tool/call
    expect(events.some(event =>
      event.type === 'tool/call' && String(event.data.callId) === 'call-read-1')).toBe(false)
    // 子 agent 的 assistant 文本不得进入主 transcript
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      const text = event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => (block as { text: string }).text)
        .join('')
      expect(text).not.toContain('inspecting')
    }
    // 主线 step 数不被子 agent 消息推高：只有初始 step
    const stepStarts = events.filter(event => event.type === 'step/start')
    expect(stepStarts).toHaveLength(1)
    await run.ctx.fiber.dispose()
  })

  it('嵌套子 agent（Agent 套 Agent）的内部调用沿父链归入同一 root', async () => {
    const run = await harness('drv-nested')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      // 深度 1：子 agent 内部再调一个 Agent（内层 Agent 调用）
      subAssistant('call-agent-1', [
        { type: 'tool_use', id: 'call-agent-2', name: 'Agent', input: { description: 'inner', prompt: 'inner work' } },
      ], 'u-sub-1'),
      // 深度 2：内层 Agent 的 Read 调用，parent 是内层 Agent 调用
      subAssistant('call-agent-2', [
        { type: 'tool_use', id: 'call-read-2', name: 'Read', input: { file_path: '/y.ts' } },
      ], 'u-sub-2'),
      subUser('call-agent-2', [
        { type: 'tool_result', tool_use_id: 'call-read-2', content: 'y' },
      ], 'u-sub-3'),
      resultMessage(),
    ]))
    await runTurn(run)

    const starts = run.host.session.events.filter(event => event.type === 'tool/code-dispatch-start')
    const inner = starts.find(event =>
      event.type === 'tool/code-dispatch-start' && String(event.data.subCallId) === 'call-agent-2')
    const leaf = starts.find(event =>
      event.type === 'tool/code-dispatch-start' && String(event.data.subCallId) === 'call-read-2')
    if (inner?.type !== 'tool/code-dispatch-start' || leaf?.type !== 'tool/code-dispatch-start') {
      throw new Error('missing dispatch starts')
    }
    // 内层 Agent 调用挂在外层 Agent 调用下；深度 2 的 Read 以它为 parent、同一 root
    expect(inner.data).toMatchObject({ rootCallId: 'call-agent-1', parentCallId: 'call-agent-1' })
    expect(leaf.data).toMatchObject({ rootCallId: 'call-agent-1', parentCallId: 'call-agent-2' })
    await run.ctx.fiber.dispose()
  })

  it('task_progress 投影为 claude-code/agent-progress（经 tool_use_id 或 taskId 关联）', async () => {
    const run = await harness('drv-progress')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      taskStarted('task-1', 'call-agent-1', 'u-t1'),
      // 第一条带 tool_use_id，第二条只靠 taskId 关联
      {
        type: 'system', subtype: 'task_progress', task_id: 'task-1', tool_use_id: 'call-agent-1',
        description: 'Research foo', usage: { total_tokens: 1234, tool_uses: 3, duration_ms: 42000 },
        last_tool_name: 'Read', uuid: 'u-t2', session_id: 'claude-1',
      },
      {
        type: 'system', subtype: 'task_progress', task_id: 'task-1',
        description: 'Research foo', usage: { total_tokens: 2000, tool_uses: 4, duration_ms: 50000 },
        uuid: 'u-t3', session_id: 'claude-1',
      },
      // 未知 task 的进度被静默跳过
      {
        type: 'system', subtype: 'task_progress', task_id: 'task-ghost',
        description: 'ghost', usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 },
        uuid: 'u-t4', session_id: 'claude-1',
      },
      resultMessage(),
    ]))
    await runTurn(run)

    const progress = run.host.session.events.filter(event => event.type === 'claude-code/agent-progress')
    expect(progress).toHaveLength(2)
    if (progress[0]?.type !== 'claude-code/agent-progress' || progress[1]?.type !== 'claude-code/agent-progress') {
      throw new Error('unreachable')
    }
    expect(progress[0].data).toMatchObject({
      callId: 'call-agent-1', taskId: 'task-1',
      totalTokens: 1234, toolUses: 3, durationMs: 42000, lastToolName: 'Read',
    })
    expect(progress[1].data).toMatchObject({
      callId: 'call-agent-1', totalTokens: 2000, toolUses: 4, durationMs: 50000,
    })
    await run.ctx.fiber.dispose()
  })

  it('task_notification 投影为 claude-code/agent-end 终态事件', async () => {
    const run = await harness('drv-end')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      taskStarted('task-1', 'call-agent-1', 'u-t1'),
      {
        type: 'system', subtype: 'task_notification', task_id: 'task-1', tool_use_id: 'call-agent-1',
        status: 'completed', output_file: '/tmp/out', summary: 'Found foo',
        usage: { total_tokens: 2000, tool_uses: 4, duration_ms: 50000 },
        uuid: 'u-t2', session_id: 'claude-1',
      },
      resultMessage(),
    ]))
    await runTurn(run)

    const ends = run.host.session.events.filter(event => event.type === 'claude-code/agent-end')
    expect(ends).toHaveLength(1)
    if (ends[0]?.type !== 'claude-code/agent-end') throw new Error('unreachable')
    expect(ends[0].data).toMatchObject({
      callId: 'call-agent-1', taskId: 'task-1', status: 'completed', summary: 'Found foo',
      totalTokens: 2000, toolUses: 4, durationMs: 50000,
    })
    await run.ctx.fiber.dispose()
  })

  it('主线 Agent 调用的 tool/result 附带 tool_use_result 作为 meta', async () => {
    const run = await harness('drv-meta')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      {
        type: 'user', parent_tool_use_id: null, uuid: 'u-main-result', session_id: 'claude-1',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-agent-1', content: 'agent report' }] },
        tool_use_result: {
          agentId: 'a1', status: 'completed', prompt: 'Find foo',
          content: [{ type: 'text', text: 'report' }],
          totalToolUseCount: 4, totalDurationMs: 50000, totalTokens: 2000,
        },
      },
      resultMessage(),
    ]))
    await runTurn(run)

    const result = run.host.session.events.find(event =>
      event.type === 'tool/result' && String(event.data.message.source.callId) === 'call-agent-1')
    if (result?.type !== 'tool/result') throw new Error('missing root result')
    expect(result.data.meta).toMatchObject({ agentId: 'a1', status: 'completed', totalTokens: 2000 })
    await run.ctx.fiber.dispose()
  })

  it('深度 1 的子 agent 文本/思考块投影为 claude-code/agent-text；更深的丢弃', async () => {
    const run = await harness('drv-text')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      subAssistant('call-agent-1', [
        { type: 'text', text: 'working on it' },
        { type: 'thinking', thinking: 'plan first' },
      ], 'u-sub-1'),
      // 深度 2 的文本：parent 是内层 Agent 调用，不并入 root 面板
      subAssistant('call-agent-1', [
        { type: 'tool_use', id: 'call-agent-2', name: 'Agent', input: { description: 'inner', prompt: 'p' } },
      ], 'u-sub-2'),
      subAssistant('call-agent-2', [{ type: 'text', text: 'deep text' }], 'u-sub-3'),
      resultMessage(),
    ]))
    await runTurn(run)

    const texts = run.host.session.events.filter(event => event.type === 'claude-code/agent-text')
    expect(texts).toHaveLength(1)
    if (texts[0]?.type !== 'claude-code/agent-text') throw new Error('unreachable')
    expect(texts[0].data.callId).toBe('call-agent-1')
    expect(texts[0].data.blocks).toEqual([
      { type: 'text', text: 'working on it' },
      { type: 'reasoning', text: 'plan first' },
    ])
    await run.ctx.fiber.dispose()
  })

  it('经内联 settings 的 env 把 SDK 钉在网关上，抵御用户 settings.json 的 env 改写', async () => {
    const run = await harness('drv-env-pin')
    queryMock.mockReturnValue(scriptQuery([resultMessage()]))
    await runTurn(run)

    const args = queryMock.mock.calls[0]?.[0] as {
      options?: { settings?: { env?: Record<string, string> }; env?: Record<string, string> }
    }
    // flag 层内联 settings：优先级高于用户 settings.json 的 env 块
    expect(args.options?.settings?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:1')
    expect(args.options?.settings?.env?.ANTHROPIC_CUSTOM_HEADERS).toBe('x-dsh-provider: mock')
    expect(args.options?.settings?.env?.ANTHROPIC_AUTH_TOKEN).toBe('dsh-gateway-managed')
    // 子智能体模型钉死为继承主循环模型，抵御用户 env 里的 CLAUDE_CODE_SUBAGENT_MODEL
    expect(args.options?.settings?.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('inherit')
    // 进程环境覆盖依旧保留，且绝不携带真实凭据
    expect(args.options?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:1')
    expect(args.options?.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('inherit')
    expect(args.options?.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(args.options?.env?.ANTHROPIC_API_KEY).toBeUndefined()
    await run.ctx.fiber.dispose()
  })

  it('回合收尾时对未终结的 task 补发 agent-end stopped', async () => {
    const run = await harness('drv-stopped')
    queryMock.mockReturnValue(scriptQuery([
      mainAgentCall('call-agent-1'),
      taskStarted('task-1', 'call-agent-1', 'u-t1'),
      // 无 task_notification：回合结束（SDK 子进程随查询关闭，后台任务随之终止）
      resultMessage(),
    ]))
    await runTurn(run)

    const ends = run.host.session.events.filter(event => event.type === 'claude-code/agent-end')
    expect(ends).toHaveLength(1)
    if (ends[0]?.type !== 'claude-code/agent-end') throw new Error('unreachable')
    expect(ends[0].data).toMatchObject({ callId: 'call-agent-1', taskId: 'task-1', status: 'stopped' })
    // 补发发生在 turn/end 之前（仍在打开的回合内）
    const endIndex = run.host.session.events.findIndex(event => event.type === 'claude-code/agent-end')
    const turnEndIndex = run.host.session.events.findIndex(event => event.type === 'turn/end')
    expect(endIndex).toBeGreaterThan(-1)
    expect(turnEndIndex).toBeGreaterThan(endIndex)
    await run.ctx.fiber.dispose()
  })
})
