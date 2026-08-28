/**
 * Claude Code 内核的回合驱动器。一个回合运行一次官方 Claude Agent SDK 的
 * query，并将其消息流投影为 DSH 会话事件：每条 Claude Code 助手消息成为一个
 * DSH 步骤，`tool_use`/`tool_result` 映射为 `tool/call`/`tool/result`，使记录
 * 渲染为原生工具卡片。工具执行发生在 Claude Code 内部；DSH 一侧负责观察。
 *
 * 该内核是一条逐回合的路由，而非一种智能体(Agent)类型：当回合的第一步通过
 * 普通的 `agent/request` 瀑布链将 `kernel` 解析为 `'claude-code'` 时，
 * `ReactLoopAgent` 会派发到这里，因此 composer 的内核选择器与模型席位共享
 * 同一次模型选择。查询所用的模型即该选择的模型，投影出的助手消息打上该选择的
 * 真实提供方；子进程的端点与凭据作为逐查询的环境变量覆盖到达，它由所选路由的
 * 连接信息解析而来，agent-loop 插件的 `claudeCode` 配置作为逐字段回退。每次
 * 查询还继承其所在的会话：沙箱策略的工作区根目录成为查询的 `cwd`，已提交的
 * 计划状态与沙箱模式成为 SDK 权限模式，所选模型的推理强度成为
 * `effort`/`thinking`，默认本地插件目录（`~/.dsh`）则经 `plugins` 加载。
 *
 * @module dsh-claude-code-agent/driver
 */

import {
  query as claudeQuery,
  forkSession,
  type EffortLevel,
  type Options,
  type PermissionMode,
} from '@anthropic-ai/claude-agent-sdk'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  CallId,
  createAssistantMessage,
  createToolResultMessage,
  type ContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalHeader, foldRequestHeader, headerEquals } from '@deepseek-ai/dsh-session'
import type { Session, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { Context } from '@deepseek-ai/cordis'
import type { TurnBodyOutcome, TurnDriverDecision, TurnDriverHost } from '@deepseek-ai/dsh-turn-driver'
// 仅类型：把 `tool/code-dispatch-start`/`tool/code-dispatch` 并入会话事件词汇
// （核心已知事件；子 agent 内部调用的嵌套执行树靠它们投影）。
import type {} from '@deepseek-ai/dsh-tools/types'
// 仅类型：subagent 投影的自定义会话事件（agent-progress/agent-end/agent-text）。
import type {} from '../shared/events'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** 持久化 Claude Code 会话 id，使恢复的智能体(Agent)能继续该会话。 */
    'claude-code/session': { sessionId: string }
    /**
     * Claude Code todo 任务的全量快照（taskId → 条目）。Claude Code 采用按
     * `taskId` 的增量工具（TaskCreate/TaskUpdate），而 DSH 的 `todo/write` 是全量
     * 无键列表；该事件承载增量工具所需的稳定身份，供跨回合与恢复重放重建。
     * 每次任务变化后与 `todo/write` 成对 append，两者都是 last-write-wins。
     */
    'claude-code/tasks': { tasks: Record<string, { content: string; status: 'pending' | 'in_progress' | 'completed' }> }
  }
}

/** Claude Agent SDK 的 `Options.effort` 所接受的推理强度档位。 */
const SDK_EFFORT_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/** 默认本地插件目录：用户主目录下的 `.dsh`（即 `~/.dsh`），每回合作为默认插件加载。 */
const DEFAULT_PLUGIN_PATH = join(homedir(), '.dsh')

/** 内核映射到 SDK 决策词汇的审批结果。 */
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** Claude Code 回合从智能体作用域上下文读取的审批切片。 */
interface TurnApproval {
  request(req: { agent: unknown; toolName: string; reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome>
}

/** 内核经宿主 context 读取的用户问答切片：把问题推给 UI 并等待回答。 */
interface TurnUserQuestions {
  ask(req: {
    questions: Array<{
      id: string
      question: string
      header?: string
      options?: Array<{ label: string; description?: string }>
      multiSelect?: boolean
    }>
    agent: unknown
    signal?: AbortSignal
  }): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>
}

/** Claude Code 回合读取的沙箱策略切片：会话已解析的模式与工作区根目录。 */
interface TurnSandboxPolicy {
  resolve(request: { session?: Session }): { mode: string; workspaceRoot: string }
}

/** Claude Code 回合读取的计划模式切片：当前步骤据以装配的已提交计划状态。 */
interface TurnPlanMode {
  get(agent: Agent): { active: boolean }
}

/**
 * 复制当前环境变量，剥离启动 shell 可能携带的任何 Anthropic 凭据。
 * SDK 子进程始终指向 DSH 代理网关，后者持有真实密钥；用户环境中的
 * `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` 绝不能进入子进程。
 * @param env - 当前环境变量。
 * @returns 不含 Anthropic 凭据变量的副本。
 */
function stripAmbientAnthropicAuth(env: NodeJS.ProcessEnv): Record<string, string> {
  const stripped: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key === 'ANTHROPIC_AUTH_TOKEN' || key === 'ANTHROPIC_API_KEY') continue
    stripped[key] = value
  }
  return stripped
}

/** {@link permissionModeOf} 展开进查询选项的 SDK 权限字段。 */
interface KernelPermissionOptions {
  permissionMode?: PermissionMode
  allowDangerouslySkipPermissions?: true
}

/** Claude Code `AskUserQuestion` 工具在 canUseTool 回调收到的输入。 */
interface SdkAskUserQuestionInput {
  questions?: unknown
}

/** canUseTool 回调展开进 SDK 决策词汇的问答分支返回。 */
interface KernelQuestionOutcome {
  behavior: 'allow'
  updatedInput: { questions: unknown; answers: Record<string, unknown> }
}

/** DSH 用户问答切面接受的一条问题。 */
interface ProjectedQuestion {
  id: string
  question: string
  header?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

/** SDK 问题条目投影片段。 */
interface SdkQuestion {
  question?: string
  header?: string
  options?: unknown
  multiSelect?: boolean
}

/** 一次投影出的工具调用：模型排序的原始调用。 */
interface ProjectedToolCall {
  id: CallId
  name: string
  arguments: string
}

/**
 * 将会话已解析的沙箱模式映射为 SDK 权限模式。计划模式占优：
 * 无论访问模式如何，计划回合都不执行任何工具。`danger-full-access` 完全绕过
 * SDK 的权限层，等价于其 `approval: never` 组合；`workspace-write` 自动接受
 * 文件编辑，而 Bash 及其他工具继续经 `canUseTool`（DSH 审批对话框）路由；
 * `read-only` 让每一次危险操作都走该审批路径。
 * @param planActive - 会话已提交的 `plan/mode` 状态。
 * @param mode - 会话已解析的沙箱模式（当策略服务已挂载时）。
 * @returns 待展开的选项字段；SDK 默认值适用时为空。
 */
function permissionModeOf(
  planActive: boolean,
  mode: string | undefined,
): KernelPermissionOptions {
  if (planActive) {
    return { permissionMode: 'plan' }
  }
  switch (mode) {
    case 'danger-full-access': return { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }
    case 'workspace-write': return { permissionMode: 'acceptEdits' }
    case 'read-only': return { permissionMode: 'default' }
    // 无策略服务，或出现了此映射之后新增的模式：适用 SDK 自身默认值。
    default: return {}
  }
}

/** 收集一条 SDK 问题条目中的合法选项，丢弃坏条目。 */
function projectOptions(options: unknown): Array<{ label: string; description?: string }> {
  if (!Array.isArray(options)) return []
  const projected: Array<{ label: string; description?: string }> = []
  for (const raw of options) {
    const option = raw as { label?: string; description?: string }
    if (typeof option.label === 'string' && option.label.length > 0) {
      projected.push({
        label: option.label,
        ...(typeof option.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
      })
    }
  }
  return projected
}

/** 把一条 Claude Code 问题条目投影为 DSH 用户问答切面的问题（id 按下标派生）。 */
function projectQuestion(raw: unknown, index: number): ProjectedQuestion {
  const q = raw as SdkQuestion
  const question = typeof q.question === 'string' && q.question.length > 0 ? q.question : `Question ${index + 1}`
  const options = projectOptions(q.options)
  return {
    id: `q${index}`,
    question,
    ...(typeof q.header === 'string' && q.header.length > 0 ? { header: q.header } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(typeof q.multiSelect === 'boolean' ? { multiSelect: q.multiSelect } : {}),
  }
}

/**
 * 把 Claude Code 的 `AskUserQuestion` 输入投影为 DSH 用户问答切面的请求，再把
 * 切面返回的结构化回答映射为 SDK 期待的 `answers` 记录（键是问题文本，值是多
 * 选 label 列表或单选 label）。DSH 问题使用稳定 id 回显回答；SDK 问题没有 id，
 * 因此按数组下标派生 id（`q0`、`q1`…），回答再按下标归位。
 * @param input - SDK `canUseTool` 收到的 `AskUserQuestion` 输入。畸形或不含
 *   `questions` 数组时返回 undefined，调用方降级为拒绝。
 * @returns 展开进 `{ behavior: 'allow', updatedInput }` 的问答结果，或 undefined。
 */
function projectQuestionOutcome(input: unknown): { questions: SdkQuestion[]; projected: ProjectedQuestion[] } | undefined {
  if (input === null || typeof input !== 'object') return undefined
  const questions = (input as SdkAskUserQuestionInput).questions
  if (!Array.isArray(questions)) return undefined
  return {
    questions: questions as SdkQuestion[],
    projected: questions.map(projectQuestion),
  }
}

/**
 * 回答 Claude Code 的一次 `AskUserQuestion`：把 SDK 输入的 `questions` 投影为
 * DSH 用户问答切面的请求，等待 UI 回答，再把结构化回答映射为 SDK 期待的
 * `answers` 记录。键是问题文本、值是选中 label（多选为逗号拼接的字符串，与
 * SDK 文档推荐的编码一致）。
 * @param userQuestions - 宿主上下文里的用户问答切面。
 * @param agent - 恰好问问题的智能体(Agent)（供切面校验）。
 * @param input - SDK `canUseTool` 收到的 `AskUserQuestion` 输入。
 * @param signal - 该工具调用的取消信号。
 * @returns 展开进 SDK 决策词汇的问答结果，输入畸形时返回 undefined。
 */
async function answerAskUserQuestion(
  userQuestions: TurnUserQuestions,
  agent: Agent,
  input: unknown,
  signal: AbortSignal,
): Promise<KernelQuestionOutcome | undefined> {
  const projected = projectQuestionOutcome(input)
  if (projected === undefined || projected.projected.length === 0) return undefined
  const answer = await userQuestions.ask({
    questions: projected.projected,
    agent,
    signal,
  })
  const answers: Record<string, unknown> = {}
  for (const item of answer.answers) {
    const index = item.id.replace(/^q/, '')
    const question = projected.questions[Number(index)]
    if (question === undefined || typeof question.question !== 'string') continue
    answers[question.question] = item.selected.length > 1 ? item.selected.join(', ') : (item.selected[0] ?? '')
  }
  return {
    behavior: 'allow',
    updatedInput: {
      questions: projected.questions,
      answers,
    },
  }
}

/** DSH 投影接受的单个 Claude Code 任务条目；`deleted` 只出现在内部快照，不写入 `todo/write`。 */
type ProjectedTask = { content: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted' }

/**
 * 派生 TaskCreate 结果返回前的稳定占位 taskId：`claude-code-task-<seq>`。真实
 * taskId 是 Claude Code 侧的 UUID；占位 id 仅暂存工具结果到达前的过渡身份。
 */
function placeholderTaskId(seq: number): string {
  return `claude-code-task-${seq}`
}

/** 解析工具参数 JSON；畸形或非对象时返回空对象（投影侧宁可跳过也不抛）。 */
function parseToolArguments(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** 从会话历史重放、随回合事件更新的 Claude Code 任务容器。 */
interface TodoTracker {
  /** 当前任务映射（taskId → 条目，顺序按插入序）。 */
  tasks: Map<string, ProjectedTask>
  /** ToolCreate 工具调用发出但结果未返回时，toolUseId → 占位 taskId。 */
  pending: Map<string, string>
  /** 占位 id 计数器，生成稳定的过渡身份。 */
  seq: number
}

/**
 * 初始化为空、跨回合/恢复用历史 `claude-code/tasks` 重建的任务容器。
 * @param tasks - 历史重放的种子映射（可能为空）。
 * @returns 空的跟踪器。
 */
function createTodoTracker(tasks: Record<string, ProjectedTask> = {}): TodoTracker {
  return { tasks: new Map(Object.entries(tasks)), pending: new Map(), seq: 0 }
}

/**
 * 提取 Claude Code TaskCreate 结果里的 task id。按优先级尝试三级提取：
 * 1. 结构化输出（SDK 消息的 `tool_use_result`，keyed by tool name）：从
 *    `{ TaskCreate: { task: { id } } }` 中提取；
 * 2. JSON 文本：`{ "task": { "id": "…", "subject": "…" } }`；
 * 3. 纯文本：`Task #N created successfully: <subject>`，提取数字 N。
 * @param content - tool/result 的文本内容数组。
 * @param toolUseResult - SDK 消息携带的结构化工具输出（可选）。
 * @returns 创建的 task id，或 undefined。
 */
function extractCreatedTaskId(content: readonly ContentBlock[], toolUseResult?: unknown): string | undefined {
  // 1. 结构化输出：SDK 消息的 tool_use_result，keyed by tool name
  if (toolUseResult !== undefined && toolUseResult !== null && typeof toolUseResult === 'object') {
    const result = toolUseResult as Record<string, unknown>
    const taskCreate = result['TaskCreate']
    if (taskCreate !== undefined && taskCreate !== null && typeof taskCreate === 'object') {
      const output = taskCreate as { task?: { id?: unknown } }
      if (typeof output.task?.id === 'string' && output.task.id.length > 0) return output.task.id
    }
  }
  // 2. JSON 文本：{ "task": { "id": "…" } }
  // 3. 纯文本：Task #N created successfully: <subject>
  for (const block of content) {
    if (block.type !== 'text') continue
    try {
      const parsed = JSON.parse(block.text) as { task?: { id?: unknown } }
      if (typeof parsed.task?.id === 'string' && parsed.task.id.length > 0) return parsed.task.id
    } catch {
      // 非 JSON 文本：尝试纯文本格式。宽泛提取。
    }
    const match = /^Task #(\d+)/i.exec(block.text)
    if (match !== null && match[1] !== undefined) return match[1]
  }
  return undefined
}

/**
 * 处理一次 TaskCreate 的 tool/result：结果文本携带真实 task id，把占位键
 * 重键为 id。找不到占位（无对应 TaskCreate）或无 id（结果异常）时不改动。
 * @param host - 回合表面（append 走它）。
 * @param tracker - 回合内的任务容器。
 * @param toolUseId - 本次工具调用的 toolUseId（与占位键关联）。
 * @param content - tool/result 的文本内容数组。
 * @param toolUseResult - SDK 消息携带的结构化工具输出（可选）。
 */
function applyTodoToolResult(
  host: TurnDriverHost,
  tracker: TodoTracker,
  toolUseId: string,
  content: readonly ContentBlock[],
  toolUseResult?: unknown,
): void {
  const placeholder = tracker.pending.get(toolUseId)
  if (placeholder === undefined) return
  const taskId = extractCreatedTaskId(content, toolUseResult)
  tracker.pending.delete(toolUseId)
  if (taskId === undefined) return
  const task = tracker.tasks.get(placeholder)
  if (task === undefined) return
  tracker.tasks.delete(placeholder)
  tracker.tasks.set(taskId, task)
  appendTodoState(host, tracker.tasks)
}

/**
 * 在宿主会话上成对 append 一次任务状态变化：`claude-code/tasks` 承载带稳定
 * taskId 的全量快照（增量工具跨回合/恢复重建），`todo/write` 承载 UI 渲染的
 * 无键列表。两者都 last-write-wins。
 * @param host - 被驱动的回合表面（会话 append 通过它）。
 * @param tasks - 待持久化的任务映射。
 */
function appendTodoState(host: TurnDriverHost, tasks: Map<string, ProjectedTask>): void {
  // `deleted` 是 Claude Code 增量工具的内部词汇，不进入 UI 渲染的 todo/write；
  // 输出快照是纯 DSH 词汇（无 deleted）。
  const live: Record<string, { content: string; status: 'pending' | 'in_progress' | 'completed' }> = {}
  const todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> = []
  for (const [taskId, task] of tasks) {
    if (task.status === 'deleted') continue
    live[taskId] = { content: task.content, status: task.status }
    todos.push({ content: task.content, status: task.status })
  }
  host.session.append('claude-code/tasks', { tasks: live })
  host.session.append('todo/write', { todos })
}

/**
 * 处理一次 Claude Code todo 工具调用（assistant 阶段的 tool_use），更新任务容器
 * 并成对 append。返回 true 表示已作为 todo 工具消费（不再需要其它处理）。
 * @param host - 回合表面（append 走它）。
 * @param tracker - 回合内的任务容器。
 * @param toolUseId - 本次工具调用的 toolUseId（TaskUpdate 重键关联用）。
 * @param name - 工具名：TodoWrite | TaskCreate | TaskUpdate。
 * @param input - 工具输入 JSON。
 * @returns 是否已作为 todo 工具消费。
 */
function applyTodoToolUse(
  host: TurnDriverHost,
  tracker: TodoTracker,
  toolUseId: string,
  name: string,
  input: unknown,
): boolean {
  if (name === 'TodoWrite') {
    const raw = input as { todos?: unknown }
    const list = Array.isArray(raw.todos) ? raw.todos : []
    const tasks = new Map<string, ProjectedTask>()
    list.forEach((todo, index) => {
      const entry = todo as { content?: string; status?: string; activeForm?: string }
      const content = typeof entry.content === 'string' && entry.content.length > 0
        ? entry.content
        : (typeof entry.activeForm === 'string' && entry.activeForm.length > 0 ? entry.activeForm : `Task ${index + 1}`)
      const status = entry.status === 'in_progress' || entry.status === 'completed' || entry.status === 'pending'
        ? entry.status
        : 'pending'
      tasks.set(`todo-${index}`, { content, status })
    })
    tracker.tasks = tasks
    tracker.pending.clear()
    appendTodoState(host, tracker.tasks)
    return true
  }
  if (name === 'TaskCreate') {
    const raw = input as { subject?: string; activeForm?: string; description?: string }
    const content = typeof raw.subject === 'string' && raw.subject.length > 0
      ? raw.subject
      : (typeof raw.activeForm === 'string' && raw.activeForm.length > 0 ? raw.activeForm : `Task ${tracker.seq + 1}`)
    tracker.seq += 1
    const placeholder = placeholderTaskId(tracker.seq)
    tracker.pending.set(toolUseId, placeholder)
    tracker.tasks.set(placeholder, { content, status: 'pending' })
    appendTodoState(host, tracker.tasks)
    return true
  }
  if (name === 'TaskUpdate') {
    const raw = input as { taskId?: string; id?: string; task_id?: string; status?: string; subject?: string; activeForm?: string }
    // 模型可能产出近似的键名；SDK 在流式输入里保留原始形状，防御性读取。
    const taskId = raw.taskId ?? raw.id ?? raw.task_id
    if (typeof taskId !== 'string' || taskId.length === 0) return true
    const current = tracker.tasks.get(taskId)
    if (current === undefined) return true
    const status = typeof raw.status === 'string'
      && (raw.status === 'in_progress' || raw.status === 'completed' || raw.status === 'pending' || raw.status === 'deleted')
      ? raw.status
      : current.status
    const content = typeof raw.subject === 'string' && raw.subject.length > 0
      ? raw.subject
      : (typeof raw.activeForm === 'string' && raw.activeForm.length > 0 ? raw.activeForm : current.content)
    if (status === 'deleted') {
      // deleted 是 Claude Code 的删除词汇：条目从容器移除，UI 列表同步清掉它。
      tracker.tasks.delete(taskId)
    } else {
      // 跨回合种子来自会话日志的深冻结快照：整体替换条目，绝不就地改写只读对象。
      tracker.tasks.set(taskId, { content, status })
    }
    appendTodoState(host, tracker.tasks)
    return true
  }
  return false
}

/**
 * 把一个 Claude Code 原始流事件投影为 DSH 流块（StreamChunk）。SDK 开启
 * `includePartialMessages` 后，每条 `stream_event` 携带 Anthropic 原始流事件；
 * 内核只关心其中改变 UI 可见快照的部分：thinking/text 的块开始与增量。这些
 * chunk 经 `assistant/chunk` 事件进入会话，UI 的 PartialAccumulator 折叠出流式
 * partial，ReasoningRow 借此进入 running 态并实时滚动。块结束与 tool_use 的
 * 完整块由后续的整块 `assistant` 消息收敛，因此这里不投影。
 * @param event - SDK 转发的一条原始流事件。
 * @returns 待 append 的 DSH 流块；无需投影时返回空数组。
 */
function projectStreamEvent(event: unknown): StreamChunk[] {
  if (event === null || typeof event !== 'object') return []
  const raw = event as { type?: string; index?: unknown; content_block?: unknown; delta?: unknown }
  if (typeof raw.index !== 'number' || raw.index < 0) return []
  switch (raw.type) {
    case 'content_block_start': {
      const block = raw.content_block as { type?: string } | null
      if (block?.type === 'thinking') return [{ type: 'block-start', index: raw.index, blockType: 'reasoning' }]
      if (block?.type === 'text') return [{ type: 'block-start', index: raw.index, blockType: 'text' }]
      return []
    }
    case 'content_block_delta': {
      const delta = raw.delta as { type?: string; thinking?: unknown; text?: unknown } | null
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        return [{ type: 'reasoning-delta', index: raw.index, text: delta.thinking }]
      }
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        return [{ type: 'text-delta', index: raw.index, text: delta.text }]
      }
      return []
    }
    // content_block_stop、message_start/delta/stop 等：由整块消息收敛，跳过。
    default:
      return []
  }
}

/** 将一个 Claude Code 内容数组投影为 DSH 内容块与工具调用。 */
function projectAssistant(content: unknown): { blocks: ContentBlock[]; toolCalls: ProjectedToolCall[] } {
  const blocks: ContentBlock[] = []
  const toolCalls: ProjectedToolCall[] = []
  if (!Array.isArray(content)) return { blocks, toolCalls }
  for (const raw of content) {
    const block = raw as {
      type?: string
      text?: string
      thinking?: string
      id?: string
      name?: string
      input?: unknown
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      blocks.push({ type: 'reasoning', text: block.thinking })
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      const args = block.input === undefined ? '{}' : JSON.stringify(block.input)
      toolCalls.push({ id: CallId(block.id), name: block.name, arguments: args })
      blocks.push({ type: 'tool-call', id: CallId(block.id), name: block.name, arguments: args })
    }
    // 其余块在 M1 中被丢弃。
  }
  return { blocks, toolCalls }
}

/** 当输入/输出计数存在时，将 Anthropic SDK 的 usage 对象映射为 DSH token 账目。 */
function toTokenUsage(usage: unknown): TokenUsage | undefined {
  if (usage === null || typeof usage !== 'object') return undefined
  const u = usage as {
    input_tokens?: unknown
    output_tokens?: unknown
    cache_read_input_tokens?: unknown
    cache_creation_input_tokens?: unknown
  }
  if (typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') return undefined
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    ...(typeof u.cache_read_input_tokens === 'number' ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
    ...(typeof u.cache_creation_input_tokens === 'number' ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
  }
}

/** 从一条 Claude Code 用户消息内容中提取 tool_result 条目。 */
function projectToolResults(content: unknown): Array<{ toolUseId: CallId; content: ContentBlock[]; isError: boolean }> {
  const results: Array<{ toolUseId: CallId; content: ContentBlock[]; isError: boolean }> = []
  if (!Array.isArray(content)) return results
  for (const raw of content) {
    const block = raw as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }
    if (block.type !== 'tool_result') continue
    const inner: ContentBlock[] = []
    if (typeof block.content === 'string') {
      inner.push({ type: 'text', text: block.content })
    } else if (Array.isArray(block.content)) {
      for (const rawInner of block.content) {
        const innerBlock = rawInner as { type?: string; text?: string }
        if (innerBlock.type === 'text' && typeof innerBlock.text === 'string') {
          inner.push({ type: 'text', text: innerBlock.text })
        }
      }
    }
    results.push({ toolUseId: CallId(block.tool_use_id ?? ''), content: inner, isError: block.is_error === true })
  }
  return results
}

/**
 * 一次子 agent 内部工具调用的登记：SDK 以 `parent_tool_use_id` 标注每条子 agent
 * 消息的父级 tool_use；root（主线上的那次 Agent 调用）沿父链上溯得出。settle 事
 * 件必须回填 start 时的 name/arguments（tool_result 块自身不携带它们）。
 */
interface SubCallRegistration {
  rootCallId: string
  parentCallId: string
  name: string
  input: unknown
}

/** 一回合作内的子调用登记表：subCallId → 归属信息（root + 直接 parent + 调用形态）。 */
type SubCallRegistry = Map<string, SubCallRegistration>

/**
 * 把一条子 agent assistant 消息（`parent_tool_use_id` 非空）投影为嵌套执行树的
 * start 边：每个 tool_use 块成为其父调用下的 `tool/code-dispatch-start`。parent
 * 未登记时它即主线调用（root 本身），嵌套 Agent 因此递归归入同一 root。文本与
 * 思考块不进主 transcript（嵌套叙述的投影见 agent-text，另行处理）。
 * @param host - 回合表面（append 走它）。
 * @param subCalls - 回合内的子调用登记表。
 * @param parentToolUseId - SDK 标注的父级 tool_use id。
 * @param content - SDK assistant 消息的内容数组。
 */
function projectSubagentAssistant(
  host: TurnDriverHost,
  subCalls: SubCallRegistry,
  parentToolUseId: string,
  content: unknown,
): void {
  if (!Array.isArray(content)) return
  const rootCallId = subCalls.get(parentToolUseId)?.rootCallId ?? parentToolUseId
  // 深度 1 的叙述块（parent 即 root）并入 root 面板的文本流；更深层丢弃。
  const narrative: ContentBlock[] = []
  for (const raw of content) {
    const block = raw as {
      type?: string; id?: string; name?: string; input?: unknown; text?: string; thinking?: string
    }
    if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      subCalls.set(block.id, {
        rootCallId, parentCallId: parentToolUseId, name: block.name, input: block.input,
      })
      host.session.append('tool/code-dispatch-start', {
        rootCallId: CallId(rootCallId),
        parentCallId: CallId(parentToolUseId),
        subCallId: CallId(block.id),
        name: block.name,
        arguments: block.input ?? {},
      })
      continue
    }
    if (parentToolUseId !== rootCallId) continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      narrative.push({ type: 'text', text: block.text })
    } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
      narrative.push({ type: 'reasoning', text: block.thinking })
    }
  }
  if (narrative.length > 0) {
    host.session.append('claude-code/agent-text', { callId: rootCallId, blocks: narrative })
  }
}

/**
 * 把一条子 agent user 消息（tool_result 回包）投影为对应子调用的
 * `tool/code-dispatch` 结算边。start 登记缺失（如跨回合迟到的回包）时以父链
 * 兜底归属，宁可降级渲染也不丢结果。
 * @param host - 回合表面（append 走它）。
 * @param subCalls - 回合内的子调用登记表。
 * @param parentToolUseId - SDK 标注的父级 tool_use id。
 * @param content - SDK user 消息的内容数组。
 */
function projectSubagentUser(
  host: TurnDriverHost,
  subCalls: SubCallRegistry,
  parentToolUseId: string,
  content: unknown,
): void {
  for (const result of projectToolResults(content)) {
    const registration = subCalls.get(String(result.toolUseId))
    const rootCallId = registration?.rootCallId
      ?? subCalls.get(parentToolUseId)?.rootCallId
      ?? parentToolUseId
    host.session.append('tool/code-dispatch', {
      rootCallId: CallId(rootCallId),
      parentCallId: CallId(registration?.parentCallId ?? parentToolUseId),
      subCallId: result.toolUseId,
      name: registration?.name ?? '',
      arguments: registration?.input ?? {},
      isError: result.isError,
      content: result.content,
    })
  }
}

/** SDK task 生命周期系统消息的投影片段（只取本内核关心的字段）。 */
interface SdkTaskSystemMessage {
  subtype?: string
  task_id?: string
  tool_use_id?: string
  status?: string
  summary?: string
  last_tool_name?: string
  usage?: { total_tokens?: unknown; tool_uses?: unknown; duration_ms?: unknown }
}

/** taskId → 主线 Agent 调用 id 的关联表，以及未终结 task 的收尾兜底集合。 */
interface TaskTracker {
  /** task_started 建立的 taskId → callId 关联（progress/notification 经它归队）。 */
  calls: Map<string, string>
  /** 仍未收到 task_notification 的 task：回合收尾时补发 stopped。 */
  unsettled: Map<string, string>
}

/**
 * 把一条 SDK task 生命周期系统消息（task_started/task_progress/task_notification）
 * 投影为 `claude-code/agent-*` 会话事件。归属解析优先取消息自带的 tool_use_id，
 * 否则经 task_started 登记的 taskId 关联；两者皆无的孤儿消息静默跳过。
 * @param host - 回合表面（append 走它）。
 * @param tracker - 回合内的 task 关联表。
 * @param message - SDK system 消息（未 narrowing 的投影片段）。
 */
function projectTaskSystemMessage(
  host: TurnDriverHost,
  tracker: TaskTracker,
  message: SdkTaskSystemMessage,
): void {
  if (message.subtype === 'task_started') {
    if (typeof message.task_id === 'string' && typeof message.tool_use_id === 'string') {
      tracker.calls.set(message.task_id, message.tool_use_id)
      tracker.unsettled.set(message.task_id, message.tool_use_id)
    }
    return
  }
  if (message.subtype === 'task_progress') {
    const callId = message.tool_use_id
      ?? (message.task_id === undefined ? undefined : tracker.calls.get(message.task_id))
    const usage = message.usage
    if (callId === undefined || usage === undefined
      || typeof usage.total_tokens !== 'number'
      || typeof usage.tool_uses !== 'number'
      || typeof usage.duration_ms !== 'number') return
    host.session.append('claude-code/agent-progress', {
      callId,
      ...(message.task_id === undefined ? {} : { taskId: message.task_id }),
      totalTokens: usage.total_tokens,
      toolUses: usage.tool_uses,
      durationMs: usage.duration_ms,
      ...(typeof message.last_tool_name === 'string' ? { lastToolName: message.last_tool_name } : {}),
      ...(typeof message.summary === 'string' ? { summary: message.summary } : {}),
    })
    return
  }
  if (message.subtype === 'task_notification') {
    const callId = message.tool_use_id
      ?? (message.task_id === undefined ? undefined : tracker.calls.get(message.task_id))
    if (callId === undefined) return
    const usage = message.usage
    host.session.append('claude-code/agent-end', {
      callId,
      ...(message.task_id === undefined ? {} : { taskId: message.task_id }),
      status: message.status === 'completed' || message.status === 'stopped' ? message.status : 'failed',
      ...(typeof message.summary === 'string' ? { summary: message.summary } : {}),
      ...(typeof usage?.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {}),
      ...(typeof usage?.tool_uses === 'number' ? { toolUses: usage.tool_uses } : {}),
      ...(typeof usage?.duration_ms === 'number' ? { durationMs: usage.duration_ms } : {}),
    })
    if (message.task_id !== undefined) tracker.unsettled.delete(message.task_id)
  }
}

/**
 * 将一个回合作为单次 Claude Code 查询运行，把 SDK 消息流投影为 DSH 步骤与
 * 工具卡片。
 * @param host - 本回合运行的智能体表面。
 * @param decision - 第 0 步的回合输入与路由。
 * @param deps - 注入的运行时依赖：宿主上下文、会话 id 缓存、网关基地址。
 * @returns 回合结束的原因以及机器是否必须停止。
 */
export async function runClaudeCodeTurn(
  host: TurnDriverHost,
  decision: TurnDriverDecision,
  deps: { ctx: Context; cache: WeakMap<Agent, string>; gatewayBaseURL: string },
): Promise<TurnBodyOutcome> {
  const turn = decision.turn
  const route = decision.route
  const signal = decision.signal
  const logger = host.ctx.logger('claude-code')
  const turnStartedAt = Date.now()

  // 仅上下文唤醒不消耗任何 Claude Code 查询。
  if (decision.claimed.length === 0) {
    // 关键分支：无已认领的用户输入，回合不产生 SDK 查询。
    logger.debug('context-only wake; no Claude Code query consumed (session=%s)', host.session.id)
    return { endReason: { kind: 'completed' }, stop: true }
  }

  // 请求入口：会话、路由与模型标识本回合；排障时以此行对齐网关侧日志。
  logger.info('turn start: session=%s provider=%s model=%s', host.session.id, route.provider, route.model)

  // Claude Code 直接在工作区读取 AGENTS.md/CLAUDE.md 及自身技能，因此只有真正的
  // 用户输入（已认领批次）进入提示词。DSH 侧的指令、技能目录与运行时上下文注入
  // 都排除在外。
  const prompt = decision.claimed
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('\n')

  // DSH 系统提示词（persona）是 Claude Code 必须看到的唯一 DSH 拥有的提示词。
  // 它被追加到 Claude Code 自有的默认系统提示词之后，使产品保留其原生工具引导与
  // 工作区指令读取能力。
  const system = renderPrompt(decision.assembly)

  // 记录内核回合的请求头：Claude Code 回合不经过 llm.stream（SDK 查询即传输
  // 载体），因此必须在这里自行记录，会话恢复与轨迹才能重建提供方、模型、内核
  // 与 system 提示词。仅在 header 首次出现或相较上一份快照变化时记录。
  const header = canonicalHeader({ config: route, ...(system.length > 0 ? { system } : {}) })
  const baseline = foldRequestHeader(host.session.events)
  if (baseline === undefined || !headerEquals(baseline, header)) {
    host.session.append('request/header', {
      header,
      reason: baseline === undefined ? 'initial' : 'change',
    })
  }

  let claudeSessionId = deps.cache.get(host.agent)
  if (claudeSessionId === undefined) {
    const liveEvent = host.session.events.findLast(event =>
      event.type === 'claude-code/session' && event.seq >= host.session.firstLiveSeq)
    if (liveEvent?.type === 'claude-code/session') {
      claudeSessionId = liveEvent.data.sessionId
    } else {
      // 续接/派生边界用持久的 header.seedLength（fork 时由 store 写入的谱系边界），
      // 而非 firstLiveSeq——后者只是本进程的构造事实，重启恢复时整个存储日志都是
      // seed，以它分界会把"自己上一进程记录的 id"误判为继承自父，重启后丢失续接。
      const seedEvent = host.session.events.findLast(event =>
        event.type === 'claude-code/session' && event.seq < host.session.firstLiveSeq)
      if (seedEvent?.type === 'claude-code/session') {
        const seedLength = host.session.header.seedLength
        const inheritedFromParent = host.session.header.parentSession !== undefined
          && (seedLength === undefined || seedEvent.seq < seedLength)
        if (inheritedFromParent) {
          // 该 id 继承自父会话：派生父会话的 Claude Code 会话，绝不直接续写父历史。
          try {
            const forked = await forkSession(seedEvent.data.sessionId)
            claudeSessionId = forked.sessionId
          } catch (error) {
            // 派生不可用（例如父会话已消失）：降级开启全新会话，但留痕以便
            // 排查派生链路。
            logger.warn('forkSession(%s) failed; starting a fresh session: %s', seedEvent.data.sessionId, error instanceof Error ? error.message : String(error))
          }
        } else {
          // 该 id 是本会话自己的历史（重启恢复）：直接续接上一进程记录的会话。
          claudeSessionId = seedEvent.data.sessionId
          logger.debug('resuming restored claude code session: %s', claudeSessionId)
        }
      }
    }
    if (claudeSessionId !== undefined) deps.cache.set(host.agent, claudeSessionId)
  }

  const approval = host.ctx.get('approval') as TurnApproval | undefined
  const userQuestions = host.ctx.get('userQuestions') as TurnUserQuestions | undefined
  // Claude Code 会话里的 todo 状态跨回合由 `/claude-code/tasks` 快照承载；回合从
  // 会话历史里最近一次快照重放重建增量容器。taskId 由 Claude Code 持久化（resume
  // 会话），因此新回合的 TaskUpdate 总能定位到对应条目。
  const seedTasksEvent = host.session.events.findLast(event => event.type === 'claude-code/tasks')
  const seedTasks = seedTasksEvent?.type === 'claude-code/tasks' ? seedTasksEvent.data.tasks : undefined
  const todoTracker = createTodoTracker(seedTasks)
  // 代理网关地址经配置覆盖，SDK 拼接出 /api/v1/messages；provider 经请求头携带，
  // 端点与凭据由网关内部经 llm-pi-ai 反查，真正 key 从不进入子进程环境。
  // CLAUDE_CODE_SUBAGENT_MODEL 必须同步钉死：用户 settings.json 的 env 块可能
  // 给子智能体指一个本路由解析不到的模型（实测子代理请求因此 404 失败）；
  // 'inherit' 让子智能体沿用主循环模型（即本回合所选路由），与网关路由语义一致。
  const envOverlay = {
    ANTHROPIC_BASE_URL: deps.gatewayBaseURL,
    ANTHROPIC_CUSTOM_HEADERS: `x-dsh-provider: ${route.provider}`,
    CLAUDE_CODE_SUBAGENT_MODEL: 'inherit',
  }
  // 会话工作区与访问状态经可选服务到达：没有它们时，SDK 保留其 process.cwd() 与
  // 权限默认值。
  const policy = (host.ctx.get('sandboxPolicy') as TurnSandboxPolicy | undefined)?.resolve({ session: host.session })
  const planMode = host.ctx.get('planMode') as TurnPlanMode | undefined
  const planActive = planMode?.get(host.agent).active === true
  const permissionOptions = permissionModeOf(planActive, policy?.mode)
  signal.throwIfAborted()
  const options: Options = {
    persistSession: true,
    // 转发原始流事件（thinking_delta 等），使内核能把 Claude Code 的思考流投影
    // 为 DSH 的 assistant/chunk，UI 的 ReasoningRow 得以进入流式（running）态。
    includePartialMessages: true,
    // 转发子 agent 的完整消息（默认只转发 tool_use/tool_result）：文本与思考块
    // 经 parent_tool_use_id 归属后投影为 claude-code/agent-text，Agent 卡片得以
    // 展示子 agent 的嵌套叙述。
    forwardSubagentText: true,
    // 始终挂载默认本地插件目录（~/.dsh），使内核产物获得一致的扩展面。
    plugins: [{ type: 'local', path: DEFAULT_PLUGIN_PATH }],
    ...(policy === undefined ? {} : { cwd: policy.workspaceRoot }),
    ...permissionOptions,
    ...(system.length === 0 ? {} : {
      systemPrompt: {
        type: 'preset' as const,
        preset: 'claude_code' as const,
        append: system,
      },
    }),
    // SDK 不会将 options.env 与 process.env 合并；展开它使 CLI 保留 PATH/HOME
    // 等变量，再用内核已解析的事实覆盖端点/密钥。代理网关持有真实凭据，因此
    // 环境里的 `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` 被剥离——任何真实
    // 密钥都不该进入 SDK 子进程。
    env: {
      // Anthropic 客户端上的每个请求超时
      API_TIMEOUT_MS: '3000000',
      // 最大 API 重试次数
      CLAUDE_CODE_MAX_RETRIES: '15',
      // 它无限期重试容量错误
      CLAUDE_CODE_RETRY_WATCHDOG: '1',
      // 使用 run_in_background 启动的子代理的停滞监视程序
      // 在每个流事件上重置；在停滞时中止子代理，将任务标记为失败，并将错误与任何部分结果一起呈现给父级。不适用于同步子代理
      CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS: '3000000',
      CLAUDE_STREAM_IDLE_TIMEOUT_MS : '9000000',
      CLAUDE_ENABLE_STREAM_WATCHDOG : '1',
      ...stripAmbientAnthropicAuth(process.env),
      ...envOverlay,
    },
    // 关键防御：端点、路由头与占位 token 同时经 SDK 内联 settings（flag 层）
    // 注入。该层优先级高于用户 `~/.claude/settings.json` 的 `env` 块——cc-switch
    // 之类的工具会在那里改写 `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`，缺少
    // 这层覆盖时子进程会绕过本网关、直连用户本机代理（其占位 token 在上游直接
    // 403）。占位 token 仅满足 CLI"存在某个 token 才发请求"的前置检查；真实
    // 凭据仍只由网关持有，绝不进入子进程。
    settings: {
      env: {
        ...envOverlay,
        ANTHROPIC_AUTH_TOKEN: 'dsh-gateway-managed',
      },
    },
    disallowedTools: ['WebSearch', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'DesignSync'],
    settingSources: ['user', 'project', 'local'],
    ...((approval !== undefined || userQuestions !== undefined) ? {
      canUseTool: async (toolName, _input, { signal: toolSignal, title, description }) => {
        // AskUserQuestion 是"需要用户交互"的工具：即使命中了允许规则它也会走到
        // 这里，且永远不在子进程内落地执行——答案必须在回调内收集，再以
        // `updatedInput.answers` 喂回 Claude。DSH 侧的用户问答切面负责把问题
        // 呈现给 UI 并收集回答；没有该切面时降级为普通审批，避免提问永远悬空。
        if (userQuestions !== undefined && toolName === 'AskUserQuestion') {
          const outcome = await answerAskUserQuestion(userQuestions, host.agent, _input, toolSignal)
          if (outcome !== undefined) return outcome
          // 关键分支：输入畸形无法投影为问答，拒绝该工具调用。
          logger.debug('malformed AskUserQuestion input; denying tool call')
          return { behavior: 'deny', message: 'malformed AskUserQuestion input' }
        }
        if (approval === undefined) return { behavior: 'deny', message: 'approval unavailable' }
        const reason = title ?? description
        const outcome = await approval.request({
          agent: host.agent,
          toolName,
          ...(reason === undefined ? {} : { reason }),
          signal: toolSignal,
        })
        if (outcome === 'allowed-once') {
          logger.debug('tool approved: %s', toolName)
          return { behavior: 'allow' }
        }
        if (outcome === 'cancelled') {
          logger.debug('tool cancelled by user: %s', toolName)
          return { behavior: 'deny', message: 'cancelled', interrupt: true }
        }
        // 关键分支：用户拒绝或审批面不可用——记录依据后拒绝执行。
        logger.debug('tool denied (%s): %s', outcome, toolName)
        return { behavior: 'deny', message: outcome === 'unavailable' ? 'approval unavailable' : 'rejected by user' }
      },
    } : {}),
  }
  if (claudeSessionId !== undefined) options.resume = claudeSessionId
  if (route.model.length > 0) options.model = route.model
  // 所选推理强度以 SDK 自己的词汇到达：适配器拥有的 'off' 显式禁用思考（与原生
  // 适配器序列化它的方式一致），SDK 词汇内的档位以命名自适应思考的方式透传，
  // 其余值被省略，从而适用提供方默认值。
  const effort = route.reasoningEffort === undefined ? undefined : String(route.reasoningEffort)
  if (effort === 'off') {
    options.thinking = { type: 'disabled' }
  } else if (effort !== undefined) {
    if (SDK_EFFORT_LEVELS.has(effort)) {
      options.effort = effort as EffortLevel
      options.thinking = { type: 'adaptive' }
    } else {
      // 降级：档位不在 SDK 词汇内，省略后适用提供方默认值。
      logger.warn('effort %s is outside the SDK vocabulary; the provider default applies', effort)
    }
  }
  // 外部调用（SDK 子进程）参数面：模型、会话续接与权限档位是排障关键字段。
  logger.debug('launching sdk query: model=%s resume=%s plan=%s sandbox=%s workspace=%s', options.model ?? '(sdk default)', claudeSessionId ?? '(new session)', String(planActive), policy?.mode ?? '(none)', options.cwd ?? '(inherit)')
  const q = claudeQuery({ prompt, options })

  let step = 1
  host.setStep(step)
  host.session.append('step/start', { turn, step })
  for (const message of decision.claimed) {
    host.session.append('user/message', message, { surfaceOp: 'append' })
  }

  let endReason: TurnEndReason = { kind: 'completed' }
  let stepOpen = true
  // 子 agent 内部调用的登记表：SDK 用 parent_tool_use_id 标注归属，tool_use 与
  // tool_result 分处两条消息，结算边需回填 start 时的调用形态。
  const subCalls: SubCallRegistry = new Map()
  // SDK task 生命周期关联表：task_started 登记，notification 出队，收尾补 stopped。
  const taskTracker: TaskTracker = { calls: new Map(), unsettled: new Map() }
  // 主线工具调用名登记：Agent/Task 的 tool/result 附带结构化 tool_use_result 作
  // meta（AgentOutput），供 Agent 卡片渲染统计；其余工具不附。
  const mainCallNames = new Map<string, string>()
  try {
    for await (const message of q) {
      signal.throwIfAborted()
      if (message.type === 'stream_event') {
        // 流式思考/文本增量：把原始流事件投影为 assistant/chunk，使 UI 的
        // ReasoningRow 在整块 assistant/message 到达前进入流式（running）态。
        const chunks = projectStreamEvent((message as { event?: unknown }).event)
        if (chunks.length > 0 && !stepOpen) {
          step += 1
          host.setStep(step)
          host.session.append('step/start', { turn, step })
          stepOpen = true
        }
        for (const chunk of chunks) {
          host.session.append('assistant/chunk', { turn, step, chunk })
        }
      } else if (message.type === 'assistant') {
        // 子 agent 消息（parent_tool_use_id 非空）折叠进嵌套执行树，绝不进入主
        // transcript：不开 step、不发 assistant/message、不发顶层 tool/call。
        const parentToolUseId = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id
        if (parentToolUseId !== undefined && parentToolUseId !== null) {
          projectSubagentAssistant(host, subCalls, parentToolUseId, message.message.content)
          continue
        }
        if (!stepOpen) {
          step += 1
          host.setStep(step)
          host.session.append('step/start', { turn, step })
          stepOpen = true
        }
        const { blocks, toolCalls } = projectAssistant(message.message.content)
        const usage = toTokenUsage((message.message as { usage?: unknown }).usage)
        host.session.append(
          'assistant/message',
          {
            turn,
            step,
            message: createAssistantMessage({
              content: blocks,
              source: { provider: route.provider, model: route.model },
            }),
            ...(usage === undefined ? {} : { usage }),
          },
          { surfaceOp: 'append', sourceEventSeqs: [] },
        )
        for (const call of toolCalls) {
          host.session.append('tool/call', { turn, step, callId: call.id, name: call.name, arguments: call.arguments })
          mainCallNames.set(String(call.id), call.name)
          // Claude Code 的 todo 工具在子进程内执行；DSH 侧把它们的调用投影为
          // 全量 todo/write 快照（增量工具跨回合恢复见 TaskCreate 结果绑定）。
          applyTodoToolUse(host, todoTracker, call.id, call.name, parseToolArguments(call.arguments))
        }
        if (toolCalls.length === 0) {
          host.session.append('step/end', { turn, step })
          stepOpen = false
        }
      } else if (message.type === 'user') {
        // 子 agent 的 tool_result 回包同样折叠进嵌套执行树（code-dispatch 结算边）。
        const parentToolUseId = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id
        if (parentToolUseId !== undefined && parentToolUseId !== null) {
          projectSubagentUser(host, subCalls, parentToolUseId, message.message.content)
          continue
        }
        for (const result of projectToolResults(message.message.content)) {
          // Agent/Task 的结果附带结构化 tool_use_result（AgentOutput）作为 meta：
          // 卡片据此渲染 token/耗时/工具统计，无需解析结果文本。
          const callName = mainCallNames.get(String(result.toolUseId))
          const meta = (callName === 'Agent' || callName === 'Task')
              && message.tool_use_result !== undefined
            ? message.tool_use_result as JsonValue
            : undefined
          host.session.append(
            'tool/result',
            {
              turn,
              step,
              message: createToolResultMessage({
                callId: result.toolUseId,
                content: result.content,
                isError: result.isError,
              }),
              ...(meta === undefined ? {} : { meta }),
            },
            { surfaceOp: 'append' },
          )
          // TaskCreate 的结果文本携带真实 taskId：把占位键重键为 id，使后续
          // TaskUpdate（含跨回合）能稳定定位该条目。优先使用 SDK 结构化输出。
          applyTodoToolResult(host, todoTracker, result.toolUseId, result.content, message.tool_use_result)
        }
        if (stepOpen) {
          host.session.append('step/end', { turn, step })
          stepOpen = false
        }
      } else if (message.type === 'result') {
        if (claudeSessionId !== message.session_id) {
          claudeSessionId = message.session_id
          deps.cache.set(host.agent, message.session_id)
          host.session.append('claude-code/session', { sessionId: message.session_id })
          // 关键状态变更：SDK 会话 id 首次确立或发生变化，续接链路据此排障。
          logger.debug('claude code session id recorded: %s', message.session_id)
        }
        endReason = message.subtype === 'success' && !message.is_error
          ? { kind: 'completed' }
          : { kind: 'error', error: { message: message.subtype, code: 'UNKNOWN' } }
        // 外部调用终态：SDK 查询耗时在此完整可得（含全部投影完成）。
        logger.info('turn finished: session=%s subtype=%s steps=%d durationMs=%d', host.session.id, message.subtype, step, Date.now() - turnStartedAt)
      } else if (message.type === 'system') {
        // task 生命周期：task_started 登记关联，task_progress/task_notification
        // 投影为 agent-progress/agent-end，驱动 Agent 卡片的实时进度与终态。
        const task = message as SdkTaskSystemMessage
        if (task.subtype === 'task_started' || task.subtype === 'task_notification') {
          // 循环关键节点：子 agent 生命周期里程碑（progress 高频，不在此列）。
          logger.debug('subagent task %s: task=%s', task.subtype, task.task_id)
        }
        projectTaskSystemMessage(host, taskTracker, task)
      }
      // 其他 SDK 消息类型在 M1 中被忽略。
    }
  } catch (error) {
    // 中断（会话取消/停止）是正常路径，不按错误处理；其余异常记录堆栈与
    // 上下文后原样上抛，交由 agent-loop 结算回合。
    if (error instanceof Error && error.name === 'AbortError') {
      logger.debug('turn aborted (session=%s)', host.session.id)
    } else {
      logger.error('sdk query failed: session=%s model=%s\n%s', host.session.id, route.model, error instanceof Error ? (error.stack ?? error.message) : String(error))
    }
    throw error
  } finally {
    // SDK 子进程随查询关闭：未终结的后台 task 不会跨回合存活，补发 stopped 让
    // Agent 卡片落定，绝不把 running 态留给下一份快照。
    for (const [taskId, callId] of taskTracker.unsettled) {
      host.session.append('claude-code/agent-end', { callId, taskId, status: 'stopped' })
    }
    taskTracker.unsettled.clear()
    if (stepOpen) {
      host.session.append('step/end', { turn, step })
    }
    try {
      q.close()
    } catch {
      // 尽力而为：整棵树的拆卸才是真正的边界。
    }
  }

  return { endReason, stop: false }
}
