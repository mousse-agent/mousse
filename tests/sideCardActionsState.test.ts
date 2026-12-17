import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DONE_FEEDBACK_MS } from '../src/renderer/components/sideCard/actionsRunLogic'
import { executeQuickAction } from '../src/renderer/lib/executeQuickAction'
import type { QuickAction } from '../src/renderer/lib/quickActions'
import { useAppStore } from '../src/renderer/stores/appStore'
import { useQuickActionsStore } from '../src/renderer/stores/quickActionsStore'

vi.mock('../src/renderer/lib/executeQuickAction', () => ({ executeQuickAction: vi.fn() }))
// Server rendering has no document to portal into, so the portal renders in place.
vi.mock('../src/renderer/lib/floatingLayer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/lib/floatingLayer')>()),
  FloatingPortal: ({ children }: { children: unknown }) => children
}))
const execute = vi.mocked(executeQuickAction)

const action = (id: string, label = id): QuickAction => ({
  id, label, kind: 'bash', payload: 'echo', createdAt: '2026-10-24T10:00:00Z', updatedAt: '2026-10-24T10:00:00Z'
})
const deferred = () => {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const setProfile = (profileId: string) => useAppStore.setState({ profileId })
const runs = () => useQuickActionsStore.getState().runs

const storage = new Map<string, string>()
const initialApp = { ...useAppStore.getInitialState() }
const initialActions = { ...useQuickActionsStore.getInitialState() }

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) }
  })
  execute.mockReset()
  useQuickActionsStore.setState({ profileId: null, actions: [], runs: {}, editor: null })
  setProfile('alice')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useAppStore.setState({ profileId: 'default' })
  useQuickActionsStore.setState({ profileId: null, actions: [], runs: {}, editor: null })
  Object.assign(useAppStore.getInitialState(), initialApp)
  Object.assign(useQuickActionsStore.getInitialState(), initialActions)
})

describe('run state in the quick actions store', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('does nothing for a profile that is not active', async () => {
    await useQuickActionsStore.getState().runAction(action('a'), 'bob')
    expect(execute).not.toHaveBeenCalled()
    expect(runs()).toEqual({})
  })

  it('drops the departing profile feedback on a switch and ignores its late result', async () => {
    const gate = deferred()
    execute.mockReturnValueOnce(gate.promise)
    const pending = useQuickActionsStore.getState().runAction(action('a'), 'alice')
    useQuickActionsStore.getState().syncProfile()
    expect(runs().alice).toEqual({ id: 'a', phase: 'running' })

    setProfile('bob')
    useQuickActionsStore.getState().syncProfile()
    expect(runs()).toEqual({})

    execute.mockResolvedValueOnce(undefined)
    await useQuickActionsStore.getState().runAction(action('b'), 'bob')
    gate.reject(new Error('Profile changed while the quick action was running.'))
    await pending
    vi.advanceTimersByTime(DONE_FEEDBACK_MS - 1)
    expect(runs()).toEqual({ bob: { id: 'b', phase: 'done' } })
  })
})
