import { describe, expect, it } from 'vitest'
import { createKernelSettingsStore, deriveKernelState, accept } from '../src/client/kernel-settings-store'

describe('kernel settings store', () => {
  it('derives the state from a kernel id', () => {
    expect(deriveKernelState('claude-code')).toEqual({ current: 'claude-code' })
    expect(deriveKernelState('deepseek')).toEqual({ current: 'deepseek' })
  })

  it('createKernelSettingsStore starts with the deepseek kernel', () => {
    const store = createKernelSettingsStore()
    expect(store.getSnapshot()).toEqual({ current: 'deepseek' })
  })

  it('accept updates the store from a session.kernel value', () => {
    const store = createKernelSettingsStore()
    accept(store, 'claude-code')
    expect(store.getSnapshot()).toEqual({ current: 'claude-code' })
  })
})
