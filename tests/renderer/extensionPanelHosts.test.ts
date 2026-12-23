// @vitest-environment jsdom
/**
 * Extension panels in their two hosts, and connecting extensions to bots: a thread's panel lists each open panel as a tab
 * of its own beside Browser, Terminal and Files; a bot's + offers only the panels of extensions connected to that bot;
 * About → Can use connects an extension with one switch; New bot connects the ones picked when it makes the bot; the
 * panel view leases a guest, draws it at the address main minted and lets it go when it leaves.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionPanelRuntimeUiEvent } from '../../src/preload/index'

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
})
