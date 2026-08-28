/**
 * Claude Code 会话 id 的续接（resume）/派生（fork）决策：同进程内经 WeakMap 缓存
 * 续接；重启恢复的普通会话直接 resume 自己上一进程记录的 id；派生会话仅对继承自
 * 父会话的 id 调用 forkSession，重启后继续派生会话时 resume 自己的 fork id。
 * 边界依据是持久的 `header.seedLength`（fork 谱系边界），而非进程内构造事实
 * `firstLiveSeq`——重启恢复时整个存储日志都是 seed，后者会把"自己的历史"误判为
 * 继承自父。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TurnDriverDecision, TurnDriverHost } from '@deepseek-ai/dsh-turn-driver'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { runClaudeCodeTurn } from '../src/host/driver'

const { queryMock, forkMock } = vi.hoisted(() => ({ queryMock: vi.fn(), forkMock: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: queryMock,
  forkSession: forkMock,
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

/** 一条成功的 result 消息，携带指定的 Claude 会话 id。 */
function resultMessage(sessionId: string): unknown {
  return { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, uuid: 'u-result' }
}

interface ResumeRun {
  ctx: Context
  store: SessionStore
  cache: WeakMap<Agent, string>
}

async function harness(): Promise<ResumeRun> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  return { ctx, store: ctx.sessions as unknown as SessionStore, cache: new WeakMap() }
}

function makeDecision(turn: number): TurnDriverDecision {
  return {
    turn,
    step: 1,
    route: { provider: 'mock', model: 'mock' },
    claimed: [createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })],
    assembly: { sections: [], contexts: [], tools: [], variables: {} },
    signal: new AbortController().signal,
  }
}

/** 在指定会话上跑一个回合；返回本回合 query 收到的 options。 */
async function runTurn(run: ResumeRun, session: Session, agent: Agent, turn: number): Promise<Options> {
  session.append('turn/start', { turn })
  const host: TurnDriverHost = { agent, ctx: run.ctx, session, setStep: () => {} }
  const outcome = await runClaudeCodeTurn(host, makeDecision(turn), {
    ctx: run.ctx,
    cache: run.cache,
    gatewayBaseURL: 'http://127.0.0.1:1',
  })
  session.append('turn/end', { turn, reason: outcome.endReason })
  const calls = queryMock.mock.calls
  const options = (calls[calls.length - 1]?.[0] as { options?: Options } | undefined)?.options
  if (options === undefined) throw new Error('query was not called')
  return options
}

/** 记录一条 Claude 会话 id（与驱动器写入的事件同形）。 */
function appendClaudeSession(session: Session, sessionId: string): void {
  session.append('claude-code/session', { sessionId })
}

describe('claude-code 会话 id 续接决策', () => {
  // 每个用例独立装配 query/fork 的返回值与调用记录，互不泄漏。
  beforeEach(() => {
    queryMock.mockReset()
    forkMock.mockReset()
  })

  it('新建会话：不 resume、不 fork，由 SDK 生成新会话 id', async () => {
    const run = await harness()
    queryMock.mockReturnValue(scriptQuery([resultMessage('claude-new')]))
    const session = run.store.create(SessionId('resume-new'))
    const options = await runTurn(run, session, {} as Agent, 1)
    expect(options.resume).toBeUndefined()
    expect(forkMock).not.toHaveBeenCalled()
  })

  it('同进程内的下一回合：经缓存 resume 同一 Claude 会话 id', async () => {
    const run = await harness()
    queryMock.mockReturnValue(scriptQuery([resultMessage('claude-1')]))
    const session = run.store.create(SessionId('resume-same-process'))
    const agent = {} as Agent
    await runTurn(run, session, agent, 1)
    const options = await runTurn(run, session, agent, 2)
    expect(options.resume).toBe('claude-1')
    expect(forkMock).not.toHaveBeenCalled()
  })

  it('重启恢复的普通会话：直接 resume 自己上一进程记录的 id，不 fork', async () => {
    const run = await harness()
    queryMock.mockReturnValue(scriptQuery([resultMessage('claude-old')]))
    // 上一进程：会话跑过回合，记录了 Claude 会话 id。
    const before = run.store.create(SessionId('resume-plain'))
    before.append('turn/start', { turn: 1 })
    appendClaudeSession(before, 'claude-old')
    before.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // 模拟进程重启：以存储日志为 seed 恢复会话。
    const restored = Session.fromRestore(before.id, before.events, before.header)
    const options = await runTurn(run, restored, {} as Agent, 2)
    expect(options.resume).toBe('claude-old')
    expect(forkMock).not.toHaveBeenCalled()
  })

  it('派生会话的首回合：fork 父会话的 Claude 会话并 resume 派生 id', async () => {
    const run = await harness()
    forkMock.mockResolvedValue({ sessionId: 'claude-forked' })
    queryMock.mockReturnValue(scriptQuery([resultMessage('claude-forked')]))
    const parent = run.store.create(SessionId('resume-parent'))
    parent.append('turn/start', { turn: 1 })
    appendClaudeSession(parent, 'claude-parent')
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const child = run.store.fork(parent)
    const options = await runTurn(run, child, {} as Agent, 1)
    expect(forkMock).toHaveBeenCalledWith('claude-parent')
    expect(options.resume).toBe('claude-forked')
  })

  it('重启恢复的派生会话：直接 resume 自己的 fork id，不再重复 fork', async () => {
    const run = await harness()
    queryMock.mockReturnValue(scriptQuery([resultMessage('claude-child-forked')]))
    const parent = run.store.create(SessionId('resume-refork-parent'))
    parent.append('turn/start', { turn: 1 })
    appendClaudeSession(parent, 'claude-parent')
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // 上一进程：派生子会话已跑过回合，记录了自己的 fork id。
    const child = run.store.fork(parent)
    child.append('turn/start', { turn: 1 })
    appendClaudeSession(child, 'claude-child-forked')
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // 模拟进程重启。
    const restored = Session.fromRestore(child.id, child.events, child.header)
    const options = await runTurn(run, restored, {} as Agent, 2)
    expect(forkMock).not.toHaveBeenCalled()
    expect(options.resume).toBe('claude-child-forked')
  })

  it('派生会话 fork 失败：降级为全新会话并留痕，回合继续', async () => {
    const run = await harness()
    forkMock.mockRejectedValue(new Error('parent transcript gone'))
    queryMock.mockReturnValue(scriptQuery([resultMessage('claude-fresh')]))
    const parent = run.store.create(SessionId('resume-forkfail-parent'))
    parent.append('turn/start', { turn: 1 })
    appendClaudeSession(parent, 'claude-parent')
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const child = run.store.fork(parent)
    const options = await runTurn(run, child, {} as Agent, 1)
    expect(forkMock).toHaveBeenCalledWith('claude-parent')
    expect(options.resume).toBeUndefined()
  })
})
