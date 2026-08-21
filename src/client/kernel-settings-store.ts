/**
 * 内核设置派生状态工厂。当前内核是显式状态——composer 座位的
 * session.kernel RPC 值，或设置行的宿主默认内核——绝不从所选模型派生。
 * 仅有的写入路径是 session.selectKernel 与 agent-default-kernel settings 段。
 */

import {
  createSnapshotStore, type SnapshotStore,
} from './snapshot-store'

/** 内核设置行快照。 */
export interface KernelSettingsState {
  /** 当前内核，从宿主读取。 */
  current: 'deepseek' | 'claude-code'
}

/** createKernelSettingsStore() 产出的 store 句柄。 */
export type KernelSettingsStore = SnapshotStore<KernelSettingsState>

/**
 * 从内核 id 派生内核状态。
 * @param current - session.kernel RPC 或宿主默认值报告的内核。
 * @returns 派生出的内核状态。
 */
export function deriveKernelState(current: 'deepseek' | 'claude-code'): KernelSettingsState {
  return { current }
}

/**
 * 创建持有当前内核的内核设置 store。store 以 deepseek 内核启动；
 * 调用 {@link accept} 传入 RPC 值来更新它。
 * @returns 内核状态的快照 store。
 */
export function createKernelSettingsStore(): KernelSettingsStore {
  return createSnapshotStore<KernelSettingsState>({ current: 'deepseek' })
}

/**
 * 从内核 id 更新 store。
 * @param store - 内核设置 store。
 * @param current - 宿主报告的内核。
 */
export function accept(store: KernelSettingsStore, current: 'deepseek' | 'claude-code'): void {
  store.set(deriveKernelState(current))
}
