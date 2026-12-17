import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Globe, X } from '../../lib/icons'
import { isQualifiedId, parseQualifiedId } from '../../../shared/threadRef'
import type { ThreadBrowserView as View } from '../../../shared/browser/threadView'
import { WATCHED_BROWSER_PREVIEW, offeredTabOperations } from '../../../shared/browser/watched'
import { threadBrowserKit, useThreadBrowser, useThreadBrowserStore, useThreadBrowserStream, useThreadBrowserWatch } from '../../stores/threadBrowserStore'
import { openSurface } from '../../lib/surfaces'
import { useAppStore } from '../../stores/appStore'
import { BrowserPreview } from './BrowserPreview'
import { useComputer, useComputers } from '../../lib/computers'
import { useShallow } from 'zustand/react/shallow'
import { WatchedBrowserPane, useWatchedTakeOver, watchedBrowserStatus, type WatchedBrowserFullScreen, type WatchedBrowserHolding } from './WatchedBrowserPane'
import './threadBrowser.css'

/**
 * A thread agent's browser without a window, in that thread's Browser panel. While the agent has one
 * open, the panel shows one line for it (its state and View); View opens it over the panel's tabs, where
 * the person watches it and can use it, as in a bot's split view. Nothing streams until View.
 */

/** What the panel's line says of the browser, in a word or two. */
function rowStatus(view: View): string {
  if (view.asks !== undefined) return 'Asks for you'
  return watchedBrowserStatus(view, undefined, 'The agent', Date.now()).text
}

function hostOf(url: string | undefined): string {
  if (!url) return ''
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * Whether the person can close a thread's browser without a window from here: a thread of this computer whose browser
 * is open. Another computer's thread closes its browser there.
 */
export function threadBrowserClosable(threadId: string, view: Pick<View, 'open' | 'tabOperations'> | undefined): boolean {
  // A host that offers tab operations closes pages one tab at a time, never the whole browser from here.
  return Boolean(view?.open) && !isQualifiedId(threadId) && view?.tabOperations === undefined
}

/** The person closes the thread's browser: every page its agents opened there closes. */
export function closeThreadBrowser(threadId: string): Promise<void> {
  return useThreadBrowserStore.getState().close(threadId)
}

/**
 * One page of a thread browser whose host lists its tabs and offers operations on them (`tabOperations`): a tab of the
 * app panel's own strip (`PanelTabStrip`), beside the person's private local tabs, in a thread's panel and in a bot's
 * for a thread it started. The host decides what it is: it is listed, shown and closed only as the host says.
 */
export interface SharedBrowserPage {
  tabId: string
  /** The page's title, else its site, else "New tab". */
  label: string
  /** The tooltip: the page, its address and the computer it runs on. */
  title: string
  /** The computer it runs on, in a few words ("This computer", a computer's name). */
  host: string
  /** The page the host follows now: the one the view shows. */
  current: boolean
  /** Close is offered for it now. */
  closable: boolean
  /** Show is offered for it now (the page on screen can always be looked at). */
  showable: boolean
  /** A close the person asked for has not finished (the page asks to leave, or did not answer). */
  closing: boolean
}

/** The host's name for a thread's browser: this computer, or the computer the thread runs on. */
export function useBrowserHost(threadId: string | null): string {
  const node = threadId ? parseQualifiedId(threadId)?.node : undefined
  const computer = useComputer(node)
  return browserHostName(node, computer?.name)
}

/** The words for where a thread's pages run: this computer, the thread's computer by name, or "Another computer". */
function browserHostName(node: string | undefined, name: string | undefined): string {
  return node ? name || 'Another computer' : 'This computer'
}

/**
 * What a thread's shared pages depend on, and nothing else: whether the browser is open, its tab list (the same array
 * while the host's list is unchanged), the page it follows, the operations offered (as one short word list) and the page
 * a close is asking about. Read per store update in O(1): no walk of the tabs, so a picture alone costs nothing here.
 */
type PageInputs = readonly [open: boolean, tabs: View['tabs'], tabId: string | undefined, operations: string | undefined, closing: string | undefined]
const NO_PAGE_INPUTS: PageInputs = [false, undefined, undefined, undefined, undefined]
function pageInputs(view: View | undefined): PageInputs {
  if (!view) return NO_PAGE_INPUTS
  return [view.open, view.tabs, view.tabId, view.tabOperations?.join(','), view.closePrompt?.tabId]
}

/**
 * The shared pages of a thread's browser, in the host's order: none while it is closed, and none for a host that does
 * not list its tabs with operations (it keeps its one-line view). One mapping for every strip that shows them.
 */
export function sharedBrowserPages(view: View | undefined, host: string): SharedBrowserPage[] {
  return sharedPagesOf(pageInputs(view), host)
}

function sharedPagesOf([open, tabs, tabId, operations, closingId]: PageInputs, host: string): SharedBrowserPage[] {
  if (!open || operations === undefined) return []
  const offered = offeredTabOperations({ tabOperations: operations ? operations.split(',') as View['tabOperations'] : [] }, true)
  return (tabs ?? []).map((tab) => {
    const label = tab.title || hostOf(tab.url) || 'New tab'
    const closing = closingId === tab.id
    return {
      tabId: tab.id, label, host, current: tab.id === tabId, closable: offered.has('close'), showable: offered.has('show'), closing,
      title: `${label}${tab.url && tab.url !== 'about:blank' ? `\n${tab.url}` : ''}\nOn ${host}${closing ? '\nClosing…' : ''}`
    }
  })
}

/** `sharedBrowserPages` for a thread, worked out again only when what it lists changes: a new picture redraws no strip. */
export function useSharedBrowserPages(threadId: string | null): SharedBrowserPage[] {
  const host = useBrowserHost(threadId)
  const inputs = useThreadBrowserStore(useShallow((state) => (threadId ? pageInputs(state.views[threadId]) : NO_PAGE_INPUTS)))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the inputs' own fields are the dependencies
  return useMemo(() => sharedPagesOf(inputs, host), [...inputs, host])
}

/**
 * The shared pages of several threads (those a bot started), each named by the computer it runs on, by the same
 * mapping and on the same terms as `useSharedBrowserPages`. One list per thread, in the order given.
 */
export function useStartedBrowserPages(threadIds: readonly string[]): SharedBrowserPage[][] {
  const nodes = threadIds.map((threadId) => parseQualifiedId(threadId)?.node)
  const { byNode } = useComputers(nodes.some(Boolean))
  const hosts = nodes.map((node) => browserHostName(node, node ? byNode[node]?.name : undefined))
  const inputs = useThreadBrowserStore(useShallow((state) => threadIds.flatMap((threadId) => pageInputs(state.views[threadId]))))
  const hostKey = hosts.join('\n')
  return useMemo(() => threadIds.map((_, index) => sharedPagesOf(inputs.slice(index * 5, index * 5 + 5) as unknown as PageInputs, hosts[index]!)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the inputs' own fields and the hosts are the dependencies
    [threadIds.join('\n'), hostKey, ...inputs])
}

/**
 * Shows a shared page: in its thread's panel the agent's view opens over the panel's tabs on that page. The host is
 * asked to show it only when it is not the one it follows, and only as the person's click; it never opens a page.
 */
export function showSharedBrowserPage(threadId: string, tabId: string, inThreadPanel = true): void {
  const store = useThreadBrowserStore.getState()
  // In a bot's panel the page shows in its own Browser view; the thread's panel opens the agent's view over its tabs.
  if (inThreadPanel && store.pane !== threadId) store.openPane(threadId)
  const view = store.views[threadId]
  if (view?.tabId !== tabId && offeredTabOperations(view, true).has('show')) void store.tab(threadId, { op: 'show', tabId })
}

/** Asks the host to close a shared page: it leaves every strip once the host lists it gone. */
export function closeSharedBrowserPage(threadId: string, tabId: string): void {
  const store = useThreadBrowserStore.getState()
  if (offeredTabOperations(store.views[threadId], true).has('close')) void store.tab(threadId, { op: 'close', tabId })
}

/** Asks the host for a new page of the thread's browser, shown over the panel's tabs; only as the person's click. */
export async function openSharedBrowserPage(threadId: string): Promise<void> {
  const store = useThreadBrowserStore.getState()
  store.openPane(threadId)
  await store.tab(threadId, { op: 'new' })
}

/**
 * The empty panel's row for a new shared page, where the thread browser's host offers New: how the person opens the
 * first page again after closing the last one. Nothing opens until they pick it.
 */
export function SharedPagePickerRow({ threadId }: { threadId: string }) {
  const offered = useThreadBrowserStore((state) => offeredTabOperations(state.views[threadId], true).has('new'))
  const busy = useThreadBrowserStore((state) => state.busy)
  const host = useBrowserHost(threadId)
  if (!offered) return null
  return <li>
    <button type="button" className="surface-menu-row" disabled={busy} title={`A page the agent can use too, on ${host}`}
      onClick={() => void openSharedBrowserPage(threadId).then(() => {
        const store = useAppStore.getState()
        if (store.activeThreadId !== threadId) return
        store.setMainView('browser')
        store.setMainAreaOpen(true)
      })}>
      <span className="surface-menu-row-label"><Globe size={16} strokeWidth={1.8} />Open tab</span>
      <span className="surface-menu-state">{host}</span>
    </button>
  </li>
}

/** The line in the panel while the thread's agent has a browser without a window open; nothing otherwise. */
export function ThreadBrowserRow({ threadId, active }: { threadId: string; active: boolean }) {
  const view = useThreadBrowser(threadId, !active)
  const paneOpen = useThreadBrowserStore((state) => state.pane === threadId)
  const busy = useThreadBrowserStore((state) => state.busy)
  // Why the person's last Close here failed, on the line itself: the store's error shows only in the open view.
  const [closeError, setCloseError] = useState<string | null>(null)
  // A host that offers New with no page open: the person opens the first one here, and only by their click.
  const opens = Boolean(view && !view.open && view.tabOperations?.includes('new'))
  if (view && opens && !paneOpen) return <div className="thread-browser-row" role="region" aria-label="The agent's browser">
    <Globe size={13} aria-hidden />
    <span className="thread-browser-row-name">Agent's browser · No page open</span>
    <button type="button" disabled={busy} onClick={() => {
      useThreadBrowserStore.getState().openPane(threadId)
      void useThreadBrowserStore.getState().tab(threadId, { op: 'new' })
    }}>Open tab</button>
  </div>
  if (!view || paneOpen || !(view.open || view.stopped)) return null
  const status = view.open ? rowStatus(view) : 'Stopped'
  const site = view.tab?.title || hostOf(view.tab?.url)
  return <div className="thread-browser-row" role="region" aria-label="The agent's browser">
    <Globe size={13} aria-hidden />
    <span className="thread-browser-row-name" title={view.asks || site || undefined}>Agent's browser{status ? ` · ${status}` : ''}</span>
    <button type="button" title="Watch it here, and use it" onClick={() => useThreadBrowserStore.getState().openPane(threadId)}>View</button>
    {threadBrowserClosable(threadId, view) && <button type="button" className="thread-browser-row-close" aria-label="Close the agent's browser" title="Close the agent's browser"
      disabled={busy} onClick={() => {
        setCloseError(null)
        void closeThreadBrowser(threadId).then(() => setCloseError(useThreadBrowserStore.getState().error))
      }}><X size={12} aria-hidden /></button>}
    {closeError && <span className="thread-browser-row-error" role="alert" title={closeError}>Couldn't close it: {closeError}. Try again.</span>}
  </div>
}

/**
 * The open view of the thread's browser, over the panel's tabs, until the person closes it or turns to one of the
 * panel's own tabs: a tab they pick, or a new one they add, shows its own page, and the agent's view closes.
 */
export function ThreadBrowserLayer({ threadId }: { threadId: string }) {
  const paneOpen = useThreadBrowserStore((state) => state.pane === threadId)
  const view = useThreadBrowserStore((state) => state.views[threadId])
  const activeTab = useAppStore((state) => state.browserActiveTabByThread[threadId] ?? null)
  // The panel's tab when the agent's view opened over it (Expand may add one first).
  const openedOver = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!paneOpen) {
      openedOver.current = undefined
      return
    }
    if (openedOver.current === undefined) openedOver.current = activeTab
    else if (activeTab !== openedOver.current) useThreadBrowserStore.getState().closePane(threadId)
  }, [paneOpen, activeTab, threadId])
  if (!paneOpen || !view) return null
  return <div className="thread-browser-layer">
    <ThreadBrowserPane threadId={threadId} view={view} label="The agent's browser" />
  </div>
}

/**
 * A thread agent's browser, watched and used as in its thread's panel: also a tab of a bot's Browser view, for a thread
 * the bot started (`BotSidePanel`). While the agent asks for the person (`asks`), the browser is theirs: the line says
 * what it asks, the page is theirs to use, and the agent has it again when they reply.
 */
export function ThreadBrowserPane({ threadId, view, label, fullScreen }: { threadId: string; view: View; label: string; fullScreen?: WatchedBrowserFullScreen }) {
  const asks = view.asks !== undefined
  const line = (holding: WatchedBrowserHolding): string | undefined => {
    if (holding === 'closed') return 'No browser is open for this thread.'
    if (holding === 'another-window' && asks) return view.asks ? `The agent asks for you: ${view.asks}` : 'The agent asks for you'
    return undefined
  }
  // One view per browser: switching to another thread's never carries this one's pending input, menu or zoom state over.
  return <WatchedBrowserPane key={threadId} kit={threadBrowserKit} browserKey={threadId} label={label} user="The agent" view={view}
    notice={<ThreadBrowserClosing threadId={threadId} />}
    {...(fullScreen ? { fullScreen } : {})}
    closed={() => <ThreadBrowserClosed threadId={threadId} />}
    line={line}
    lineDetail={(holding) => holding === 'another-window' && asks ? `${view.asks ? `${view.asks.replace(/[.!?\s]+$/, '')}. ` : ''}Use the page; the agent has it again when you reply.` : undefined} />
}

/**
 * The browser with no page open: an explicit Open tab where its host offers New, else one line. Showing the view
 * never opens a page by itself.
 */
function ThreadBrowserClosed({ threadId }: { threadId: string }) {
  const offersNew = useThreadBrowserStore((state) => Boolean(state.views[threadId]?.tabOperations?.includes('new')))
  const busy = useThreadBrowserStore((state) => state.busy)
  const host = useBrowserHost(threadId)
  if (!offersNew) return <p>No browser open</p>
  return <>
    <p>No page open on {host}</p>
    <button type="button" disabled={busy} onClick={() => void openSharedBrowserPage(threadId)}>Open tab</button>
  </>
}

/**
 * Over the shown page: a close the person asked for that has not finished (the page's leave question with Stay and
 * Leave, or why it did not close), or, with no page left, Open tab. The page's own tab is in the panel's strip (`sharedBrowserPages`).
 */
export function ThreadBrowserClosing({ threadId }: { threadId: string }) {
  // Only what it shows: a picture alone redraws nothing here.
  const [open, listed, closePrompt, operationsKey, holder] = useThreadBrowserStore(useShallow((state) => {
    const view = state.views[threadId]
    return [Boolean(view?.open), view?.tabs, view?.closePrompt, view?.tabOperations?.join(','), view?.holder] as const
  }))
  const view = operationsKey === undefined ? undefined
    : { open, tabs: listed, closePrompt, holder, tabOperations: (operationsKey ? operationsKey.split(',') : []) as View['tabOperations'] }
  const busy = useThreadBrowserStore((state) => state.busy)
  const stream = useThreadBrowserStream(threadId)
  if (view?.tabOperations === undefined) return null
  const operations = offeredTabOperations(view, true)
  // The last page closed: an empty browser, with Open tab where the host offers New. Nothing opens by itself.
  if (view.open && !(view.tabs?.length) && !view.closePrompt) return operations.has('new')
    ? <div className="thread-browser-close-prompt" role="status"><span>No page open</span><button type="button" disabled={busy} onClick={() => void openSharedBrowserPage(threadId)}>Open tab</button></div>
    : null
  if (!view.closePrompt) return null
  const tab = (request: Parameters<ReturnType<typeof useThreadBrowserStore.getState>['tab']>[1]) => { void useThreadBrowserStore.getState().tab(threadId, request) }
  const tabs = view.open ? view.tabs ?? [] : []
  return <ThreadBrowserClosePrompt prompt={view.closePrompt} tabs={tabs} busy={busy}
    // Answering or closing again needs Close offered now, the connection, and the browser not taken in another window.
    canClose={operations.has('close') && stream?.live !== false && view.holder !== 'another-view'}
    answer={(promptId, leave) => tab({ op: 'close', tabId: view.closePrompt!.tabId, answer: { promptId, leave } })}
    retry={() => tab({ op: 'close', tabId: view.closePrompt!.tabId })} />
}

/**
 * A close the person asked for that has not finished, for that tab (shown or not; the selection stays): the page's
 * leave question with Stay and Leave, or why it did not close. The tab stays listed until the host says it closed.
 */
function ThreadBrowserClosePrompt({ prompt, tabs, busy, canClose, answer, retry }: {
  prompt: NonNullable<View['closePrompt']>
  tabs: readonly { id: string; title: string; url: string }[]
  busy: boolean
  canClose: boolean
  answer(promptId: string, leave: boolean): void
  retry(): void
}) {
  const entry = tabs.find((tab) => tab.id === prompt.tabId)
  const name = entry?.title || entry?.url || 'This tab'
  const text = prompt.reason === 'beforeunload'
    ? `${name} asks before it closes. Changes may not be saved.`
    : prompt.reason === 'stalled' ? `${name} did not close: the page is not answering.` : `${name} did not close.`
  return <div className="thread-browser-close-prompt" role="alert">
    <span title={entry?.url}>{text}</span>
    {prompt.reason === 'beforeunload' && prompt.promptId && canClose && <>
      <button type="button" disabled={busy} onClick={() => answer(prompt.promptId!, false)}>Stay</button>
      <button type="button" disabled={busy} onClick={() => answer(prompt.promptId!, true)}>Leave</button>
    </>}
    {prompt.reason !== 'beforeunload' && canClose && <button type="button" disabled={busy} onClick={retry}>Try again</button>}
  </div>
}

// A dismissed preview stays dismissed, for that profile's thread, while its browser stays open and until the panel is
// opened and collapsed again; dismissing it never closes a page.
const dismissedPreviews = new Set<string>()
const previewKey = (threadId: string) => `${useAppStore.getState().profileId}\u0000${threadId}`
useThreadBrowserStore.subscribe(({ views }) => {
  for (const key of dismissedPreviews) if (!views[key.slice(key.indexOf('\u0000') + 1)]?.open) dismissedPreviews.delete(key)
})
// Opening the panel and collapsing it again brings dismissed previews back.
let panelWasOpen = useAppStore.getState().mainAreaOpen
const previewResets = new Set<() => void>()
useAppStore.subscribe(({ mainAreaOpen }) => {
  if (panelWasOpen && !mainAreaOpen && dismissedPreviews.size) {
    dismissedPreviews.clear()
    for (const reset of previewResets) reset()
  }
  panelWasOpen = mainAreaOpen
})

const PREVIEW_POSITION_KEY = 'mousse.threadBrowserPreviewPosition'

function pageAddress(url: string | undefined): URL | undefined {
  if (!url) return undefined
  try {
    const page = new URL(url)
    if (page.protocol === 'https:' || page.protocol === 'http:') return page
  } catch {
    return undefined
  }
}

/**
 * Where the transcript ends: the composer's top, from the bottom of the chat (`area`). Read after the commit: the chat
 * holds the preview, so its own ref is set only after the preview's layout effects ran.
 */
function useComposerTop(area: RefObject<HTMLElement | null>, composer: RefObject<HTMLElement | null>): number {
  const [bottom, setBottom] = useState(0)
  useEffect(() => {
    const chat = area.current
    const input = composer.current
    if (!chat || !input) return
    const measure = () => setBottom(Math.max(0, Math.round(chat.getBoundingClientRect().bottom - input.getBoundingClientRect().top)))
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(chat)
    observer?.observe(input)
    return () => observer?.disconnect()
  }, [area, composer])
  return bottom
}

/**
 * The agent's browser as a small live picture over the thread's transcript, above the composer, while the agent has one
 * open and the Browser panel does not show it: on this computer or the thread's own. Expand opens it in the Browser
 * panel, where the person can use it; the preview's page is view-only, and its take-over toggle takes the browser from
 * the agent and hands it back. While it shows it counts as a view of the browser: a hold taken from it goes back once
 * it leaves the screen. The page's icon is asked for only when the thread runs here (another computer's page may be
 * one only it reaches).
 */
export function ThreadBrowserPreview({ threadId, remote, area, composer }: {
  threadId: string
  /** The thread runs on another computer. */
  remote: boolean
  /** The chat's positioned area, and its composer: the preview sits over the space between. */
  area: RefObject<HTMLElement | null>
  composer: RefObject<HTMLElement | null>
}) {
  const view = useThreadBrowser(threadId)
  const paneOpen = useThreadBrowserStore((state) => state.pane === threadId)
  // Any panel on screen (the Browser, Files, a terminal): the preview steps aside and watches nothing.
  const panelShown = useAppStore((state) => state.mainAreaOpen)
  const profileId = useAppStore((state) => state.profileId)
  const [dismissed, setDismissed] = useState(() => dismissedPreviews.has(previewKey(threadId)))
  useEffect(() => {
    setDismissed(dismissedPreviews.has(previewKey(threadId)))
    const reset = () => setDismissed(false)
    previewResets.add(reset)
    return () => { previewResets.delete(reset) }
  }, [threadId, profileId])
  // A dismissal lasts while that browser stays open: one the agent opens again shows its preview.
  const open = view?.open
  useEffect(() => {
    if (open === false) setDismissed(false)
  }, [open])
  const page = pageAddress(view?.tab?.url)
  const eligible = Boolean(view?.open && !paneOpen && !panelShown)
  useThreadBrowserWatch(threadId, composer, eligible && !dismissed ? WATCHED_BROWSER_PREVIEW : undefined)
  const stream = useThreadBrowserStream(threadId)
  const live = useThreadBrowserStore((state) => state.views[threadId])
  const status = eligible && live?.frame?.data && stream?.live ? watchedBrowserStatus(live, stream, 'The agent', Date.now()) : undefined
  const bottom = useComposerTop(area, composer)
  const { toggle } = useWatchedTakeOver(threadBrowserKit, threadId, live)
  // On screen with its toggle, the preview is a view of the browser: a hold taken here goes back when it leaves.
  const toggleShown = Boolean(status?.live) && !dismissed
  useEffect(() => toggleShown ? useThreadBrowserStore.getState().viewShown(threadId) : undefined, [toggleShown, threadId])
  if (!view?.open || panelShown) return null
  return <div className="thread-browser-preview-area" style={{ bottom }}>
    <BrowserPreview view={live} label="The agent's browser" title={live?.tab?.title || page?.hostname || ''}
      {...(page && !remote ? { favicon: page.origin } : {})}
      status={status} dismissed={eligible && dismissed} positionKey={PREVIEW_POSITION_KEY}
      {...(toggle ? { takeOver: { ...toggle, user: 'the agent' } } : {})}
      onExpand={() => {
        useThreadBrowserStore.getState().openPane(threadId)
        // A host that lists its pages has them as tabs of the panel's strip: the Browser view opens on them, and no
        // private page of this window opens with it.
        if (useThreadBrowserStore.getState().views[threadId]?.tabOperations !== undefined) {
          const app = useAppStore.getState()
          app.openSurfaceKind('browser')
          app.setMainView('browser')
          app.setMainAreaOpen(true)
          return
        }
        // As the panel's own Browser choice opens it: a Browser view with no tab of its own is an empty panel (its
        // picker), which would hide the agent's browser shown over its tabs.
        openSurface('browser')
      }}
      onDismiss={() => {
        dismissedPreviews.add(previewKey(threadId))
        setDismissed(true)
      }}
      onShow={() => {
        dismissedPreviews.delete(previewKey(threadId))
        setDismissed(false)
      }} />
  </div>
}
