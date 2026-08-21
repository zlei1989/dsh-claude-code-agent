/**
 * 会话词汇注册：把插件写入会话日志的自定义事件类型登记进宿主的
 * KNOWN_SESSION_EVENT_TYPES（持久化【读】路径的白名单），保证含这些事件
 * 的会话重启后可恢复。append 写路径不校验类型；线协议对未知类型宽容。
 * @module dsh-claude-code-agent/host/session-vocabulary
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

/** 插件写入会话日志的自定义事件类型。*/
export const PLUGIN_SESSION_EVENT_TYPES = [
  'kernel/select',
  'claude-code/session',
  'claude-code/tasks',
  // subagent 投影（driver：嵌套执行树的进度/终态/叙述；log-only，不进模型上下文）
  'claude-code/agent-progress',
  'claude-code/agent-end',
  'claude-code/agent-text',
] as const

type MutableStringSet = { add(value: string): void }

/** 若 candidate 是已知事件目录模块则注册全部词汇；返回是否注册成功。*/
export function registerInto(candidate: unknown): boolean {
  const set = (candidate as { KNOWN_SESSION_EVENT_TYPES?: unknown } | null)?.KNOWN_SESSION_EVENT_TYPES
  if (typeof (set as MutableStringSet | undefined)?.add !== 'function') return false
  for (const type of PLUGIN_SESSION_EVENT_TYPES) (set as MutableStringSet).add(type)
  return true
}

/** 经 createRequire 锚点解析 dsh-session 根包产物 URL（其导出集合即读路径活目录）。*/
function knownTypesHref(req: ReturnType<typeof createRequire>): string | undefined {
  try {
    const manifest = req.resolve('@deepseek-ai/dsh-session/package.json')
    return pathToFileURL(join(dirname(manifest), 'lib', 'index.js')).href
  } catch {
    return undefined
  }
}

/**
 * 注册两处锚点的模块副本：插件自身锚点（发布安装时即宿主副本——profile
 * 树下无更近的 @deepseek-ai/*，上行解析到 fallback）与 profile 目录锚点
 * （link 开发时插件锚定在仓库，与宿主模块不同实例）。任一缺席都不是错误
 * （fork 宿主的目录里本就有这些类型）；全部缺席才 warn。 */
export async function registerSessionVocabulary(ctx: Context): Promise<void> {
  const logger = ctx.logger('dsh-claude-code-agent')
  const anchors: ReturnType<typeof createRequire>[] = [createRequire(import.meta.url)]
  const baseUrl = ctx.root.baseUrl ?? ctx.baseUrl
  if (typeof baseUrl === 'string' && baseUrl.length > 0) {
    anchors.push(createRequire(new URL('dsh-claude-code-agent.noop.js', baseUrl)))
  }
  const seen = new Set<string>()
  let registered = 0
  for (const anchor of anchors) {
    const href = knownTypesHref(anchor)
    if (href === undefined || seen.has(href)) continue
    seen.add(href)
    try {
      if (registerInto(await import(href))) registered += 1
    } catch {
      // 缺席非错误（见函数头注释）
    }
  }
  if (registered === 0) {
    logger.warn('KNOWN_SESSION_EVENT_TYPES not found; sessions with kernel events may refuse to load after restart')
  } else {
    // 关键分支：词汇注册成功（n 个锚点模块），含自定义事件的会话可恢复。
    logger.debug('session event vocabulary registered (%d anchor module(s))', registered)
  }
}
