// @vitest-environment jsdom
/**
 * "New local browser tab" in a thread of another computer: the tab browses in this window as any tab does, and is
 * offered to no agent. Agents reach an in-app tab only through its registration (`AttachedBrowserHost.registerTab`),
 * and one registered with no thread is free for any agent here to take, so this tab is never registered.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { qualifyId } from '../../src/shared/threadRef'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 'thread-1')
const initialApp = useAppStore.getState()
let root: Root
let host: HTMLElement
let registerTab: ReturnType<typeof vi.fn>

beforeEach(() => {
  registerTab = vi.fn(async () => ({ uiTabId: 'ui' }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: false, pending: [] })) },
    inAppBrowser: { registerTab, setTabOwner: vi.fn(async () => undefined), onState: () => () => {} }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(initialApp, true)
})

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })

function show(threadId: string, local: boolean) {
  useAppStore.setState({
    profileId: 'profile_a', activeThreadId: threadId, sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {},
    threads: [{ id: threadId, ...(threadId === REMOTE ? { node: NODE } : {}), projectId: null, name: 'T', startedAt: '2026-12-01T00:00:00.000Z' }] as never
  })
  return useAppStore.getState().addBrowserTab(threadId, local ? { local: true } : undefined)
}

/** Mounts the panel and attaches its tab's page, as Electron does when the guest is ready. */
async function mount(tabId: string) {
  act(() => root.render(createElement(BrowserPanel)))
  await settle()
  const webview = host.querySelector(`webview[data-browser-tab-id="${tabId}"]`) as HTMLElement & Record<string, unknown>
  const loadURL = vi.fn(async () => undefined)
  Object.assign(webview, { loadURL, getURL: () => 'about:blank', getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7 })
  act(() => { webview.dispatchEvent(new Event('dom-ready')) })
  await settle()
  return { webview, loadURL }
}

describe('a local browser tab in a thread of another computer', () => {
  it('browses here, by its address bar, without being offered to an agent', async () => {
    const tabId = show(REMOTE, true)
    expect(useAppStore.getState().browserTabs[0]).toMatchObject({ id: tabId, ownerThreadId: REMOTE, local: true })
    const { loadURL } = await mount(tabId)
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Browser address"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'localhost:5173')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { input.closest('form')!.requestSubmit() })
    await settle()
    expect(loadURL).toHaveBeenCalledWith('http://localhost:5173')
    // Neither under the other computer's thread id nor as a tab of no thread, which any agent here could take.
    expect(registerTab).not.toHaveBeenCalled()
  })

  it('cannot be kept in every thread, where it would become a tab agents here can take', async () => {
    const tabId = show(REMOTE, true)
    await mount(tabId)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Browser menu"]')!.click())
    const items = [...document.querySelectorAll('[role="menu"][aria-label="Browser menu"] button')].map((item) => item.textContent)
    expect(items).toContain('DevTools')
    expect(items).not.toContain('Keep tab in every thread')
  })

  it('leaves a tab of a thread of this computer offered to that thread’s agent, as before', async () => {
    const tabId = show('local-thread', false)
    await mount(tabId)
    expect(registerTab).toHaveBeenCalledTimes(1)
    expect(registerTab).toHaveBeenCalledWith(expect.objectContaining({ localTabId: tabId, threadId: 'local-thread' }))
  })
})
