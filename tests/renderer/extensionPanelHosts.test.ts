// @vitest-environment jsdom
/**
 * Extension panels in their two hosts, and connecting extensions to bots: a thread's panel lists each open panel as a tab
 * of its own beside Browser, Terminal and Files; a bot's + offers only the panels of extensions connected to that bot;
 * About → Can use connects an extension with one switch; New bot connects the ones picked when it makes the bot; the
 * panel view leases a guest, draws it at the address main minted and lets it go when it leaves.
 */
import { act, createElement, Fragment, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EffectiveAuthority, ExtensionSummary } from '../../src/shared/extensions/types'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { ExtensionPanelRuntimeUiEvent } from '../../src/preload/index'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
// The panel follows the window's colour scheme and motion through `matchMedia`, which jsdom does not have.
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const { surfaceTabItems } = await import('../../src/renderer/lib/surfaces')
const { BotSidePanel, useBotSidePanel } = await import('../../src/renderer/components/bots/BotSidePanel')
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { BotAboutPanel } = await import('../../src/renderer/components/bots/BotAboutPanel')
const { NewBotDialog } = await import('../../src/renderer/components/bots/NewBotDialog')
const { ExtensionPanelView } = await import('../../src/renderer/components/extensions/ExtensionPanelView')
const { resetPanelHostsForTests } = await import('../../src/renderer/components/extensions/panelHosts')
const { useExtensionsStore } = await import('../../src/renderer/stores/extensionsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

const NO_AUTHORITY: EffectiveAuthority = { permissions: [], localCommands: [], remoteOrigins: [], secretSlots: [], panelCapabilities: [], summonablePanels: [] }

function extension(id: string, name: string, over: { connectedBotIds?: string[]; status?: ExtensionSummary['record']['status']; panels?: Array<{ id: string; title: string }> } = {}): ExtensionSummary {
  return {
    record: {
      extensionId: id, version: '1.0.0', generation: 1, status: over.status ?? 'ready', source: { kind: 'registry', registryId: 'official' },
      trustTier: 'verified', target: 'universal', sha256: 'a'.repeat(64),
      manifest: {
        schemaVersion: 1, id, name, version: '1.0.0', publisher: 'acme', engines: { mousse: '>=0.2.0' }, permissions: ['sidePanel'],
        contributes: {
          skills: [{ id: 'cut', path: 'skills/cut' }, { id: 'grade', path: 'skills/grade' }],
          mcpServers: [{ id: 'render', transport: 'stdio', command: '${extensionRoot}/bin/render' } as never],
          sidePanels: (over.panels ?? [{ id: 'main', title: `${name} panel` }]).map((panel) => ({ ...panel, entry: 'panel/index.html' }))
        }
      },
      ignoredContributions: [], approvedAuthority: NO_AUTHORITY, threadPolicy: 'all', autoUpdate: true,
      installedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
    },
    connectedBotIds: over.connectedBotIds ?? []
  }
}

let root: Root
let host: HTMLElement
const extensionsInitial = useExtensionsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

beforeEach(() => {
  // A bot's chat is the panel's target only while Chats is on screen.
  useAppStore.setState({ sidebarMode: 'chats' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useExtensionsStore.setState(extensionsInitial, true)
  useBotsStore.setState(botsInitial)
  resetPanelHostsForTests()
  window.localStorage.clear()
})

describe('a thread panel’s tabs', () => {
  it('gives each open extension panel a closable tab of its own beside Browser, Terminal and Files', () => {
    const items = surfaceTabItems({
      opened: ['browser', 'terminal', 'files'],
      terminals: [{ id: 't1', ownerThreadId: 'th1', ptyId: null, title: 'Terminal', exited: false }],
      browsers: [{ id: 'b1', ownerThreadId: 'th1', url: 'about:blank', title: 'New tab' } as never],
      documents: [],
      extensionPanels: [
        { sessionKey: 's-studio', extensionId: 'acme.studio', extensionName: 'Studio', panelId: 'main', title: 'Timeline' },
        { sessionKey: 's-notes', extensionId: 'acme.notes', extensionName: 'Notes', panelId: 'main', title: 'Notes' }
      ]
    })
    expect(items.map((item) => item.view)).toEqual(['browser', 'terminal', 'files', 'extensionPanel', 'extensionPanel'])
    const panels = items.filter((item) => item.view === 'extensionPanel')
    expect(panels).toEqual([
      { key: 'extensionPanel:s-studio', view: 'extensionPanel', label: 'Timeline', title: 'Timeline · Studio', resourceId: 's-studio', closable: true },
      { key: 'extensionPanel:s-notes', view: 'extensionPanel', label: 'Notes', title: 'Notes · Notes', resourceId: 's-notes', closable: true }
    ])
    expect(new Set(items.map((item) => item.key)).size).toBe(items.length)
  })
})

describe('a bot’s side panel', () => {
  const bot = { id: 'bot_a', name: 'Editor', threads: [] } as unknown as BotSummary

  function Harness() {
    const side = useBotSidePanel(bot.id)
    useEffect(() => { side.toggle() }, [])
    return createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser: undefined, folder: null, file: null, onFile: () => undefined }), createElement(BotPanelSlot))
  }

  it('offers only the panels of extensions connected to this bot', async () => {
    const open = vi.fn(async () => ({ sessionKey: 'bot-session' }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request: vi.fn(async () => ({ ok: true })) }, browser: { onViewFrame: () => () => {} }, personalBots: { onBrowserFrame: () => () => {} },
      extensions: { onPanelCommand: () => () => {}, panel: { open, listSessions: vi.fn(async () => []) } }
    }
    useExtensionsStore.setState({
      installed: [
        extension('acme.studio', 'Studio', { connectedBotIds: ['bot_a'], panels: [{ id: 'timeline', title: 'Timeline' }] }),
        extension('acme.notes', 'Notes', { connectedBotIds: ['bot_other'] }),
        extension('acme.off', 'Off', { connectedBotIds: ['bot_a'], status: 'disabled' })
      ]
    })
    act(() => root.render(createElement(Harness)))
    const picker = host.querySelector('.surface-picker')!
    expect(picker.querySelector('.surface-menu-heading')?.textContent).toBe('Extensions')
    const rows = [...picker.querySelectorAll('.surface-menu-row')].map((row) => row.textContent)
    expect(rows).toContain('Timeline')
    expect(rows).not.toContain('Notes panel')
    expect(rows).not.toContain('Off panel')

    await act(async () => { [...picker.querySelectorAll<HTMLButtonElement>('.surface-menu-row')].find((row) => row.textContent === 'Timeline')!.click() })
    expect(open).toHaveBeenCalledWith({ extensionId: 'acme.studio', panelId: 'timeline', ownerKind: 'bot', ownerId: 'bot_a' })
  })

  it('shows no Extensions in the picker while no extension is connected to the bot', () => {
    ;(window as unknown as { mousse: unknown }).mousse = { extensions: { onPanelCommand: () => () => {} } }
    useExtensionsStore.setState({ installed: [extension('acme.notes', 'Notes', { connectedBotIds: ['bot_other'] })] })
    act(() => root.render(createElement(Harness)))
    expect(host.querySelector('.surface-picker')).not.toBeNull()
    expect(host.querySelector('.surface-menu-heading')).toBeNull()
  })
})

describe('About → Can use', () => {
  let fake: FakeBots
  const bot = summary('b1', { name: 'Inbox helper' })

  beforeEach(() => {
    window.localStorage.setItem('mousse-profile-default-mousse:bot-about-open', JSON.stringify(['permissions']))
    fake = fakeBots({ details: { b1: { summary: bot, permissions: [], runs: [] } } as never })
    fake.bots = [bot]
  })

  it('lists installed extensions as one switch each, and the switch connects the extension to this bot', async () => {
    const setConnection = vi.fn(async () => ({ extensionId: 'acme.studio', threadPolicy: 'all', projectOverrides: [], mutedThreadIds: [], bots: [] }))
    const list = vi.fn(async () => ({ extensions: [extension('acme.studio', 'Studio', { connectedBotIds: ['b1'] })], registries: [] }))
    installPreload(fake, { extensions: { setConnection, list } })
    setBotsClient(fake.client)
    useExtensionsStore.setState({ installed: [extension('acme.studio', 'Studio')] })
    await act(async () => root.render(createElement(BotAboutPanel, { bot })))
    await flush()

    const row = host.querySelector('[data-testid="bot-extension-acme.studio"]')!
    expect(row.querySelector('.settings-item-title')?.textContent).toBe('Studio')
    expect(row.querySelector('.settings-item-desc')?.textContent).toBe('2 skills · 1 MCP server · Side panel')
    const toggle = row.querySelector<HTMLButtonElement>('[role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => toggle.click())
    await flush()
    expect(setConnection).toHaveBeenCalledWith({ extensionId: 'acme.studio', kind: 'bot', botId: 'b1', connected: true })
    expect(host.querySelector('[data-testid="bot-extension-acme.studio"] [role="switch"]')?.getAttribute('aria-checked')).toBe('true')
    // Connected, its contents open under a quiet disclosure on the same surface.
    await act(async () => host.querySelector<HTMLButtonElement>('.bot-about-extension-toggle')!.click())
    expect([...host.querySelectorAll('.bot-about-extension-parts li')].map((item) => item.textContent))
      .toEqual(['Skill · cut', 'Skill · grade', 'MCP server · render', 'Side panel · Studio panel'])
  })

  it('shows no Extensions group while none is installed', async () => {
    installPreload(fake)
    setBotsClient(fake.client)
    await act(async () => root.render(createElement(BotAboutPanel, { bot })))
    await flush()
    expect(host.querySelector('.bot-about-subhead')).toBeNull()
  })
})

describe('New bot', () => {
  let fake: FakeBots
  const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]')!
  const buttonNamed = (label: string) => [...dialog().querySelectorAll('button')].find((element) => element.textContent === label) as HTMLButtonElement
  async function type(element: HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
    await act(async () => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })) })
  }

  beforeEach(() => {
    fake = fakeBots()
    installPreload(fake)
    setBotsClient(fake.client)
  })

  it('connects the extensions picked on What it does when it makes the bot', async () => {
    useExtensionsStore.setState({ installed: [extension('acme.studio', 'Studio'), extension('acme.notes', 'Notes'), extension('acme.off', 'Off', { status: 'disabled' })] })
    await act(async () => root.render(createElement(NewBotDialog, { onCreated: () => undefined })))
    await act(async () => buttonNamed('Next').click())
    const chips = () => [...dialog().querySelectorAll<HTMLButtonElement>('.bot-new-extension-chip')]
    expect(chips().map((chip) => chip.textContent)).toEqual(['Studio', 'Notes'])
    await act(async () => chips()[0]!.click())
    expect(chips()[0]!.getAttribute('aria-pressed')).toBe('true')
    await type(dialog().querySelector<HTMLTextAreaElement>('#bot-new-text')!, 'Cuts my clips.')
    await act(async () => buttonNamed('Next').click())
    await flush()
    await act(async () => buttonNamed('Create bot').click())
    await flush()
    const creates = fake.calls.filter(([name]) => name === 'create') as Array<[string, Record<string, unknown>]>
    expect(creates).toHaveLength(1)
    expect(creates[0]![1].extensions).toEqual(['acme.studio'])
  })

  it('shows no Extensions row while no extension is installed, and sends none', async () => {
    await act(async () => root.render(createElement(NewBotDialog, { onCreated: () => undefined })))
    await act(async () => buttonNamed('Next').click())
    expect(dialog().querySelector('.bot-new-extensions')).toBeNull()
    await type(dialog().querySelector<HTMLTextAreaElement>('#bot-new-text')!, 'Cuts my clips.')
    await act(async () => buttonNamed('Next').click())
    await flush()
    await act(async () => buttonNamed('Create bot').click())
    await flush()
    const creates = fake.calls.filter(([name]) => name === 'create') as Array<[string, Record<string, unknown>]>
    expect(creates[0]![1]).not.toHaveProperty('extensions')
  })
})

describe('the extension panel view', () => {
  let runtime: ((event: ExtensionPanelRuntimeUiEvent) => void) | null
  let attach: ReturnType<typeof vi.fn>
  let detach: ReturnType<typeof vi.fn>
  let visible: ReturnType<typeof vi.fn>

  beforeEach(() => {
    runtime = null
    let mounts = 0
    attach = vi.fn(async () => { mounts += 1; return { mountId: `m${mounts}`, src: `mousse-ext://lease${mounts}/panel/index.html`, leaseId: `l${mounts}`, sessionKey: 's1', session: {} } })
    detach = vi.fn(async () => undefined)
    visible = vi.fn(async () => undefined)
    ;(window as unknown as { mousse: unknown }).mousse = {
      extensions: {
        panel: { attach, detach, visible, appearance: vi.fn(async () => undefined) },
        onPanelRuntime: (callback: (event: ExtensionPanelRuntimeUiEvent) => void) => { runtime = callback; return () => { runtime = null } }
      }
    }
  })

  const props = { sessionKey: 's1', extensionId: 'acme.studio', panelId: 'main', ownerKind: 'thread' as const, ownerId: 'th1', visible: true }

  it('leases a guest, draws it at the minted address in the partition main gives it, and lets it go on unmount', async () => {
    await act(async () => root.render(createElement(ExtensionPanelView, props)))
    await flush()
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ extensionId: 'acme.studio', panelId: 'main', ownerKind: 'thread', ownerId: 'th1', visible: true }))
    const webview = host.querySelector('webview')!
    expect(webview.getAttribute('src')).toBe('mousse-ext://lease1/panel/index.html')
    // Main assigns the slot partition and guest preload itself; a page that names either is refused the attach.
    expect(webview.hasAttribute('partition')).toBe(false)
    expect(webview.hasAttribute('preload')).toBe(false)

    await act(async () => root.render(createElement(ExtensionPanelView, { ...props, visible: false })))
    expect(visible).toHaveBeenCalledWith({ mountId: 'm1', visible: false })

    act(() => root.unmount())
    expect(detach).toHaveBeenCalledWith({ mountId: 'm1' })
    root = createRoot(host)
  })

  it('says a remote thread’s panels run there, and leases nothing here', async () => {
    await act(async () => root.render(createElement(ExtensionPanelView, { ...props, isRemote: true })))
    await flush()
    expect(host.textContent).toBe("Extension panels run on the thread's computer.")
    expect(attach).not.toHaveBeenCalled()
    expect(host.querySelector('webview')).toBeNull()
  })

  it('shows one line and Reload panel when its guest is evicted, and Reload leases a new one', async () => {
    await act(async () => root.render(createElement(ExtensionPanelView, props)))
    await flush()
    await act(async () => runtime!({ mountId: 'm1', extensionId: 'acme.studio', panelId: 'main', sessionKey: 's1', type: 'released', reason: 'evicted' }))
    expect(host.querySelector('webview')).toBeNull()
    expect(host.querySelector('.extension-panel-note')?.textContent).toBe('This panel was closed to make room for another.')
    const reload = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Reload panel')!
    await act(async () => reload.click())
    await flush()
    expect(attach).toHaveBeenCalledTimes(2)
    expect(host.querySelector('webview')?.getAttribute('src')).toBe('mousse-ext://lease2/panel/index.html')
  })

  it('waits when the daemon connection ends its guest, and attaches under a fresh lease when the connection is back', async () => {
    const listSessions = vi.fn(async () => [])
    ;(window as unknown as { mousse: { extensions: { panel: Record<string, unknown> } } }).mousse.extensions.panel.listSessions = listSessions
    await act(async () => root.render(createElement(ExtensionPanelView, props)))
    await flush()
    expect(host.querySelector('webview')?.getAttribute('src')).toBe('mousse-ext://lease1/panel/index.html')

    await act(async () => runtime!({ mountId: 'm1', extensionId: 'acme.studio', panelId: 'main', sessionKey: 's1', type: 'released', reason: 'reconnected' }))
    expect(host.querySelector('webview')).toBeNull()
    expect(host.querySelector('.extension-panel-stopped')).toBeNull()

    await act(async () => useExtensionsStore.getState().reattachPanels())
    await flush()
    expect(listSessions).toHaveBeenCalled()
    expect(useExtensionsStore.getState().connectionEpoch).toBe(1)
    expect(attach).toHaveBeenCalledTimes(2)
    expect(host.querySelector('webview')?.getAttribute('src')).toBe('mousse-ext://lease2/panel/index.html')
    // Main already ended the old guest; it is not detached a second time.
    expect(detach).not.toHaveBeenCalled()
  })

  it('offers text the panel sends to the conversation, and adds it only when the person chooses to', async () => {
    const onConversationInput = vi.fn()
    await act(async () => root.render(createElement(ExtensionPanelView, { ...props, onConversationInput })))
    await flush()
    await act(async () => runtime!({ mountId: 'm1', extensionId: 'acme.studio', panelId: 'main', sessionKey: 's1', type: 'conversation-input', text: 'Cut at 0:42' }))
    expect(onConversationInput).not.toHaveBeenCalled()
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Add to conversation draft')!.click())
    expect(onConversationInput).toHaveBeenCalledWith('Cut at 0:42')
  })
})
