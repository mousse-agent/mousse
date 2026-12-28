// @vitest-environment jsdom
/**
 * The Extensions rail page: the rail opens it like Automations and Usage, Installed and Marketplace switch, an install
 * goes through the permission review and sends exactly the authority shown, a click opens an extension's Overview and
 * the gear its Settings, an installed extension's switch and its bot connections reach MMS with the generation the page
 * last read, and updates run one after another without one that waits for an answer holding up the rest.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EffectiveAuthority,
  ExtensionCatalogListing,
  ExtensionConnectionsView,
  ExtensionSettingContribution,
  ExtensionSummary
} from '../../src/shared/extensions/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/downloads/DownloadsIndicator', () => ({ DownloadsIndicator: () => null }))

const { ExtensionsPage } = await import('../../src/renderer/components/extensions/ExtensionsPage')
const { NavigationRail } = await import('../../src/renderer/components/NavigationRail')
const { activeRailPage, escapeLeavesRailPage, openRailPage, sidebarProfileShown, toggleRailPage } = await import('../../src/renderer/lib/railPages')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useCommandRegistry } = await import('../../src/renderer/commands/commandRegistry')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { connectExtensionsStore, useExtensionsStore } = await import('../../src/renderer/stores/extensionsStore')

const NO_AUTHORITY: EffectiveAuthority = { permissions: [], localCommands: [], remoteOrigins: [], secretSlots: [], panelCapabilities: [], summonablePanels: [] }

/** A package that starts a bundled program and reaches one host: the review must say both. */
const cutterAuthority: EffectiveAuthority = {
  permissions: ['mcp:local-process', 'network:api.cutter.dev', 'sidePanel'],
  localCommands: [{ serverId: 'render', target: 'linux-x64', command: '${extensionRoot}/bin/render', args: ['--stdio'], envKeys: [] }],
  remoteOrigins: ['https://api.cutter.dev'],
  secretSlots: [],
  panelCapabilities: [],
  summonablePanels: []
}

const studio = (over: Partial<ExtensionSummary['record']> = {}): ExtensionSummary => ({
  record: {
    extensionId: 'acme.studio',
    version: '1.2.0',
    generation: 7,
    status: 'ready',
    source: { kind: 'registry', registryId: 'official' },
    trustTier: 'verified',
    target: 'linux-x64',
    sha256: 'a'.repeat(64),
    manifest: { schemaVersion: 1, id: 'acme.studio', name: 'Studio', version: '1.2.0', publisher: 'acme', description: 'Edits video with agents.', engines: { mousse: '>=0.2.0' }, permissions: [] },
    ignoredContributions: [],
    approvedAuthority: NO_AUTHORITY,
    threadPolicy: 'all',
    autoUpdate: true,
    installedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over
  },
  connectedBotIds: [],
  missingSettings: [],
  accounts: []
})

const cutterListing: ExtensionCatalogListing = {
  registryId: 'official',
  entry: { id: 'acme.cutter', publisher: 'acme', name: 'Cutter', summary: 'Trims clips on your computer.', categories: ['Video'], versions: [] },
  publisher: { id: 'acme', displayName: 'Acme', trustTier: 'community' },
  resolved: { version: '2.0.0', target: 'linux-x64', effectiveAuthority: cutterAuthority },
  revoked: false
}
const notesListing: ExtensionCatalogListing = {
  registryId: 'official',
  entry: { id: 'acme.notes', publisher: 'acme', name: 'Notes', summary: 'Keeps meeting notes.', categories: ['Writing'], versions: [] },
  publisher: { id: 'acme', displayName: 'Acme', trustTier: 'official' },
  resolved: { version: '1.0.0', target: 'linux-x64', effectiveAuthority: cutterAuthority },
  revoked: false
}

function fakeExtensions(installed: ExtensionSummary[]) {
  useBotsStore.setState({ bots: [], loaded: true })
  let connections: ExtensionConnectionsView = {
    extensionId: 'acme.studio',
    threadPolicy: 'all',
    projectOverrides: [],
    mutedThreadIds: [],
    bots: [{ botId: 'b-garden', name: 'Garden', connected: true }, { botId: 'b-kai', name: 'Kai', connected: false }]
  }
  const api = {
    list: vi.fn(async () => ({ extensions: installed, registries: [] })),
    catalog: vi.fn(async () => ({ listings: [cutterListing, notesListing], staleRegistryIds: [] })),
    syncCatalog: vi.fn(async () => ({ synced: [] as string[], failed: [] as Array<{ registryId: string; message: string }> })),
    inspectLocal: vi.fn(),
    install: vi.fn(async () => ({ generation: 1 })),
    update: vi.fn(async () => ({ generation: 8 })),
    setEnabled: vi.fn(async () => ({ generation: 8 })),
    rollback: vi.fn(),
    uninstall: vi.fn(async () => ({ generation: 8 })),
    addRegistry: vi.fn(),
    removeRegistry: vi.fn(),
    connections: vi.fn(async () => connections),
    setConnection: vi.fn(async (request: { kind?: string; botId?: string; connected?: boolean; accounts?: string[] | null; threadPolicy?: ExtensionConnectionsView['threadPolicy'] }) => {
      const { accounts } = request
      if (request.kind === 'accounts') connections = request.botId
        ? { ...connections, bots: connections.bots.map((bot) => (bot.botId === request.botId ? { ...bot, accounts: accounts ?? undefined } : bot)) }
        : { ...connections, threadAccounts: accounts ?? undefined }
      else if (request.kind === 'threadPolicy') connections = { ...connections, threadPolicy: request.threadPolicy! }
      else connections = { ...connections, bots: connections.bots.map((bot) => bot.botId === request.botId ? { ...bot, connected: Boolean(request.connected) } : bot) }
      return connections
    }),
    settings: vi.fn(async () => ({ extensionId: 'acme.studio', values: {}, secretsSet: {} })),
    updateSettings: vi.fn(),
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
    pickLocalPackage: vi.fn(async () => null),
    panel: { listSessions: vi.fn(async () => ({ sessions: [] })), open: vi.fn(), close: vi.fn(), attach: vi.fn(), detach: vi.fn(), visible: vi.fn(), appearance: vi.fn() },
    onChanged: vi.fn(() => () => undefined),
    onPanelCommand: vi.fn(() => () => undefined),
    onPanelEvent: vi.fn(() => () => undefined),
    onPanelRuntime: vi.fn(() => () => undefined)
  }
  ;(window as unknown as { mousse: unknown }).mousse = { extensions: api, storage: { policy: async () => ({}) } }
  return api
}

const closed = { scheduledOpen: false, usageOpen: false, settingsOpen: false, extensionsOpen: false }
let host: HTMLDivElement
let root: Root
let disconnect: () => void = () => undefined

beforeEach(() => {
  useAppStore.setState({ ...closed, threadsSidebarOpen: true })
  useCommandRegistry.setState({ overlays: [] })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  disconnect()
  disconnect = () => undefined
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(closed)
})

const flush = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() })
async function mount(installed: ExtensionSummary[]) {
  const api = fakeExtensions(installed)
  disconnect = connectExtensionsStore()
  await act(async () => root.render(createElement(ExtensionsPage)))
  await flush()
  return api
}
const radio = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent === name)!
const click = (element: Element) => act(async () => { (element as HTMLElement).click() })
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const type = (input: HTMLInputElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

describe('Extensions in the navigation rail', () => {
  it('opens as its own rail page, closing the others, and hides the sidebar profile', async () => {
    useAppStore.getState().setUsageOpen(true)
    await openRailPage('extensions')
    const state = useAppStore.getState()
    expect(activeRailPage(state)).toBe('extensions')
    expect(state).toMatchObject({ extensionsOpen: true, usageOpen: false, scheduledOpen: false, settingsOpen: false })
    expect(sidebarProfileShown(state)).toBe(false)

    useAppStore.getState().setScheduledOpen(true)
    expect(useAppStore.getState().extensionsOpen).toBe(false)
  })

  it('Escape and a second click return to the workspace', async () => {
    await openRailPage('extensions')
    expect(escapeLeavesRailPage({ key: 'Escape', defaultPrevented: false, target: { closest: () => null } as unknown as EventTarget })).toBe(true)
    await toggleRailPage('extensions')
    expect(activeRailPage(useAppStore.getState())).toBeNull()
  })

  it('shows the Extensions item, current while open, with a dot only when an update waits for approval', async () => {
    fakeExtensions([studio({ status: 'update-pending-approval' })])
    useExtensionsStore.setState({ installed: [] })
    await act(async () => root.render(createElement(NavigationRail)))
    const item = () => host.querySelector('[data-mousse="rail-item"][data-mousse-item="extensions"]')!
    expect(item()).not.toBeNull()
    expect(host.querySelector('[data-testid="extensions-update-dot"]')).toBeNull()

    await act(async () => useExtensionsStore.setState({ installed: [studio({ status: 'update-pending-approval' })] }))
    expect(host.querySelector('[data-testid="extensions-update-dot"]')).not.toBeNull()

    await click(item())
    expect(item().getAttribute('aria-current')).toBe('page')
    expect(useAppStore.getState().extensionsOpen).toBe(true)
  })
})

describe('Extensions page', () => {
  it('starts on Marketplace when nothing is installed', async () => {
    const api = await mount([])
    expect(radio('Marketplace').getAttribute('aria-checked')).toBe('true')
    expect(api.catalog).toHaveBeenCalled()
    expect(host.querySelector('[data-listing-id="acme.cutter"]')).not.toBeNull()
  })

  it('switches between Installed and Marketplace, and search narrows the list', async () => {
    await mount([studio()])
    expect(radio('Installed').getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('[data-extension-id="acme.studio"]')).not.toBeNull()

    await click(radio('Marketplace'))
    await flush()
    expect(host.querySelectorAll('[data-listing-id]')).toHaveLength(2)

    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, 'trims')
    expect([...host.querySelectorAll('[data-listing-id]')].map((row) => row.getAttribute('data-listing-id'))).toEqual(['acme.cutter'])

    await click(radio('Installed'))
    expect(host.querySelector('[data-extension-id="acme.studio"]')).toBeNull()
  })

  /** The review of one marketplace install, as text without the folded commands. */
  const review = async (id: string) => {
    await click(host.querySelector(`[data-listing-id="${id}"] [data-action="install"]`)!)
    const shown = dialog()!.cloneNode(true) as HTMLElement
    for (const folded of shown.querySelectorAll('[hidden]')) folded.remove()
    return shown
  }

  it('reviews an install from a publisher Mousse doesn’t know: one warning, the exact command on request, and it approves exactly that', async () => {
    const api = await mount([])
    const shown = await review('acme.cutter')
    expect(shown.querySelector('[role="note"]')!.textContent).toBe('This can run programs on your computer. Only install it if you trust who made it.')
    expect(shown.textContent).toContain('Connects to api.cutter.dev')
    expect(shown.textContent).not.toContain('${extensionRoot}')
    await click(dialog()!.querySelector('.settings-more-btn')!)
    expect(dialog()!.querySelector('.settings-more-body:not([hidden])')!.textContent).toBe('${extensionRoot}/bin/render --stdio')
    expect(api.install).not.toHaveBeenCalled()

    await click(dialog()!.querySelector('[data-action="confirm-install"]')!)
    await flush()
    expect(api.install).toHaveBeenCalledWith({
      source: 'registry',
      registryId: 'official',
      extensionId: 'acme.cutter',
      version: '2.0.0',
      approvedAuthority: cutterAuthority
    })
    expect(dialog()).toBeNull()
  })

  it('an official install that runs a program says so calmly, with the same command to read', async () => {
    await mount([])
    const shown = await review('acme.notes')
    expect(shown.querySelector('[role="note"]')).toBeNull()
    expect(shown.textContent).toContain('Runs as a program on this computer')
    expect(dialog()!.textContent).toContain('${extensionRoot}/bin/render --stdio')
  })

  it('an update that asks for more waits, and its review says only what is new', async () => {
    const before = { ...cutterAuthority, permissions: ['mcp:local-process' as const], remoteOrigins: [] }
    const none = { permissions: [], localCommands: [], remoteOrigins: [], secretSlots: [], panelCapabilities: [], summonablePanels: [] }
    const pending = { version: '1.3.0', target: 'linux-x64' as const, sha256: 'b'.repeat(64), approvedAuthority: cutterAuthority,
      authorityDiff: { widened: true, added: { ...none, remoteOrigins: ['https://api.cutter.dev'] }, changed: { localCommands: cutterAuthority.localCommands, panelCapabilities: [] }, removed: none } }
    const api = await mount([studio({ status: 'update-pending-approval', approvedAuthority: before, pendingUpdate: pending })])
    expect(line()).toBe('An update is waiting for your OK')
    await click(installedRow().querySelector('[data-action="update"]')!)
    expect([...dialog()!.querySelectorAll('[data-authority]')].map((row) => row.firstChild!.textContent)).toEqual(['Changes the program it runs on this computer', 'Connects to api.cutter.dev'])
    await click(dialog()!.querySelector('[data-action="confirm-install"]')!)
    await flush()
    expect(api.update).toHaveBeenCalledWith({ extensionId: 'acme.studio', expectedGeneration: 7, approvedAuthority: cutterAuthority, expectedSha256: 'b'.repeat(64) })
  })

  const installedRow = () => host.querySelector<HTMLElement>('[data-extension-id="acme.studio"]')!
  const line = () => host.querySelector('[data-extension-status]')?.textContent
  /** The Settings tab, and the Overview beside it. */
  const page = () => host.querySelector('[data-extension-detail="acme.studio"]')
  const overview = () => host.querySelector('[data-extension-page="acme.studio"] .extension-overview')
  const openSettings = () => click(installedRow().querySelector('[data-action="open-settings"]')!)
  const rowMenu = async (name: string, row: HTMLElement = installedRow()) => {
    await click(row.querySelector('[aria-haspopup="menu"]')!)
    await click(document.querySelector(`[role="menu"] [data-action="${name}"]`)!)
    await flush()
  }
  const settings = (...list: ExtensionSettingContribution[]) => ({ manifest: { ...studio().record.manifest, highlights: ['Cut clips'], contributes: { settings: list } } })
  const key: ExtensionSettingContribution = { key: 'apiKey', label: 'API key', kind: 'secret', required: true }
  const accountsSetting: ExtensionSettingContribution = { key: 'accounts', label: 'Accounts', kind: 'accounts', required: true, accounts: { appPassword: {} } }
  const account = (email: string, status?: 'ok' | 'needs_sign_in') => ({ email, method: 'app-password' as const, isDefault: false, addedAt: 'a', ...(status ? { status } : {}) })

  it.each<[string, ExtensionSummary, string, boolean]>([
    ['nothing to set up', studio(), 'Edits video with agents.', false],
    ['nothing to set up and no description', { ...studio({ manifest: { ...studio().record.manifest, description: undefined } }), publisherName: 'Acme' }, 'Made by Acme', false],
    ['a missing key', { ...studio(settings(key)), missingSettings: ['apiKey'] }, 'Not connected yet', true],
    ['a saved key, which nothing checked', studio(settings(key)), 'Edits video with agents.', false],
    ['a missing choice', { ...studio(settings({ key: 'region', label: 'Region', kind: 'string', required: true })), missingSettings: ['region'] }, 'Not set up yet', true],
    ['no account', { ...studio(settings(accountsSetting)), missingSettings: ['accounts'] }, 'Not connected yet', true],
    ['turned off with no account', { ...studio({ ...settings(accountsSetting), status: 'disabled' }), missingSettings: ['accounts'] }, 'Not connected yet', false],
    ['one account', { ...studio(settings(accountsSetting)), accounts: [account('me@gmail.com')] }, 'me@gmail.com', false],
    ['three accounts', { ...studio(settings(accountsSetting)), accounts: [account('a@x.io'), account('b@x.io', 'ok'), account('c@x.io')] }, '3 accounts', false],
    ['its account stopped', { ...studio(settings(accountsSetting)), accounts: [account('me@gmail.com', 'needs_sign_in')] }, 'Stopped working', false],
    ['one of its accounts stopped', { ...studio(settings(accountsSetting)), accounts: [account('a@x.io'), account('b@x.io', 'needs_sign_in')] }, 'b@x.io stopped working', false],
    ['it failed', studio({ status: 'failed', failure: { code: 'start', message: 'The program didn’t start.' } }), 'The program didn’t start.', false],
    ['withdrawn', studio({ status: 'revoked', revocation: { reason: 'Malware', revokedAt: 'a' } }), 'Withdrawn: Malware', false]
  ])('the status line with %s', async (_kind, summary, text, setUp) => {
    await mount([summary])
    expect(line()).toBe(text)
    expect(installedRow().querySelector('[data-action="set-up"]') !== null).toBe(setUp)
  })

  it('a click opens its Overview, the gear and Set up its Settings; its switch and ⋯ open nothing', async () => {
    const api = await mount([{ ...studio(settings(key)), missingSettings: ['apiKey'] }])
    const back = () => click(host.querySelector('[data-action="back"]')!)
    for (const [selector, atSettings] of [['[data-extension-status]', false], ['.extension-row-open', false], ['[data-action="open-settings"]', true], ['[data-action="set-up"]', true]] as const) {
      await click(installedRow().querySelector(selector)!)
      expect([selector, page() !== null, overview() !== null]).toEqual([selector, atSettings, !atSettings])
      await back()
    }
    await click(installedRow().querySelector('[role="switch"]')!)
    await flush()
    expect(api.setEnabled).toHaveBeenCalledWith({ extensionId: 'acme.studio', expectedGeneration: 7, enabled: false })
    const accountsOf = (extensionId: string) => ({ [`${extensionId}:accounts`]: { extensionId, key: 'accounts', accounts: [] } })
    await act(async () => useExtensionsStore.setState({ accounts: { ...accountsOf('acme.studio'), ...accountsOf('acme.studio.pro') } }))
    await rowMenu('uninstall')
    expect(host.querySelector('[data-extension-page]')).toBeNull()
    await click(dialog()!.querySelector('[data-action="confirm-uninstall"]')!)
    await flush()
    expect(useExtensionsStore.getState().accounts).toEqual(accountsOf('acme.studio.pro'))
    expect(api.uninstall).toHaveBeenCalledWith({ extensionId: 'acme.studio', expectedGeneration: 7, removeData: false })
  })

  it('an update comes first in the list, with what is new in it and its button', async () => {
    const plain = { ...studio(), record: { ...studio().record, extensionId: 'acme.archive', manifest: { ...studio().record.manifest, name: 'Archive' } } }
    const api = await mount([plain, studio()])
    expect(host.querySelector('[data-action="update"]')).toBeNull()
    const offer = (notes?: string) => act(async () => useExtensionsStore.setState({ installed: [plain, { ...studio(), availableUpdate: { version: '1.3.0', authorityDiff: {} as never, ...(notes ? { notes } : {}) } }] }))
    await offer()
    expect(line()).toBe('Version 1.3.0')
    await offer('Exports faster')
    expect(line()).toBe('Exports faster')
    expect([...host.querySelectorAll('[data-extension-id]')].map((row) => row.getAttribute('data-extension-id'))).toEqual(['acme.studio', 'acme.archive'])
    expect(host.querySelector('[data-action="update-all"]')).toBeNull()
    await click(installedRow().querySelector('[data-action="update"]')!)
    expect(api.update).toHaveBeenCalledWith({ extensionId: 'acme.studio', expectedGeneration: 7 })
  })

  it('Update all updates each in turn: one that asks for more is asked about while the rest go on, and one that fails is named', async () => {
    const none = { permissions: [], localCommands: [], remoteOrigins: [], secretSlots: [], panelCapabilities: [], summonablePanels: [] }
    const pending = { version: '2.0.0', target: 'linux-x64' as const, sha256: 'b'.repeat(64), approvedAuthority: cutterAuthority,
      authorityDiff: { widened: true, added: { ...none, remoteOrigins: ['https://api.cutter.dev'] }, changed: { localCommands: [], panelCapabilities: [] }, removed: none } }
    const one = (id: string): ExtensionSummary => ({ ...studio({ extensionId: `acme.${id}`, manifest: { ...studio().record.manifest, name: id } }), availableUpdate: { version: '2.0.0', authorityDiff: {} as never } })
    let installed = ['ask-a', 'ask-b', 'broken', 'plain'].map(one)
    const api = await mount(installed)
    api.list.mockImplementation(async () => ({ extensions: installed, registries: [] }))
    const asked: string[] = []
    let finish: () => void = () => undefined
    ;(api.update as unknown as ReturnType<typeof vi.fn>).mockImplementation(async ({ extensionId, approvedAuthority }: { extensionId: string; approvedAuthority?: unknown }) => {
      asked.push(`${extensionId}${approvedAuthority ? ' approved' : ''}`)
      if (extensionId === 'acme.broken') throw new Error('No space left')
      if (extensionId === 'acme.plain') await new Promise<void>((resolve) => { finish = resolve })
      installed = installed.map((row) => (row.record.extensionId !== extensionId ? row : extensionId.startsWith('acme.ask') && !approvedAuthority
        ? { ...row, record: { ...row.record, status: 'update-pending-approval' as const, pendingUpdate: pending } }
        : studio({ extensionId, manifest: { ...studio().record.manifest, name: row.record.manifest.name } })))
      return { generation: 8 }
    })
    await click(host.querySelector('[data-action="update-all"]')!)
    for (let i = 0; i < 4; i += 1) await flush()
    // `plain` is still being updated, and nobody answered for `ask-a` yet.
    expect(asked).toEqual(['acme.ask-a', 'acme.ask-b', 'acme.broken', 'acme.plain'])
    expect(dialog()!.textContent).toContain('ask-a')
    await click(dialog()!.querySelector('[data-action="confirm-install"]')!)
    await flush()
    expect(asked.at(-1)).toBe('acme.ask-a approved')
    expect(dialog()!.textContent).toContain('ask-b')
    await click(dialog()!.querySelector('.modal-close')!)
    expect(dialog()).toBeNull()
    await act(async () => finish())
    await flush()
    expect(asked).toHaveLength(5)
    expect(host.querySelector('.extensions-error')!.textContent).toBe('broken: No space left')
    // The one left without an answer still offers its update.
    expect([...host.querySelectorAll('[data-action="update"]')].map((button) => button.closest('[data-extension-id]')!.getAttribute('data-extension-id'))).toEqual(['acme.ask-b', 'acme.broken'])
  })

  it('Update all leaves out one updated by hand meanwhile, and stops when the window goes to another profile', async () => {
    const one = (id: string, version: string): ExtensionSummary => ({ ...studio({ extensionId: `acme.${id}`, version }), ...(version === '1.2.0' ? { availableUpdate: { version: '2.0.0', authorityDiff: {} as never } } : {}) })
    let versions: Record<string, string> = {}
    const api = await mount([])
    api.list.mockImplementation(async () => ({ extensions: Object.entries(versions).map(([id, version]) => one(id, version)), registries: [] }))
    const updates: Array<{ id: string; finish: () => Promise<void> }> = []
    ;(api.update as unknown as ReturnType<typeof vi.fn>).mockImplementation(({ extensionId }: { extensionId: string }) => new Promise((resolve) => {
      const id = extensionId.slice('acme.'.length)
      updates.push({
        id,
        finish: async () => {
          await act(async () => { versions = { ...versions, [id]: '2.0.0' }; resolve({ generation: 8 }) })
          await flush()
        }
      })
    }))
    const begin = async () => {
      versions = { a: '1.2.0', b: '1.2.0', c: '1.2.0', d: '1.2.0' }
      updates.length = 0
      await act(async () => useExtensionsStore.getState().refresh())
      await click(radio('Installed'))
      await click(host.querySelector('[data-action="update-all"]')!)
      expect(updates.map((row) => row.id)).toEqual(['a'])
    }
    await begin()
    for (const id of ['b', 'c']) await click(host.querySelector(`[data-extension-id="acme.${id}"] [data-action="update"]`)!)
    // `b` is done and `c` still running when the turn comes to them.
    await updates[1]!.finish()
    await updates[0]!.finish()
    expect(updates.map((row) => row.id)).toEqual(['a', 'b', 'c', 'd'])
    await updates[2]!.finish()
    await updates[3]!.finish()
    expect(host.querySelector('.extensions-error')).toBeNull()

    await begin()
    disconnect()
    disconnect = connectExtensionsStore()
    await flush()
    await updates[0]!.finish()
    expect(updates.map((row) => row.id)).toEqual(['a'])
  })

  it('in the Marketplace an installed one has the gear and ⋯, and the rest Install', async () => {
    const api = await mount([studio()])
    api.catalog.mockResolvedValue({ listings: [cutterListing, { ...notesListing, entry: { ...notesListing.entry, id: 'acme.studio', name: 'Studio' } }], staleRegistryIds: [] })
    await act(async () => useExtensionsStore.getState().loadCatalog())
    await click(radio('Marketplace'))
    await flush()
    const row = host.querySelector<HTMLElement>('[data-listing-id="acme.studio"]')!
    expect(row.querySelector('[data-action="install"]')).toBeNull()
    expect(host.querySelector('[data-listing-id="acme.cutter"] [data-action="install"]')).not.toBeNull()
    await rowMenu('uninstall', row)
    expect(dialog()!.textContent).toContain('Uninstall Studio?')
    await click(dialog()!.querySelector('.modal-close')!)
    await click(row.querySelector('[data-action="open-settings"]')!)
    expect(page()).not.toBeNull()
  })

  it('after an install that needs setting up, its Settings open; one that needs nothing stays in the list', async () => {
    const installed: ExtensionSummary[] = []
    await mount(installed)
    const install = async (id: string, summary: ExtensionSummary) => {
      await click(radio('Marketplace'))
      await flush()
      await click(host.querySelector(`[data-listing-id="${id}"] [data-action="install"]`)!)
      installed.push({ ...summary, record: { ...summary.record, extensionId: id } })
      await click(dialog()!.querySelector('[data-action="confirm-install"]')!)
      await flush()
    }
    await install('acme.notes', studio())
    expect(host.querySelector('[data-extension-detail]')).toBeNull()
    await install('acme.cutter', { ...studio(settings(key)), missingSettings: ['apiKey'] })
    expect(host.querySelector('[data-extension-detail="acme.cutter"]')).not.toBeNull()
  })

  it('Settings that need a key lead to its field, and hide who can use it until then', async () => {
    const api = await mount([{ ...studio(settings(key)), missingSettings: ['apiKey'] }])
    await openSettings()
    await flush()
    expect(page()!.textContent).toContain('Add your key to start')
    expect(page()!.textContent).not.toContain('Who can use it')
    expect(page()!.querySelector('input')).toBeNull()
    await click(page()!.querySelector('[data-action="set-up"]')!)
    expect(document.activeElement).toBe(page()!.querySelector('input'))

    api.list.mockResolvedValue({ extensions: [studio(settings(key))], registries: [] })
    await act(async () => useExtensionsStore.getState().refresh())
    await flush()
    expect(page()!.textContent).toContain('Who can use it')
  })

  it('its Settings have only the bots that have it; + gives it to another, and one switched off stays in place until the page is left', async () => {
    const api = await mount([studio()])
    await openSettings()
    await flush()
    const bot = (id: string) => page()!.querySelector<HTMLButtonElement>(`[data-bot-id="${id}"] [role="switch"]`)
    expect(bot('b-garden')!.getAttribute('aria-checked')).toBe('true')
    expect(bot('b-kai')).toBeNull()

    await click(page()!.querySelector('[aria-label="Add a bot"]')!)
    expect(document.querySelector('[role="menu"]')!.textContent).toBe('Kai')
    await click(document.querySelector('[data-action="add-bot-b-kai"]')!)
    await flush()
    expect(api.setConnection).toHaveBeenCalledWith({ extensionId: 'acme.studio', kind: 'bot', botId: 'b-kai', connected: true })
    expect(bot('b-kai')!.getAttribute('aria-checked')).toBe('true')
    expect(page()!.querySelector('[aria-label="Add a bot"]')).toBeNull()

    await click(bot('b-garden')!)
    await flush()
    expect(api.setConnection).toHaveBeenCalledWith({ extensionId: 'acme.studio', kind: 'bot', botId: 'b-garden', connected: false })
    expect(bot('b-garden')!.getAttribute('aria-checked')).toBe('false')
    await click(host.querySelector('[data-action="back"]')!)
    await openSettings()
    await flush()
    expect(bot('b-garden')).toBeNull()

    await click(host.querySelector('.extension-page-actions [role="switch"]')!)
    await flush()
    expect(api.setEnabled).toHaveBeenCalledWith({ extensionId: 'acme.studio', expectedGeneration: 7, enabled: false })
  })

  it('Overview shows what the listing says, and all it may do with the exact command behind a button', async () => {
    const authority = { ...cutterAuthority, permissions: [...cutterAuthority.permissions, 'skills' as const, 'secrets' as const], secretSlots: ['apiKey'] }
    await mount([{ ...studio({ approvedAuthority: authority }), listing: {
      id: 'acme.studio', publisher: 'acme', name: 'Studio', summary: 'Edits video.', description: 'One.\n\n<b>Two</b>', features: ['unknown-here', 'constructor'].map((icon) => ({ title: 'Cut', detail: 'By what is said', icon })), examples: ['Cut the pauses'],
      homepageUrl: 'https://acme.dev/studio', notes: 'First one', publishedAt: '2026-12-01T00:00:00.000Z'
    } }])
    await click(installedRow())
    await flush()
    expect([...overview()!.querySelectorAll('.extension-lead')].map((row) => row.textContent)).toEqual(['One.', '<b>Two</b>'])
    // A name Mousse has no icon for, whatever it is, gets the check.
    expect(overview()!.querySelectorAll('.extension-features svg')).toHaveLength(2)
    expect([...overview()!.querySelectorAll('h2')].map((row) => row.textContent)).toEqual(['What it can do', 'Try asking', 'What’s new', 'Access', 'Information'])
    const command = overview()!.querySelector<HTMLElement>('.settings-more-body')!
    expect([command.hidden, command.textContent]).toEqual([true, '${extensionRoot}/bin/render --stdio'])
    await click(overview()!.querySelector('.settings-more-btn')!)
    expect(command.hidden).toBe(false)
    command.remove()
    expect([...overview()!.querySelectorAll('[data-authority]')].map((row) => row.textContent)).toEqual(['Runs as a program on this computer Show the command', 'Connects to api.cutter.dev', 'Keeps what you enter on this computer', 'Adds a side panel', 'Adds instructions for your agents'])
  })

  it('one from a file has an Overview made of its own package, without headings for what is missing', async () => {
    const local = studio({ source: { kind: 'local' } as never, trustTier: 'local', manifest: { ...studio().record.manifest, highlights: ['Cut clips'], homepage: 'javascript:alert(1)' } })
    await mount([local])
    await click(installedRow())
    await flush()
    expect(host.querySelector('.extension-page-title p')!.textContent).toBe('Edits video with agents.')
    expect([...overview()!.querySelectorAll('h2')].map((row) => row.textContent)).toEqual(['What it can do', 'Information'])
    expect([...overview()!.querySelectorAll('.extension-features li, dt')].map((row) => row.textContent)).toEqual(['Cut clips', 'Version'])
  })
})

describe('Marketplace sync', () => {
  it('opening the page checks what is due, a source that failed shows with Retry, and Check for updates asks for all', async () => {
    const api = fakeExtensions([])
    let synced = false
    api.list.mockImplementation(async () => ({ extensions: [], registries: [{ id: 'acme-src', name: 'Acme source' }] as never }))
    api.catalog.mockImplementation(async () => ({ listings: synced ? [cutterListing] : [], staleRegistryIds: [] }))
    api.syncCatalog.mockImplementationOnce(async () => {
      synced = true
      return { synced: ['official'], failed: [{ registryId: 'acme-src', message: 'The catalog has expired.' }] }
    })
    disconnect = connectExtensionsStore()
    await act(async () => root.render(createElement(ExtensionsPage)))
    for (let i = 0; i < 4; i += 1) await flush()

    expect(api.syncCatalog.mock.calls).toEqual([[{ due: true }]])
    expect(host.querySelector('[data-listing-id="acme.cutter"]')).not.toBeNull()
    const retry = () => host.querySelector<HTMLButtonElement>('[data-action="retry-sync"]')
    expect(retry()?.closest('[role="alert"]')?.textContent).toContain('Acme source could not be refreshed: The catalog has expired.')
    api.syncCatalog.mockImplementation(async () => ({ synced: ['official', 'acme-src'], failed: [] }))
    await click(retry()!)
    for (let i = 0; i < 4; i += 1) await flush()
    expect(retry()).toBeNull()

    await click(host.querySelector('.extensions-head [aria-haspopup="menu"]')!)
    await click(document.querySelector('[data-action="check-updates"]')!)
    expect(api.syncCatalog.mock.calls.slice(1)).toEqual([[undefined], [undefined]])

    // The service read a failed source on its timer since: a visit finds nothing due, and the message goes.
    await act(async () => useExtensionsStore.setState({ syncErrors: [{ registryId: 'acme-src', message: 'Offline.' }] }))
    expect(retry()).not.toBeNull()
    api.syncCatalog.mockImplementation(async () => ({ synced: [], failed: [] }))
    await act(async () => useExtensionsStore.getState().syncCatalog({ due: true }))
    expect(retry()).toBeNull()
  })

  it('shows extension logos and Marketplace thumbnails, and a listing’s page opens its pictures over the whole window', async () => {
    const logoUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const shotUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjDAGACdaBAZ2vJ4GAAAAAElFTkSuQmCC'
    const listingWithMedia: ExtensionCatalogListing = {
      ...cutterListing,
      iconDataUrl: logoUrl,
      entry: {
        ...cutterListing.entry,
        iconUrl: 'https://cdn.cutter.dev/logo.png',
        screenshots: [
          { url: 'https://cdn.cutter.dev/timeline.png', alt: 'Live timeline preview' },
          { url: 'https://cdn.cutter.dev/export.png', alt: 'Export presets' }
        ]
      }
    }
    const api = fakeExtensions([studio()])
    api.catalog.mockResolvedValue({ listings: [listingWithMedia], staleRegistryIds: [] })
    const media = vi.fn().mockResolvedValue({
      iconDataUrl: logoUrl,
      screenshots: [
        { dataUrl: shotUrl, alt: 'Live timeline preview' },
        { dataUrl: shotUrl, alt: 'Export presets' }
      ]
    })
    ;(api as Record<string, unknown>).media = media
    disconnect = connectExtensionsStore()
    await act(async () => root.render(createElement(ExtensionsPage)))
    await flush()
    // Installed row without iconDataUrl falls back to the puzzle glyph.
    expect(host.querySelector('[data-extension-id="acme.studio"] [data-has-logo="false"]')).not.toBeNull()

    // Switch to Marketplace: logo and preview thumbnail strip load.
    await click(radio('Marketplace'))
    for (let i = 0; i < 4; i += 1) await flush()
    const logoImg = host.querySelector<HTMLImageElement>('[data-listing-id="acme.cutter"] img.extension-logo-img')
    expect(logoImg?.getAttribute('src')).toBe(logoUrl)
    expect(media).toHaveBeenCalledWith({ extensionId: 'acme.cutter', registryId: 'official' })
    expect(host.querySelectorAll('[data-extension-previews="acme.cutter"] .extension-thumb')).toHaveLength(2)

    await click(host.querySelector('[data-listing-id="acme.cutter"] .extension-row-open')!)
    await flush()
    expect(host.querySelector('[data-extension-page="acme.cutter"] [data-action="install"]')).not.toBeNull()
    expect(host.querySelector('[role="tab"]')).toBeNull()
    await click(host.querySelectorAll('[data-extension-gallery="acme.cutter"] button')[1]!)
    expect(dialog()!.parentElement).toBe(document.body)
    expect(dialog()!.getAttribute('aria-label')).toBe('Export presets')
    const press = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    await press('ArrowLeft')
    expect(dialog()!.getAttribute('aria-label')).toBe('Live timeline preview')
    await press('Escape')
    expect(dialog()).toBeNull()
    expect(host.querySelector('[data-extension-page="acme.cutter"]')).not.toBeNull()

    // The service read a newer catalog by itself: the pictures shown stay until the new ones are read, also when the old ones were still on their way.
    const shown = () => [...host.querySelectorAll('[data-extension-gallery="acme.cutter"] img')].map((image) => image.getAttribute('src'))
    const answers: Array<(url: string) => Promise<void>> = []
    media.mockImplementation(() => new Promise((resolve) => { answers.push(async (dataUrl) => { await act(async () => resolve({ screenshots: [{ dataUrl }] })); await flush() }) }))
    const [[changed]] = api.onChanged.mock.calls as unknown as [[(event: unknown) => void]]
    const catalogRead = () => act(async () => changed({ extensionIds: [], reason: 'catalog' }))
    await catalogRead()
    await catalogRead()
    expect(shown()).toEqual([shotUrl, shotUrl])
    await answers[0]!(shotUrl)
    await answers[1]!(logoUrl)
    expect(shown()).toEqual([logoUrl])
  })
})

describe('An accounts setting', () => {
  const APP_PASSWORDS = 'https://myaccount.google.com/apppasswords'
  const TWO_STEP = 'https://myaccount.google.com/signinoptions/two-step-verification'
  const KEY_JSON = JSON.stringify({ installed: { client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-x' } })
  const GOOD = 'abcd efgh ijkl mnop'
  const withAccounts = () => studio({
    manifest: {
      ...studio().record.manifest,
      contributes: { settings: [{ key: 'accounts', label: 'Accounts', kind: 'accounts', accounts: {
        appPassword: { createUrl: APP_PASSWORDS, note: 'Needs 2-Step Verification', noteUrl: TWO_STEP },
        google: { scopes: ['https://mail.google.com/'], setupUrl: 'https://console.cloud.google.com/auth/overview/personal', note: 'Advanced Protection: use the side browser.' }
      } }] }
    }
  })
  type Row = { email: string; method: string; isDefault: boolean; addedAt: string; status?: string }
  const row = (email: string, over: Partial<Row> = {}): Row => ({ email, method: 'app-password', isDefault: false, addedAt: 'a', status: 'ok', ...over })
  const type = (field: HTMLTextAreaElement | HTMLInputElement, text: string) => act(async () => {
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const action = (name: string, within: ParentNode | null = document) => within?.querySelector<HTMLButtonElement>(`[data-action="${name}"]`) ?? null
  const account = (email: string) => host.querySelector(`[data-account="${email}"]`)
  const alertText = () => dialog()?.querySelector('[role="alert"]')?.textContent
  const menu = async (email: string, name: string) => {
    await click(account(email)!.querySelector('[aria-haspopup="menu"]')!)
    await click(action(name)!)
    await flush()
  }

  /** The service: `mail` answers a connect by app password, `google` settles the browser sign-in. */
  async function openAccounts(rows: Row[]) {
    let accounts = rows
    const view = () => ({ extensionId: 'acme.studio', key: 'accounts', accounts })
    const upsert = (next: Row) => { accounts = [...accounts.filter((item) => item.email !== next.email), { ...next, isDefault: accounts.length === 0 }]; return view() }
    const mail = { answer: (_password: string): Promise<void> => Promise.resolve() }
    const google = { finish: (_email: string) => undefined as void, authUrl: Promise.resolve('https://accounts.google.com/consent') }
    const api = {
      list: vi.fn(async () => view()),
      checkStatus: vi.fn(async () => view()),
      startGoogleSignIn: vi.fn(async (_request: { attemptId: string }) => ({ authUrl: await google.authUrl })),
      finishGoogleSignIn: vi.fn(() => new Promise((resolve) => { google.finish = (email) => resolve({ email, view: upsert(row(email, { method: 'google' })) }) })),
      connectAppPassword: vi.fn(async (request: { email: string; appPassword: string; attemptId: string }) => { await mail.answer(request.appPassword); return upsert(row(request.email)) }),
      cancelConnect: vi.fn(async (_request: { attemptId: string }) => ({ cancelled: true })),
      setDefault: vi.fn(async (request: { email: string }) => { accounts = accounts.map((item) => ({ ...item, isDefault: item.email === request.email })); return view() }),
      remove: vi.fn(async (request: { email: string }) => { accounts = accounts.filter((item) => item.email !== request.email); return view() })
    }
    const extensions = fakeExtensions([withAccounts()])
    ;(extensions as Record<string, unknown>).accounts = api
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    disconnect = connectExtensionsStore()
    await act(async () => root.render(createElement(ExtensionsPage)))
    await flush()
    await click(host.querySelector('[data-extension-id="acme.studio"] [data-action="open-settings"]')!)
    await flush()
    return { api, open, mail, google }
  }
  const fill = async (email: string | null, password: string) => {
    const [emailField, passwordField] = [...dialog()!.querySelectorAll('input')]
    if (email !== null) await type(emailField!, email)
    await type(passwordField!, password)
  }

  afterEach(() => vi.restoreAllMocks())

  it('connects by app password: a failed check says why and keeps the dialog, a good one lists the account', async () => {
    const { api, open, mail } = await openAccounts([])
    await click(action('add-account')!)
    for (const link of [...dialog()!.querySelectorAll<HTMLButtonElement>('form button')]) await click(link)
    expect(open.mock.calls.map(([url]) => url)).toEqual([APP_PASSWORDS, TWO_STEP])
    expect(action('connect')!.disabled).toBe(true)

    mail.answer = async () => { throw new Error('Gmail didn\'t accept this.') }
    await fill('me@gmail.com', 'wrongwrongwrongw')
    await click(action('connect')!)
    await flush()
    expect(alertText()).toBe('Gmail didn\'t accept this.')
    expect(account('me@gmail.com')).toBeNull()

    mail.answer = async () => undefined
    await fill(null, GOOD)
    expect(alertText()).toBeUndefined()
    await click(action('connect')!)
    await flush()
    expect(dialog()).toBeNull()
    expect(account('me@gmail.com')).not.toBeNull()
    expect(api.connectAppPassword).toHaveBeenLastCalledWith({ extensionId: 'acme.studio', key: 'accounts', attemptId: expect.any(String), email: 'me@gmail.com', appPassword: GOOD })
    // The password is nowhere on the page or in what the window keeps.
    expect(document.documentElement.outerHTML + JSON.stringify(useExtensionsStore.getState())).not.toContain(GOOD)
  })

  it('closing the dialog during a check ends that check, and its late answer changes nothing', async () => {
    const { api, mail } = await openAccounts([])
    let fail!: (error: Error) => void
    mail.answer = () => new Promise((_resolve, reject) => { fail = reject })
    await click(action('add-account')!)
    await fill('me@gmail.com', GOOD)
    await click(action('connect')!)
    await click(dialog()!.querySelector('.modal-close')!)
    expect(dialog()).toBeNull()
    expect(api.cancelConnect).toHaveBeenCalledWith({ extensionId: 'acme.studio', attemptId: api.connectAppPassword.mock.calls[0]![0].attemptId })

    await click(action('add-account')!)
    await act(async () => fail(new Error('late')))
    await flush()
    expect(alertText()).toBeUndefined()
  })

  it('a work account: the same dialog shows the Google key steps, goes back, and signs in in the browser', async () => {
    const { api, open, google } = await openAccounts([row('me@gmail.com', { isDefault: true })])
    await click(action('add-account')!)
    await click(action('use-google-key')!)
    expect(dialog()!.textContent).toContain('Advanced Protection: use the side browser.')
    await click(action('use-app-password')!)
    expect(action('connect')).not.toBeNull()
    await click(action('use-google-key')!)

    const textarea = dialog()!.querySelector('textarea')!
    await type(textarea, JSON.stringify({ web: { client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-x' } }))
    expect(alertText()).toBe('This is a Web application key. Make a Desktop app key instead.')
    expect(action('sign-in-google')!.disabled).toBe(true)
    await type(textarea, KEY_JSON)
    await click(action('sign-in-google')!)
    await flush()
    expect(api.startGoogleSignIn).toHaveBeenCalledWith({ extensionId: 'acme.studio', key: 'accounts', attemptId: expect.any(String), keyJson: KEY_JSON })
    expect(open).toHaveBeenLastCalledWith('https://accounts.google.com/consent', '_blank', 'noopener,noreferrer')
    await act(async () => google.finish('work@example.com'))
    await flush()
    expect(dialog()).toBeNull()
    expect(account('work@example.com')).not.toBeNull()
  })

  it('a sign-in cancelled before the service answered opens no page', async () => {
    const { api, open, google } = await openAccounts([])
    let answer!: (url: string) => void
    google.authUrl = new Promise((resolve) => { answer = resolve })
    await click(action('add-account')!)
    await click(action('use-google-key')!)
    await type(dialog()!.querySelector('textarea')!, KEY_JSON)
    await click(action('sign-in-google')!)
    await click(action('cancel-sign-in')!)
    expect(api.cancelConnect).toHaveBeenCalledWith({ extensionId: 'acme.studio', attemptId: api.startGoogleSignIn.mock.calls[0]![0].attemptId })
    await act(async () => answer('https://accounts.google.com/consent'))
    await flush()
    expect(open).not.toHaveBeenCalled()
    expect(action('sign-in-google')).not.toBeNull()
  })

  it('an account that stopped working offers Reconnect: a new app password for it, or its Google sign-in again', async () => {
    const { api, open } = await openAccounts([row('me@gmail.com', { isDefault: true, status: 'needs_sign_in' }), row('fine@gmail.com'), row('work@example.com', { method: 'google', status: 'needs_sign_in' })])
    expect(action('reconnect', account('fine@gmail.com'))).toBeNull()
    await click(action('reconnect', account('me@gmail.com'))!)
    const [emailField] = [...dialog()!.querySelectorAll('input')]
    expect(emailField!.value).toBe('me@gmail.com')
    expect(emailField!.disabled).toBe(true)
    await fill(null, GOOD)
    await click(action('connect')!)
    await flush()
    expect(action('reconnect', account('me@gmail.com'))).toBeNull()

    await click(action('reconnect', account('work@example.com'))!)
    await flush()
    expect(api.startGoogleSignIn).toHaveBeenCalledWith({ extensionId: 'acme.studio', key: 'accounts', attemptId: expect.any(String), email: 'work@example.com' })
    expect(open).toHaveBeenCalledWith('https://accounts.google.com/consent', '_blank', 'noopener,noreferrer')
  })

  describe('which accounts a bot and threads may use', () => {
    const EMAILS = ['asha.rao@example.com', 'orders@tinyteashop.example', 'team@tinyteashop.example']
    const box = (name: string) => host.querySelector<HTMLButtonElement>(`.extension-accounts-choice[aria-label^="${name}: "]`)
    const option = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent === label)!
    const ticked = () => [...document.querySelectorAll('[role="menuitemcheckbox"][aria-checked="true"]')].map((item) => item.textContent)
    const pick = async (label: string) => { await click(option(label)); await flush() }
    const sent = () => (window as unknown as { mousse: { extensions: ReturnType<typeof fakeExtensions> } }).mousse.extensions.setConnection.mock.calls.map(([request]) => request)

    it('starts at all accounts; ticking limits it, and the last ticked one stays', async () => {
      await openAccounts(EMAILS.map((email) => row(email)))
      expect(box('Garden')!.textContent).toBe('All accounts')
      await click(box('Garden')!)
      expect([...document.querySelectorAll('[role="menuitemcheckbox"]')].map((item) => item.textContent)).toEqual(['All accounts', ...EMAILS])
      expect(document.querySelectorAll('[role="menu"] [role="separator"]')).toHaveLength(1)
      expect(ticked()).toEqual(['All accounts'])
      await pick('All accounts')
      expect(sent()).toEqual([])

      await pick(EMAILS[1]!)
      expect([box('Garden')!.textContent, ticked()]).toEqual(['1 account', [EMAILS[1]]])
      await pick(EMAILS[1]!)
      expect(sent()).toHaveLength(1)
      expect(option(EMAILS[1]!).getAttribute('aria-disabled')).toBe('true')

      await pick(EMAILS[0]!)
      expect(box('Garden')!.textContent).toBe('2 accounts')
      await pick('All accounts')
      expect(box('Garden')!.textContent).toBe('All accounts')
      expect(sent()).toEqual([[EMAILS[1]], [EMAILS[0], EMAILS[1]], null].map((accounts) => ({ extensionId: 'acme.studio', kind: 'accounts', botId: 'b-garden', accounts })))
    })

    it('threads have the same choice, and one that was refused goes back', async () => {
      await openAccounts(EMAILS.map((email) => row(email)))
      await click(box('Threads')!)
      await pick(EMAILS[2]!)
      expect(sent()).toEqual([{ extensionId: 'acme.studio', kind: 'accounts', accounts: [EMAILS[2]] }])
      ;(window as unknown as { mousse: { extensions: ReturnType<typeof fakeExtensions> } }).mousse.extensions.setConnection.mockRejectedValueOnce(new Error('That account is not connected.'))
      await pick(EMAILS[0]!)
      expect([box('Threads')!.textContent, box('Threads')!.title]).toEqual(['1 account', EMAILS[2]])
      expect(host.querySelector('[role="alert"]')!.textContent).toContain('not connected')
    })

    it('threads are switched on and off like a bot', async () => {
      await openAccounts([row(EMAILS[0]!)])
      const threads = () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Threads"]')!
      expect(threads().getAttribute('aria-checked')).toBe('true')
      await click(threads()); await flush()
      expect(threads().getAttribute('aria-checked')).toBe('false')
      await click(threads()); await flush()
      expect(sent()).toEqual(['off', 'all'].map((threadPolicy) => ({ extensionId: 'acme.studio', kind: 'threadPolicy', threadPolicy })))
    })

    it('is there only when there is a choice: two accounts, or a limit', async () => {
      await openAccounts([row(EMAILS[0]!)])
      expect([box('Garden'), box('Threads')]).toEqual([null, null])
      const connections = useExtensionsStore.getState().connections['acme.studio']!
      await act(async () => useExtensionsStore.setState({ connections: { 'acme.studio': { ...connections, threadAccounts: [] } } }))
      expect(box('Garden')).toBeNull()
      expect(box('Threads')!.textContent).toBe('0 accounts')
    })

    it('counts and shows only accounts connected here, for a bot that moved with others', async () => {
      await openAccounts(EMAILS.map((email) => row(email)))
      const limit = (...accounts: string[]) => act(async () => useExtensionsStore.setState(({ connections }) => {
        const view = connections['acme.studio']!
        return { connections: { ...connections, 'acme.studio': { ...view, bots: view.bots.map((bot) => (bot.botId === 'b-garden' ? { ...bot, accounts } : bot)) } } }
      }))
      await limit('far@example.com')
      expect(box('Garden')!.textContent).toBe('0 accounts')
      await limit('far@example.com', EMAILS[1]!)
      expect([box('Garden')!.textContent, box('Garden')!.title]).toEqual(['1 account', EMAILS[1]])
      await click(box('Garden')!)
      expect(option(EMAILS[1]!).getAttribute('aria-disabled')).toBe('true')
      await pick(EMAILS[1]!)
      expect(sent()).toEqual([])
      await pick(EMAILS[0]!)
      expect(sent()).toEqual([{ extensionId: 'acme.studio', kind: 'accounts', botId: 'b-garden', accounts: [EMAILS[0], EMAILS[1]] }])
    })
  })

  it('makes another account the default and disconnects one', async () => {
    const { api } = await openAccounts([row('me@gmail.com', { isDefault: true }), row('work@example.com')])
    await menu('work@example.com', 'make-default')
    expect(api.setDefault).toHaveBeenCalledWith({ extensionId: 'acme.studio', key: 'accounts', email: 'work@example.com' })
    expect(account('work@example.com')!.textContent).toContain('Default')
    await menu('work@example.com', 'disconnect')
    expect(account('work@example.com')).toBeNull()
    expect(account('me@gmail.com')).not.toBeNull()
  })

  it('an answer that comes after the window went to another profile is not shown there', async () => {
    const { mail } = await openAccounts([])
    let answer!: () => void
    mail.answer = () => new Promise((resolve) => { answer = resolve })
    const connecting = useExtensionsStore.getState().connectAppPassword({ extensionId: 'acme.studio', key: 'accounts', attemptId: 'a', email: 'me@gmail.com', appPassword: GOOD })
    disconnect?.()
    disconnect = connectExtensionsStore()
    answer()
    await act(async () => connecting)
    expect(useExtensionsStore.getState().accounts).toEqual({})
  })
})
