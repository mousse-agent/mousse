import type { CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import { StorageSettings } from '../../../src/renderer/components/StorageSettings'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import { STORAGE_POLICY_DEFAULTS, type SpareWorktrees, type StoragePolicy, type StorageWorktreeList, type StorageWorktreeRow } from '../../../src/shared/storage'
// The page's own styles and theme tokens; global.css adds Tailwind, which this page does not use.
import '../../../src/renderer/styles/themes/index.css'
import '../../../src/renderer/styles/layout-tokens.css'
import '../../../src/renderer/styles/compact-shell.css'
import '../../../src/renderer/styles/polish.css'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/modal-surface.css'
import '../../../src/renderer/styles/specular.css'
import '../../../src/renderer/styles/settings.css'

/*
 * Mounts the production Storage page against a scripted `window.mousse`. The scripted daemon keeps what
 * the page saves and answers from it, so a change only shows on screen if it was sent and read back.
 */

interface Call { method: string; args: unknown[] }
const calls: Call[] = []
const failures: string[] = []
window.addEventListener('error', (event) => failures.push(event.error?.stack ?? event.message))
window.addEventListener('unhandledrejection', (event) => failures.push(String(event.reason?.stack ?? event.reason)))

const MB = 1024 * 1024
const daemon = {
  policy: structuredClone(STORAGE_POLICY_DEFAULTS) as StoragePolicy,
  usageMode: 'ok' as 'ok' | 'malformed',
  runMode: 'ok' as 'ok' | 'fail',
  /** The next row action fails with this message. */
  actionFailure: '',
  /** Settings → Storage → Worktree folder, as the daemon reports it. */
  worktreeFolder: { folder: null as string | null, defaultFolder: '/Users/you/.mousse/repositories', connected: true, previous: [] as Array<{ folder: string; connected: boolean }> },
  /** Settings → Storage → Spare worktrees. A service from before them does not know the request. */
  knowsSpares: false,
  spares: {
    on: true,
    spares: [
      { id: 'r1', label: 'Mousse', bytes: 91 * MB }, { id: 'r2', label: 'Website', bytes: 17 * MB }, { id: 'r3', label: 'Game', bytes: 3 * 1024 * MB, tooLarge: true }
    ]
  } as SpareWorktrees,
  /** The next pick is a folder on a drive the daemon refuses. */
  refusePick: false,
  /** What the files of archived threads take. */
  archivedFileBytes: 18 * MB
}
const REFUSAL = "This drive (exFAT) can't store file permissions, which Git worktrees need. Pick a folder on an APFS, HFS+, NTFS or ext4 drive."
/** The folder the scripted folder picker answers with. */
const PICKED_FOLDER = '/Volumes/T7/Mousse worktrees'

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
/** The worktree list as the daemon answers it: one or two rows in every state. */
const worktreeList: StorageWorktreeList = {
  rows: [
    { id: 'live-1', group: 'live', label: 'Fix storage', threadId: 't1', projectId: 'p1', bytes: 400 * MB, lastUsedAt: ago(HOUR), reason: 'Saved and removed in 14 days unless used', keepReady: false, actions: ['trim', 'keepReady'] },
    { id: 'live-2', group: 'live', label: 'Small thread', threadId: 't5', bytes: 20 * MB, lastUsedAt: ago(2 * HOUR), reason: 'Saved and removed in 14 days unless used', keepReady: false, actions: ['trim', 'keepReady'] },
    { id: 'due-1', group: 'due', label: 'Try the new editor', threadId: 't8', bytes: 240 * MB, lastUsedAt: ago(16 * 24 * HOUR), reason: 'Not removed yet: node is running in it', keepReady: false, actions: ['trim', 'keepReady'] },
    { id: 'trimmed-1', group: 'trimmed', label: 'Add search', threadId: 't2', bytes: 50 * MB, lastUsedAt: ago(5 * 24 * HOUR), reason: 'Trimmed 2026-12-16. Saved and removed in 9 days unless used', keepReady: false, actions: ['restore', 'keepReady'] },
    { id: 'saved-1', group: 'saved', label: 'Landing page', threadId: 't3', lastUsedAt: ago(20 * 24 * HOUR), reason: 'Saved 2026-12-01; it comes back when the thread is used', keepReady: false, actions: ['restore', 'forget'], confirm: 'c-saved-1' },
    { id: 'saved-2', group: 'saved', label: 'Gone thread', lastUsedAt: ago(40 * 24 * HOUR), reason: 'Saved work of deleted thread Gone thread', keepReady: false, actions: ['restore', 'forget'], confirm: 'c-saved-2' },
    { id: 'lost-1', group: 'lost', label: 'Old idea', threadId: 't6', lastUsedAt: ago(60 * 24 * HOUR), reason: 'Its folder was deleted outside Mousse; it is rebuilt from the last turn when the thread is used', keepReady: false, actions: ['restore'] },
    { id: 'cannot-1', group: 'cannot-save', label: 'Big assets', threadId: 't7', bytes: 900 * MB, lastUsedAt: ago(30 * 24 * HOUR), reason: 'More than 1,000 ignored files', keepReady: false, actions: ['trim', 'keepReady', 'remove'], removeLoses: 'assets (ignored) is deleted for good; the rest is saved and comes back with the thread.', confirm: 'c-cannot-1' },
    { id: 'folder:/w/threads/stray', group: 'unclaimed', label: 'threads/stray', bytes: 30 * MB, lastUsedAt: ago(3 * 24 * HOUR), branch: 'old-branch', gitStatus: '2 changed files', reason: 'A Git worktree Mousse did not make', actions: ['trim', 'remove'], removeLoses: 'Its files are saved first and come back with Restore. Its branch stays.', confirm: 'c-folder' }
  ],
  totalBytes: 1640 * MB,
  cacheBytes: 900 * MB,
  lastCheck: { at: ago(HOUR), trimmed: { count: 2, bytes: 310 * MB }, removed: { count: 1, bytes: 1200 * MB } },
  running: false
}
/** What the scripted daemon does for a row's action: what the real one does, as the page sees it. */
function worktreeAction(action: string, id: string, options?: { keepReady?: boolean; confirm?: string }): { list: StorageWorktreeList } {
  const keepReady = options?.keepReady
  if (daemon.actionFailure) { const message = daemon.actionFailure; daemon.actionFailure = ''; throw new Error(`Error invoking remote method 'storage:worktreeAction': Error: ${message}`) }
  const row = worktreeList.rows.find((entry) => entry.id === id)
  if (!row) throw new Error('This worktree is no longer listed')
  const replace = (next: StorageWorktreeRow | undefined) => { worktreeList.rows = worktreeList.rows.flatMap((entry) => entry.id === id ? (next ? [next] : []) : [entry]) }
  if (action === 'restore') replace({ ...row, group: 'live', bytes: 120 * MB, lastUsedAt: new Date().toISOString(), reason: row.threadId ? 'Saved and removed in 14 days unless used' : 'Kept ready: never trimmed or removed', keepReady: !row.threadId, actions: ['trim', 'keepReady'] })
  // A kept-ready worktree is never trimmed, so it offers no Trim.
  else if (action === 'keepReady') replace({ ...row, keepReady, reason: keepReady ? 'Kept ready: never trimmed or removed' : 'Saved and removed in 14 days unless used', actions: keepReady ? ['keepReady'] : ['trim', 'keepReady'] })
  else if (action === 'trim') replace({ ...row, group: 'trimmed', bytes: 10 * MB, actions: ['restore', 'keepReady'] })
  else replace(undefined)
  worktreeList.totalBytes = worktreeList.rows.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)
  return { list: structuredClone(worktreeList) }
}

const names = { projects: { p1: 'Mousse', p2: 'Website' }, threads: { t1: 'Fix storage', t2: 'Add search', t3: 'Landing page', t4: 'Gone thread' } }
const localUsage = (fresh: boolean) => daemon.usageMode === 'malformed'
  ? { measuredAt: 'soon', durationMs: 'fast', partial: false, entries: [{ kind: 'logs', bytes: -1, files: 'many' }], names }
  : {
      measuredAt: new Date(Date.now() - (fresh ? 0 : 5 * 60_000)).toISOString(), durationMs: 10, partial: false, names,
      entries: [
        { kind: 'worktrees', projectId: 'p1', threadId: 't1', bytes: 400 * MB, files: 40 },
        { kind: 'worktrees', projectId: 'p1', threadId: 't2', bytes: 200 * MB, files: 20 },
        { kind: 'threads', projectId: 'p1', threadId: 't1', bytes: 60 * MB, files: 8 },
        { kind: 'threads', part: 'thread-files', projectId: 'p1', threadId: 't1', bytes: 40 * MB, files: 2 },
        { kind: 'browser', projectId: 'p2', bytes: 200 * MB, files: 20 },
        { kind: 'worktrees', projectId: 'p2', threadId: 't3', bytes: 50 * MB, files: 5 },
        // Measured, but no longer in the thread list (deleted since).
        { kind: 'worktrees', projectId: 'p2', threadId: 't4', bytes: 30 * MB, files: 3 },
        { kind: 'logs', bytes: 100 * MB, files: 3 }
      ]
    }
const laptopUsage = () => ({
  measuredAt: new Date(Date.now() - 60_000).toISOString(), durationMs: 10, partial: false,
  names: { projects: { p9: 'Laptop project' }, threads: { r1: 'Remote thread' } },
  entries: [{ kind: 'worktrees', projectId: 'p9', threadId: 'r1', bytes: 300 * MB, files: 30 }, { kind: 'logs', bytes: 20 * MB, files: 2 }]
})

const device = (node: string, name: string, state: 'open' | 'closed', self = false) => ({ node, name, caps: ['read'], keyEpoch: 1, expiresAt: 0, self, revoked: false, state })

const record = <A extends unknown[], R>(method: string, work: (...args: A) => R | Promise<R>) => async (...args: A): Promise<R> => {
  calls.push({ method, args: structuredClone(args) })
  return work(...args)
}

Object.assign(window, {
  mousse: {
    threads: {
      select: record('threads.select', async (_id: string) => undefined)
    },
    storage: {
      policy: async () => ({ policy: daemon.policy }),
      configure: record('storage.configure', (next: StoragePolicy) => { daemon.policy = structuredClone(next); return { policy: daemon.policy } }),
      usage: record('storage.usage', (options?: { refresh?: boolean }) => localUsage(options?.refresh === true)),
      archivedFiles: async () => ({ bytes: daemon.archivedFileBytes, files: 2 }),
      removeArchivedFiles: record('storage.removeArchivedFiles', () => { const bytes = daemon.archivedFileBytes; daemon.archivedFileBytes = 0; return { bytes, files: 2 } }),
      worktrees: record('storage.worktrees', () => ({ list: structuredClone(worktreeList) })),
      worktreeAction: record('storage.worktreeAction', worktreeAction),
      worktreeFolder: async () => ({ status: structuredClone(daemon.worktreeFolder) }),
      chooseWorktreeFolder: record('storage.chooseWorktreeFolder', () => {
        if (daemon.refusePick) { daemon.refusePick = false; throw { code: 'invalid_worktree_folder', message: REFUSAL, errorInfo: { category: 'internal', retryable: false } } }
        const before = daemon.worktreeFolder.folder
        daemon.worktreeFolder = { ...daemon.worktreeFolder, folder: PICKED_FOLDER, connected: true, previous: before ? [{ folder: before, connected: true }] : [] }
        return { status: structuredClone(daemon.worktreeFolder) }
      }),
      resetWorktreeFolder: record('storage.resetWorktreeFolder', () => {
        const before = daemon.worktreeFolder.folder
        daemon.worktreeFolder = { ...daemon.worktreeFolder, folder: null, connected: true, previous: before ? [{ folder: before, connected: true }] : [] }
        return { status: structuredClone(daemon.worktreeFolder) }
      }),
      spareWorktrees: async () => { if (!daemon.knowsSpares) throw new Error('Unknown method'); return structuredClone(daemon.spares) },
      setSpareWorktrees: record('storage.setSpareWorktrees', (on: boolean) => { daemon.spares = { on, spares: [] }; return structuredClone(daemon.spares) }),
      removeSpareWorktree: record('storage.removeSpareWorktree', (id: string) => { daemon.spares.spares = daemon.spares.spares.filter((spare) => spare.id !== id); return structuredClone(daemon.spares) }),
      cleanupRun: record('storage.cleanupRun', () => {
        if (daemon.runMode === 'fail') throw Object.assign(new Error('The cleanup service stopped'), { code: 'internal' })
        worktreeList.lastCheck = { at: new Date().toISOString(), trimmed: { count: 1, bytes: 20 * MB }, removed: { count: 0, bytes: 0 } }
        return { list: structuredClone(worktreeList) }
      })
    },
    platformRequest: {
      request: async (method: string, params: Record<string, unknown> = {}) => {
        if (method.startsWith('bridge.hub.') || method === 'projects.setSettings') calls.push({ method, args: [structuredClone(params)] })
        switch (method) {
          case 'projects.setSettings': {
            // As the daemon's projects.updated event does: the store gets the project with its folders.
            const { projectId, trimFolders } = params as { projectId: string; trimFolders: string[] }
            useAppStore.setState({ projects: useAppStore.getState().projects.map((project) => project.id === projectId ? { ...project, trimFolders } : project) })
            return {}
          }
          // Net v1 on, without routed threads or the new networking: Storage still lists the other computers.
          case 'net.status': return { enabled: true, self: { node: 'nod_self', name: 'This computer' }, keystore: 'unlocked' }
          case 'net.transport.list': return { manifests: [], records: {}, settings: {} }
          case 'net.ssh.list': return { records: [] }
          case 'bridge.nodes': return { nodes: [device('nod_self', 'This computer', 'open', true), device('nod_laptop', 'Laptop', 'open'), device('nod_server', 'Server', 'open'), device('nod_phone', 'Phone', 'closed'), { ...device('nod_guest', 'Guest', 'open'), caps: ['chat'] }] }
          case 'bridge.hub.storage':
            if (params.target === 'nod_laptop') return laptopUsage()
            throw Object.assign(new Error('Not permitted.'), { code: 'forbidden' })
          default: throw new Error(`Unscripted platform request ${method}`)
        }
      }
    }
  }
})

const scrolled: string[] = []
Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this.id) }
useAppStore.setState({
  profileId: 'fixture', profileReady: true, settingsOpen: true, activeThreadId: null,
  projects: [
    { id: 'p1', name: 'Mousse', path: '/Users/you/mousse', createdAt: '2026-10-01T00:00:00Z', order: 0 },
    { id: 'p2', name: 'Website', path: '/Users/you/website', createdAt: '2026-10-01T00:00:00Z', order: 1, trimFolders: ['.venv'] }
  ] as never,
  threads: [
    { id: 't1', name: 'Fix storage', projectId: 'p1', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z' },
    { id: 't2', name: 'Add search', projectId: 'p1', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-20T00:00:00Z' },
    { id: 't3', name: 'Landing page', projectId: 'p2', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-05T00:00:00Z' },
    // A thread of another computer, as this computer lists it: under the qualified id, with the computer in `node`.
    { id: 'nod_laptop:r1', name: 'Remote thread', node: 'nod_laptop', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-21T00:00:00Z' }
  ] as never
})

// ---- Driving the page ----

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector)
const $$ = <T extends HTMLElement = HTMLElement>(selector: string): T[] => [...document.querySelectorAll<T>(selector)]
const tid = (id: string) => `[data-testid="${id}"]`
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function until<T>(read: () => T | null | undefined | false, label: string, ms = 6000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out: ${label}`)
    await sleep(15)
  }
}
const settled = () => until(() => { const button = $<HTMLButtonElement>(tid('storage-usage-refresh')); return button && !button.disabled && !$(tid('storage-usage-loading')) }, 'usage settled')
const text = (selector: string) => ($(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim()
async function pick(testId: string, value: string): Promise<void> {
  const trigger = await until(() => $(tid(testId)), `select ${testId}`)
  trigger.click()
  const option = await until(() => $(`[role="option"][data-value="${value}"]`), `option ${value} of ${testId}`)
  option.click()
  await until(() => !$('[role="listbox"]'), 'list closed')
}
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
const press = (element: HTMLElement, key: string) => element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
const callsOf = (method: string) => calls.filter((call) => call.method === method)
const rowsOf = () => $$(tid('storage-usage-row')).map((row) => ({ key: row.dataset.key!, label: (row.querySelector('th')?.textContent ?? '').trim(), bytes: Number(row.dataset.bytes) }))
// What one view draws: the total once, the table rows, one tile per row with the row's swatch in the tile's colour, and no legend.
const swatchesMatch = () => $$(tid('storage-usage-row')).every((row) => {
  const tile = $$(tid('storage-tile')).find((candidate) => candidate.dataset.key === row.dataset.key)
  const swatch = row.querySelector<HTMLElement>(tid('storage-usage-swatch'))
  return !!tile && !!swatch && swatch.style.background === tile.style.getPropertyValue('--tile')
})
const viewOf = () => ({ rows: rowsOf(), total: text(tid('storage-usage-total')), tiles: $$(tid('storage-tile')).length, legend: $$('[data-testid="storage-legend-item"]').length, swatchesMatch: swatchesMatch() })
// The page's sections in document order.
const pageOrder = () => $$('#storage-usage, #storage-cleanup, #storage-worktrees').map((element) => element.id)
const valueOf = (testId: string) => $(tid(testId))?.dataset.value
const unavailable = () => text(tid('storage-usage-unavailable'))

async function customDays(testId: string, typed: string): Promise<{ typed: string; configureCalls: number; bound: string; ariaInvalid: string | null }> {
  const before = callsOf('storage.configure').length
  const input = $<HTMLInputElement>(tid(`${testId}-custom`)) ?? await (async () => { await pick(testId, 'custom'); return until(() => $<HTMLInputElement>(tid(`${testId}-custom`)), 'custom input') })()
  type(input, typed)
  press(input, 'Enter')
  await sleep(120)
  return { typed, configureCalls: callsOf('storage.configure').length - before, bound: text(tid(`${testId}-bound`)), ariaInvalid: $<HTMLInputElement>(tid(`${testId}-custom`))?.getAttribute('aria-invalid') ?? null }
}

async function run() {
  await until(() => $(tid('storage-usage-table')) && valueOf('storage-remove-select'), 'page loaded')
  await settled()
  const evidence: Record<string, unknown> = {}

  // The saved values reach the controls, and the rules say what they delete and never delete.
  evidence.initial = {
    remove: valueOf('storage-remove-select'),
    trim: valueOf('storage-trim-select'), subagents: valueOf('storage-subagents-select'), lowDisk: valueOf('storage-low-disk-select'),
    ruleRows: ['storage-trim', 'storage-subagents', 'storage-remove', 'storage-low-disk'].map((id) => ({ id, text: text(tid(id)) })),
    worktreesNote: text('#storage-cleanup .settings-muted'),
    groups: ['storage-worktrees', 'storage-usage', 'storage-cleanup'].map((id) => Boolean(document.getElementById(id))),
    machineSelect: Boolean($(tid('storage-machine-select'))),
    measuredAt: text(tid('storage-measured-at')),
    projectRows: rowsOf(), order: pageOrder()
  }

  // The worktree folder: the picker's folder is saved by the daemon and read back; Use default goes back, and the
  // worktrees made in the chosen folder are said to stay there.
  const folder: Record<string, unknown> = { initial: text(tid('storage-worktree-folder')), reset: Boolean($(tid('storage-worktree-folder-reset'))) }
  // A folder the daemon refuses is named in the row, and nothing changes.
  daemon.refusePick = true
  $<HTMLButtonElement>(tid('storage-worktree-folder-choose'))!.click()
  await until(() => $(tid('storage-worktree-folder-refused')), 'folder refused')
  folder.refused = { text: text(tid('storage-worktree-folder-refused')), pageError: text('.storage-settings > .storage-error'), unchanged: !$(tid('storage-worktree-folder-reset')) }
  $<HTMLButtonElement>(tid('storage-worktree-folder-choose'))!.click()
  await until(() => text(tid('storage-worktree-folder')).includes(PICKED_FOLDER), 'folder chosen')
  folder.chosen = text(tid('storage-worktree-folder'))
  folder.refusalCleared = !$(tid('storage-worktree-folder-refused'))
  $<HTMLButtonElement>(tid('storage-worktree-folder-reset'))!.click()
  await until(() => !$(tid('storage-worktree-folder-reset')), 'folder reset')
  folder.reset = text(tid('storage-worktree-folder'))
  folder.calls = [callsOf('storage.chooseWorktreeFolder').length, callsOf('storage.resetWorktreeFolder').length]
  evidence.worktreeFolder = folder

  // Spare worktrees: no group with a service that has none; Remove and the switch act at once, with no question.
  const spares: Record<string, unknown> = { older: Boolean($(tid('storage-spares'))), page: pageOrder() }
  daemon.knowsSpares = true
  document.dispatchEvent(new Event('visibilitychange'))
  const spareRows = () => $$(tid('storage-spare-row')).map((row) => ({ text: (row.textContent ?? '').trim(), remove: Boolean(row.querySelector('button')) }))
  const spareSwitch = () => $<HTMLInputElement>('#storage-spares-switch')!
  await until(() => spareRows().length === 3, 'spares shown')
  $('.storage-spare-list summary')!.click()
  Object.assign(spares, { shown: spareRows(), row: text(tid('storage-spares')), on: String(spareSwitch().checked) })
  const usageBefore = callsOf('storage.usage').length
  $<HTMLButtonElement>('[aria-label="Remove the spare worktree of Website"]')!.click()
  await until(() => spareRows().length === 2 && callsOf('storage.usage').length > usageBefore, 'spare removed and usage read again')
  spares.removed = { rows: spareRows().map((row) => row.text), dialog: Boolean($('[role="dialog"]')), call: callsOf('storage.removeSpareWorktree')[0]!.args }
  await until(() => !spareSwitch().disabled, 'spares free again')
  spareSwitch().click()
  await until(() => !spareRows().length && !spareSwitch().disabled, 'spares off')
  spares.off = { on: String(spareSwitch().checked), calls: callsOf('storage.setSpareWorktrees').map((call) => call.args), dialog: Boolean($('[role="dialog"]')) }
  evidence.spares = spares
  await settled()

  // Policy editing: each setting is sent, saved by the daemon and read back.
  $('.settings-advanced summary')!.click()
  const policy: Record<string, unknown> = {}
  // Choosing Custom and leaving the field empty, or pressing Escape, goes back to the saved value.
  await pick('storage-trim-select', 'custom')
  const emptyInput = await until(() => $<HTMLInputElement>(tid('storage-trim-select-custom')), 'custom input')
  // React's onBlur listens for focusout; the window itself may not hold focus.
  emptyInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await until(() => !$(tid('storage-trim-select-custom')), 'empty custom left')
  policy.emptyBlur = { shown: valueOf('storage-trim-select'), configureCalls: callsOf('storage.configure').length }
  await pick('storage-trim-select', 'custom')
  press(await until(() => $<HTMLInputElement>(tid('storage-trim-select-custom')), 'custom input again'), 'Escape')
  await until(() => !$(tid('storage-trim-select-custom')), 'escape left custom')
  policy.escape = { shown: valueOf('storage-trim-select') }
  const typed45 = await customDays('storage-remove-select', '45')
  await until(() => valueOf('storage-remove-select') === '45', 'remove shows 45')
  policy.custom45 = { ...typed45, saved: (callsOf('storage.configure').at(-1)!.args[0] as StoragePolicy).worktrees.removeDays, shown: valueOf('storage-remove-select'), inputGone: !$(tid('storage-remove-select-custom')) }
  policy.invalid = [await customDays('storage-remove-select', '0'), await customDays('storage-remove-select', '4000'), await customDays('storage-remove-select', 'abc'), await customDays('storage-remove-select', '4.5')]
  policy.stillSaved = { daemon: daemon.policy.worktrees.removeDays, configureCalls: callsOf('storage.configure').length }
  // A valid number after a refusal goes through and clears the message.
  const typed60 = await customDays('storage-remove-select', '60')
  await until(() => valueOf('storage-remove-select') === '60', 'remove shows 60')
  policy.recovered = { ...typed60, saved: daemon.policy.worktrees.removeDays }
  await pick('storage-remove-select', 'off')
  await until(() => valueOf('storage-remove-select') === 'off', 'remove off')
  policy.removeOff = daemon.policy.worktrees.removeDays
  await pick('storage-remove-select', '7')
  await until(() => valueOf('storage-remove-select') === '7', 'remove 7')
  policy.remove7 = daemon.policy.worktrees.removeDays
  await pick('storage-trim-select', '25')
  await until(() => valueOf('storage-trim-select') === '25', 'trim over 25 GB')
  policy.trimOver25 = daemon.policy.worktrees.cacheGb
  await pick('storage-subagents-select', 'off')
  await until(() => valueOf('storage-subagents-select') === 'off', 'subagents off')
  policy.subagentsOff = daemon.policy.worktrees.subagentDays
  await pick('storage-low-disk-select', '20')
  await until(() => valueOf('storage-low-disk-select') === '20', 'low disk 20')
  policy.lowDisk20 = daemon.policy.worktrees.lowDiskFreeGb
  policy.otherRulesKept = structuredClone(daemon.policy)
  evidence.policy = policy

  // The worktree list: every state in its own group, each row its name, why, size and last use.
  const cleanup: Record<string, unknown> = { initialLoads: callsOf('storage.worktrees').length }
  const manage = () => $<HTMLButtonElement>(tid('storage-manage'))!.click()
  manage()
  await until(() => $$(tid('storage-worktree-row')).length > 0, 'worktree rows')
  const search = $<HTMLInputElement>('.storage-filters input')!
  type(search, 'SMALL')
  await until(() => $$(tid('storage-worktree-row')).length === 1, 'filtered by name')
  cleanup.match = $(tid('storage-worktree-row'))!.dataset.rowId
  type(search, '')
  await until(() => $$(tid('storage-worktree-row')).length === 2, 'filter cleared')
  const rowText = (id: string) => text(`[data-row-id="${id}"]`)
  const rowEl = (id: string) => $(`[data-row-id="${id}"]`)
  const selectGroup = async (value: string) => {
    if (valueOf('storage-status') !== value) await pick('storage-status', value)
    await until(() => $(tid('storage-worktree-row'))?.dataset.group === value, 'folder status ' + value)
  }
  const openMenu = async (id: string, action: string) => {
    rowEl(id)!.querySelector<HTMLButtonElement>('.row-menu-btn')!.click()
    ;(await until(() => $<HTMLButtonElement>(`[role="menuitem"][data-action="${action}"]`), `${action} in the menu of ${id}`)).click()
  }
  const actionCalls = () => callsOf('storage.worktreeAction').map((call) => call.args)
  cleanup.summary = text(tid('storage-cleanup-summary'))
  const groups = []
  const controls: Record<string, unknown> = {}
  const menu: Record<string, string[]> = {}
  const rows: Record<string, string> = {}
  for (const [status, id] of Object.entries({ live: 'live-1', due: 'due-1', trimmed: 'trimmed-1', saved: 'saved-1', lost: 'lost-1', 'cannot-save': 'cannot-1', unclaimed: 'folder:/w/threads/stray' })) {
    await selectGroup(status)
    groups.push({ id: status, title: text(tid('storage-status')), rows: $$(tid('storage-worktree-row')).map((row) => row.dataset.rowId) })
    rows[status] = rowText(status === 'saved' ? 'saved-2' : id)
    controls[id] = {
      primary: rowEl(id)!.querySelector<HTMLElement>('.storage-row-actions > [data-action]')?.dataset.action ?? null,
      menu: Boolean(rowEl(id)!.querySelector('.row-menu-btn'))
    }
    if (status === 'trimmed' || status === 'lost') continue
    rowEl(id)!.querySelector<HTMLButtonElement>('.row-menu-btn')!.click()
    menu[id] = (await until(() => { const items = $$('[role="menuitem"]'); return items.length ? items : null }, `menu of ${id}`)).map((item) => item.textContent ?? '')
    press(document.body, 'Escape')
    await until(() => !$('[role="menu"]'), 'menu closed')
  }
  Object.assign(cleanup, { groups, controls, menu, rows })
  await selectGroup('saved')
  const usageCallsBefore = callsOf('storage.usage').length
  rowEl('saved-1')!.querySelector<HTMLButtonElement>('[data-action="restore"]')!.click()
  await until(() => callsOf('storage.usage').length > usageCallsBefore, 'usage re-read after an action')
  await selectGroup('live')
  cleanup.restore = { calls: actionCalls(), dialog: Boolean($(tid('storage-confirm'))), group: rowEl('saved-1')!.dataset.group }
  await openMenu('live-1', 'keepReady')
  await until(() => rowText('live-1').includes('Kept ready'), 'kept ready')
  cleanup.keepReady = { call: actionCalls().at(-1), row: rowText('live-1') }

  await selectGroup('saved')
  const confirmation = () => $(tid('storage-confirm'))!.closest('[role="dialog"]')!
  // Forget asks first, says what is lost, and does nothing until confirmed.
  await openMenu('saved-2', 'forget')
  await until(() => $(tid('storage-confirm')), 'forget confirm')
  cleanup.forgetDialog = { text: confirmation().textContent, button: text(tid('storage-confirm-action')), callsBefore: actionCalls().length }
  $<HTMLButtonElement>(tid('storage-confirm-action'))!.click()
  await until(() => !rowEl('saved-2') && !$(tid('storage-confirm')), 'forgotten')
  cleanup.forget = { call: actionCalls().at(-1), status: valueOf('storage-status'), rows: $$(tid('storage-worktree-row')).map((row) => row.dataset.rowId) }

  // Remove asks first with what is deleted for good; closing the dialog sends nothing.
  await selectGroup('unclaimed')
  await openMenu('folder:/w/threads/stray', 'remove')
  await until(() => $(tid('storage-confirm')), 'remove confirm')
  cleanup.removeDialog = { text: confirmation().textContent, button: text(tid('storage-confirm-action')) }
  const before = actionCalls().length
  confirmation().querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click()
  await until(() => !$(tid('storage-confirm')), 'remove dialog closed')
  cleanup.removeCancelled = { callsAdded: actionCalls().length - before, row: Boolean(rowEl('folder:/w/threads/stray')) }

  // A refused action says which row and why, and the list stays.
  await selectGroup('live')
  daemon.actionFailure = 'Thread is in use'
  rowEl('live-2')!.querySelector<HTMLButtonElement>('[data-action="trim"]')!.click()
  await until(() => $(tid('storage-cleanup-error')), 'action error')
  cleanup.actionError = { text: text(tid('storage-cleanup-error')), group: rowEl('live-2')!.dataset.group }

  // Clean up now runs the rules and shows the new last check.
  cleanup.enabled = !$<HTMLButtonElement>(tid('storage-cleanup-button'))!.disabled
  $<HTMLButtonElement>(tid('storage-cleanup-button'))!.click()
  await until(() => callsOf('storage.cleanupRun').length === 1 && !text(tid('storage-cleanup-summary')).includes('trimmed 2'), 'cleanup ran')
  cleanup.run = { summary: text(tid('storage-cleanup-summary')), error: Boolean($(tid('storage-cleanup-error'))) }
  daemon.runMode = 'fail'
  $<HTMLButtonElement>(tid('storage-cleanup-button'))!.click()
  await until(() => $(tid('storage-cleanup-error')), 'failure shown')
  cleanup.failure = text(tid('storage-cleanup-error'))
  daemon.runMode = 'ok'
  $<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!.click()
  await until(() => !$('[role="dialog"]'), 'folder manager closed')
  evidence.cleanup = cleanup

  // Extra folders to trim: saved with the chosen project; a name with a slash is never sent.
  const extra: Record<string, unknown> = { initial: $<HTMLInputElement>(tid('storage-extra-trim-input'))!.value }
  const input = $<HTMLInputElement>(tid('storage-extra-trim-input'))!
  type(input, 'build/cache')
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await until(() => $(tid('storage-extra-trim-problem')), 'bad name refused')
  extra.refused = { text: text(tid('storage-extra-trim-problem')), calls: callsOf('projects.setSettings').length }
  type(input, '.venv, .gradle , .venv')
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await until(() => callsOf('projects.setSettings').length === 1, 'folders saved')
  await until(() => $<HTMLInputElement>(tid('storage-extra-trim-input'))!.value === '.venv, .gradle', 'saved folders read back')
  extra.saved = { call: callsOf('projects.setSettings')[0]!.args[0], shown: $<HTMLInputElement>(tid('storage-extra-trim-input'))!.value, problem: Boolean($(tid('storage-extra-trim-problem'))) }
  await pick('storage-extra-trim-project', 'p2')
  await until(() => $<HTMLInputElement>(tid('storage-extra-trim-input'))!.value === '.venv', 'other project shown')
  extra.otherProject = $<HTMLInputElement>(tid('storage-extra-trim-input'))!.value
  evidence.extraTrim = extra

  // Disk usage: Group by changes the table; the total stays the sum of its rows.
  const usage: Record<string, unknown> = {}
  const project = viewOf()
  await pick('storage-groupby-select', 'thread')
  await until(() => rowsOf().some((row) => row.label === 'Fix storage'), 'thread rows')
  const thread = viewOf()
  await pick('storage-groupby-select', 'kind')
  await until(() => rowsOf().some((row) => row.label === 'Worktrees'), 'kind rows')
  const kind = viewOf()
  usage.byGroup = { project, thread, kind }
  usage.sortedBy = ''
  $<HTMLButtonElement>(tid('storage-sort-name'))!.click()
  await sleep(40)
  usage.sortedByName = rowsOf().map((row) => row.label)
  $<HTMLButtonElement>(tid('storage-sort-name'))!.click()
  await sleep(40)
  usage.sortedByNameDesc = rowsOf().map((row) => row.label)

  // Refresh asks the daemon to measure again, for this computer only.
  await pick('storage-groupby-select', 'project')
  const localUsageBefore = callsOf('storage.usage').length
  $<HTMLButtonElement>(tid('storage-usage-refresh'))!.click()
  await until(() => callsOf('storage.usage').length > localUsageBefore, 'refresh sent')
  await settled()
  usage.refreshLocal = { options: callsOf('storage.usage').at(-1)!.args[0], measured: text(tid('storage-measured-at')) }

  // A remote machine.
  const machineOptions = async () => { $(tid('storage-machine-select'))!.click(); const values = (await until(() => { const list = $$('[role="option"]'); return list.length ? list : null }, 'machine options')).map((option) => option.dataset.value); $(tid('storage-machine-select'))!.click(); await until(() => !$('[role="listbox"]'), 'closed'); return values }
  usage.machineOptions = await machineOptions()
  await pick('storage-machine-select', 'nod_laptop')
  await until(() => rowsOf().some((row) => row.label === 'Laptop project'), 'laptop rows')
  const hubBefore = callsOf('bridge.hub.storage').length
  usage.laptop = { hubCalls: callsOf('bridge.hub.storage').map((call) => call.args[0]), rows: rowsOf(), localCalls: callsOf('storage.usage').length }
  const localCallsBeforeRefresh = callsOf('storage.usage').length
  $<HTMLButtonElement>(tid('storage-usage-refresh'))!.click()
  await until(() => callsOf('bridge.hub.storage').length > hubBefore, 'laptop refreshed')
  await settled()
  usage.laptopRefresh = { localCallsAdded: callsOf('storage.usage').length - localCallsBeforeRefresh, hubCallsAdded: callsOf('bridge.hub.storage').length - hubBefore, hubParams: callsOf('bridge.hub.storage').at(-1)!.args[0] }

  // A remote machine that refuses is Unavailable, never zero.
  await pick('storage-machine-select', 'nod_server')
  await until(() => $(tid('storage-usage-none')), 'server unavailable')
  usage.server = { text: unavailable(), table: Boolean($(tid('storage-usage-table'))), none: text(tid('storage-usage-none')) }
  // One that is offline is not even asked.
  const phoneBefore = callsOf('bridge.hub.storage').filter((call) => (call.args[0] as { target: string }).target === 'nod_phone').length
  await pick('storage-machine-select', 'nod_phone')
  await until(() => unavailable().includes('Phone'), 'phone offline')
  usage.phone = { text: unavailable(), asked: callsOf('bridge.hub.storage').filter((call) => (call.args[0] as { target: string }).target === 'nod_phone').length - phoneBefore }
  // All machines: sums what answered and lists what did not.
  await pick('storage-machine-select', 'all')
  await until(() => unavailable().includes('Server') && unavailable().includes('Phone'), 'all machines answered')
  const allProject = { rows: rowsOf(), unavailable: unavailable(), total: text(tid('storage-usage-total')), machineColumn: Boolean($(tid('storage-sort-machine'))) }
  await pick('storage-groupby-select', 'kind')
  await until(() => rowsOf().some((row) => row.label === 'Worktrees'), 'all by kind')
  usage.all = { project: allProject, kind: { rows: rowsOf(), machineColumn: Boolean($(tid('storage-sort-machine'))) } }

  // A reply that fails validation is refused before it is drawn.
  await pick('storage-machine-select', 'self')
  await until(() => rowsOf().length > 0 && !unavailable(), 'back on this computer')
  daemon.usageMode = 'malformed'
  $<HTMLButtonElement>(tid('storage-usage-refresh'))!.click()
  await until(() => $(tid('storage-usage-none')), 'malformed refused')
  usage.malformed = { table: Boolean($(tid('storage-usage-table'))), rows: rowsOf().length, text: unavailable(), none: text(tid('storage-usage-none')) }
  daemon.usageMode = 'ok'
  $<HTMLButtonElement>(tid('storage-usage-refresh'))!.click()
  await until(() => $(tid('storage-usage-table')), 'recovered')
  await settled()

  // Removing the files of archived threads: asked first, with the size; the numbers are read again after.
  await pick('storage-groupby-select', 'kind')
  await until(() => $(tid('storage-remove-archived-files')), 'archived files offered')
  $<HTMLButtonElement>(tid('storage-remove-archived-files'))!.click()
  await until(() => $(tid('storage-remove-archived-confirm')), 'archived files asked')
  const askedArchived = { dialog: text('[role="dialog"]'), calls: callsOf('storage.removeArchivedFiles').length }
  const readsBefore = callsOf('storage.usage').length
  $<HTMLButtonElement>(tid('storage-remove-archived-confirm'))!.click()
  await until(() => !$(tid('storage-remove-archived-confirm')) && !$(tid('storage-remove-archived-files')), 'archived files removed')
  usage.archivedFiles = { ...askedArchived, removed: callsOf('storage.removeArchivedFiles').length, refreshed: callsOf('storage.usage').slice(readsBefore).map((call) => call.args[0]) }
  await settled()

  // Selecting a row goes somewhere.
  const links: Record<string, unknown> = {}
  await pick('storage-groupby-select', 'thread')
  await until(() => $$('.storage-row-link').some((link) => link.textContent === 'Fix storage'), 'thread links')
  links.goneThread = { listed: rowsOf().some((row) => row.label === 'Gone thread'), linked: $$('.storage-row-link').some((link) => link.textContent === 'Gone thread') }
  $$('.storage-row-link').find((link) => link.textContent === 'Fix storage')!.click()
  await until(() => callsOf('threads.select').length > 0, 'thread opened')
  await until(() => useAppStore.getState().settingsOpen === false, 'settings closed')
  links.localThread = { select: callsOf('threads.select').at(-1)!.args[0], settingsOpen: useAppStore.getState().settingsOpen }
  useAppStore.setState({ settingsOpen: true, activeThreadId: null })
  await pick('storage-groupby-select', 'project')
  await until(() => $$('.storage-row-link').some((link) => link.textContent === 'Mousse'), 'project links')
  const selectsBefore = callsOf('threads.select').length
  $$('.storage-row-link').find((link) => link.textContent === 'Mousse')!.click()
  await until(() => callsOf('threads.select').length > selectsBefore, 'project opened')
  links.project = { select: callsOf('threads.select').at(-1)!.args[0] }
  useAppStore.setState({ settingsOpen: true, activeThreadId: null })
  await pick('storage-groupby-select', 'kind')
  await until(() => $$('.storage-row-link').some((link) => link.textContent === 'Worktrees'), 'kind links')
  $$('.storage-row-link').find((link) => link.textContent === 'Worktrees')!.click()
  await until(() => scrolled.includes('storage-worktrees'), 'scrolled to the worktree rules')
  links.kind = { scrolledTo: scrolled.at(-1), logsIsLabel: !$$('.storage-row-link').some((link) => link.textContent === 'Logs') }
  await pick('storage-machine-select', 'nod_laptop')
  await pick('storage-groupby-select', 'thread')
  await until(() => $$('.storage-row-link').some((link) => link.textContent === 'Remote thread'), 'remote thread link')
  // It opens like a local thread, by its qualified id, and Settings gives way to it.
  const remoteSelects = callsOf('threads.select').length
  $$('.storage-row-link').find((link) => link.textContent === 'Remote thread')!.click()
  await until(() => callsOf('threads.select').length > remoteSelects, 'remote thread opened')
  await until(() => useAppStore.getState().settingsOpen === false, 'settings closed for the remote thread')
  links.remoteThread = { select: callsOf('threads.select').at(-1)!.args[0], dialog: Boolean($('[role="dialog"]')) }
  useAppStore.setState({ settingsOpen: true, activeThreadId: null })
  evidence.links = links
  await pick('storage-machine-select', 'self')
  await settled()
  evidence.usage = usage

  // With every rule off, Clean up now has nothing to do and says why.
  await pick('storage-remove-select', 'off')
  await until(() => valueOf('storage-remove-select') === 'off', 'remove off again')
  await pick('storage-trim-select', 'off')
  await until(() => valueOf('storage-trim-select') === 'off', 'trim off')
  await pick('storage-low-disk-select', 'off')
  await until(() => valueOf('storage-low-disk-select') === 'off', 'low disk off')
  manage()
  await until(() => $(tid('storage-cleanup-summary')), 'folder manager reopened')
  const runCallsBefore = callsOf('storage.cleanupRun').length
  const button = $<HTMLButtonElement>(tid('storage-cleanup-button'))!
  evidence.noRule = { disabled: button.disabled, title: button.title, policy: structuredClone(daemon.policy) }
  button.click()
  await sleep(100)
  evidence.noRule = { ...(evidence.noRule as object), runCallsAdded: callsOf('storage.cleanupRun').length - runCallsBefore }

  return { ...evidence, failures, calls: calls.map((call) => call.method) }
}

Object.assign(window, { storageFixture: { run, ready: () => Boolean($(tid('storage-usage-table')) && $(tid('storage-manage'))) } })
// The theme tokens hang off the document's theme, and the page's spacing tokens off .settings-page.
document.documentElement.dataset.theme = 'dark'
Object.assign(document.body.style, { margin: '0', fontFamily: "'Segoe UI', system-ui, sans-serif", fontSize: '14px', background: 'var(--surface-base)', color: 'var(--text-primary)' })
createRoot(document.getElementById('root')!).render(
  <div className="app settings-page" style={{ height: '100vh', display: 'flex', flexDirection: 'column', '--accent': '#a899ee', '--accent-rgb': '168, 153, 238' } as CSSProperties}>
    <div className="settings-body"><div className="settings-content"><StorageSettings /></div></div>
  </div>
)
