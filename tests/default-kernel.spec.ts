/** 内联默认内核服务：组合条目、settings 分层、会话日志内核解析。*/
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import {
  AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, DEFAULT_KERNEL,
  provideDefaultKernel, resolveSessionKernel,
} from '../src/host/default-kernel'

/** 最小真实设置提供者：一份内存文档，始终可写。*/
class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown> = {}
  get writable(): boolean { return true }
  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }
  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
    return Promise.resolve()
  }
}

describe('provideDefaultKernel', () => {
  it('resolves the composition entry, then the user layer over it', async () => {
    const ctx = new Context()
    const settingsFiber = ctx.plugin(MemorySettings)
    await settingsFiber.await()
    const service = provideDefaultKernel(ctx)
    expect(service.currentSelection()).toBe(DEFAULT_KERNEL)
    await service.saveSelection('claude-code')
    expect(service.currentSelection()).toBe('claude-code')
    await ctx.fiber.dispose()
  })

  it('honours the composition entry override', async () => {
    const ctx = new Context()
    provideDefaultKernel(ctx, 'claude-code')
    expect(ctx.agentDefaultKernel.currentSelection()).toBe('claude-code')
    await ctx.fiber.dispose()
  })

  it('keeps the composition entry when no settings provider is mounted', async () => {
    const ctx = new Context()
    const service = provideDefaultKernel(ctx, 'claude-code')
    await service.saveSelection('deepseek')   // 无提供者：静默 no-op
    expect(service.currentSelection()).toBe('claude-code')
    await ctx.fiber.dispose()
  })

  it('exposes the service on ctx.agentDefaultKernel', async () => {
    const ctx = new Context()
    provideDefaultKernel(ctx)
    expect(ctx.agentDefaultKernel.currentSelection()).toBe(DEFAULT_KERNEL)
    await ctx.fiber.dispose()
  })
})

describe('resolveSessionKernel', () => {
  it('returns undefined for a session without kernel events', () => {
    const session = Session.create(SessionId('k-empty'))
    session.append('turn/start', { turn: 1 })
    expect(resolveSessionKernel(session)).toBeUndefined()
  })

  it('returns the last kernel event among several', () => {
    const session = Session.create(SessionId('k-many'))
    session.append('kernel/select', { kernel: 'claude-code' })
    session.append('turn/start', { turn: 1 })
    session.append('kernel/select', { kernel: 'deepseek' })
    expect(resolveSessionKernel(session)).toBe('deepseek')
  })
})
