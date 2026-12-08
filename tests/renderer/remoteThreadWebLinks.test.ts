// @vitest-environment jsdom
// Web links in the chat of a thread that runs on another computer. A page opens in this computer's Browser panel, as
// for a thread of this computer, and nothing covers it there. A server named by `localhost` is the other computer's:
// it opens in a tab of that thread, whose loopback goes to that computer, never in a tab that would reach this one's.
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'
import { qualifyId } from '../../src/shared/threadRef'
import { Markdown } from '../../src/renderer/chat/components/agent-elements/markdown'
import { ComputerSurfaceNote } from '../../src/renderer/components/ComputerSurfaceNote'
import { BrowserStartPage } from '../../src/renderer/components/browser/BrowserToolbarParts'
import { ToastHost, dismissToast } from '../../src/renderer/components/ui/Toast'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { isLoopbackUrl, routeLink } from '../../src/renderer/utils/chatLinks'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 'thread-1')
const LOCAL = 'thread-2'
const initialApp = useAppStore.getState()
const initialComputers = useComputersStore.getState()
let host: HTMLElement
let root: Root
let openMock: ReturnType<typeof vi.fn>

function showThread(id: string) {
  useAppStore.setState({
    profileId: 'default',
    sidebarMode: 'projects',
    activeThreadId: id,
    threads: [
      { id: REMOTE, node: NODE, projectId: qualifyId(NODE, 'p1'), name: 'Remote' },
      { id: LOCAL, projectId: 'p2', name: 'Local' }
    ] as Thread[],
    browserTabs: [],
    browserActiveTabByThread: {},
    openedSurfaceKinds: [],
    mainView: 'files',
    mainAreaOpen: false
  })
}

/** The chat's reply with the link, the cover the app panel puts over a surface, and the toasts. */
async function clickLink(href: string) {
  await act(async () => root.render(createElement(Fragment, null,
    createElement(Markdown, { content: `See [the page](${href}).` }),
    createElement(ComputerSurfaceNote),
    createElement(ToastHost)
  )))
  await act(async () => host.querySelector<HTMLAnchorElement>('a.an-md-link')!.click())
}

/** The page the thread's Browser panel shows: its active tab's address. */
function shownPage(threadId: string) {
  const state = useAppStore.getState()
  const tab = state.browserTabs.find((entry) => entry.id === state.browserActiveTabByThread[threadId])
  return state.mainAreaOpen && state.mainView === 'browser' ? tab?.url : undefined
}

beforeEach(() => {
  openMock = vi.fn(() => null)
  vi.stubGlobal('open', openMock)
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: true } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  act(() => dismissToast())
  vi.unstubAllGlobals()
  useAppStore.setState(initialApp, true)
  useComputersStore.setState(initialComputers, true)
})

describe('a web link in the chat of a thread on another computer', () => {
  it('opens the page in this computer\'s Browser panel, with nothing covering it', async () => {
    showThread(REMOTE)
    await clickLink('https://example.com/docs')
    expect(shownPage(REMOTE)).toBe('https://example.com/docs')
    expect(host.querySelector('.computer-note')).toBeNull()
    expect(openMock).not.toHaveBeenCalled()
  })

  // A reply's IPv6 link (`[::1]`) is shown as blocked for every thread, so it has no row here; the table below has it.
  it.each([
    'http://localhost:5173/',
    'http://127.0.0.1:8080/app',
    'http://0.0.0.0:4000/'
  ])('opens a server at %s in a tab of that thread, which reaches that computer', async (href) => {
    showThread(REMOTE)
    await clickLink(href)
    expect(shownPage(REMOTE)).toBe(href)
    expect(useAppStore.getState().browserTabs).toMatchObject([{ ownerThreadId: REMOTE, url: href }])
    expect(openMock).not.toHaveBeenCalled()
  })

  it('in Chats, where no Browser panel opens, says to open a server of that computer from its thread', async () => {
    showThread(REMOTE)
    useAppStore.setState({ sidebarMode: 'chats' })
    await act(async () => root.render(createElement(ToastHost)))
    // A link that names its thread (a chat that shows one of that thread's messages).
    await act(async () => void routeLink('http://localhost:5173/', { threadId: REMOTE }))
    expect(document.body.textContent).toContain('This server runs on Mac mini. Open it from its thread.')
    expect(useAppStore.getState().browserTabs).toEqual([])
    expect(openMock).not.toHaveBeenCalled()
  })

  it('opens a server of this computer from a thread of this computer, as before', async () => {
    showThread(LOCAL)
    await clickLink('http://localhost:5173/')
    expect(shownPage(LOCAL)).toBe('http://localhost:5173/')
    expect(document.body.textContent).not.toContain('This server runs on')
  })
})

describe('the blank page of the Browser panel', () => {
  it('says where the agent of a thread on another computer browses, and nothing more for a thread of this computer', async () => {
    showThread(REMOTE)
    await act(async () => root.render(createElement(BrowserStartPage)))
    const lines = () => [...host.querySelectorAll('p')].map((line) => line.textContent)
    expect(lines()).toEqual(['Enter an address above', 'The agent’s browser runs on Mac mini'])
    act(() => showThread(LOCAL))
    expect(lines()).toEqual(['Enter an address above'])
  })
})

describe('which addresses name the computer that opens them', () => {
  it.each([
    ['http://localhost:3000/', true],
    ['http://LOCALHOST/', true],
    ['http://localhost.:3000/', true],
    ['http://app.localhost:3000/', true],
    ['http://127.0.0.1:8080/', true],
    ['http://127.4.5.6/', true],
    ['http://[::1]:3000/', true],
    ['http://0.0.0.0:4000/', true],
    ['http://[::]:4000/', true],
    ['https://example.com/', false],
    ['http://localhost.example.com/', false],
    ['http://128.0.0.1/', false],
    // A LAN address may be reachable from here; forwarding a port is not this check's job.
    ['http://192.168.1.20:3000/', false],
    ['not a url', false]
  ])('%s → %s', (url, expected) => {
    expect(isLoopbackUrl(url)).toBe(expected)
  })
})
