// @vitest-environment jsdom
/**
 * A click on a link in a thread's words. A web link opens as a tab of that thread's browser, which the side panel then
 * shows; with Ctrl or Cmd it goes to the person's own browser, and so does every link with no browser beside it. The
 * inputs: the modifier, whose words hold the link (the thread on screen, one shown in the side panel, no thread), where
 * that thread runs, and the page on screen. A bot's chat is in `botNativeBrowserSidePanel.test.ts`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from '../../src/renderer/chat/components/agent-elements/markdown'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = `nod_${'a'.repeat(26)}`
const REMOTE = `${NODE}:far`
const PAGE = 'https://example.com/docs'
const PULL = 'https://github.com/acme/app/pull/7'
const LOCAL = 'http://localhost:3000/'
const initial = useAppStore.getInitialState()
let root: Root
let host: HTMLElement
let tabs: string[]
let own: string[]
let refuses: string | undefined

beforeEach(() => {
  tabs = []
  own = []
  refuses = undefined
  vi.stubGlobal('open', (url: string) => { own.push(url); return null })
  ;(window as unknown as { mousse: unknown }).mousse = {
    pullRequests: { view: async () => { throw new Error('offline') } },
    nativeBrowser: {
      open: async (threadId: string, url?: string) => {
        if (refuses) throw { message: refuses }
        tabs.push(`${threadId} ${url}`)
        return { profileId: 'p1', threadId, tabs: [], selectedId: null }
      },
      onState: () => () => {}
    }
  }
  useAppStore.setState({
    ...initial, profileId: 'p1', activeThreadId: 'here', mainView: 'files', mainAreaOpen: false,
    threads: [{ id: 'here', name: 'Here' }, { id: 'side', name: 'Side chat' }, { id: REMOTE, node: NODE, name: 'Far' }] as never
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  delete (window as unknown as { mousse?: unknown }).mousse
  useAppStore.setState(initial)
})

/** Clicks the link in the words of `threadId`, and says where it went. */
async function click(url: string, threadId: string | null, keys: MouseEventInit = {}) {
  await act(async () => root.render(createElement(TranscriptThread.Provider, { value: threadId }, createElement(Markdown, { content: `[the page](${url})` }))))
  await act(async () => { host.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...keys })) })
  const { mainView, mainAreaOpen } = useAppStore.getState()
  return { tabs, own, panel: mainAreaOpen ? mainView : 'closed' }
}

describe('a click on a link in a thread', () => {
  it.each([
    ['a web link', PAGE, { tabs: [`here ${PAGE}`], own: [], panel: 'browser' }],
    ['a server of this computer', LOCAL, { tabs: [`here ${LOCAL}`], own: [], panel: 'browser' }],
    ['a pull request', PULL, { tabs: [], own: [], panel: 'pullRequest' }]
  ])('opens %s beside the conversation', async (_what, url, went) => {
    expect(await click(url, 'here')).toEqual(went)
  })

  it.each([
    ['Ctrl+click', PAGE, 'here', { ctrlKey: true }, {}],
    ['Cmd+click', PAGE, 'here', { metaKey: true }, {}],
    ['Ctrl+click on a pull request', PULL, 'here', { ctrlKey: true }, {}],
    ['a thread of another computer', PAGE, REMOTE, {}, { activeThreadId: REMOTE }],
    ['a server of another computer', LOCAL, REMOTE, {}, { activeThreadId: REMOTE }],
    ['a side chat in the panel, which a tab would cover', PAGE, 'side', {}, {}],
    ['words outside any thread', PAGE, null, {}, {}],
    ['a pull request on a page of Settings', PULL, null, {}, { settingsOpen: true }],
    ["a thread shown beside a bot's chat", PAGE, 'here', {}, { sidebarMode: 'chats' }]
  ])("goes to the person's own browser: %s", async (_what, url, threadId, keys, state) => {
    useAppStore.setState(state as never)
    expect(await click(url, threadId, keys)).toEqual({ tabs: [], own: [url], panel: 'closed' })
  })

  it('leaves the panel as it was when the browser refuses', async () => {
    refuses = 'Too many browser tabs are open'
    expect(await click(PAGE, 'here')).toEqual({ tabs: [], own: [], panel: 'closed' })
  })
})
