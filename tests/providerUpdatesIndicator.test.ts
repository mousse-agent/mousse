import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DownloadsList, shortUpdateError } from '../src/renderer/components/downloads/DownloadsIndicator'
import { applyProviderOffers, applyProviderOperation, downloadsActions, providerUpdateOffers, receiveComputers, receiveProviderOffers, receiveProviderOperation, receiveUpdateState, resetDownloadsStore, useDownloadsStore, type DownloadEntry } from '../src/renderer/stores/downloadsStore'
import { useSkippedUpdate, useUpdateStore } from '../src/renderer/stores/updateStore'
import { NO_COMPUTERS, useComputersStore } from '../src/renderer/lib/computers'
import type { ComputerUpdateRow } from '../src/renderer/lib/updateEverywhere'
import type { InstanceSnapshot, UpdateAffordance } from '../src/shared/harness/status'
import type { ProviderOperationEvent } from '../src/shared/harness/types'
import type { UpdateState } from '../src/shared/updates'

const appState = (patch: Partial<UpdateState>): UpdateState => ({
  phase: 'idle', currentVersion: '1.0.0', channel: 'stable', releaseNotes: [], omittedReleaseCount: 0, ...patch
})

function snapshot(instanceId: string, patch: { driver?: InstanceSnapshot['driver']; displayName?: string; version?: string; path?: string; update?: UpdateAffordance; enabled?: boolean; builtIn?: boolean }): InstanceSnapshot {
  return {
    instanceId,
    driver: patch.driver ?? 'claude',
    displayName: patch.displayName ?? 'Claude Code',
    builtIn: patch.builtIn ?? true,
    enabled: { device: patch.enabled ?? true, effective: patch.enabled ?? true, setBy: 'device' },
    binary: { path: patch.path ?? `/bin/${instanceId}`, version: patch.version ?? '2.1.300', source: 'path' },
    ...(patch.update ? { update: patch.update } : {})
  } as InstanceSnapshot
}

const claudeUpdate = snapshot('claude', { update: { kind: 'advisory', command: 'claude update', latestVersion: '2.1.320' } })
const codexUpdate = snapshot('codex', {
  driver: 'codex', displayName: 'Codex', version: '0.160.0', update: { kind: 'advisory', command: 'npm install -g @openai/codex@latest', latestVersion: '0.170.0' }
})

// Server rendering reads a store's initial state, so the seed goes there too.
const seed = (entries: DownloadEntry[]) => {
  useDownloadsStore.setState({ entries })
  Object.assign(useDownloadsStore.getInitialState(), { entries })
}
const list = (entries: DownloadEntry[], notesOpen = false) => renderToStaticMarkup(createElement(DownloadsList, {
  entries, notesOpen, onToggleNotes: () => undefined, onInstall: () => undefined, onOpen: () => undefined
}))
const op = (patch: Partial<ProviderOperationEvent> & Pick<ProviderOperationEvent, 'phase'>): ProviderOperationEvent =>
  ({ operationId: 'op-1', instanceId: 'claude', kind: 'update', ...patch }) as ProviderOperationEvent

afterEach(() => {
  seed([])
  resetDownloadsStore()
  useUpdateStore.setState(appState({}), true)
  useSkippedUpdate.setState({ version: undefined })
  useComputersStore.setState(NO_COMPUTERS)
  vi.unstubAllGlobals()
})

describe('an agent update in its row', () => {
  it('shows a failure in its row with Retry, and Retry runs the update again', async () => {
    let entries = applyProviderOffers([], providerUpdateOffers([claudeUpdate]))
    entries = applyProviderOperation(entries, op({ phase: 'failed', error: { code: 'protocol', message: 'claude update failed (exit 1): network unreachable', instanceId: 'claude' } }), 'Claude Code', 1)
    // Still offered: the failure stays.
    entries = applyProviderOffers(entries, providerUpdateOffers([claudeUpdate]))
    const html = list(entries)
    expect(html).toMatch(/class="downloads-row-detail downloads-bad" role="alert">Update failed: network unreachable</)
    expect(html).toContain('title="claude update failed (exit 1): network unreachable"')
    expect(shortUpdateError('npm install -g @openai/codex@latest failed (exit 1): npm ERR! code ECONNRESET\nnpm ERR! network request to https://registry.npmjs.org/x failed'))
      .toBe('network request to https://registry.npmjs.org/x failed')
    // WinGet's output kept from its end starts mid-word and leads with progress: the failure shows instead.
    expect(shortUpdateError('winget upgrade --id OpenAI.Codex failed (exit 2316632146): …ages\n  BurntSushi.ripgrep.MSVC\nDownloading https://github.com/openai/codex/releases/x.zip\nSuccessfully verified installer hash\nAn unexpected error occurred while executing the command:\nInstaller failed with exit code: 0x8a150003'))
      .toBe('Installer failed with exit code: 0x8a150003')
    // OpenCode's upgrade marks each line and repeats "Upgrade failed" before the reason.
    expect(shortUpdateError('opencode upgrade failed (exit 1): T  Upgrade\n•  Using method: curl\nx  Upgrade failed\nx  The OpenCode installer failed\n|  /bin/bash: install: No such file'))
      .toBe('The OpenCode installer failed')
    expect(shortUpdateError('opencode upgrade failed (exit 1): T  Upgrade\n•  Using method: curl\nx  Upgrade failed\n|  /bin/bash: install: No such file'))
      .toBe('Upgrade failed')
    expect(html).toContain('aria-label="Try again"')

    const update = vi.fn(async () => ({ operationId: 'op-2', instanceId: 'claude', kind: 'update' }))
    vi.stubGlobal('window', { mousse: { providers: { instances: { update, install: vi.fn() } } } })
    seed(entries)
    downloadsActions.retry(useDownloadsStore.getState().entries[0])
    expect(useDownloadsStore.getState().entries[0]).toMatchObject({ phase: 'queued', error: undefined })
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith('claude'))
  })
})

describe('Update all', () => {
  it('starts the app download and updates every agent one after another', async () => {
    const calls: string[] = []
    let n = 0
    const update = vi.fn(async (instanceId: string) => {
      calls.push(`start ${instanceId}`)
      const operationId = `op-${++n}`
      setTimeout(() => {
        calls.push(`end ${instanceId}`)
        receiveProviderOperation({ operationId, instanceId, kind: 'update', phase: 'completed' })
      }, 5)
      return { operationId, instanceId, kind: 'update' as const }
    })
    const download = vi.fn(async () => appState({ phase: 'downloading', availableVersion: '1.1.0' }))
    vi.stubGlobal('window', { mousse: { providers: { instances: { update } }, updates: { download } } })
    useUpdateStore.setState(appState({ phase: 'available', availableVersion: '1.1.0' }), true)
    receiveProviderOffers(providerUpdateOffers([claudeUpdate, codexUpdate]))
    const running = downloadsActions.updateAll()
    expect(download).toHaveBeenCalledTimes(1)
    expect(useDownloadsStore.getState().entries.map((entry) => entry.phase)).toEqual(['queued', 'queued'])
    await running
    expect(calls).toEqual(['start claude', 'end claude', 'start codex', 'end codex'])
    expect(useDownloadsStore.getState().entries.map((entry) => entry.phase)).toEqual(['done', 'done'])
  })
})

describe('Skip', () => {
  const offer = (patch: Partial<UpdateState>) => {
    const state = appState({ phase: 'available', availableVersion: '1.1.0', ...patch })
    useUpdateStore.setState(state, true)
    receiveUpdateState(state)
    receiveComputers()
  }
  const rows = () => useDownloadsStore.getState().entries.map((entry) => `${entry.id}:${entry.phase}:${entry.toVersion}`)

  it('is under the version when other computers are listed, and leaves those out too', () => {
    vi.stubGlobal('window', {})
    const desktop = { node: 'b', name: 'Desktop', kind: 'computer', self: false, revoked: false, state: 'open', version: '0.9.0', update: { channel: 'stable', self: true, requests: true } }
    useComputersStore.setState({ devices: [desktop] } as never)
    offer({})
    expect(rows()).toEqual(['update:available:1.1.0', 'computers:available:undefined'])
    const computer = (node: string, name: string) => ({ node, name, state: 'available', how: 'Updates' }) as ComputerUpdateRow
    const html = renderToStaticMarkup(createElement(DownloadsList, {
      entries: useDownloadsStore.getState().entries, target: '1.1.0', computers: [computer('self', 'This'), computer('b', 'Desktop')], notesOpen: false, onToggleNotes: () => undefined, onInstall: () => undefined, onOpen: () => undefined
    }))
    expect(html.match(/>Skip this version</g)).toHaveLength(1)
    expect(html).not.toContain('Hide until a newer version')
    downloadsActions.skipUpdate()
    // Not even for this computer's own version: the desktop's updater takes only the newest one.
    expect(rows()).toEqual([])
    offer({ availableVersion: '1.2.0' })
    expect(rows()).toEqual(['update:available:1.2.0', 'computers:available:undefined'])
  })

  it('leaves the skipped version out until it is downloaded from Settings', async () => {
    const saved = new Map<string, string>()
    const download = vi.fn()
    vi.stubGlobal('window', { mousse: { updates: { download } }, localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) } })
    offer({})
    expect(rows()).toEqual(['update:available:1.1.0'])
    // Only once the row's details are open, with or without notes.
    expect(list(useDownloadsStore.getState().entries)).toContain('aria-expanded="false"')
    expect(list(useDownloadsStore.getState().entries)).not.toContain('>Skip this version<')
    expect(list(useDownloadsStore.getState().entries, true)).toContain('>Skip this version<')
    downloadsActions.skipUpdate()
    expect(rows()).toEqual([])
    // The next check finds the same version, and Update all leaves it alone.
    offer({ lastCheckedAt: 2 })
    expect(rows()).toEqual([])
    await downloadsActions.updateAll()
    expect(download).not.toHaveBeenCalled()
    // Settings reads the updater's own state, which still offers it; its download shows here.
    expect(useUpdateStore.getState()).toMatchObject({ phase: 'available', availableVersion: '1.1.0' })
    // A window opened later still knows it.
    vi.resetModules()
    expect((await import('../src/renderer/stores/updateStore')).useSkippedUpdate.getState().version).toBe('1.1.0')
    offer({ phase: 'downloading', downloadPercent: 5 })
    expect(rows()).toEqual(['update:downloading:1.1.0'])
    // Wanted after all: offered here again if Mousse quits before it is installed.
    offer({})
    expect(rows()).toEqual(['update:available:1.1.0'])
    expect(saved.size).toBe(0)
  })
})
