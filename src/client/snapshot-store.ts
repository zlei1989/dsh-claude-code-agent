/**
 * 最小快照 store：与 dsh-client-runtime 的 SnapshotStore 契约结构一致
 * （getSnapshot/subscribe/update/set），供 slots 渲染器把 inject `hooks`
 * 隔间里的裸可观察源绑定为 use<Name> 钩子。浏览器模块表不含 zustand/immer，
 * 因此这里用零依赖实现；update 经 structuredClone 取得可变草稿。
 */
export interface SnapshotStore<T> {
  getSnapshot(): T
  subscribe(fn: () => void): () => void
  update(mutator: (draft: T) => void): void
  set(next: T): void
}

/**
 * 创建一个同步刷新的快照 store。
 * @param init - 初始状态。
 * @returns 满足 SnapshotStore 契约的裸可观察源。
 */
export function createSnapshotStore<T>(init: T): SnapshotStore<T> {
  let state = init
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const fn of [...listeners]) fn() }
  return {
    getSnapshot: () => state,
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    update(mutator) {
      const draft = structuredClone(state) as T
      mutator(draft)
      state = draft
      notify()
    },
    set(next) {
      state = next
      notify()
    },
  }
}
