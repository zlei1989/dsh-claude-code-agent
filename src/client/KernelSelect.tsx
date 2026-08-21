/**
 * KernelSelect —— composer 内核座位（`conversation.input.right`）。
 * 内核是会话每个回合运行的回合驱动器——原生循环（DeepSeek）或驱动
 * Claude Agent SDK 的 Claude Code 内核。当前内核是显式会话状态，经
 * 插件的回环内核端点（./kernel-api 中的 `getSessionKernel`）读取；
 * 切换仅经 `putSessionKernel` PUT 内核 id——绝不查询或更改模型。
 * 会话有对话历史后置灰并显示提示。
 */
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { IconCheckOutline16, IconWarningOutline16, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// 仅类型：引入 ui-conversation SlotMap 合并（input.right 列表）。
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { putSessionKernel } from './kernel-api'
import type { KernelSettingsStore } from './kernel-settings-store.ts'
import { kernelSelectCss as css } from './styles'

/** 本座位的注入接口：内核设置 store + 加载器。 */
export interface KernelSelectInjected {
  hooks: {
    /** 由渲染器绑定为 useKernel 的内核设置 store。 */
    kernel: KernelSettingsStore
  }
  /** 从会话内核端点加载当前内核状态。 */
  load: (sessionId: SessionId) => Promise<void>
}

/** 完整内核座位 props：运行时份额（标准套件 + InputZone 拥有者）与注入面。 */
export type KernelSelectProps =
  PropsRuntime<'conversation.input.right'> & InjectFace<KernelSelectInjected>

/** 一个内核选项。 */
interface Kernel {
  id: 'deepseek' | 'claude-code'
  label: string
}

/** 固定内核对：原生循环 vs. Claude Code SDK 驱动器。 */
const KERNELS: readonly Kernel[] = [
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'claude-code', label: 'Claude Code' },
]

/**
 * 渲染内核座位：一个显示会话当前内核的 chip，带一个列出固定内核对
 * 的菜单。切换把内核 id PUT 到会话内核端点（`putSessionKernel`）；
 * 会话有对话历史后置灰并显示提示（锁定状态以
 * `useSession(snapshot => snapshot.blank)` 为键）。被拒绝的切换保留
 * 原标签，并通过锚定在 composer 卡片上的瞬时 toast 展示
 * `KernelApiRequestError` 携带的宿主消息（如
 * `kernel-switch-unavailable`）。
 * @param props - 运行时份额（sessionId）+ 注入的内核 store 与加载器。
 * @returns 触发器，以及展开时的内核菜单；内核状态加载前渲染回退标签。
 */
export function KernelSelect({ sessionId, useKernel, useSession, load }: KernelSelectProps) {
  const [open, setOpen] = useState(false)
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const state = useKernel(snapshot => snapshot)
  const current = state.current
  // 会话已有对话记录时锁定内核：历史是在原内核下产生的。置灰只是展示层
  // 提示，宿主端点的 409 kernel-switch-unavailable（KernelApiRequestError.code）
  // 仍是权威边界。
  const locked = !useSession(snapshot => snapshot.blank)

  // 挂载：加载以解析触发器标签。
  useEffect(() => { void load(sessionId) }, [load, sessionId])

  // 菜单展开时监听页面点击：落在座位外即收起菜单（下次展开重新加载）。
  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    return () => { document.removeEventListener('mousedown', closeOutside) }
  }, [open])

  // 内核是显式状态：只要会话仍为空即可切换，与模型目录无关。
  const canSwitch = !locked

  // 切换内核：PUT 成功后重载座位状态；失败经 toast 展示宿主拒绝原因
  // （如 kernel-switch-unavailable），标签保持原内核。
  const choose = (target: Kernel['id']): void => {
    setOpen(false)
    if (target === current) return
    void putSessionKernel(sessionId, target).then(() => {
      void load(sessionId)
    }).catch((error: unknown) => {
      toastSeq.current += 1
      setToast({ seq: toastSeq.current, text: error instanceof Error ? error.message : String(error) })
    })
  }

  /* v8 ignore next -- 固定内核对穷尽 KERNELS 表，回退标签仅作类型收窄。 */
  const label = KERNELS.find(k => k.id === current)?.label ?? '内核'
  // 锁定提示优先于其它提示：有历史的会话不可切换内核。
  const lockHint = locked ? '会话已有对话记录，无法切换内核' : undefined

  return (
    <div ref={rootRef} className={css.root}>
      <button
        type="button"
        className={css.trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        title={lockHint ?? label}
        disabled={!canSwitch}
        onClick={() => {
          /* v8 ignore next -- 禁用按钮不派发 click 事件，防御性守卫不可达。 */
          if (!canSwitch) return
          if (open) {
            setOpen(false)
            return
          }
          setOpen(true)
          void load(sessionId)
        }}
      >
        <span className={css.triggerLabel}>{label}</span>
      </button>
      {open && (
        <div className={css.menu} role="menu" aria-label="内核">
          {KERNELS.map((kernel) => {
            const selected = kernel.id === current
            const disabled = kernel.id !== current && !canSwitch
            return (
              <button
                key={kernel.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={selected ? `${css.option} ${css.selected}` : css.option}
                disabled={disabled}
                onClick={() => { choose(kernel.id) }}
              >
                <span className={css.optionLabel}>{kernel.label}</span>
                <span className={css.check}>{selected ? <IconCheckOutline16 /> : null}</span>
              </button>
            )
          })}
        </div>
      )}
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutline16 />}
          anchor={rootRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
          onDone={() => { setToast(null) }}
        />
      )}
    </div>
  )
}
