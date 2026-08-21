/**
 * Claude Code 内核 subagent 投影的会话事件词汇（host 与 client 共享的类型
 *  augmentation）。Claude Code 的子 agent 不是 DSH 原生会话：它们是 SDK 子进程
 * 内的执行，driver 把 SDK 的 task 生命周期与嵌套消息投影为下列 log-only 事件，
 * client 侧的 `claude-code-agent-run` conversation definition 把它们折叠成
 * Agent 卡片背后的数据节点。这些事件永不进入模型上下文。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * 一次 subagent 运行的实时进度（SDK `task_progress` 的投影）。`callId` 是主线
     * 上那次 Agent 工具调用的 id；usage 三元组为 SDK 报告的累计值。
     */
    'claude-code/agent-progress': {
      callId: string
      taskId?: string
      totalTokens: number
      toolUses: number
      durationMs: number
      lastToolName?: string
      summary?: string
    }
    /**
     * 一次 subagent 运行的终态（SDK `task_notification` 的投影，或回合收尾时对内
     * 存活的 task 补发的 `stopped`——SDK 子进程随查询关闭，后台任务不会跨回合存活）。
     */
    'claude-code/agent-end': {
      callId: string
      taskId?: string
      status: 'completed' | 'failed' | 'stopped'
      summary?: string
      totalTokens?: number
      toolUses?: number
      durationMs?: number
    }
    /**
     * 深度 1 子 agent 的叙述块（text/thinking，SDK `forwardSubagentText` 转发）。
     * 更深层的文本不投影（其工具调用仍在嵌套执行树中可见）。
     */
    'claude-code/agent-text': {
      callId: string
      blocks: ContentBlock[]
    }
  }
}
