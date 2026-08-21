/**
 * 内核偏好行：此后新建会话的默认内核。当前会话切换仍在 composer
 * 内核座位上进行。状态是宿主默认内核；切换写入 `agent-default-kernel`
 * settings 段——绝不触碰模型。
 */

import { useEffect, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconChevronDownOutline14, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { KernelSettingsStore } from './kernel-settings-store.ts'
import type { KernelSettingsKey } from './locales.ts'
import { kernelRowCss as css } from './styles'

/** 宿主管理的偏好设置注册端业务接口。 */
export interface KernelRowInjected {
  hooks: {
    /** 由渲染器绑定为 useKernel 的内核设置快照 store。 */
    kernel: KernelSettingsStore
  }
  /** 行首次渲染时加载描述符。 */
  load: () => Promise<void>
  /**
   * 持久化一个内核作为后续创建会话的默认值。返回失败消息，或写入
   * 成功后返回 undefined。
   * @param kernel - 要设为默认的内核。
   */
  select: (kernel: 'deepseek' | 'claude-code') => Promise<string | undefined>
}

/** 完整组件 props。 */
export type KernelRowProps =
  PropsRuntime<'settings.general.item'>
  & PropsLocale<'settings.kernel'>
  & InjectFace<KernelRowInjected>

/** 固定内核对（与 composer 座位菜单一致的选项集）。 */
const KERNEL_OPTIONS: readonly { id: 'deepseek' | 'claude-code'; label: string }[] = [
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'claude-code', label: 'Claude Code' },
]

/**
 * 渲染新会话内核默认选择器。仅在写入进行中禁用——内核是显式状态，
 * 无模型目录依赖。
 * @param props - 组合的槽位 props。
 * @returns 该行；宿主未暴露内核设置时为 null。
 */
export function KernelRow({ load, select, useKernel, t }: KernelRowProps) {
  const state = useKernel(snapshot => snapshot)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void load()
  }, [load])

  const current = state.current
  const disabled = busy
  /* v8 ignore next -- 固定内核对穷尽 KERNEL_OPTIONS 表，回退标签仅作类型收窄。 */
  const label = KERNEL_OPTIONS.find(o => o.id === current)?.label ?? t('unavailable')
  const description: string = error ?? t('description')

  // 写入默认内核：select 返回失败文本时在行内 alert 展示（传输层拒绝或
  // settings 写入失败），成功则经 settingsLoad 立即回读刷新标签。
  const choose = async (kernel: 'deepseek' | 'claude-code'): Promise<void> => {
    setOpen(false)
    if (kernel === current || busy) return
    setBusy(true)
    setError(null)
    const failure = await select(kernel)
    setBusy(false)
    if (failure !== undefined) setError(failure)
  }

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t('title')}</div>
        <div className={css.desc} role={error === null ? undefined : 'alert'}>{description}</div>
      </div>
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        items={KERNEL_OPTIONS.map(option => ({ id: option.id, label: option.label }))}
        selectedId={current}
        onSelect={(id) => { void choose(id as 'deepseek' | 'claude-code') }}
        align="end"
        portal
        anchor={(
          <button
            type="button"
            className={css.selector}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={disabled}
            onClick={() => { setOpen(value => !value) }}
          >
            {busy ? t('loading') : label}
            <IconChevronDownOutline14 className={css.chevron} />
          </button>
        )}
      />
    </div>
  )
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 内核行文案。 */
    'settings.kernel': KernelSettingsKey
  }
}
