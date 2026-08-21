/**
 * AgentRunCard：Claude Code 内核 subagent 的 keyed 原子工具视图（注册键
 * 'Agent' 与旧名 'Task'），替换通用工具行。调用的参数与结果来自 owner 的
 * block；实时进度、后台终态与深度 1 叙述流来自 hidden 的
 * `claude-code-agent-run` 数据节点（`useSession` 按 `agentRunNodeKey(callId)`
 * 查询）。嵌套子调用树由 ToolCallTree 自动挂在本卡片下方，这里不渲染。
 *
 * 本插件对浏览器侧运行时包只做类型级依赖：`tool.call.toolview` 的 SlotMap
 * 席位由 ui-tool 拥有，这里以结构一致的本地镜像声明参与注册（运行时的 slot
 * 只是字符串键）。
 */
import { useState } from 'react'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ConversationSnapshot, ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconAgentPresetOutline16, IconChevronDownOutline14, StateDot, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { agentRunNodeKey, type AgentRunData, type AgentRunProgress } from './agent-run-definition'
import type { AgentRunKey } from './locales'
import { agentRunCss as css } from './styles'

/** `tool.call.toolview` owner 货币的本地镜像（ui-tool 拥有该席位声明）。 */
export interface AgentToolCallOwnerProps {
  callId: string
  toolName: string
  block: ToolCallBlock
  cwd?: string | undefined
  home?: string | undefined
  openFile: (path: string) => void
  inspect?: (() => void) | undefined
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * keyed 原子工具视图席位（ui-tool 拥有；此处为结构一致的镜像声明，使本插件
     * 不强依赖 ui-tool 包即可注册 Agent/Task 键）。
     */
    'tool.call.toolview': { kind: 'keyed'; scope: 'session'; owner: AgentToolCallOwnerProps }
  }
  interface LocaleNamespaceMap {
    /** Agent 卡片文案。 */
    'claude-code-agent': AgentRunKey
  }
}

/** 完整组件 props。 */
export type AgentRunCardProps = PropsRuntime<'tool.call.toolview'> & PropsLocale<'claude-code-agent'>

/** Agent 运行状态（展示词汇）。 */
type AgentRunStatus = 'running' | 'completed' | 'failed' | 'stopped'

/** SDK AgentOutput 的投影片段（tool/result meta；只取本卡片关心的字段）。 */
interface AgentOutputLike {
  status?: string
  totalTokens?: unknown
  totalToolUseCount?: unknown
  totalDurationMs?: unknown
}

/** 压缩 token 计数（与会话统计条同式：不足千取整，千级 K、百万级 M 保留一位小数）。 */
function formatTokens(value: number): string {
  const scaled = (next: number): string => next >= 100
    ? String(Math.round(next))
    : String(Math.round(next * 10) / 10)
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`
  return `${scaled(value / 1_000_000)}M`
}

/** 耗时格式化：不足一小时 `m:ss`，否则 `h:mm:ss`。 */
function formatDurationMs(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1_000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const mmss = `${minutes}:${String(seconds).padStart(2, '0')}`
  return hours === 0 ? mmss : `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** 解析 tool/call 的 arguments JSON；畸形时按空对象降级。 */
function parseArguments(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/** 拍平 settled 结果节点的文本内容。 */
function resultText(block: Extract<ToolCallBlock, { kind: 'tool-result' }>): string {
  return block.content
    .filter((entry): entry is Extract<ContentBlock, { type: 'text' }> => entry.type === 'text')
    .map(entry => entry.text)
    .join('\n')
}

/** 从 AgentOutput meta 提取统计（数字字段守卫）。 */
function metaProgress(meta: AgentOutputLike | undefined): AgentRunProgress | undefined {
  if (meta === undefined
    || typeof meta.totalTokens !== 'number'
    || typeof meta.totalToolUseCount !== 'number'
    || typeof meta.totalDurationMs !== 'number') return undefined
  return { totalTokens: meta.totalTokens, toolUses: meta.totalToolUseCount, durationMs: meta.totalDurationMs }
}

/** 展示状态 → StateDot 视觉状态的映射（ongoing/done/error/warning）。 */
const DOT_STATES: Record<AgentRunStatus, StateDotState> = {
  running: 'ongoing',
  completed: 'done',
  failed: 'error',
  stopped: 'warning',
}

/**
 * 渲染一次 Claude Code subagent 运行：头部为状态点、标题、description、状态与
 * 实时指标；展开区为类型、任务 prompt、叙述流与终态报告。数据节点缺失（如跨
 * 窗口恢复）时降级为 block 自身信息。
 * @param props - 槽位组合 props。
 * @returns Agent 卡片。
 */
export function AgentRunCard({ callId, toolName, block, useSession, t }: AgentRunCardProps) {
  const [open, setOpen] = useState(false)
  const runNode = useSession((snapshot: ConversationSnapshot) =>
    snapshot.chat.nodes.get(agentRunNodeKey(callId)))
  const data = runNode?.data as AgentRunData | undefined

  const settled = 'kind' in block ? block : undefined
  const meta = settled?.meta as AgentOutputLike | undefined
  const isAsync = meta?.status === 'async_launched' || meta?.status === 'remote_launched'
  const argsRaw = 'kind' in block ? (block.call?.argsRaw ?? '') : block.argsRaw
  const args = parseArguments(argsRaw)
  const argDescription = typeof args.description === 'string' && args.description.length > 0
    ? args.description
    : undefined
  const description = data?.description !== undefined && data.description.length > 0
    ? data.description
    : argDescription ?? toolName
  const prompt = data?.prompt ?? (typeof args.prompt === 'string' && args.prompt.length > 0 ? args.prompt : undefined)
  const subagentType = data?.subagentType
    ?? (typeof args.subagent_type === 'string' && args.subagent_type.length > 0 ? args.subagent_type : undefined)

  // 终态优先级：数据节点的 agent-end > 后台等待 > root 结果落定。
  const status: AgentRunStatus = data !== undefined && data.status !== 'running'
    ? data.status
    : isAsync || settled === undefined
      ? 'running'
      : settled.error?.code === 'interrupted'
        ? 'stopped'
        : settled.isError ? 'failed' : 'completed'

  const progress = data?.progress ?? metaProgress(meta)
  const metrics = progress === undefined
    ? undefined
    : t('metrics', {
      tokens: formatTokens(progress.totalTokens),
      tools: progress.toolUses,
      duration: formatDurationMs(progress.durationMs),
    })
  // 后台运行的占位结果文本绝不作为报告展示；终态报告以 summary 为准。
  const report = isAsync ? data?.summary : (settled === undefined ? undefined : resultText(settled))

  return (
    <div className={css.root} data-agent-status={status}>
      <button
        type="button"
        className={css.head}
        aria-expanded={open}
        aria-label={`${t('title')} ${description}`}
        onClick={() => { setOpen(value => !value) }}
      >
        <StateDot state={DOT_STATES[status]} />
        <IconAgentPresetOutline16 size={14} />
        <span className={css.title}>{t('title')}</span>
        <span className={css.summary}>{description}</span>
        <span className={css.status}>{t(`status.${status}`)}</span>
        {metrics !== undefined && <span className={css.metrics}>{metrics}</span>}
        <IconChevronDownOutline14 className={open ? css.chevronOpen : css.chevron} />
      </button>
      {open && (
        <div className={css.body}>
          {subagentType !== undefined && (
            <div className={css.metaRow}>
              <span className={css.label}>{t('type')}</span>
              <span>{subagentType}</span>
            </div>
          )}
          {prompt !== undefined && (
            <section className={css.section}>
              <div className={css.label}>{t('prompt')}</div>
              <p className={css.text}>{prompt}</p>
            </section>
          )}
          {data !== undefined && data.texts.length > 0 && (
            <section className={css.section}>
              <div className={css.label}>{t('narrative')}</div>
              {data.texts.map((entry, index) => (
                <p
                  key={index}
                  className={entry.type === 'reasoning' ? css.reasoning : css.text}
                >
                  {entry.type === 'text' || entry.type === 'reasoning' ? entry.text : ''}
                </p>
              ))}
            </section>
          )}
          {report !== undefined && report.length > 0 && (
            <section className={css.section}>
              <div className={css.label}>{t('report')}</div>
              <p className={css.text}>{report}</p>
            </section>
          )}
        </div>
      )}
    </div>
  )
}
