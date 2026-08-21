import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { TURN_DRIVER_EVENT } from '@deepseek-ai/dsh-turn-driver'
// kernel/select 的 SessionEventMap 增强来自 src/host/default-kernel
// （经下方 ./kernel 传递性引入）。
import { applyKernelClaim } from '../src/host/kernel'

/** 带显式内核事件（或没有内核事件的空会话）的会话。 */
function sessionWithKernel(selected: 'deepseek' | 'claude-code' | undefined): Session {
  const session = Session.create(SessionId('claim'))
  if (selected !== undefined) session.append('kernel/select', { kernel: selected })
  return session
}

function makePayload(session: Session) {
  return {
    agent: {} as never,
    host: { session } as never,
    decision: {
      turn: 1, step: 1,
      route: { provider: 'p', model: 'm' },
      claimed: [], assembly: {} as never, signal: new AbortController().signal,
    },
  }
}

function invoke(ctx: Context, session: Session) {
  return ctx.waterfall({} as never, TURN_DRIVER_EVENT, makePayload(session), async () => undefined as never)
}

function harness(defaultKernel: 'deepseek' | 'claude-code' = 'deepseek'): Context {
  const ctx = new Context()
  ctx.provide('llm', {})
  ctx.provide('webServer', { port: 1234 })
  ctx.provide('agentDefaultKernel', { currentSelection: () => defaultKernel })
  return ctx
}

it('claims a session whose kernel event selects claude-code', async () => {
  const ctx = harness('deepseek')
  applyKernelClaim(ctx, { mode: 'auto' })
  const driver = await invoke(ctx, sessionWithKernel('claude-code'))
  expect(typeof driver).toBe('function')
})

it('claims a blank session when the default kernel is claude-code', async () => {
  const ctx = harness('claude-code')
  applyKernelClaim(ctx, { mode: 'auto' })
  const driver = await invoke(ctx, sessionWithKernel(undefined))
  expect(typeof driver).toBe('function')
})

it('delegates a blank session when the default kernel is deepseek', async () => {
  const ctx = harness('deepseek')
  applyKernelClaim(ctx, { mode: 'auto' })
  expect(await invoke(ctx, sessionWithKernel(undefined))).toBeUndefined()
})

it('delegates when the session kernel is deepseek, ignoring the default', async () => {
  const ctx = harness('claude-code')
  applyKernelClaim(ctx, { mode: 'auto' })
  expect(await invoke(ctx, sessionWithKernel('deepseek'))).toBeUndefined()
})

it('throws when webServer has no port and no gatewayBaseURL', async () => {
  const ctx = new Context()
  ctx.provide('llm', {})
  ctx.provide('webServer', { port: NaN })
  ctx.provide('agentDefaultKernel', { currentSelection: () => 'deepseek' as const })
  applyKernelClaim(ctx, { mode: 'auto' })
  await expect(invoke(ctx, sessionWithKernel('claude-code')))
    .rejects.toThrow('dsh-claude-code-agent: webServer has no listening port and no gatewayBaseURL is configured')
})

it('delegates when mode is off', async () => {
  const ctx = harness('deepseek')
  applyKernelClaim(ctx, { mode: 'off' })
  expect(await invoke(ctx, sessionWithKernel('claude-code'))).toBeUndefined()
})
