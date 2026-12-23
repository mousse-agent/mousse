import { afterEach, describe, expect, it, vi } from 'vitest'

const downloading = (modelId: string, receivedBytes: number, totalBytes: number) =>
  ({ modelId, state: { status: 'downloading' as const, receivedBytes, totalBytes } })

describe('downloads store subscription', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('does not bring back a finished download when the first model list arrives late', async () => {
    vi.resetModules()
    const store = await import('../src/renderer/stores/downloadsStore')
    let listeners: Array<(status: ReturnType<typeof downloading> | { modelId: string; state: { status: 'downloaded' } }) => void> = []
    let replyList!: (list: unknown[]) => void
    const dictation = {
      localModels: () => new Promise<unknown[]>((resolve) => (replyList = resolve)),
      downloadLocalModel: vi.fn(),
      cancelLocalModelDownload: vi.fn(),
      onLocalModelStatus: (listener: (typeof listeners)[number]) => {
        listeners.push(listener)
        return () => { listeners = listeners.filter((entry) => entry !== listener) }
      }
    }
    vi.stubGlobal('window', { mousse: { dictation } })
    store.subscribeToDownloads()
    expect(replyList).toBeTypeOf('function')
    for (const listener of listeners) listener(downloading('moonshine-base', 5, 10))
    for (const listener of listeners) listener({ modelId: 'moonshine-base', state: { status: 'downloaded' } })
    // The list was read before the download finished.
    replyList([downloading('moonshine-base', 3, 10)])
    await new Promise((resolve) => setTimeout(resolve, 0))
    const entries = store.useDownloadsStore.getState().entries.map((entry) => `${entry.id}:${entry.phase}`)
    expect(entries).toEqual(['dictation-model:moonshine-base:done'])
    store.resetDownloadsStore()
  })

  it('shows Cua Driver while Mousse updates it, the reason when the update failed, and Retry runs it again', async () => {
    vi.resetModules()
    const store = await import('../src/renderer/stores/downloadsStore')
    const { useAppStore } = await import('../src/renderer/stores/appStore')
    useAppStore.setState({ profileReady: true })
    const found = { state: 'found', enabled: true, installable: true, path: '/home/me/.local/bin/cua-driver', source: 'default', pinnedVersion: '0.82.1' }
    let status: Record<string, unknown> = { ...found, version: '0.73.3', pin: 'older', update: 'waiting' }
    let changed: () => void = () => undefined
    const request = vi.fn(async (method: string) => (method === 'computerUse.install' ? { ...found, version: '0.82.1', pin: 'same' } : status))
    vi.stubGlobal('window', { mousse: { platformRequest: { request }, computerUse: { onDriverChanged: (listener: () => void) => { changed = listener; return () => undefined } } } })
    store.subscribeToDownloads()
    const rows = () => store.useDownloadsStore.getState().entries.filter((entry) => entry.kind === 'driver').map((entry) => `${entry.phase}${entry.error ? `: ${entry.error}` : ''}`)
    changed()
    await vi.waitFor(() => expect(rows()).toEqual(['queued']))
    status = { ...status, update: 'running' }
    changed()
    await vi.waitFor(() => expect(rows()).toEqual(['downloading']))
    status = { ...status, update: 'failed', updateError: 'curl: (6) Could not resolve host: github.com' }
    changed()
    await vi.waitFor(() => expect(rows()).toEqual(['failed: curl: (6) Could not resolve host: github.com']))
    store.downloadsActions.retry(store.useDownloadsStore.getState().entries.find((entry) => entry.kind === 'driver')!)
    await vi.waitFor(() => expect(rows()).toEqual(['done']))
    store.resetDownloadsStore()
  })

  /**
   * The window learns of an agent update from its events, and from this computer's agents list where events cannot
   * tell: an update that was running when the window opened, and one whose service restarted (no end ever comes).
   */
  describe('an agent update the window did not see end', () => {
    type Listener<T> = (value: T) => void
    const claude = (patch: { version?: string; offered?: boolean; install?: Record<string, unknown> } = {}) => ({
      instanceId: 'claude', driver: 'claude', displayName: 'Claude Code', builtIn: true,
      enabled: { device: true, effective: true, setBy: 'device' },
      binary: { path: '/home/me/.local/bin/claude', version: patch.version ?? '2.1.300', source: 'path' },
      install: { state: 'installed', canInstall: false, ...patch.install },
      ...(patch.offered === false ? {} : { update: { kind: 'advisory', command: 'claude update', latestVersion: '2.1.320' } })
    })

    async function windowWith(list: () => unknown[]) {
      vi.resetModules()
      const store = await import('../src/renderer/stores/downloadsStore')
      const operations: Array<Listener<unknown>> = []
      const restarts: Array<() => void> = []
      let next = 0
      const providers = {
        snapshots: vi.fn(async () => list()),
        onSnapshots: () => () => undefined,
        onOperation: (listener: Listener<unknown>) => { operations.push(listener); return () => undefined },
        onServiceRestarted: (listener: () => void) => { restarts.push(listener); return () => undefined },
        instances: {
          update: vi.fn(async (instanceId: string) => ({ operationId: `op-${++next}`, instanceId, kind: 'update' })),
          cancelInstall: vi.fn(async () => true)
        }
      }
      vi.stubGlobal('window', { mousse: { providers } })
      store.subscribeToDownloads()
      const row = () => store.useDownloadsStore.getState().entries.find((entry) => entry.id === 'agent:claude')
      const emit = (event: Record<string, unknown>) => { for (const listener of operations) listener({ instanceId: 'claude', kind: 'update', ...event }) }
      const restart = () => { for (const listener of restarts) listener() }
      return { store, providers, row, emit, restart }
    }

    it('ends after the service restarted: failed with the reason when the CLI did not change, updated when it did', async () => {
      let list = [claude()]
      const { store, providers, row, emit, restart } = await windowWith(() => list)
      await vi.waitFor(() => expect(row()?.phase).toBe('available'))
      const first = store.downloadsActions.updateAgent(row()!)
      await vi.waitFor(() => expect(providers.instances.update).toHaveBeenCalledTimes(1))
      emit({ operationId: 'op-1', phase: 'progress', message: 'Waiting for 1 chat to finish', waiting: true })
      await vi.waitFor(() => expect(row()).toMatchObject({ phase: 'downloading', sourceId: 'op-1' }))
      // The service restarted: the update is gone and its end never comes. The list read again shows none running.
      list = [claude()]
      restart()
      await vi.waitFor(() => expect(row()).toMatchObject({ phase: 'failed', error: store.SERVICE_RESTARTED.update }))
      expect(row()).not.toHaveProperty('waiting')
      // Update all moves on to the next agent.
      await first

      // Tried again; this time the update had finished when the service restarted, to a version newer than the one it
      // started from that is still not the newest: the list read again still offers an update, from the new version.
      store.downloadsActions.retry(row()!)
      await vi.waitFor(() => expect(providers.instances.update).toHaveBeenCalledTimes(2))
      emit({ operationId: 'op-2', phase: 'progress', message: 'Running claude update' })
      await vi.waitFor(() => expect(row()).toMatchObject({ phase: 'downloading', sourceId: 'op-2' }))
      list = [claude({ version: '2.1.310' })]
      restart()
      await vi.waitFor(() => expect(row()?.phase).toBe('done'))
      store.resetDownloadsStore()
    })

    it('a window that opens while an update waits shows why and can cancel it, then follows it to its end', async () => {
      const list = [claude({ install: { state: 'installing', operationId: 'op-9', operationKind: 'update', progress: { message: 'Waiting for 2 chats to finish', waiting: true } } })]
      const { store, providers, row, emit } = await windowWith(() => list)
      await vi.waitFor(() => expect(row()).toMatchObject({ phase: 'downloading', sourceId: 'op-9', message: 'Waiting for 2 chats to finish', waiting: true }))
      store.downloadsActions.cancel(row()!)
      expect(providers.instances.cancelInstall).toHaveBeenCalledWith('op-9')
      emit({ operationId: 'op-9', phase: 'cancelled' })
      expect(row()?.phase).toBe('cancelled')
      store.resetDownloadsStore()
    })
  })
})
