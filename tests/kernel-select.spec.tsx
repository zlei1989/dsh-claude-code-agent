// @vitest-environment jsdom
/**
 * KernelSelect 对接插件的回环内核端点：座位显示来自
 * GET /api/claude-code/sessions/:id/kernel 的会话内核，切换仅 PUT
 * 内核 id——绝不查询或更改模型。会话有对话历史后座位才禁用。
 * 被拒绝的切换（409 kernel-switch-unavailable）以瞬时 toast 展示。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConversationSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { KernelId } from '../src/shared/kernel'
import { getSessionKernel } from '../src/client/kernel-api'
import type { KernelSelectProps } from '../src/client/KernelSelect'
import { KernelSelect } from '../src/client/KernelSelect'
import { createKernelSettingsStore, accept } from '../src/client/kernel-settings-store'

interface FetchStep {
  status: number
  body: unknown
}

function stubFetchSequence(steps: FetchStep[]): void {
  const impl = vi.fn()
  for (const step of steps) {
    impl.mockResolvedValueOnce({
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      json: () => Promise.resolve(step.body),
    } as Response)
  }
  vi.stubGlobal('fetch', impl)
}

const okGet = (kernel: KernelId): FetchStep => ({ status: 200, body: { current: kernel } })

function putInits(): RequestInit[] {
  return vi.mocked(fetch).mock.calls
    .map(([, init]) => init as RequestInit | undefined)
    .filter((init): init is RequestInit => init?.method === 'PUT')
}

function setup(blank = true) {
  const store = createKernelSettingsStore()
  const load = async (sessionId: SessionId): Promise<void> => {
    try {
      const { current } = await getSessionKernel(sessionId)
      accept(store, current)
    } catch {
      // 端点不可用（会话未活/路由未挂）：保留既有快照。
    }
  }
  // 组件只读快照的 blank 位：最小对象即可驱动锁定态。
  const useSession: SnapshotSelectorHook<ConversationSnapshot> = selector =>
    selector({ blank } as ConversationSnapshot)
  const props = {
    sessionId: 's1' as SessionId,
    useKernel: bindSnapshotSelector(store),
    useSession,
    load,
  } as unknown as KernelSelectProps
  return render(<KernelSelect {...props} />)
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('KernelSelect', () => {
  it('renders the current kernel label after loading', async () => {
    stubFetchSequence([okGet('deepseek')])
    setup()
    expect(await screen.findByRole('button', { name: 'DeepSeek' })).toBeTruthy()
  })

  it('shows Claude Code as current when the session kernel is claude-code', async () => {
    stubFetchSequence([okGet('claude-code')])
    setup()
    expect(await screen.findByRole('button', { name: 'Claude Code' })).toBeTruthy()
  })

  it('stays enabled on a blank session regardless of the model catalog', async () => {
    // 内核与模型无关：目录里没有任何模型时席位依然可用（不读目录）。
    stubFetchSequence([okGet('deepseek')])
    setup()
    const trigger = await screen.findByRole('button', { name: 'DeepSeek' })
    expect(trigger.hasAttribute('disabled')).toBe(false)
  })

  it('disables the seat with an explanatory hint once the session has conversation history', async () => {
    stubFetchSequence([okGet('deepseek')])
    setup(false)
    const trigger = await screen.findByRole('button', { name: 'DeepSeek' })
    expect(trigger.hasAttribute('disabled')).toBe(true)
    expect(trigger.getAttribute('title')).toContain('已有对话记录')
    // 禁用触发器的点击是防御性空操作：菜单绝不打开。
    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('toggles the menu closed when the open trigger is clicked again', async () => {
    stubFetchSequence([okGet('deepseek'), okGet('deepseek')])
    setup()
    const trigger = await screen.findByRole('button', { name: 'DeepSeek' })
    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('lists exactly the two kernels and marks the current one', async () => {
    stubFetchSequence([okGet('deepseek'), okGet('deepseek')])
    setup()
    fireEvent.click(await screen.findByRole('button', { name: 'DeepSeek' }))
    expect(screen.getByRole('menu', { name: '内核' })).toBeTruthy()
    const items = await screen.findAllByRole('menuitemradio')
    expect(items.map(item => item.textContent)).toEqual(['DeepSeek', 'Claude Code'])
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('menuitemradio', { name: 'Claude Code' }).getAttribute('aria-checked')).toBe('false')
  })

  it('a pick PUTs the kernel id only to the session kernel endpoint', async () => {
    stubFetchSequence([okGet('deepseek'), okGet('deepseek'), okGet('claude-code'), okGet('claude-code')])
    setup()
    fireEvent.click(await screen.findByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Claude Code' }))
    const puts = putInits()
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]?.body as string)).toEqual({ kernel: 'claude-code' })
    const putCall = vi.mocked(fetch).mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')
    expect(putCall?.[0]).toBe('/api/claude-code/sessions/s1/kernel')
  })

  it('submits nothing when the current kernel is picked again, and toggles the menu closed', async () => {
    stubFetchSequence([okGet('deepseek'), okGet('deepseek')])
    setup()
    const trigger = await screen.findByRole('button', { name: 'DeepSeek' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'DeepSeek' }))
    expect(putInits()).toEqual([])
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('a rejection surfaces the host message as a toast and keeps the kernel', async () => {
    stubFetchSequence([
      okGet('deepseek'),
      okGet('deepseek'),
      { status: 409, body: { error: { code: 'kernel-switch-unavailable', message: 'fixed' } } },
    ])
    setup()
    fireEvent.click(await screen.findByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Claude Code' }))
    expect(putInits()).toHaveLength(1)
    const toast = await screen.findByRole('alert')
    expect(toast.textContent).toContain('fixed')
    expect(screen.getByRole('button', { name: 'DeepSeek' })).toBeTruthy()
  })

  it('dismisses the toast once its fade completes', async () => {
    vi.useFakeTimers()
    try {
      stubFetchSequence([
        okGet('deepseek'),
        okGet('deepseek'),
        { status: 409, body: { error: { code: 'kernel-switch-unavailable', message: 'fixed' } } },
      ])
      setup()
      await act(async () => {})
      fireEvent.click(screen.getByRole('button', { name: 'DeepSeek' }))
      await act(async () => {})
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Claude Code' }))
      await act(async () => {})
      expect(screen.getByRole('alert')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(4000) })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('button', { name: 'DeepSeek' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes the menu on an outside mousedown', async () => {
    stubFetchSequence([okGet('deepseek'), okGet('deepseek')])
    setup()
    fireEvent.click(await screen.findByRole('button', { name: 'DeepSeek' }))
    const menu = await screen.findByRole('menu')
    fireEvent.mouseDown(menu)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
