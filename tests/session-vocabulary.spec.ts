import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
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

  // tsx 源码宿主现场：coordinator 经 tsconfig paths 用 dsh-session 的 src 实例，
  // createRequire 锚点只命中 lib 实例——两个实例各持一个 Set，只注册 lib 时读
  // 路径的白名单始终缺席。fixture 用同包双入口（lib + src）复刻这一分裂。
  describe('source-layout host (tsx/tsconfig-paths)', () => {
    const fixtureRoots: string[] = []
    afterEach(() => {
      while (fixtureRoots.length > 0) rmSync(fixtureRoots.pop()!, { recursive: true, force: true })
    })

    it('registers into the src entry beside the built lib of the same package', async () => {
      const root = mkdtempSync(join(tmpdir(), 'dsh-vocab-'))
      fixtureRoots.push(root)
      const pkgDir = join(root, 'profile', 'node_modules', '@deepseek-ai', 'dsh-session')
      mkdirSync(join(pkgDir, 'lib'), { recursive: true })
      mkdirSync(join(pkgDir, 'src'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-session', type: 'module' }))
      writeFileSync(join(pkgDir, 'lib', 'index.js'), `export const KNOWN_SESSION_EVENT_TYPES = new Set(['turn/start'])\n`)
      writeFileSync(join(pkgDir, 'src', 'index.ts'), `export const KNOWN_SESSION_EVENT_TYPES: Set<string> = new Set(['turn/start'])\n`)

      const ctx = new Context()
      ctx.baseUrl = pathToFileURL(join(root, 'profile')).href + '/'
      await registerSessionVocabulary(ctx)

      const libMod = await import(pathToFileURL(join(pkgDir, 'lib', 'index.js')).href) as { KNOWN_SESSION_EVENT_TYPES: Set<string> }
      const srcMod = await import(pathToFileURL(join(pkgDir, 'src', 'index.ts')).href) as { KNOWN_SESSION_EVENT_TYPES: Set<string> }
      expect(libMod.KNOWN_SESSION_EVENT_TYPES.has('kernel/select')).toBe(true)
      expect(srcMod.KNOWN_SESSION_EVENT_TYPES.has('kernel/select')).toBe(true)
      await ctx.fiber.dispose()
    })
  })
})
