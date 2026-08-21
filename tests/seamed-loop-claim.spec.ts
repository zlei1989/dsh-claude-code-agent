/** Vendored agent-loop 与内核路由的端到端集成（假 driver，不触碰 Claude Agent SDK）。*/
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { TURN_DRIVER_EVENT } from '@deepseek-ai/dsh-turn-driver'
import type { TurnBodyOutcome, TurnDriverDecision } from '@deepseek-ai/dsh-turn-driver'
import { provideDefaultKernel, resolveSessionKernel } from '../src/host/default-kernel'
import { MockAdapter, textResponse } from './mock-adapter'

async function harness(adapter: MockAdapter, defaultKernel: 'deepseek' | 'claude-code' = 'deepseek'): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  provideDefaultKernel(ctx, defaultKernel)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/** 与 src/host/kernel.ts 同一语调的路由器（假 driver 捕获 decision）。*/
function kernelRouter(ctx: Context, runs: TurnDriverDecision[]): void {
  ctx.on(TURN_DRIVER_EVENT, async (payload, next) => {
    const kernel = resolveSessionKernel(payload.host.session) ?? ctx.agentDefaultKernel.currentSelection()
    if (kernel !== 'claude-code') return next()
    return async (_host, decision): Promise<TurnBodyOutcome> => {
      runs.push(decision)
      return { endReason: { kind: 'completed' }, stop: false }
    }
  })
}

function wake(agent: Agent): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
}

describe('vendored agent-loop kernel routing', () => {
  it('hands the turn to the claiming driver for a claude-code session', async () => {
    const adapter = new MockAdapter([textResponse('native')])
    const ctx = await harness(adapter)
    const runs: TurnDriverDecision[] = []
    kernelRouter(ctx, runs)
    const agent = ctx.agentLoop.create(SessionId('seam-claim'), { provider: 'mock', model: 'mock' })
    agent.session.append('kernel/select', { kernel: 'claude-code' })
    wake(agent)
    await waitForIdle(ctx, agent)
    expect(runs).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
    expect(agent.session.events.some(e => e.type === 'assistant/message')).toBe(false)
    expect(agent.session.events.at(-1)?.type).toBe('turn/end')
    await ctx.fiber.dispose()
  })

  it('runs the native step for a deepseek session', async () => {
    const adapter = new MockAdapter([textResponse('hello')])
    const ctx = await harness(adapter)
    const runs: TurnDriverDecision[] = []
    kernelRouter(ctx, runs)
    const agent = ctx.agentLoop.create(SessionId('seam-native'), { provider: 'mock', model: 'mock' })
    wake(agent)
    await waitForIdle(ctx, agent)
    expect(runs).toHaveLength(0)
    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.events.some(e => e.type === 'assistant/message')).toBe(true)
    await ctx.fiber.dispose()
  })

  it('claims a blank session when the host default kernel is claude-code', async () => {
    const adapter = new MockAdapter([textResponse('native')])
    const ctx = await harness(adapter, 'claude-code')
    const runs: TurnDriverDecision[] = []
    kernelRouter(ctx, runs)
    const agent = ctx.agentLoop.create(SessionId('seam-default'), { provider: 'mock', model: 'mock' })
    wake(agent)
    await waitForIdle(ctx, agent)
    expect(runs).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})
