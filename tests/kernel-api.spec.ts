import { describe, expect, it, vi, afterEach } from 'vitest'
import { getSessionKernel, putSessionKernel, KernelApiRequestError } from '../src/client/kernel-api'

function stubFetchSequence(steps: { status: number; body: unknown }[]): void {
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

describe('client kernel api', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('getSessionKernel returns the current kernel', async () => {
    stubFetchSequence([{ status: 200, body: { current: 'claude-code' } }])
    await expect(getSessionKernel('s1')).resolves.toEqual({ current: 'claude-code' })
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/claude-code/sessions/s1/kernel')
  })

  it('getSessionKernel throws KernelApiRequestError with the server code', async () => {
    stubFetchSequence([{ status: 404, body: { error: { code: 'session-not-found', message: 'gone' } } }])
    await expect(getSessionKernel('s1')).rejects.toMatchObject({ code: 'session-not-found' })
  })

  it('putSessionKernel sends the kernel and returns the view', async () => {
    stubFetchSequence([{ status: 200, body: { current: 'deepseek' } }])
    await expect(putSessionKernel('s1', 'deepseek')).resolves.toEqual({ current: 'deepseek' })
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? []
    expect(url).toBe('/api/claude-code/sessions/s1/kernel')
    expect((init as RequestInit).method).toBe('PUT')
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ kernel: 'deepseek' })
  })

  it('putSessionKernel surfaces kernel-switch-unavailable', async () => {
    stubFetchSequence([{ status: 409, body: { error: { code: 'kernel-switch-unavailable', message: 'fixed' } } }])
    const failure = await putSessionKernel('s1', 'claude-code').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(KernelApiRequestError)
    expect((failure as KernelApiRequestError).code).toBe('kernel-switch-unavailable')
  })
})
