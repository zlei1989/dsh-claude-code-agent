/** `settings.kernel` 命名空间字典（内核行文案）。 */

/** 简体中文字典（键集的事实来源）。 */
export const zh = {
  'title': '内核',
  'description': '选择新会话的默认内核',
  'loading': '加载中',
  'unavailable': '不可用',
} satisfies Record<string, string>

/** settings.kernel 命名空间的键联合类型。 */
export type KernelSettingsKey = keyof typeof zh

/** 英文字典，对照 zh 键集校验完整性。 */
export const en = {
  'title': 'Kernel',
  'description': 'Default kernel for new sessions',
  'loading': 'Loading…',
  'unavailable': 'Unavailable',
} satisfies Record<KernelSettingsKey, string>

/** `claude-code-agent` 命名空间字典（Agent 卡片文案）。 */
export const zhAgent = {
  'title': '子代理',
  'status.running': '运行中',
  'status.completed': '已完成',
  'status.failed': '失败',
  'status.stopped': '已停止',
  'metrics': '{tokens} tok · {tools} 次调用 · {duration}',
  'prompt': '任务',
  'report': '报告',
  'narrative': '过程',
  'type': '类型',
} satisfies Record<string, string>

/** claude-code-agent 命名空间的键联合类型。 */
export type AgentRunKey = keyof typeof zhAgent

/** 英文字典，对照 zhAgent 键集校验完整性。 */
export const enAgent = {
  'title': 'Subagent',
  'status.running': 'Running',
  'status.completed': 'Completed',
  'status.failed': 'Failed',
  'status.stopped': 'Stopped',
  'metrics': '{tokens} tok · {tools} calls · {duration}',
  'prompt': 'Task',
  'report': 'Report',
  'narrative': 'Narrative',
  'type': 'Type',
} satisfies Record<AgentRunKey, string>
