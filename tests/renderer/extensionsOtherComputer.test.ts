// @vitest-environment jsdom
/**
 * The Extensions page with other computers: the chips choose whose extensions it shows and changes, an extension's page
 * has a menu of the computers that have it, every change goes to the shown computer and nowhere else, a computer that
 * can't be asked stays shown with why, and one extension can be installed on several computers at once.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EffectiveAuthority, ExtensionCatalogListing, ExtensionSummary } from '../../src/shared/extensions/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/downloads/DownloadsIndicator', () => ({ DownloadsIndicator: () => null }))

const { ExtensionsPage } = await import('../../src/renderer/components/extensions/ExtensionsPage')
const { extensionComputers } = await import('../../src/renderer/components/extensions/extensionComputers')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { NO_COMPUTERS, useComputersStore } = await import('../../src/renderer/lib/computers')
const { connectExtensionsStore, extensionsOf } = await import('../../src/renderer/stores/extensionsStore')
type Device = Parameters<typeof extensionComputers>[0][number]

const MAC = 'nod_mac000000000000000000000000'
const LAPTOP = 'nod_laptop000000000000000000000'
const NAMES: Record<string, string> = { [MAC]: 'Mac mini', [LAPTOP]: 'Laptop' }

const authority = (over: Partial<EffectiveAuthority> = {}): EffectiveAuthority =>
  ({ permissions: ['mcp:local-process'], localCommands: [], remoteOrigins: [], secretSlots: [], panelCapabilities: [], summonablePanels: [], ...over })
const listing = (id: string, name: string, given: EffectiveAuthority | null = authority()): ExtensionCatalogListing => ({
  registryId: 'mousse',
  entry: { id, publisher: 'acme', name, summary: `${name} for everyone.`, versions: [] },
  publisher: { id: 'acme', displayName: 'Acme', trustTier: 'community' },
  ...(given ? { resolved: { version: '1.0.0', target: 'linux-x64', effectiveAuthority: given } } : {}),
  revoked: false
})
const mail = (over: Partial<ExtensionSummary> = {}): ExtensionSummary => ({
  record: {
    extensionId: 'acme.mail', version: '1.0.0', generation: 3, status: 'ready', source: { kind: 'registry', registryId: 'mousse' }, trustTier: 'community', target: 'linux-x64', sha256: 'a'.repeat(64),
    manifest: {
      schemaVersion: 1, id: 'acme.mail', name: 'Mail', version: '1.0.0', publisher: 'acme', engines: { mousse: '*' }, permissions: [],
      contributes: { settings: [{ key: 'folder', label: 'Folder', kind: 'string' }, { key: 'loud', label: 'Loud', kind: 'boolean' }, { key: 'token', label: 'Token', kind: 'secret' }] }
    },
    ignoredContributions: [], approvedAuthority: authority(), threadPolicy: 'all', autoUpdate: true, installedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
  },
  connectedBotIds: [], missingSettings: [], accounts: [], ...over
}) as ExtensionSummary

/** One computer's service, as far as the page asks it. */
class Computer {
  calls: Array<[string, any]> = []
  installed: ExtensionSummary[] = []
  listings: ExtensionCatalogListing[] = [listing('acme.mail', 'Mail'), listing('acme.notes', 'Notes')]
  registries = [{ id: 'mousse', name: 'Mousse' }]
  settings: Record<string, any> = {}
  revision = 0
  refuse: string | undefined
  hold: Promise<void> | undefined
  constructor(readonly bots: Array<{ botId: string; name: string; connected: boolean }>) {}

  async ask(method: string, params: any = {}): Promise<any> {
    if (this.hold) await this.hold
    if (this.refuse) throw new Error(this.refuse)
    if (!['changes', 'list', 'catalog', 'syncCatalog', 'media', 'connections', 'settings'].includes(method)) this.calls.push([method, params])
    switch (method) {
      case 'changes': return { revision: `r${this.revision}`, catalog: 'c' }
      case 'list': return { extensions: this.installed, registries: this.registries }
      // One listing to a page.
      case 'catalog': {
        const at = Number(params?.cursor ?? 0)
        return { listings: this.listings.slice(at, at + 1), staleRegistryIds: [], ...(at + 1 < this.listings.length ? { nextCursor: String(at + 1) } : {}) }
      }
      case 'syncCatalog': return { synced: [], failed: [] }
      case 'media': return { screenshots: [] }
      case 'install': this.installed = [...this.installed, mail({ record: { ...mail().record, extensionId: params.extensionId, manifest: { ...mail().record.manifest, id: params.extensionId, name: 'Notes' } } })]; return { generation: 1 }
      case 'uninstall': this.installed = []; return { generation: 4 }
      case 'setEnabled': this.installed = [mail({ record: { ...mail().record, status: params.enabled ? 'ready' : 'disabled' } })]; return { generation: 4 }
      case 'connections': return { extensionId: params.extensionId, threadPolicy: 'all', projectOverrides: [], mutedThreadIds: [], bots: this.bots }
      case 'setConnection': return { extensionId: params.extensionId, threadPolicy: 'all', projectOverrides: [], mutedThreadIds: [], bots: this.bots.map((bot) => (bot.botId === params.botId ? { ...bot, connected: params.connected } : bot)) }
      case 'settings': return { extensionId: params.extensionId, values: this.settings, secretsSet: {} }
      case 'updateSettings': this.settings = { ...this.settings, ...params.values }; return { extensionId: params.extensionId, values: this.settings, secretsSet: {} }
      case 'setSecret': return { ok: true }
      default: throw new Error(`unexpected ${method}`)
    }
  }
}

let here: Computer
let mac: Computer
let laptop: Computer
let host: HTMLDivElement
let root: Root
let disconnect: (() => void) | undefined

const device = (node: string, over: Partial<Device> = {}): Device =>
  ({ node, name: NAMES[node], kind: 'computer', self: false, revoked: false, state: 'open', caps: [], keyEpoch: 1, expiresAt: 0, platform: 'darwin', computerStatus: { kind: 'online' }, there: { kind: 'level', level: 'full', raise: [] }, ...over }) as unknown as Device
const devices = (...rows: Device[]) => act(async () => useComputersStore.setState({ ...NO_COMPUTERS, loaded: true, routed: true, devices: rows, reachable: rows, listed: rows }))

beforeEach(() => {
  here = new Computer([{ botId: 'pip', name: 'Pip', connected: true }])
  mac = new Computer([{ botId: 'moss', name: 'Moss', connected: true }])
  laptop = new Computer([])
  here.installed = [mail()]
  mac.installed = [mail({ accounts: [] })]
  const other: Record<string, Computer> = { [MAC]: mac, [LAPTOP]: laptop }
  const methods = ['list', 'catalog', 'media', 'syncCatalog', 'install', 'update', 'setEnabled', 'rollback', 'uninstall', 'addRegistry', 'removeRegistry', 'connections', 'setConnection', 'settings', 'updateSettings', 'setSecret', 'deleteSecret']
  ;(window as unknown as { mousse: unknown }).mousse = {
    extensions: {
      ...Object.fromEntries(methods.map((method) => [method, (params: unknown) => here.ask(method, params)])),
      remote: (node: string, method: string, params: unknown) => other[node]!.ask(method.replace('extensions.', ''), params),
      panel: { listSessions: async () => ({ sessions: [] }) },
      onChanged: () => () => undefined,
      onPanelCommand: () => () => undefined
    },
    storage: { policy: async () => ({}) }
  }
  // The computers are set by the test: nothing here reads them from a service.
  useAppStore.setState({ profileReady: false })
  useBotsStore.setState({ bots: [], loaded: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  disconnect?.()
  disconnect = undefined
  document.body.innerHTML = ''
  useComputersStore.setState(NO_COMPUTERS)
  vi.useRealTimers()
})

const settle = () => act(async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve() })
async function mount(...rows: Device[]) {
  await devices(...rows)
  disconnect = connectExtensionsStore()
  await act(async () => root.render(createElement(ExtensionsPage)))
  await settle()
}
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error('Nothing to click')
  await act(async () => (element as HTMLElement).click())
  await settle()
}
const chip = (node: string) => host.querySelector<HTMLButtonElement>(`.extension-computer[data-computer="${node}"]`)
const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>('button')].find((each) => each.textContent === name || each.getAttribute('aria-label') === name)
const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')]
const item = (name: string) => items().find((each) => each.textContent!.startsWith(name))
const row = (key: string) => document.querySelector<HTMLElement>(`[role="dialog"] li[data-computer="${key}"]`)!
const pickInMenu = async (name: string) => { await click(host.querySelector('.extension-on button')); await click(item(name)) }
const type = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('the computers of the Extensions page', () => {
  it('are this one and each other one with Full control; the shown one stays when that ends', () => {
    const rows = [
      device(MAC), device(LAPTOP, { computerStatus: { kind: 'offline' } as never }),
      device('nod_read', { name: 'Reads', there: { kind: 'level', level: 'read', raise: [] } as never }),
      device('nod_phone', { name: 'Phone', kind: 'phone' }), device('nod_self', { name: 'Self', self: true }),
      device('nod_old', { name: 'Old', computerStatus: { kind: 'update', side: 'there' } as never })
    ]
    expect(extensionComputers(rows).map(({ name, away }) => [name, away])).toEqual([['This computer', undefined], ['Mac mini', undefined], ['Laptop', 'offline'], ['Old', 'needs update']])
    expect(extensionComputers(rows, { node: 'nod_read', name: 'Reads' }).find(({ node }) => node === 'nod_read')).toMatchObject({ away: 'no access' })
    expect(extensionComputers([], { node: MAC, name: 'Mac mini' }).at(-1)).toMatchObject({ node: MAC, away: 'not connected' })
  })

  it('without another one the page has no chips, no menu and the same words as before', async () => {
    await mount()
    expect(host.querySelector('.extension-computers')).toBeNull()
    await click(button('Mail'))
    expect(host.querySelector('.extension-on')).toBeNull()
    await click(button('More actions for Mail'))
    expect(items().map((each) => each.textContent)).toEqual(['Uninstall'])
    await click(item('Uninstall'))
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Uninstall Mail?')
  })
})

describe('another computer on the Extensions page', () => {
  it('shows what it has and changes it there only', async () => {
    here.installed = []
    await mount(device(MAC))
    await click(chip(MAC))
    expect(chip(MAC)!.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(chip(MAC))
    await click(host.querySelector('[role="switch"]'))
    expect(mac.calls).toEqual([['setEnabled', { extensionId: 'acme.mail', expectedGeneration: 3, enabled: false }]])
    expect(here.calls).toEqual([])
    // A package file belongs to a window of that computer.
    await click(button('More extension actions'))
    expect(items().map((each) => each.textContent)).toEqual(['Check for updates', 'Manage sources…'])
  })

  it('saves its settings, bots and keys there, on the same tab when the computer is switched on the page', async () => {
    here.settings = { folder: 'Mine' }
    mac.settings = { folder: 'Theirs' }
    await mount(device(MAC), device(LAPTOP))
    await click(button('Mail settings'))
    const folder = () => host.querySelector<HTMLInputElement>('#extension-setting-acme\\.mail-folder')!
    expect(folder().value).toBe('Mine')
    expect(host.textContent).toContain('Pip')
    await click(host.querySelector('.extension-on button'))
    // Only the computers that have it, then the way to add more.
    expect(items().map((each) => each.textContent)).toEqual(['This computer', 'Mac mini', 'Install on other computers…'])
    await click(item('Mac mini'))
    expect(document.activeElement).toBe(host.querySelector('.extension-on button'))
    expect(folder().value).toBe('Theirs')
    expect(host.textContent).toContain('Moss')
    expect(host.textContent).not.toContain('Pip')

    await type(folder(), 'New')
    await act(async () => folder().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await settle()
    await click(host.querySelector('[data-bot-id="moss"] [role="switch"]'))
    await click([...host.querySelectorAll('[role="switch"]')].find((each) => each.getAttribute('aria-label') === 'Loud'))
    expect(mac.calls).toEqual([
      ['updateSettings', { extensionId: 'acme.mail', values: { folder: 'New' } }],
      ['setConnection', { extensionId: 'acme.mail', kind: 'bot', botId: 'moss', connected: false }],
      ['updateSettings', { extensionId: 'acme.mail', values: { loud: true } }]
    ])
    expect(here.calls).toEqual([])
    await pickInMenu('This computer')
    expect(folder().value).toBe('Mine')
  })

  it('a slow answer never lands on another computer', async () => {
    let release!: () => void
    mac.installed = []
    mac.hold = new Promise((resolve) => { release = resolve })
    await mount(device(MAC))
    await click(chip(MAC))
    expect(host.textContent).not.toContain('Mail')
    await click(chip('this'))
    expect(button('Mail')).toBeTruthy()
    await act(async () => release())
    await settle()
    expect(button('Mail')).toBeTruthy()
    expect(chip('this')!.getAttribute('aria-pressed')).toBe('true')
  })

  it('stays shown, with why, when it goes offline or takes its access back', async () => {
    await mount(device(MAC))
    await click(chip(MAC))
    await click(button('Mail settings'))
    await devices(device(MAC, { computerStatus: { kind: 'offline' } as never }))
    await settle()
    expect(host.textContent).toContain('Mac mini is offline. Its extensions show here once it is connected.')
    expect(host.querySelector('.extension-page h1')!.textContent).toBe('Mail')
    expect(host.querySelector('[role="switch"], [role="tab"]')).toBeNull()
    await devices(device(MAC))
    await settle()
    expect(host.querySelector('#extension-setting-acme\\.mail-folder')).toBeTruthy()
    await devices(device(MAC, { there: { kind: 'level', level: 'read', raise: [] } as never }))
    await settle()
    expect(host.textContent).toContain('Mac mini no longer lets this computer manage it.')
    await click(button('Extensions', host.querySelector('.extension-page')!))
    await click(chip('this'))
    expect(chip(MAC)).toBeNull()
  })

  it('reads again what changed there while it is shown', async () => {
    await mount(device(MAC))
    vi.useFakeTimers()
    await click(chip(MAC))
    mac.installed = []
    mac.revision += 1
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100) })
    expect(host.querySelector('[data-extension-id="acme.mail"]')).toBeNull()
  })

  it('says why its extensions could not be read, and nothing of having none', async () => {
    mac.refuse = 'Update Mousse on Mac mini to use this.'
    await mount(device(MAC))
    await click(chip(MAC))
    expect(host.textContent).toContain('Update Mousse on Mac mini to use this.')
    expect(host.textContent).not.toContain('No extensions')
  })

  it('uninstalls there and goes back to its list', async () => {
    await mount(device(MAC))
    await click(chip(MAC))
    await click(button('Mail'))
    await click(button('More actions for Mail'))
    await click(item('Uninstall'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Uninstall Mail from Mac mini?')
    expect(dialog.textContent).toContain('Your other computers keep it.')
    await click(dialog.querySelector('[data-action="confirm-uninstall"]'))
    expect(mac.calls.map(([method]) => method)).toEqual(['uninstall'])
    expect(here.calls).toEqual([])
    expect(host.querySelector('.extension-page')).toBeNull()
  })
})

describe('installing on several computers', () => {
  const openNotes = async () => {
    await click([...host.querySelectorAll('[role="radio"]')].find((each) => each.textContent === 'Marketplace'))
    await click(button('Install Notes'))
  }

  it('asks each for what its own marketplace gives it, and retries the one that failed', async () => {
    const more = authority({ permissions: ['mcp:local-process', 'workspace:write'] })
    mac.listings = [listing('acme.notes', 'Notes', more)]
    laptop.listings = [listing('acme.notes', 'Notes', null)]
    await mount(device(MAC), device(LAPTOP, { platform: 'win32' }))
    await openNotes()
    expect(row('this').querySelector('input')!.checked).toBe(true)
    expect(row(MAC).querySelector('input')!.checked).toBe(false)
    expect(row(LAPTOP).textContent).toContain('Not for Windows')
    expect(row(LAPTOP).querySelector('input')!.disabled).toBe(true)
    await click(row(MAC).querySelector('input'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Runs as a program on each of them')
    expect(dialog.textContent).toContain('Changes files in your projects (only on Mac mini)')
    expect(dialog.textContent).toContain('This can run programs on the computers you pick.')

    mac.refuse = 'The download stopped.'
    await click(button('Install on 2 computers'))
    expect(row('this').textContent).toContain('Installed')
    expect(row(MAC).textContent).toContain('The download stopped.')
    mac.refuse = undefined
    await click(row(MAC).querySelector('[data-action="retry"]'))
    expect(row(MAC).textContent).toContain('Installed')
    const asked = (computer: Computer) => computer.calls.map(([method, params]) => [method, params.extensionId, params.approvedAuthority])
    expect(asked(here)).toEqual([['install', 'acme.notes', authority()]])
    expect(asked(mac)).toEqual([['install', 'acme.notes', more]])
    // Another computer is told a listing, never where a package is.
    expect(mac.calls[0]![1]).not.toHaveProperty('source')
    expect(laptop.calls).toEqual([])
  })

  it('Retry asks again when what it would do there has changed', async () => {
    await mount(device(MAC))
    await openNotes()
    await click(row(MAC).querySelector('input'))
    mac.refuse = 'The download stopped.'
    await click(button('Install on 2 computers'))
    mac.refuse = undefined
    const more = authority({ permissions: ['mcp:local-process', 'workspace:write'] })
    mac.listings = [listing('acme.notes', 'Notes', more)]
    await act(async () => extensionsOf(MAC).getState().loadCatalog())
    await settle()
    await click(row(MAC).querySelector('[data-action="retry"]'))
    expect(mac.calls).toEqual([])
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Changes files in your projects')
    await click(document.querySelector('[data-action="confirm-install"]'))
    expect(mac.calls.map(([method, params]) => [method, params.approvedAuthority])).toEqual([['install', more]])
  })

  it('offers an installed one for the others, and says why one can’t take it', async () => {
    mac.installed = []
    laptop.registries = []
    laptop.listings = []
    await mount(device(MAC), device(LAPTOP), device('nod_off', { name: 'Away', computerStatus: { kind: 'offline' } as never }))
    await click(button('More actions for Mail'))
    await click(item('Install on other computers…'))
    expect(row('this').textContent).toContain('Installed')
    expect(row(LAPTOP).textContent).toContain('Source not added there')
    expect(row('nod_off').textContent).toContain('Offline')
    expect(document.querySelector<HTMLButtonElement>('[data-action="confirm-install"]')!.disabled).toBe(true)
    await click(row(MAC).querySelector('input'))
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Runs as a program on Mac mini')
    await click(document.querySelector('[data-action="confirm-install"]'))
    expect(mac.calls.map(([method, params]) => [method, params.extensionId])).toEqual([['install', 'acme.mail']])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})
