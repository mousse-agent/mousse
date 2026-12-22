// @vitest-environment jsdom
/**
 * The Extensions rail page: the rail opens it like Automations and Usage, Installed and Marketplace switch, an install
 * goes through the permission review and sends exactly the authority shown, an installed extension's switch and its
 * bot connections reach MMS with the generation the page last read.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EffectiveAuthority,
  ExtensionCatalogListing,
  ExtensionConnectionsView,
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
  connectedBotIds: []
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
  resolved: { version: '1.0.0', target: 'universal', effectiveAuthority: NO_AUTHORITY },
  revoked: false
}

function fakeExtensions(installed: ExtensionSummary[]) {
  let connections: ExtensionConnectionsView = {
    extensionId: 'acme.studio',
    threadPolicy: 'all',
    projectOverrides: [],
    mutedThreadIds: [],
    bots: [{ botId: 'b-garden', name: 'Garden', connected: false, disabled: false }]
  }
  const api = {
    list: vi.fn(async () => ({ extensions: installed, registries: [] })),
    catalog: vi.fn(async () => ({ listings: [cutterListing, notesListing], staleRegistryIds: [] })),
    syncCatalog: vi.fn(async () => undefined),
    inspectLocal: vi.fn(),
    install: vi.fn(async () => ({ generation: 1 })),
    update: vi.fn(async () => ({ generation: 8 })),
    setEnabled: vi.fn(async () => ({ generation: 8 })),
    rollback: vi.fn(),
    uninstall: vi.fn(),
    addRegistry: vi.fn(),
    removeRegistry: vi.fn(),
    connections: vi.fn(async () => connections),
    setConnection: vi.fn(async (request: { botId?: string; connected?: boolean }) => {
      connections = { ...connections, bots: connections.bots.map((bot) => bot.botId === request.botId ? { ...bot, connected: Boolean(request.connected) } : bot) }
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
  useAppStore.setState({ ...closed, extensionsInitialId: null, threadsSidebarOpen: true })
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

  it('reviews an install, warns about the local program, and approves exactly the authority shown', async () => {
    const api = await mount([])
    await click(host.querySelector('[data-listing-id="acme.cutter"] [data-action="install"]')!)
    const review = dialog()!
    expect(review.textContent).toContain('Runs a local program on your computer')
    expect(review.textContent).toContain('${extensionRoot}/bin/render --stdio')
    expect(review.textContent).toContain('api.cutter.dev')
    expect(api.install).not.toHaveBeenCalled()

    await click(review.querySelector('[data-action="confirm-install"]')!)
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

  it('turning an installed extension off sends the generation the page read', async () => {
    const api = await mount([studio()])
    await click(host.querySelector('[data-extension-id="acme.studio"] [role="switch"]')!)
    await flush()
    expect(api.setEnabled).toHaveBeenCalledWith({ extensionId: 'acme.studio', expectedGeneration: 7, enabled: false })
  })

  it('an extension page lists bots, and a bot switch connects that bot', async () => {
    const api = await mount([studio()])
    await click(host.querySelector('[data-extension-id="acme.studio"] .extension-row-open')!)
    await flush()
    expect(api.connections).toHaveBeenCalledWith({ extensionId: 'acme.studio' })
    const botSwitch = () => host.querySelector<HTMLButtonElement>('[data-bot-id="b-garden"] [role="switch"]')!
    expect(botSwitch().getAttribute('aria-checked')).toBe('false')

    await click(botSwitch())
    await flush()
    expect(api.setConnection).toHaveBeenCalledWith({ extensionId: 'acme.studio', kind: 'bot', botId: 'b-garden', connected: true })
    expect(botSwitch().getAttribute('aria-checked')).toBe('true')
  })
})

describe('Marketplace sync', () => {
  it('syncs a cold marketplace, shows a source that failed with Retry, and Refresh syncs again', async () => {
    const api = fakeExtensions([])
    let synced = false
    api.list.mockImplementation(async () => ({ extensions: [], registries: [{ id: 'acme-src', name: 'Acme source' }] as never }))
    api.catalog.mockImplementation(async () => ({ listings: synced ? [cutterListing] : [], staleRegistryIds: [] }))
    const sync = api.syncCatalog as unknown as ReturnType<typeof vi.fn>
    sync.mockImplementationOnce(async () => {
      synced = true
      return { results: [], synced: ['official'], failed: [{ registryId: 'acme-src', message: 'The catalog has expired.' }] }
    })
    sync.mockImplementation(async () => ({ results: [], synced: ['official', 'acme-src'], failed: [] }))
    disconnect = connectExtensionsStore()
    await act(async () => root.render(createElement(ExtensionsPage)))
    for (let i = 0; i < 4; i += 1) await flush()

    expect(radio('Marketplace').getAttribute('aria-checked')).toBe('true')
    expect(sync).toHaveBeenCalledTimes(1)
    expect(sync).toHaveBeenCalledWith(undefined)
    expect(host.querySelector('[data-listing-id="acme.cutter"]')).not.toBeNull()
    const retry = () => host.querySelector<HTMLButtonElement>('[data-action="retry-sync"]')
    expect(retry()?.closest('[role="alert"]')?.textContent).toContain('Acme source could not be refreshed: The catalog has expired.')

    await click(retry()!)
    for (let i = 0; i < 4; i += 1) await flush()
    expect(sync).toHaveBeenCalledTimes(2)
    expect(retry()).toBeNull()

    const refresh = host.querySelector<HTMLButtonElement>('[data-action="refresh-catalog"]')!
    expect(refresh.getAttribute('title')).toBe('Refresh catalog')
    await click(refresh)
    for (let i = 0; i < 4; i += 1) await flush()
    expect(sync).toHaveBeenCalledTimes(3)
  })

  it('reads the cached catalog without syncing when it already lists extensions', async () => {
    const api = await mount([])
    expect(api.catalog).toHaveBeenCalled()
    expect(api.syncCatalog).not.toHaveBeenCalled()
  })

  it('shows extension logos, Marketplace preview thumbnails, and opens the listing detail gallery + lightbox', async () => {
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

    // Open the Marketplace listing detail view and inspect the gallery + lightbox.
    await click(host.querySelector('[data-listing-id="acme.cutter"] .extension-row-open')!)
    await flush()
    expect(host.querySelector('[data-listing-detail="acme.cutter"]')).not.toBeNull()
    expect(host.querySelector('[data-extension-gallery="acme.cutter"] .extension-gallery-hero img')?.getAttribute('src')).toBe(shotUrl)
    await click(host.querySelector('[data-extension-gallery="acme.cutter"] .extension-gallery-hero')!)
    await flush()
    expect(dialog()?.querySelector('.extension-lightbox-img')?.getAttribute('src')).toBe(shotUrl)
  })
})
