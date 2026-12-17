import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, useMemo } from 'react'
import type { StoreApi, UseBoundStore } from 'zustand'
import { ArrowLeft, ArrowRight, ArrowShrink, Maximize, Minus, MoreVertical, Plus, RefreshCw, X } from '../../lib/icons'
import { WATCHED_BROWSER_PANE, watchedBrowserPageSize, type WatchedBrowserDialog, type WatchedBrowserInput, type WatchedBrowserPageSize, type WatchedBrowserView } from '../../../shared/browser/watched'
import { browserProblemForPerson } from '../../../shared/browser/navigation'
import { BROWSER_MODIFIERS, MAX_BROWSER_PASTE_CHARS, type BrowserSelectPicker } from '../../../shared/browser/types'
import { FloatingPortal, FLOATING_LAYER_Z_INDEX, useFloatingPosition } from '../../lib/floatingLayer'
import { viewerPlatform } from '../../stores/browserInputChannel'
import type { WatchedBrowserNeed, WatchedBrowserState, WatchedBrowserStream } from '../../stores/watchedBrowserStore'
import type { ChannelHealth } from '../../stores/browserInputChannel'
import { useAppStore } from '../../stores/appStore'
import { localDeviceName } from '../sideCard/deviceMenu'
import { BrowserTakeOverToggle } from './BrowserTakeOverToggle'
import { PageDropdown } from './PageDropdown'
import { WatchedBrowserFrame } from './WatchedBrowserFrame'
import { useBrowserInput } from './useBrowserInput'
import { pageAtZoom, useWatchedBrowserZoom, zoomRange } from './watchedBrowserZoom'
import { holdZoomKeys } from '../../lib/zoomKeys'
import './watchedBrowser.css'

/**
 * A browser without a window, large, where the person watches it and can use it: a bot's split view beside its chat,
 * or a thread agent's in that thread's Browser panel. It shows the tab its user follows, as pictures the service pushes
 * while it is on screen, with the agent cursor over them. Its bar is the thread browser's: Back, Forward, Reload, the
 * address and its menu (zoom).
 *
 * Using the page takes it for this window: a click, a wheel turn or a key on the page, Back, Forward, Reload or an
 * address (from another window that holds it, or while the agent asks for the person, too). The agent's actions are
 * then refused in plain words, and everything the person does reaches the page in order, each input answered. It goes
 * back by itself 15 seconds after their last input, and at once on their clear signals: a message sent to the browser's
 * user, the view closed or gone from the screen (`watchedBrowserStore`), or the take-over toggle in the bar. That toggle
 * is the one control for who has it: a press takes it over until it is pressed again, which hands it straight back
 * (answering the agent's ask on the page, if it asked). The line under the picture says who is using it, with no countdown.
 */

/** How long, in a few characters: "8 s", "3 min", "2 h". */
export function sinceText(since: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - since) / 1000))
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
  return `${Math.floor(seconds / 3600)} h`
}

/** The time now, moving each second while `ticking`. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [ticking])
  return now
}

export interface WatchedBrowserStatus {
  text: string
  /** The longer story, for the tooltip. */
  detail?: string
  /** Pictures can arrive now. */
  live: boolean
  /** Something the person may want to look at (no new pictures, a page that failed or needs them). */
  attention?: boolean
}

/** A page's problem in a word or two, for the status. */
const PROBLEM_WORD = { unreachable: 'Can\'t reach site', blocked: 'Refused', 'needs-you': 'Needs you', 'browser-refused': 'Won\'t open', 'cannot-start': 'Can\'t start' } as const

/** What a view says of the browser in a word or two: "Live" only while pictures can arrive. `user` names who uses it. */
export function watchedBrowserStatus(view: WatchedBrowserView & { setup?: unknown }, stream: WatchedBrowserStream | undefined, user: string, now: number): WatchedBrowserStatus {
  if (view.setup) return { text: 'Setting up', live: false }
  if (!view.open) return view.stopped ? { text: 'Stopped', detail: 'The browser stopped. It starts again when it is next used.', live: false } : { text: 'Closed', live: false }
  if (stream && !stream.live) {
    const since = sinceText(stream.since, now)
    return { text: `Not updating · ${since}`, detail: `No new picture for ${since}. Mousse keeps trying.`, live: false, attention: true }
  }
  if (view.problem) {
    const said = browserProblemForPerson(view.problem)
    return { text: PROBLEM_WORD[view.problem.kind], detail: `${said.line}. ${said.detail}`, live: Boolean(stream?.live), attention: true }
  }
  // The tab the person holds is the one in front (Take over and their input bring it there): never "on another tab".
  if (view.behind && view.control !== 'owner') return { text: 'On another tab', detail: `${user} is using another of its tabs. This picture updates when it's back on this one.`, live: false }
  if (view.loading) return { text: 'Loading', detail: 'The page is still loading.', live: Boolean(stream?.live) }
  if (view.control === 'owner' && view.holder === 'another-view') return { text: 'In another window', detail: 'You took it over in another window.', live: Boolean(stream?.live) }
  if (view.control === 'owner') return { text: 'You have it', live: Boolean(stream?.live) }
  return stream?.live ? { text: 'Live', live: true } : { text: '', live: false }
}

/** The picture's width while the view's size is not known. */
const UNMEASURED_WIDTH = 960

/** How long the view's size must stay put (a drag of its edge, the app window resized) before the page takes it. */
export const PAGE_SIZE_SETTLE_MS = 250

/**
 * The view's own size, which the page is laid out at while it shows the browser: the stage's content
 * box in CSS pixels and the screen's pixel ratio, once it has stayed put for `PAGE_SIZE_SETTLE_MS`
 * (the first size at once). Undefined until it is measured; null where it cannot be (no size yet, no
 * way to measure it).
 */
export function useStagePageSize(element: RefObject<HTMLElement | null>): WatchedBrowserPageSize | null | undefined {
  const [page, setPage] = useState<WatchedBrowserPageSize | null | undefined>(undefined)
  useEffect(() => {
    const target = element.current
    if (!target || typeof ResizeObserver === 'undefined') {
      setPage(null)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let first = true
    const measure = () => {
      const style = getComputedStyle(target)
      const width = Math.floor(target.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0))
      const height = Math.floor(target.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0))
      if (width <= 0 || height <= 0) {
        setPage((known) => known ?? null)
        return
      }
      const next = watchedBrowserPageSize({ width, height, scale: window.devicePixelRatio || 1 })
      const apply = () => setPage((known) => known && known.width === next.width && known.height === next.height && known.scale === next.scale ? known : next)
      if (timer) clearTimeout(timer)
      timer = undefined
      if (first) {
        first = false
        apply()
      } else timer = setTimeout(apply, PAGE_SIZE_SETTLE_MS)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    // The pixel ratio changes when the window moves to another screen, or the app is zoomed.
    window.addEventListener('resize', measure)
    measure()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      if (timer) clearTimeout(timer)
    }
  }, [element])
  return page
}

/** Tells the app the page has the keyboard (its zoom keys are the page's), or no longer. An app without the call keeps its own. */
const PAGE_KEYBOARD = Symbol('watched browser page')
function pageKeyboard(on: boolean): void {
  holdZoomKeys(PAGE_KEYBOARD, on)
}

/** How long a refusal of the person's input stays said. */
const NOTE_MS = 4_000

/** What the view says of the person's input: nothing while it arrives, else one short line (and Retry). */
function inputLine(health: ChannelHealth | undefined, note: { text: string; at: number; detail?: string } | undefined, computer: string, now: number): { text: string; detail?: string; retry?: boolean } | undefined {
  if (health === 'unreachable') return { text: `Not reaching ${computer}`, detail: `What you did has not reached ${computer} yet. Mousse keeps trying; Retry sends it again now. Nothing is done twice.`, retry: true }
  if (health === 'sending') return { text: 'Sending…' }
  if (note && now - note.at < NOTE_MS) return { text: note.text, ...(note.detail ? { detail: note.detail } : {}) }
  return undefined
}

/**
 * The page's dialog, answered here: the page waits for it and takes nothing else until then. Answering it uses the
 * page (it takes the browser first); where it can't be answered from here, `hint` says why.
 */
function PageDialog({ dialog, canAnswer, hint, answer }: { dialog: WatchedBrowserDialog; canAnswer: boolean; hint?: string; answer(accept: boolean, text?: string): void }) {
  const [text, setText] = useState(dialog.defaultPrompt ?? '')
  const leaving = dialog.type === 'beforeunload'
  return <div className="ui-modal-overlay watched-browser-dialog" role="alertdialog" aria-label="The page asks">
    <div className="ui-modal-surface watched-browser-dialog-card">
      <p className="watched-browser-dialog-message">{leaving ? 'Leave this page? Changes you made may not be saved.' : dialog.message || 'The page asks you to continue.'}</p>
      {dialog.type === 'prompt' && <input aria-label="Your answer" value={text} maxLength={4096} disabled={!canAnswer} onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') answer(true, text) }} />}
      {canAnswer
        ? <div className="watched-browser-dialog-actions">
          {dialog.type !== 'alert' && <button type="button" onClick={() => answer(false)}>{leaving ? 'Stay' : 'Cancel'}</button>}
          <button type="button" className="is-primary" onClick={() => answer(true, dialog.type === 'prompt' ? text : undefined)}>{leaving ? 'Leave' : 'OK'}</button>
        </div>
        : hint && <p className="watched-browser-dialog-hint">{hint}</p>}
    </div>
  </div>
}

/** What the file request says: "example.com asks for a file", or "for files" when it takes several. */
export function filesAskText(chooser: { multiple: boolean; site?: string }): string {
  return `${chooser.site ?? 'The page'} asks for ${chooser.multiple ? 'files' : 'a file'}`
}

/**
 * The page asks for files: the card names the site and whether it takes one or several, and Choose…
 * opens this computer's own file dialog (the app's, not the page's). Only what the person chooses
 * there goes to the page; nothing goes until they do.
 */
function FileRequest({ chooser, choose, cancel }: { chooser: { multiple: boolean; site?: string }; choose?(): void; cancel(): void }) {
  const asks = filesAskText(chooser)
  return <div className="ui-modal-overlay watched-browser-dialog" role="dialog" aria-label={asks}>
    <div className="ui-modal-surface watched-browser-dialog-card">
      <p className="watched-browser-dialog-message">{asks}.</p>
      <p className="watched-browser-dialog-hint">{choose ? 'Only what you choose goes to the page.' : 'Choose files on the computer the browser is on.'}</p>
      <div className="watched-browser-dialog-actions">
        <button type="button" onClick={cancel}>Cancel</button>
        {choose && <button type="button" className="is-primary" onClick={choose}>Choose…</button>}
      </div>
    </div>
  </div>
}

/** The view store's hooks for one kind of browser (a bot's, a thread's). */
export interface WatchedBrowserKit<V extends WatchedBrowserView> {
  useStore: UseBoundStore<StoreApi<WatchedBrowserState<V>>>
  useWatch(key: string, element: RefObject<Element | null>, need: WatchedBrowserNeed | undefined): void
  useStream(key: string): WatchedBrowserStream | undefined
}

/**
 * Who has the browser, as this window sees it: what the line under the picture says when nothing else is.
 * `window`: this window holds it, and it is open in a real window of its own.
 */
export type WatchedBrowserHolding = 'this-window' | 'another-window' | 'agent' | 'closed'

/** Full screen: the view over the whole centre pane (`on`), or back where it was. */
export interface WatchedBrowserFullScreen {
  on: boolean
  toggle(): void
}

/**
 * The view's menu, in the thread browser's look: under its More button (`bar`), or at the pointer for a right click on
 * the page. It takes the keyboard when it opens (the page's keys stop reaching the page): the arrow keys, Home and End
 * move between its items, Tab or Escape closes it and gives the keyboard back to where it came from. A press anywhere
 * else closes it too.
 */
function BrowserMenu({ at, anchor, onClose, children }: { at: { x: number; y: number } | 'bar'; anchor: RefObject<HTMLButtonElement | null>; onClose(refocus: boolean): void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null)
  const below = useFloatingPosition({ open: at === 'bar', anchorRef: anchor, contentRef: panel, placement: 'below-end', gap: 5 })
  const items = () => [...(panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
  useEffect(() => { items()[0]?.focus({ preventScroll: true }) }, [])
  const move = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      event.preventDefault()
      onClose(true)
      return
    }
    const list = items()
    if (!list.length || !['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const index = list.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1
      : event.key === 'ArrowDown' || event.key === 'ArrowRight' ? (index + 1) % list.length : (index - 1 + list.length) % list.length
    list[next]?.focus({ preventScroll: true })
  }
  useEffect(() => {
    const away = (event: PointerEvent) => {
      const target = event.target as Node
      if (panel.current?.contains(target) || (at === 'bar' && anchor.current?.contains(target))) return
      onClose(false)
    }
    const keys = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose(true)
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', keys, true)
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', keys, true) }
  }, [at, anchor, onClose])
  // At the pointer, kept inside the window: the menu is 230 wide and about 200 tall.
  const style = at === 'bar' ? below : {
    position: 'fixed' as const, zIndex: FLOATING_LAYER_Z_INDEX,
    left: Math.max(8, Math.min(at.x + 2, window.innerWidth - 238)), top: Math.max(8, Math.min(at.y + 2, window.innerHeight - 208))
  }
  return <FloatingPortal>
    <div ref={panel} className="browser-menu browser-menu-floating watched-browser-menu" role="menu" aria-label={at === 'bar' ? 'Browser menu' : 'Page menu'} style={style} onKeyDown={move}>
      {children}
    </div>
  </FloatingPortal>
}

/** How it goes back, for the tooltip of the line while the person has it: by itself, or (`kept`, taken with the toggle) only when they say. */
const GOES_BACK = 'It goes back after 15 seconds without your input, or at once when you send a message, close the browser or hand it back.'
const KEPT_UNTIL = 'It stays yours until you hand it back, send a message or close the browser.'

/**
 * Who is using the browser, in the line under the picture when nothing else is to be said: `user` ("Noobesh", "The
 * agent"), or the person, here or in another window. `blocked`: why this window can only watch. `kept`: this window
 * took it with the take-over toggle.
 */
export function holdingLine(holding: WatchedBrowserHolding, user: string, blocked?: string, kept?: boolean): { text: string; detail?: string } {
  switch (holding) {
    case 'this-window': return { text: `You're using it. ${user} waits.`, detail: kept ? KEPT_UNTIL : GOES_BACK }
    case 'another-window': return blocked !== undefined
      ? { text: `You're using it in another window · ${blocked}`, detail: blocked }
      : { text: `You're using it in another window. ${user} waits.`, detail: 'Use the page to use it here.' }
    case 'agent': return blocked !== undefined
      ? { text: `${user} is using it · ${blocked}`, detail: blocked }
      : { text: `${user} is using it`, detail: 'Click, scroll or type in the page to use it yourself.' }
    case 'closed': return { text: '' }
  }
}

/** Who uses a browser, in a sentence's middle: "the agent", or a bot's name as it is. */
export function userInSentence(user: string): string {
  return user.replace(/^The /, 'the ')
}

/** What a view of a watched browser shows of the take-over toggle, and what a press does. */
export interface WatchedTakeOverToggle {
  /** The person has the page: this window holds it, another window of theirs does, or the agent asks for them on it. */
  held: boolean
  /** A change of who holds it is on its way. */
  busy: boolean
  /** The agent asks for the person on the page shown, and waits for it back. */
  waiting: boolean
  press(): void
}

/**
 * The take-over toggle of a watched browser (`browserKey` in `kit`'s store), as this window sees it, and the Take over
 * that using its page shares with it (`take`, one at a time). `owner`: this window holds it; `elsewhere`: another window
 * of the person's does. Unpressed, a press takes it over and keeps it (no idle time) until it is pressed again. Pressed,
 * a press hands it straight back: taken here first when another window has it, then the agent's ask on the page shown
 * is answered (Resume, which gives the hold back), or else the hold is given back. No toggle while the browser is
 * closed, or while this window can only watch (`blocked`).
 */
export function useWatchedTakeOver<V extends WatchedBrowserView>(kit: WatchedBrowserKit<V>, browserKey: string, view: V | undefined, blocked?: string): {
  owner: boolean
  elsewhere: boolean
  take(keep?: boolean): Promise<boolean>
  toggle: WatchedTakeOverToggle | undefined
} {
  const hold = kit.useStore((state) => state.holds[browserKey])
  const busy = kit.useStore((state) => state.busy)
  const resumable = kit.useStore((state) => state.resumable)
  const store = kit.useStore.getState
  const open = Boolean(view?.open)
  const owner = open && view!.control === 'owner' && Boolean(hold) && view!.holder !== 'another-view'
  const elsewhere = open && view!.control === 'owner' && !owner
  // The agent asks for the person on the page shown, and this browser's service lets them answer it.
  const ask = open ? view!.ask : undefined
  const asks = resumable && ask !== undefined && ask.tabId === view!.tabId
  /**
   * The Take over under way: every use of the page meanwhile waits for it, in order, and none starts a second. While
   * another change of who holds it is under way (a hand back), the page is not taken.
   */
  const taking = useRef<Promise<boolean> | null>(null)
  const take = (keep = false): Promise<boolean> => {
    if (taking.current) return taking.current
    if (store().busy) return Promise.resolve(false)
    return taking.current = store().takeOver(browserKey, elsewhere, keep)
      .then(() => Boolean(store().holds[browserKey]), () => false)
      .finally(() => { taking.current = null })
  }
  const held = owner || elsewhere || asks
  const press = () => {
    if (!held) {
      void take(true)
      return
    }
    void (async () => {
      if (!owner && !await take()) return
      const now = store()
      const shown = now.views[browserKey]
      if (now.resumable && shown?.ask && shown.ask.tabId === shown.tabId) await now.resume(browserKey)
      else await now.giveBack(browserKey)
    })()
  }
  const toggle = open && blocked === undefined ? { held, busy, waiting: asks, press } : undefined
  return { owner, elsewhere, take, toggle }
}

export function WatchedBrowserPane<V extends WatchedBrowserView & { setup?: { percent?: number } }>({ kit, browserKey, label, user, view: given, line, lineDetail, closed, open, fullScreen, className, blocked, remote, notice }: {
  kit: WatchedBrowserKit<V>
  /** The browser's key in its store (a bot's id, a thread's id). */
  browserKey: string
  /** The browser's name ("Noobesh's browser"). */
  label: string
  /** Who uses it ("Noobesh", "The agent"). */
  user: string
  view: V
  /** The line under the picture when nothing else is to be said, where it is not who uses it (`holdingLine`): undefined for that. */
  line?(holding: WatchedBrowserHolding): string | undefined
  /** Its tooltip. */
  lineDetail?(holding: WatchedBrowserHolding): string | undefined
  /** What the stage shows while the browser is closed, given the address the person typed. */
  closed(typed: string): ReactNode
  /** Opens a closed browser at an address (a bot's); without it the address waits for an open browser. */
  open?(url: string | undefined): void
  /** Full screen over the whole centre pane, and back (a bot's browser). */
  fullScreen?: WatchedBrowserFullScreen
  className?: string
  /**
   * Why this window can only watch (a bot of another computer at Use, or that computer offline): the page and the
   * address are refused, and the line under the picture says this.
   */
  blocked?: string
  /**
   * The browser is on another computer: files the page asks for can't be chosen from this one (the request is only
   * cancelled here).
   */
  remote?: boolean
  /** What goes above its toolbar (a thread browser's close notice). */
  notice?: ReactNode
}) {
  // The picture and cursor as they are now: whoever passed `view` may keep it still between pictures.
  const view = (kit.useStore((state) => state.views[browserKey]) as V | undefined) ?? given
  const busy = kit.useStore((state) => state.busy)
  const error = kit.useStore((state) => state.error)
  const errorDetail = kit.useStore((state) => state.errorDetail)
  const hold = kit.useStore((state) => state.holds[browserKey])
  const health = kit.useStore((state) => state.inputHealth[browserKey])
  const note = kit.useStore((state) => state.inputNote[browserKey])
  const store = kit.useStore.getState
  // This window holds it: its input goes to the page. Another window may hold it instead.
  const { owner, elsewhere, take, toggle } = useWatchedTakeOver(kit, browserKey, view, blocked)
  const drives = owner
  // The shown tab's address: its entry in the tab list when the browser lists them (fresh at once when another tab is
  // shown), else the followed tab's.
  const url = view.tabs?.find((tab) => tab.id === view.tabId)?.url ?? view.tab?.url ?? ''
  // A blank tab's address is empty, as a browser's new tab is: what the person types is the whole address.
  const blank = !url || url === 'about:blank'
  const [address, setAddress] = useState(blank ? '' : url)
  const editing = useRef(false)
  const frame = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const keys = useRef<HTMLTextAreaElement>(null)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | 'bar' | null>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (!editing.current) setAddress(blank ? '' : url) }, [url, blank])
  // Taken over here: the page has the keyboard at once, so typing, copy and paste work without a click first. A blank
  // tab of the person's (a new one) gives the address the keyboard instead, as a browser's new tab does.
  const addressInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!drives) return
    if (blank) addressInput.current?.focus({ preventScroll: true })
    else keys.current?.focus({ preventScroll: true })
  }, [drives, view.tabId, blank])
  // The page's field goes with the hold (taken in another window, given back) or the view: a field removed while it had
  // the keyboard may never hear its blur, so the app gets its zoom keys back here too.
  useEffect(() => {
    if (!drives) return
    return () => pageKeyboard(false)
  }, [drives])
  // Watched while on screen, faster while the person holds the browser. The page is laid out at the
  // view's own size, so its picture fills it; the picture is that size at the screen's pixel ratio.
  // Watched once it is measured; where it cannot be, the page keeps its size and the picture is 960 px wide.
  // At the view's zoom: the page is laid out larger (zoomed out) or smaller, and the picture stays the stage's size.
  const measured = useStagePageSize(stage)
  const { zoom, change: changeZoom, canIn, canOut } = useWatchedBrowserZoom(zoomRange(measured))
  const page = measured ? pageAtZoom(measured, zoom) : measured
  const width = measured ? Math.min(WATCHED_BROWSER_PANE.maxWidth, Math.round(measured.width * measured.scale)) : UNMEASURED_WIDTH
  const fps = owner ? WATCHED_BROWSER_PANE.heldFps : WATCHED_BROWSER_PANE.fps
  kit.useWatch(browserKey, stage, view.open && page !== undefined ? { width, fps, ...(page ? { page } : {}) } : undefined)
  const stream = kit.useStream(browserKey)
  const fresh = Boolean(note && Date.now() - note.at < NOTE_MS)
  const now = useNow(Boolean(view.open && stream && !stream.live) || fresh)
  const status = watchedBrowserStatus(view, stream, user, now)
  const quiet = view.open && !status.live && Boolean(status.detail)
  // Someone else has it (the agent, another window, or nobody while the agent asks for the person): using the page
  // takes it for this window. Watching only (`blocked`), or in a real window, it can't be.
  const takes = view.open && !owner && blocked === undefined
  const usable = drives || takes
  // The list of a page's dropdown the person opened: drawn here, since a browser without a window never draws it. It
  // closes when they choose, close it, or the page, tab or hold changes under it.
  const [dropdown, setDropdown] = useState<BrowserSelectPicker | null>(null)
  const dropdownShown = useRef(false)
  dropdownShown.current = dropdown !== null
  const pageKey = view.frame?.pageKey ?? view.tab?.pageKey
  useEffect(() => { setDropdown(null) }, [drives, view.tabId, pageKey, view.dialog])
  const closeDropdown = useCallback((refocus: boolean) => {
    setDropdown(null)
    if (refocus) keys.current?.focus({ preventScroll: true })
  }, [])
  const input = useBrowserInput({
    owner: drives, view, frame, keys,
    dropdown: { shown: () => dropdownShown.current, open: (picker) => setDropdown(picker), close: () => closeDropdown(false) },
    send: (entry, picture) => store().send(browserKey, entry, picture),
    note: (text) => say(text),
    zoom: changeZoom,
    menu: (at) => setMenuAt(at),
    ...(takes ? { take: () => take() } : {})
  })
  // The view is on screen: one that leaves it (another bot or thread shown, its panel collapsed) gives back what it held.
  useEffect(() => store().viewShown(browserKey), [browserKey, store])
  function say(text: string) {
    kit.useStore.setState((state) => ({ inputNote: { ...state.inputNote, [browserKey]: { text, at: Date.now() } } }))
  }
  // The browser runs on this computer: it is named as the app names this computer everywhere.
  const computer = useAppStore((state) => localDeviceName(state.appInfo?.deviceName))
  const said = drives ? inputLine(health, note, computer, now) : undefined
  const send = (entry: WatchedBrowserInput) => { input.send(entry) }
  /** Takes the browser when this window does not hold it yet; then `then`, once it does. */
  const using = async (then: () => void) => {
    if (!drives) {
      if (!takes || !await take()) return
    }
    then()
  }
  const act = (entry: WatchedBrowserInput) => void using(() => send(entry))
  /**
   * A press on the page while someone else has it: taken, and the press lands where it was made. Still held once the
   * browser is this window's, it stays down (a drag selects text); let go of before, it is a click; cancelled before
   * (the system took the pointer), nothing reaches the page.
   */
  const takeOnPress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (busy || event.button !== 0 || event.pointerType === 'touch' || (event.target instanceof Element && event.target.closest('.watched-browser-dialog, .watched-browser-closed'))) return
    event.preventDefault()
    frame.current?.setPointerCapture?.(event.pointerId)
    const press = { clientX: event.clientX, clientY: event.clientY, button: event.button, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey }
    // Read now, on the picture the person saw: a newer picture that arrives before the browser is theirs places nothing.
    const pinned = input.pin(press)
    if (!pinned) return
    const pointer = event.pointerId
    let ended: 'up' | 'cancelled' | undefined
    const release = (next: PointerEvent) => { if (next.pointerId === pointer) ended ??= 'up' }
    const cancel = (next: PointerEvent) => { if (next.pointerId === pointer) ended ??= 'cancelled' }
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', cancel, true)
    void using(() => {
      if (ended === 'cancelled') return
      if (ended === 'up') input.clickAt(press, 'left', pinned)
      else input.pressAt(press, pinned)
    }).finally(() => {
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', cancel, true)
    })
  }
  /**
   * A key on the page (focused with Tab) while someone else has it: taken, and the key reaches the page. Tab, Escape,
   * a modifier alone, the app's own shortcuts (with Control or Command) and keys in the page's dialog stay theirs.
   */
  const takeOnKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Typing in the page's dialog (its answer field, its buttons) is the dialog's, not the page's.
    if (event.target instanceof Element && event.target.closest('.watched-browser-dialog, .watched-browser-closed')) return
    if (busy || event.ctrlKey || event.metaKey || ['Tab', 'Escape', 'Shift', 'Alt', 'Control', 'Meta', 'CapsLock', 'Unidentified', 'Dead'].includes(event.key) || event.nativeEvent.isComposing) return
    event.preventDefault()
    const modifiers = (event.altKey ? BROWSER_MODIFIERS.alt : 0) | (event.shiftKey ? BROWSER_MODIFIERS.shift : 0)
    const text = [...event.key].length === 1 ? event.key : undefined
    const key = { key: event.key, code: event.code, keyCode: event.keyCode, modifiers }
    void using(() => {
      send({ kind: 'keys', type: 'down', ...key, ...(text ? { text } : {}) })
      send({ kind: 'keys', type: 'up', ...key })
    })
  }
  const holding: WatchedBrowserHolding = owner ? 'this-window' : elsewhere ? 'another-window' : view.open ? 'agent' : 'closed'

  // The line under the picture: what the person's input meets, an error, the page's problem, a quiet status, else
  // who is using it. Always there, one line tall: nothing under the picture moves when it changes.
  const problem = view.open && view.problem ? browserProblemForPerson(view.problem) : undefined
  const who = holdingLine(holding, user, blocked, Boolean(hold?.kept))
  const ownLine = line?.(holding)
  // The agent's ask on the page shown here (the toggle's hand back answers it), and how many more wait on its other
  // pages (counted when the list changes).
  const shownAsk = view.open && view.ask && view.ask.tabId === view.tabId ? view.ask : undefined
  const otherAsks = useMemo(() => (view.hostAsks ?? []).filter((ask) => ask.requestId !== shownAsk?.requestId).length, [view.hostAsks, shownAsk?.requestId])
  // A host that offers tab operations says its ask on the shown page here; an older one through its own line.
  const askLine = shownAsk && view.asks && view.tabOperations !== undefined ? `${user} asks: ${view.asks}` : undefined
  const noteText = said ? said.text : error ? error : problem ? problem.line : quiet ? status.text : askLine ?? ownLine ?? who.text
  const noteTitle = said ? said.detail ?? said.text : error ? errorDetail ?? error : problem ? problem.detail : quiet ? status.detail
    : lineDetail?.(holding) ?? (ownLine !== undefined ? ownLine : who.detail ?? who.text)

  const go = () => {
    editing.current = false
    const text = address.trim()
    if (!text) return
    const target = /^https?:\/\//i.test(text) ? text : `https://${text}`
    if (usable) act({ kind: 'navigate', url: target })
    else if (!view.open && blocked === undefined) open?.(target)
  }

  // The page's edit menu: what a right click opens, as a browser's own menu would.
  const mac = viewerPlatform() === 'mac'
  const primary = mac ? BROWSER_MODIFIERS.meta : BROWSER_MODIFIERS.ctrl
  const shortcut = (letter: string) => `${mac ? '⌘' : 'Ctrl+'}${letter}`
  // Closed, the keyboard goes back where the menu came from: the More button, or the page.
  const menuFrom = useRef<'bar' | 'page'>('page')
  menuFrom.current = menuAt === 'bar' ? 'bar' : menuAt ? 'page' : menuFrom.current
  const closeMenu = useCallback((refocus: boolean) => {
    setMenuAt(null)
    if (refocus) (menuFrom.current === 'bar' ? menuButton.current : keys.current)?.focus({ preventScroll: true })
  }, [])
  const paste = async () => {
    // Bound now: the clipboard answers later, and by then the view may show another browser or the hold may have ended.
    const key = browserKey
    const holdId = store().holds[key]?.id
    const picture = view.frame?.id
    if (!holdId) return
    let text = ''
    try {
      text = await navigator.clipboard.readText()
    } catch {
      say(`Press ${shortcut('V')} to paste`)
      return
    }
    if (!text) return
    if (store().holds[key]?.id !== holdId) return
    if (text.length > MAX_BROWSER_PASTE_CHARS) say(`Too long to paste (over ${MAX_BROWSER_PASTE_CHARS.toLocaleString()} characters)`)
    else store().send(key, { kind: 'paste', text }, picture)
  }
  const selectAll = () => {
    send({ kind: 'keys', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: primary })
    send({ kind: 'keys', type: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: primary })
  }

  return <aside className={`watched-browser-pane${className ? ` ${className}` : ''}`} aria-label={label}>
    {notice}
    <header className="browser-toolbar watched-browser-bar">
      <button type="button" className="browser-toolbar-btn" aria-label="Back" title="Back" disabled={!usable || busy} onClick={() => act({ kind: 'back' })}><ArrowLeft size={16} /></button>
      <button type="button" className="browser-toolbar-btn" aria-label="Forward" title="Forward" disabled={!usable || busy} onClick={() => act({ kind: 'forward' })}><ArrowRight size={16} /></button>
      <button type="button" className="browser-toolbar-btn" aria-label="Reload" title="Reload" disabled={!usable || busy} onClick={() => act({ kind: 'reload' })}><RefreshCw size={16} className={view.open && view.loading ? 'spin' : undefined} /></button>
      <form className={`browser-url-form watched-browser-address${view.open && view.loading ? ' is-loading' : ''}`} onSubmit={(event) => { event.preventDefault(); go() }}
        aria-busy={view.open && view.loading ? true : undefined}>
        <input ref={addressInput} className="browser-url-input" aria-label={`${label} address`} value={address} readOnly={view.open ? !usable : !open || blocked !== undefined} placeholder="Search or enter URL"
          onFocus={() => { editing.current = true }} onBlur={() => { editing.current = false }} onChange={(event) => setAddress(event.target.value)} spellCheck={false} />
      </form>
      {toggle && <BrowserTakeOverToggle held={toggle.held} busy={toggle.busy} waiting={toggle.waiting} user={userInSentence(user)} onToggle={toggle.press} />}
      <button ref={menuButton} type="button" className={`browser-toolbar-btn${menuAt === 'bar' ? ' active' : ''}`} aria-label="Browser menu" title="More"
        aria-haspopup="menu" aria-expanded={menuAt === 'bar'} onClick={() => setMenuAt(menuAt === 'bar' ? null : 'bar')}><MoreVertical size={16} /></button>
      {fullScreen && <button type="button" className="browser-toolbar-btn" aria-label={fullScreen.on ? 'Exit full screen' : 'Full screen'} title={fullScreen.on ? 'Exit full screen' : 'Full screen'}
        aria-pressed={fullScreen.on} onClick={fullScreen.toggle}>{fullScreen.on ? <ArrowShrink size={16} /> : <Maximize size={16} />}</button>}
      <button type="button" className="browser-toolbar-btn" aria-label="Close the browser view" title="Close" onClick={() => store().closePane(browserKey)}><X size={16} /></button>
    </header>
    <div className="watched-browser-stage" ref={stage}>
      <WatchedBrowserFrame label={label} view={view} frameRef={frame} className={drives ? 'is-held' : takes ? 'is-takeable' : undefined}
        {...(drives ? input.frameHandlers : takes ? { onPointerDown: takeOnPress, onKeyDown: takeOnKey, tabIndex: 0, 'aria-label': `Use ${label}` } : {})}>
        {input.marks.map((mark) => <span key={mark.seq} className={`watched-browser-mark is-${mark.state}`} style={{ left: `${mark.left}%`, top: `${mark.top}%` }} aria-hidden />)}
        {drives && <textarea ref={keys} className="watched-browser-keys" aria-label={`Type into ${label}`} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          {...input.keyHandlers}
          // While the page has the keyboard, the zoom keys are its (this view's zoom), not the app's.
          onFocus={() => pageKeyboard(true)}
          onBlur={() => { pageKeyboard(false); input.keyHandlers.onBlur() }} />}
        {view.open && view.dialog && !(view.dialog.type === 'beforeunload' && view.closePrompt?.reason === 'beforeunload' && view.closePrompt.promptId && view.closePrompt.tabId === view.tabId && view.tabOperations?.includes('close')) && <PageDialog key={`${view.dialog.type}:${view.dialog.message}`} dialog={view.dialog} canAnswer={usable}
          {...(blocked !== undefined ? { hint: blocked } : {})}
          answer={(accept, text) => act({ kind: 'dialog', accept, ...(text !== undefined ? { text } : {}) })} />}
        {drives && !view.dialog && dropdown && view.frame && <PageDropdown picker={dropdown} viewport={view.frame.viewport} frame={frame} label={`${label}: choose an option`}
          choose={(option) => { closeDropdown(true); send({ kind: 'pick', index: option.index, label: option.label }) }} close={() => closeDropdown(true)} />}
        {drives && !view.dialog && view.chooser && <FileRequest chooser={view.chooser}
          {...(remote ? {} : { choose: () => void store().chooseFiles(browserKey, view.chooser!) })} cancel={() => {
            // Cancel answers the picker on screen now: its number goes too, so a picker that replaced it is left open.
            const id = view.chooser?.id
            send({ kind: 'files', ...(id !== undefined ? { chooserId: id } : {}) })
          }} />}
        {!view.open && !view.setup && <div className="watched-browser-closed">{closed(address.trim())}</div>}
      </WatchedBrowserFrame>
    </div>
    <p className={`watched-browser-note${said ? ' is-input' : quiet && !error && !problem ? ' is-quiet' : ''}`} role="status" title={noteTitle || undefined}>
      <span>{noteText}</span>
      {said?.retry && <button type="button" className="watched-browser-retry" onClick={() => store().retry(browserKey)}>Retry</button>}
      {otherAsks > 0 && <span className="watched-browser-asks" title={`${otherAsks} more ${otherAsks === 1 ? 'ask' : 'asks'} on other pages`}>+{otherAsks}</span>}
    </p>
    {menuAt && <BrowserMenu at={menuAt} anchor={menuButton} onClose={closeMenu}>
      {menuAt !== 'bar' && <>
        <button type="button" role="menuitem" disabled={!drives} onClick={() => { closeMenu(true); send({ kind: 'copy', cut: true }) }}><span>Cut</span><kbd>{shortcut('X')}</kbd></button>
        <button type="button" role="menuitem" disabled={!drives} onClick={() => { closeMenu(true); send({ kind: 'copy' }) }}><span>Copy</span><kbd>{shortcut('C')}</kbd></button>
        <button type="button" role="menuitem" disabled={!drives} onClick={() => { closeMenu(true); void paste() }}><span>Paste</span><kbd>{shortcut('V')}</kbd></button>
        <button type="button" role="menuitem" disabled={!drives} onClick={() => { closeMenu(true); selectAll() }}><span>Select all</span><kbd>{shortcut('A')}</kbd></button>
        <div className="browser-menu-separator" />
      </>}
      <div className="browser-menu-zoom" role="group" aria-label="Zoom">
        <span>Zoom</span>
        <button type="button" aria-label="Zoom out" title="Zoom out" disabled={!canOut} onClick={() => changeZoom('out')}><Minus size={14} aria-hidden="true" /></button>
        <button type="button" className="watched-browser-zoom-value" aria-label="Reset zoom" title="Reset zoom" onClick={() => changeZoom('reset')}>{Math.round(zoom * 100)}%</button>
        <button type="button" aria-label="Zoom in" title="Zoom in" disabled={!canIn} onClick={() => changeZoom('in')}><Plus size={14} aria-hidden="true" /></button>
      </div>
    </BrowserMenu>}
  </aside>
}
