/**
 * 会话词汇注册：把插件写入会话日志的自定义事件类型登记进宿主的
 * KNOWN_SESSION_EVENT_TYPES（持久化【读】路径的白名单），保证含这些事件
 * 的会话重启后可恢复。append 写路径不校验类型；线协议对未知类型宽容。
 * @module dsh-claude-code-agent/host/session-vocabulary
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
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

/**
 * 一份解析到的 dsh-session 清单对应的候选目录模块 URL：构建产物
 * （lib/index.js）加上——当包目录携带 TS 源码时——源码入口（src/index.ts）。
 * 关键分支：从源码检出经 tsx 运行的宿主按 tsconfig paths 把
 * `@deepseek-ai/dsh-session` 解析到 src 实例，持久化读路径的白名单活在那个
 * 实例里；只注册 lib 副本对这种宿主静默无效（含自定义事件的会话重启后仍
 * 被拒绝）。非 tsx 宿主 import .ts 失败由调用方按"缺席非错误"吞掉。
 * @param manifest - 已解析的 dsh-session package.json 绝对路径。
 * @returns 去重前的候选模块 URL 列表（lib 恒在，src 按存在性追加）。
 */
function catalogHrefs(manifest: string): string[] {
  const dir = dirname(manifest)
  const hrefs = [pathToFileURL(join(dir, 'lib', 'index.js')).href]
  const sourceEntry = join(dir, 'src', 'index.ts')
  if (existsSync(sourceEntry)) hrefs.push(pathToFileURL(sourceEntry).href)
  return hrefs
}

/** 经 createRequire 锚点解析 dsh-session 根包产物 URL（其导出集合即读路径活目录）。*/
function knownTypesHrefs(req: ReturnType<typeof createRequire>): string[] {
  try {
    return catalogHrefs(req.resolve('@deepseek-ai/dsh-session/package.json'))
  } catch {
    return []
  }
}

/**
 * 注册两处锚点的模块副本：插件自身锚点（发布安装时即宿主副本——profile
 * 树下无更近的 @deepseek-ai/*，上行解析到 fallback）与 profile 目录锚点
 * （link 开发时插件锚定在仓库，与宿主模块不同实例）。每个锚点再展开为
 * lib/src 双候选（见 catalogHrefs）。任一候选缺席都不是错误（fork 宿主的
 * 目录里本就有这些类型；非 tsx 宿主无法 import .ts）；全部缺席才 warn。 */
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
    for (const href of knownTypesHrefs(anchor)) {
      if (seen.has(href)) continue
      seen.add(href)
      try {
        if (registerInto(await import(href))) registered += 1
      } catch {
        // 缺席非错误（见函数头注释）
      }
    }
  }
  if (registered === 0) {
    logger.warn('KNOWN_SESSION_EVENT_TYPES not found; sessions with kernel events may refuse to load after restart')
  } else {
    // 关键分支：词汇注册成功（n 个目录模块副本），含自定义事件的会话可恢复。
    logger.debug('session event vocabulary registered (%d catalog module(s))', registered)
  }
}
