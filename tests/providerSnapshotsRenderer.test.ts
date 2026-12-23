import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveModelPrefs } from '../src/renderer/lib/modelFavorites'
import { beginProfileSwitch, useProviderSnapshotsStore } from '../src/renderer/lib/providerSnapshots'
import { useAppStore } from '../src/renderer/stores/appStore'
import { model, snapshot } from './providerSnapshotFixture'

describe('favorites', () => {
  it('saves the prefs of one instance one after another, so an older reply never lands last', async () => {
    const replies: Array<() => void> = []
    const setModelPrefs = vi.fn(() => new Promise<never>((_resolve, reject) => replies.push(() => reject(new Error('offline')))))
    vi.stubGlobal('window', { mousse: { providers: { instances: { setModelPrefs } } } })
    try {
      const first = saveModelPrefs('claude', { order: ['b', 'a'] })
      const second = saveModelPrefs('claude', { star: ['a'] })
      await vi.waitFor(() => expect(setModelPrefs).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(setModelPrefs).toHaveBeenCalledTimes(1)
      replies.shift()!()
      await expect(first).rejects.toThrow('offline')
      // A failed save does not stop the next one.
      await vi.waitFor(() => expect(setModelPrefs).toHaveBeenCalledTimes(2))
      expect(setModelPrefs).toHaveBeenLastCalledWith('claude', { star: ['a'] })
      replies.shift()!()
      await expect(second).rejects.toThrow('offline')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  describe('a profile switch while saves wait', () => {
    const SAVED_IN_A = 'claude-opus-4'
    const setup = () => {
      const calls: Array<{ profile: string; patch: unknown }> = []
      let release!: () => void
      const setModelPrefs = async (_id: string, patch: unknown) => {
        calls.push({ profile: useAppStore.getState().profileId, patch })
        if (calls.length === 1) await new Promise<void>((resolve) => (release = resolve))
        return snapshot({ models: { entries: [model(SAVED_IN_A, { favorite: true })], source: 'live' } })
      }
      vi.stubGlobal('window', { mousse: { providers: { instances: { setModelPrefs } } } })
      useAppStore.setState({ profileId: 'a' })
      useProviderSnapshotsStore.setState({ profileId: 'a', scopes: { device: { loading: false, snapshots: [snapshot()] } } })
      return { calls, release: () => release() }
    }
    const bindB = () => {
      useAppStore.setState({ profileId: 'b' })
      useProviderSnapshotsStore.setState({ profileId: 'b', scopes: { device: { loading: false, snapshots: [snapshot()] } } })
    }
    const deviceModels = () => useProviderSnapshotsStore.getState().scopes.device?.snapshots?.[0]?.models.entries.map((entry) => entry.id)

    afterEach(() => {
      vi.unstubAllGlobals()
      useAppStore.setState({ profileId: 'default' })
      useProviderSnapshotsStore.setState({ profileId: null, scopes: {} })
    })

    it('drops the save queued behind a pending one, and the pending reply, once the window is bound to another profile', async () => {
      const { calls, release } = setup()
      const first = saveModelPrefs('claude', { star: ['sonnet'] })
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      const second = saveModelPrefs('claude', { hide: ['opus'] })
      bindB()
      release()
      await Promise.all([first, second])
      expect(calls).toEqual([{ profile: 'a', patch: { star: ['sonnet'] } }])
      // Profile A's reply is not merged into profile B's snapshots.
      expect(deviceModels()).not.toContain(SAVED_IN_A)
      // A save made in profile B is sent there and shown.
      await saveModelPrefs('claude', { star: ['x'] })
      expect(calls[1]).toEqual({ profile: 'b', patch: { star: ['x'] } })
      expect(deviceModels()).toContain(SAVED_IN_A)
    })

    it('drops a queued save as soon as the switch starts, before the renderer learns the new profile', async () => {
      const { calls, release } = setup()
      const first = saveModelPrefs('claude', { star: ['sonnet'] })
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      const second = saveModelPrefs('claude', { hide: ['opus'] })
      const endSwitch = beginProfileSwitch()
      release()
      await Promise.all([first, second])
      // A save made while the switch is under way is not sent either.
      await saveModelPrefs('claude', { unhide: ['opus'] })
      endSwitch(true)
      bindB()
      expect(calls).toEqual([{ profile: 'a', patch: { star: ['sonnet'] } }])
    })

    it('a switch that fails leaves later saves going to the same profile', async () => {
      const { calls, release } = setup()
      beginProfileSwitch()(false)
      const saving = saveModelPrefs('claude', { star: ['sonnet'] })
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      release()
      await saving
      expect(calls).toEqual([{ profile: 'a', patch: { star: ['sonnet'] } }])
      expect(deviceModels()).toContain(SAVED_IN_A)
    })
  })
})

describe('loading the snapshots of a scope', () => {
  const deferred = () => {
    let resolve!: (value: ReturnType<typeof snapshot>[]) => void
    const promise = new Promise<ReturnType<typeof snapshot>[]>((done) => (resolve = done))
    return { promise, resolve }
  }
  const setup = () => {
    const replies: Array<ReturnType<typeof deferred>> = []
    const snapshots = vi.fn(() => {
      const reply = deferred()
      replies.push(reply)
      return reply.promise
    })
    vi.stubGlobal('window', { mousse: { providers: { snapshots } } })
    useAppStore.setState({ profileId: 'p1' })
    useProviderSnapshotsStore.setState({ profileId: 'p1', scopes: {} })
    return { replies }
  }
  const load = async (scope: { kind: 'device' }) => (await import('../src/renderer/lib/providerSnapshots')).loadProviderSnapshots(scope)
  const device = () => useProviderSnapshotsStore.getState().scopes.device

  afterEach(() => {
    vi.unstubAllGlobals()
    useAppStore.setState({ profileId: 'default' })
    useProviderSnapshotsStore.setState({ profileId: null, scopes: {} })
  })

  it('drops a reply that arrives after the window was bound to another profile', async () => {
    const { replies } = setup()
    const loading = load({ kind: 'device' })
    await vi.waitFor(() => expect(replies).toHaveLength(1))
    useAppStore.setState({ profileId: 'p2' })
    useProviderSnapshotsStore.setState({ profileId: 'p2', scopes: {} })
    replies[0].resolve([snapshot({ instanceId: 'from-p1' })])
    await loading
    expect(device()?.snapshots).toBeUndefined()
  })

  it('keeps the newest of two overlapping loads, and stays loading until it arrives', async () => {
    const { replies } = setup()
    const first = load({ kind: 'device' })
    await vi.waitFor(() => expect(replies).toHaveLength(1))
    const second = load({ kind: 'device' })
    await vi.waitFor(() => expect(replies).toHaveLength(2))
    replies[1].resolve([snapshot({ instanceId: 'newer' })])
    await second
    replies[0].resolve([snapshot({ instanceId: 'older' })])
    await first
    expect(device()?.snapshots?.map((entry) => entry.instanceId)).toEqual(['newer'])
    expect(device()?.loading).toBe(false)
  })

  it('does not clear loading when an older load finishes before the newest', async () => {
    const { replies } = setup()
    const first = load({ kind: 'device' })
    await vi.waitFor(() => expect(replies).toHaveLength(1))
    const second = load({ kind: 'device' })
    await vi.waitFor(() => expect(replies).toHaveLength(2))
    replies[0].resolve([snapshot({ instanceId: 'older' })])
    await first
    expect(device()?.loading).toBe(true)
    expect(device()?.snapshots).toBeUndefined()
    replies[1].resolve([snapshot({ instanceId: 'newer' })])
    await second
    expect(device()).toMatchObject({ loading: false, snapshots: [expect.objectContaining({ instanceId: 'newer' })] })
  })
})
