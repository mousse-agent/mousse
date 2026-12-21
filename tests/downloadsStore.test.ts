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
    expect(request).toHaveBeenCalledWith('computerUse.install', {})
    await vi.waitFor(() => expect(rows()).toEqual(['done']))
    store.resetDownloadsStore()
  })
})
