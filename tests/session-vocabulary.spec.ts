import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PLUGIN_SESSION_EVENT_TYPES, registerInto, registerSessionVocabulary } from '../src/host/session-vocabulary'

describe('registerInto', () => {
  it('adds every plugin event type idempotently', () => {
    const catalog = { KNOWN_SESSION_EVENT_TYPES: new Set<string>(['turn/start']) }
    expect(registerInto(catalog)).toBe(true)
    expect(registerInto(catalog)).toBe(true)
    for (const type of PLUGIN_SESSION_EVENT_TYPES) {
      expect(catalog.KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
    }
    expect(catalog.KNOWN_SESSION_EVENT_TYPES.size).toBe(1 + PLUGIN_SESSION_EVENT_TYPES.length)
  })

  it('登记 subagent 投影的三个 agent-* 事件类型', () => {
    expect(PLUGIN_SESSION_EVENT_TYPES).toContain('claude-code/agent-progress')
    expect(PLUGIN_SESSION_EVENT_TYPES).toContain('claude-code/agent-end')
    expect(PLUGIN_SESSION_EVENT_TYPES).toContain('claude-code/agent-text')
  })

  it('returns false for a foreign module shape', () => {
    expect(registerInto({})).toBe(false)
    expect(registerInto({ KNOWN_SESSION_EVENT_TYPES: Object.freeze([]) })).toBe(false)
  })
})

describe('registerSessionVocabulary', () => {
  it('resolves the repo-anchored dsh-session copy without throwing', async () => {
    const ctx = new Context()
    await expect(registerSessionVocabulary(ctx)).resolves.toBeUndefined()
    // 与实现同法推导仓库锚点的根包模块，断言注册生效。
    const req = createRequire(import.meta.url)
    const manifest = req.resolve('@deepseek-ai/dsh-session/package.json')
    const href = pathToFileURL(join(dirname(manifest), 'lib', 'index.js')).href
    const mod = await import(href) as { KNOWN_SESSION_EVENT_TYPES: ReadonlySet<string> }
    for (const type of PLUGIN_SESSION_EVENT_TYPES) {
      expect(mod.KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
    }
    await ctx.fiber.dispose()
  })
})
