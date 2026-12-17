import { useEffect, useRef, type RefObject } from 'react'
import { create } from 'zustand'
import {
  WATCHED_BROWSER_HOLD_BEAT_MS,
  WATCHED_BROWSER_IDLE_GIVE_BACK_MS,
  WATCHED_BROWSER_RENEW_MS,
  type WatchedBrowserAck,
  type WatchedBrowserFrame,
  type WatchedBrowserHold,
  type WatchedBrowserInput,
  type WatchedBrowserPageSize,
  type WatchedBrowserSent,
  type WatchedBrowserUpdate,
  type WatchedBrowserView
} from '../../shared/browser/watched'
import { errorText } from '../services/personalBotsClient'
import { browserProblemForPerson, type BrowserProblem } from '../../shared/browser/navigation'
import { BrowserInputChannel, viewerPlatform, type ChannelHealth } from './browserInputChannel'

/**
 * A browser without a window as this window shows it: a bot's own browser (its reply's live preview
 * and the split view) or a thread agent's (its Browser panel). One store per kind; each browser in it
 * is named by its key (a bot's id, a thread's id).
 *
 * - **State** (open, who holds it) is read now and then while its surface is open (`useBrowserState`).
 * - **Pictures are watched only while seen**: a surface says what it needs (`useWatch`) while it is on
 *   screen and the window is visible; the store then watches the browser once (the widest and fastest
 *   of what is seen) and the service pushes pictures as the page paints. Nothing seen, no watch: the
 *   service captures nothing.
 * - **The view tells the truth**: a stream is live while its watch holds; when it stops or fails, the
 *   picture stays and the view says how long it has not updated, and it recovers by itself.
 * - A service that predates watching (a bot's, only) is asked for a picture every `WATCHED_BROWSER_FRAME_MS`
 *   instead, only while seen. A service without the methods shows none.
 * - **Take over is this window's hold**: the window is one view, with an id kept across its reloads, so a
 *   window that reloads picks its hold up again. While it holds the browser it says so every 5 seconds
 *   (whatever is on screen); every input goes on the hold's numbered channel (`BrowserInputChannel`) and
 *   is answered. Whether input arrives is known per browser (`inputHealth`), and a refusal is said once
 *   (`inputNote`).
 * - **Using the page takes it**: the person's use of the page takes the hold (`WatchedBrowserPane`), and it goes back by
 *   itself `WATCHED_BROWSER_IDLE_GIVE_BACK_MS` after their last input (a press, a key, a wheel turn, text, a tab they open,
 *   show or close), and at once
 *   on their clear signals: they send a message to the browser's user (`answered`), close its view (`closePane`), or the
 *   view leaves the screen for longer than a moment (`viewShown`); and on the take-over toggle's hand back. A browser open
 *   in a real window, or taken while the agent asked for the person, goes back only on those signals (the person answers).
 * - **The take-over toggle keeps it**: a hold taken with it (`takeOver` with `keep`) is `kept`: no idle time runs out
 *   on it, and it goes back only on those clear signals.
 */

/** How often a service that cannot push pictures is asked for one while the browser is seen. */
export const WATCHED_BROWSER_FRAME_MS = 40
/** How often a browser's state is read while its surface is open. */
const STATE_POLL_MS = 3000
/** A watch that could not be renewed is tried again after this long (doubling, up to the renewal period). */
const RETRY_MS = 2000
/** How long a watch outlives the last view that showed it (one moving on the page keeps it). */
export const STOP_GRACE_MS = 1000
/** A renewal not answered within this long counts as the stream stopping (a service that hangs). */
const RENEW_ANSWER_MS = 5000
/**
 * How long a held browser may be off screen (its view unmounted: another bot or thread shown, its panel collapsed)
 * before it goes back: a view that moves on the page (full screen and back) keeps it.
 */
export const UNSEEN_GIVE_BACK_MS = 1000

/** Whether pictures can arrive: live, or not updating since a time (ms since the epoch). */
export type WatchedBrowserStream = { live: true } | { live: false; since: number }

/**
 * What a surface needs while it is seen: its picture's width in pixels and pictures a second, and, for
 * a large view, the page's size (its own: the page is laid out at it while the view is seen).
 */
export interface WatchedBrowserNeed { width: number; fps: number; page?: WatchedBrowserPageSize }

/** The page's file request as a view answers it: this computer's own dialog, by the app. */
export type ChooseFiles = (request: { key: string; viewId: string; holdId: string; multiple: boolean; site?: string; chooserId?: number }) => Promise<{ token?: string; count?: number; cancelled?: true; refused?: string }>

export interface WatchedBrowserState<V extends WatchedBrowserView> {
  views: Record<string, V>
  /** Per browser being watched (or polled): whether pictures can arrive now. */
  streams: Record<string, WatchedBrowserStream>
  /** The browser open in its larger view (a bot's split view, a thread's view in its Browser panel). */
  pane: string | null
  /** Set when the service has none of these methods (an older one): nothing polls or shows. */
  unavailable: boolean
  /** Set when the service cannot push pictures (no `watch`): they are asked for each time. */
  polling: boolean
  busy: boolean
  error: string | null
  /** The error's details (Chromium's code for a page that failed), for its tooltip. */
  errorDetail: string | null
  /**
   * This window's hold of each browser: its id, and the computer the browser runs on. `kept`: taken with the take-over
   * toggle, it stays until the person hands it back (no idle time runs out).
   */
  holds: Record<string, { id: string; computer: string; kept?: true }>
  /** Whether this window's input reaches each browser (absent: nothing waits for an answer). */
  inputHealth: Record<string, ChannelHealth>
  /** The last refusal of this window's input, per browser, said once ("Page changed · click again"); `detail` for its tooltip. */
  inputNote: Record<string, { text: string; at: number; detail?: string }>
  load(key: string, frame: boolean): Promise<void>
  openPane(key: string): void
  /** Closes the larger view; a browser this window holds goes back with it (`key`: the view's own, else the one open). */
  closePane(key?: string): void
  /**
   * Take over (`force`: from another window that holds it; `keep`: with the take-over toggle, so the hold is `kept`), and
   * give back (the toggle's hand back, and every clear signal).
   */
  takeOver(key: string, force?: boolean, keep?: boolean): Promise<void>
  giveBack(key: string): Promise<void>
  /**
   * The person sent the browser's user a message (an answer to its ask, or more work): a browser this window holds
   * goes back to it first, quietly. Nothing waits for it.
   */
  answered(key: string): void
  /**
   * A view of the browser that the person can use is on screen, until the call it returns. When the last one goes and
   * none comes back within `UNSEEN_GIVE_BACK_MS`, a browser this window holds goes back.
   */
  viewShown(key: string): () => void
  /** The person's input, made on picture `picture`, on this window's hold; settles with the service's answer. */
  send(key: string, input: WatchedBrowserInput, picture?: number): { seq: number; done: Promise<WatchedBrowserAck> }
  /** Sends what has no answer yet again. */
  retry(key: string): void
  /** Opens a closed browser for the person, under their control (a bot's only). */
  open(key: string, url?: string): Promise<void>
  /**
   * The person's tabs (a bot's only): show one, open a new one of theirs (this window's hold), or close one (the last
   * closes the browser). Resolves once the service answered; a refusal is the store's error.
   */
  tab(key: string, request: { op: 'show' | 'close'; tabId: string } | { op: 'new'; url?: string } | { op: 'close'; tabId: string; answer: { promptId: string; leave: boolean } }): Promise<void>
  /** Whether this browser's service lets the person Resume its user's ask (`methods.resume`). */
  resumable: boolean
  /**
   * The person lets the browser's user go on from its ask on the page this window holds (`ask`): pending input reaches
   * the page first, the service answers that ask alone, then this window gives back that same hold so its user works.
   * Nothing else (`giveBack`, going idle, a message, hiding a view) ever answers an ask. Once at a time, never retried.
   */
  resume(key: string): Promise<void>
  /**
   * The person closes the browser (a thread's only): this window's hold and larger view go with it, and its agent opens
   * a new one when it next needs a browser. Resolves once the service answered; a refusal is the store's error.
   */
  close(key: string): Promise<void>
  /**
   * The page asks for files: this computer's own file dialog (opened by the app, not the page) picks
   * them, and the page gets only those, by a one-time token; the paths never pass through here.
   */
  chooseFiles(key: string, chooser: { multiple: boolean; site?: string; id?: number }): Promise<void>
}

/** One call to the service: method and params as the store names them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WatchedBrowserCall = (method: string, params: Record<string, unknown>) => Promise<any>
export type WatchedBrowserFrames<E> = (listener: (event: E) => void) => () => void

export interface WatchedBrowserStoreConfig<E extends WatchedBrowserUpdate> {
  /** What names one browser in each call: `{ botId }`, `{ threadId }`. */
  owner(key: string): Record<string, string>
  /** The browser a pushed update is of. */
  keyOf(event: E): string | undefined
  methods: {
    get: string
    watch: string
    unwatch: string
    hold: string
    send: string
    /** A service's own Open (the person opens a closed browser): a bot's only. */
    open?: string
    /** The person's tab operations (show, new, close): a bot's, and a thread's whose host offers them (`tabOperations`). */
    tab?: string
    /** The person's Resume of its user's ask on the page this window holds. */
    resume?: string
    /** The person's Close of the whole browser (every session its agents opened): a thread's only. */
    close?: string
    /** What a service that predates holds takes instead (`control`, `input`): a bot's only. */
    legacy?: { control: string; input: string }
  }
  /** Where pushed pictures come from in the app. */
  frames: WatchedBrowserFrames<E>
  /** This computer's own file dialog, through the app. */
  chooseFiles(): ChooseFiles | undefined
}

/** The service (or this app's bridge) does not know the method. */
const missingMethod = (cause: unknown) => /method not allowed|not allowlisted|unknown method|domain method is unavailable/i.test(errorText(cause))
  || ['platform_method_not_allowed', 'method_not_available', 'unknown_method'].includes(String((cause as { code?: unknown } | null)?.code ?? ''))

/** An older service refuses a page size (it lays every page out at one size). */
const refusesPage = (cause: unknown) => /unexpected field: page/i.test(errorText(cause))

/** An older service refuses a view's id (it predates holds). */
/** Why a browser on another computer stopped picturing for this window (`RemoteBotViews`): a hold there is gone. */
const REMOTE_STALLS: ReadonlySet<string> = new Set(['forbidden', 'stream_unknown', 'offline'])
/**
 * A renewal's refusal that says the hold is gone: it ended (`hold_ended`, or a conflict for that reason), or the
 * browser's computer no longer lets this one in, no longer has the bot, or is offline (it ends a hold it loses).
 */
const holdGone = (cause: unknown): boolean => {
  const code = String((cause as { code?: unknown } | null)?.code ?? '')
  const reason = (cause as { details?: { reason?: unknown } } | null)?.details?.reason
  return code === 'hold_ended' || (code === 'conflict' && reason === 'hold_ended') || ['forbidden', 'computer_forbidden', 'stream_unknown', 'computer_offline'].includes(code) || /don't hold this browser/i.test(errorText(cause))
}
const refusesViewId = (cause: unknown) => String((cause as { code?: unknown } | null)?.code ?? '') === 'unknown_field' || /unexpected field: viewId/i.test(errorText(cause))

const samePage = (a: WatchedBrowserPageSize | undefined, b: WatchedBrowserPageSize | undefined) =>
  a === b || Boolean(a && b && a.width === b.width && a.height === b.height && a.scale === b.scale)

/** What a pushed update says of one page (of the tab it is about), not of the whole browser. */
const PAGE_FIELDS = ['dialog', 'chooser', 'cursor', 'focus', 'loading', 'problem', 'behind', 'tab', 'asks', 'ask'] as const
/** What a view keeps of the shown tab's page: it goes when another tab is shown. */
const PAGE_STATE = ['dialog', 'chooser', 'cursor', 'focus', 'loading', 'problem', 'behind', 'asks', 'ask'] as const

/**
 * Whether `incoming` lists tabs older than `current`'s: both numbered (`tabRevision`, the host browser pilot's) and the
 * incoming number lower. A list without a number (any other browser) is never judged by it.
 */
function olderTabs(current: Pick<WatchedBrowserView, 'tabRevision'>, incoming: Pick<WatchedBrowserView, 'tabs' | 'tabRevision'>): boolean {
  return incoming.tabs !== undefined && incoming.tabRevision !== undefined && current.tabRevision !== undefined && incoming.tabRevision < current.tabRevision
}

/** Older daemons leave the key out. Keep the address and tab known when the picture arrived. */
export function watchedPageKey(view: Pick<WatchedBrowserView, 'tab' | 'tabId'>): string {
  return view.tab?.pageKey ?? JSON.stringify([view.tabId, view.tab?.url])
}

/** The same picture (whenever it was read). */
const samePicture = (a: WatchedBrowserFrame, b: WatchedBrowserFrame) =>
  a.data === b.data && a.width === b.width && a.height === b.height && a.viewport.width === b.viewport.width && a.viewport.height === b.viewport.height

/**
 * Two views alike in every field but `skip`. A field kept as it was (an update copies the view, so what it did not say
 * is the same object) costs nothing; only a field given again is compared by its content.
 */
function sameFields(a: WatchedBrowserView, b: WatchedBrowserView, skip: ReadonlySet<string>): boolean {
  if (a === b) return true
  const x = a as unknown as Record<string, unknown>
  const y = b as unknown as Record<string, unknown>
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (skip.has(key) || x[key] === y[key]) continue
    if (typeof x[key] !== 'object' || x[key] === null || typeof y[key] !== 'object' || y[key] === null) return false
    if (JSON.stringify(x[key]) !== JSON.stringify(y[key])) return false
  }
  return true
}
const PICTURE = new Set(['frame'])
const PICTURE_AND_CURSOR = new Set(['frame', 'cursor'])

/** Two views that show the same: the same picture object, and the rest alike. */
const sameView = (a: WatchedBrowserView, b: WatchedBrowserView) => a.frame === b.frame && sameFields(a, b, PICTURE)

/** Two views alike but for their picture and the agent cursor, which change at the pictures' pace. */
const sameBesidesPicture = (a: WatchedBrowserView, b: WatchedBrowserView) => sameFields(a, b, PICTURE_AND_CURSOR)

let windowViewId: string | undefined

/** This window's id as a view of browsers without a window, kept across its reloads: a hold it took is picked up again. */
export function viewId(): string {
  if (windowViewId) return windowViewId
  const key = 'mousse.botBrowser.viewId'
  try {
    const kept = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null
    if (kept && /^[A-Za-z0-9_-]{8,64}$/.test(kept)) return (windowViewId = kept)
  } catch {
    // No storage (a test, a locked-down page): a fresh id for this page.
  }
  windowViewId = `v${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`
  try {
    sessionStorage.setItem(key, windowViewId)
  } catch {
    // Kept for this page only.
  }
  return windowViewId
}

/** Input that shows the person is using the page: a press, a key, a wheel turn, text (not a hover, nor letting go). */
function activeInput(input: WatchedBrowserInput): boolean {
  if (input.kind === 'pointer') return input.type === 'down'
  if (input.kind === 'keys') return input.type === 'down'
  return input.kind !== 'release'
}

/** Inputs whose refusal is worth a line (a hover's is not). */
function worthSaying(input: WatchedBrowserInput): boolean {
  if (input.kind === 'pointer') return input.type === 'down'
  if (input.kind === 'keys') return input.type === 'down'
  return input.kind !== 'compose' && input.kind !== 'release'
}

/**
 * Refusals the view says in a line, once. Not a gap (it goes again by itself) and not one held back
 * while the page does not answer (the view already says "Not reaching …").
 */
function sayRefusal(ack: WatchedBrowserAck): boolean {
  return Boolean(ack.reason) && ack.status !== 'applied' && ack.reason !== 'gap' && ack.reason !== 'busy' && ack.reason !== 'skipped'
}

/** The person's clipboard gets what they copied from the page; nothing else ever writes it. */
async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    area.remove()
  }
}

/** Whether the window is shown (not minimised or hidden). */
function windowShown(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

/** A hold a service that predates holds gave this window (`control`): its inputs go one at a time, unnumbered. */
const LEGACY_HOLD = 'legacy'

interface Watch {
  watchId: string
  width: number
  fps: number
  page?: WatchedBrowserPageSize
  renew?: ReturnType<typeof setTimeout>
  retryMs: number
  /** A service that cannot push: pictures are asked for each time instead. */
  poll?: ReturnType<typeof setTimeout>
  /** Nothing is seen any more: the watch ends unless something is seen again first. */
  stopping?: ReturnType<typeof setTimeout>
  stopped: boolean
}

export function createWatchedBrowserStore<V extends WatchedBrowserView, E extends WatchedBrowserUpdate & { watchId: string }>(config: WatchedBrowserStoreConfig<E>) {
  let transport: WatchedBrowserCall | null = null
  let frameSource: WatchedBrowserFrames<E> | null = null
  /** Whether the service predates holds and views: set when it says so (a bot's only). */
  let legacyService = false
  /** Whether the service lays every page out at one size (it refused a view's size). */
  let fixedPage = false
  const channels = new Map<string, BrowserInputChannel>()
  const beats = new Map<string, { timer: ReturnType<typeof setInterval>; stop(): void }>()
  const needs = new Map<string, Map<number, WatchedBrowserNeed>>()
  let nextNeed = 1
  const watches = new Map<string, Watch>()
  let unsubscribeFrames: (() => void) | null = null
  /** When pictures were last known to flow, per browser. */
  const lastGood = new Map<string, number>()
  /** Holds this window gave back: an answer read before it did (a watch, a poll) never picks one up again. */
  const givenBack = new Set<string>()
  /** How many views the person can use are on screen, per browser, and the give-back armed when the last one went. */
  const shown = new Map<string, number>()
  const unseen = new Map<string, ReturnType<typeof setTimeout>>()
  /** Per browser this window holds, the give-back armed by the person's last input. */
  const idle = new Map<string, ReturnType<typeof setTimeout>>()
  /** Browsers whose idle time does not run now: the person is choosing files in this computer's dialog. */
  const idlePaused = new Set<string>()
  /**
   * Per browser, a count that rises whenever what this window may do there changes under a call on its way: the tab
   * operations offered changed, pictures stalled or came back, or a hold ended. An answer read before it rose is old.
   */
  const generations = new Map<string, number>()
  const generation = (key: string) => generations.get(key) ?? 0
  const bump = (key: string) => generations.set(key, generation(key) + 1)
  /** Per browser, the tab operation on its way (its number): the person's input waits it out, refused, never sent to the wrong tab. */
  const switching = new Map<string, number>()
  let nextSwitch = 1
  /**
   * Reads (`load`, a watch's renewal) are numbered as they are sent; per browser, the number of the newest state taken: a
   * read sent before it (an older read, a tab operation's answer, a stall) is not taken, nor its stream flag or error.
   */
  let clock = 0
  const decided = new Map<string, number>()
  const fresh = (key: string, stamp: number) => stamp > (decided.get(key) ?? 0)
  /** The same for whether pictures arrive: a stall, or a read that said, newer than this one wins. */
  const streamDecided = new Map<string, number>()
  const streamFresh = (key: string, stamp: number) => {
    if (stamp <= (streamDecided.get(key) ?? 0)) return false
    streamDecided.set(key, stamp)
    return true
  }
  /** Browsers with a Resume on its way from this window. */
  const resuming = new Set<string>()
  /** Per browser, the last tab operation started: an older one's answer never asks for a read over a newer one's. */
  const latestTurn = new Map<string, number>()
  /**
   * A host that offers tab operations, per browser: the tab the person last chose (Show, New) until the host's stream
   * names it or pictures it, while what the stream says of other tabs is older than the choice and not used; the page key
   * each open tab was last pictured with, to tell which tab a picture without a tab id is of; and the tab the kept
   * picture is of. All bounded by the open tabs, and forgotten when the connection is lost.
   */
  const chosen = new Map<string, { tabId: string; leftKey?: string }>()
  const tabPages = new Map<string, Map<string, string>>()
  const pictured = new Map<string, string>()
  /** Per browser, the tab the ordered stream last named (`tabId`): an event that names none is about it. */
  const streamTab = new Map<string, string>()
  /** Per browser, when the ordered stream last said something of its page (numbered as reads are). */
  const pageAt = new Map<string, number>()
  /** The tab operation the store's `busy` waits for now, and its browser: only that one's end (or loss) clears it. */
  let busyFor: { key: string; turn: number } | undefined

  const call: WatchedBrowserCall = (method, params) => (transport ?? ((m, p) => window.mousse.platformRequest.request(m as never, p)))(method, params)
  const subscribeFrames: WatchedBrowserFrames<E> = (listener) => (frameSource ?? config.frames)(listener)
  const params = (key: string, extra: Record<string, unknown> = {}) => ({ ...config.owner(key), ...extra })

  const useStore = create<WatchedBrowserState<V>>((set, get) => {
    /** A browser this window holds goes back on one of the person's signals. */
    const handBack = async (key: string) => {
      const hold = get().holds[key]
      if (!hold) return
      await get().giveBack(key)
    }
    const act = async (key: string, run: () => Promise<{ browser: V; hold?: WatchedBrowserHold }>) => {
      set({ busy: true, error: null, errorDetail: null })
      try {
        const answer = await run()
        if (answer.hold) adoptHold(key, answer.hold)
        put(key, answer.browser)
        set({ busy: false })
      } catch (cause) {
        // A page that failed says so in the person's words; Chromium's own code goes in the tooltip.
        const problem = (cause as { details?: { problem?: BrowserProblem } } | null)?.details?.problem
        if (problem) {
          const said = browserProblemForPerson(problem)
          set({ busy: false, error: said.line, errorDetail: said.detail })
        } else set({ busy: false, error: errorText(cause), errorDetail: null })
      }
    }
    return {
      views: {},
      streams: {},
      pane: null,
      unavailable: false,
      polling: false,
      busy: false,
      error: null,
      errorDetail: null,
      holds: {},
      resumable: Boolean(config.methods.resume),
      inputHealth: {},
      inputNote: {},
      async load(key, frame) {
        if (get().unavailable) return
        const read = () => call(config.methods.get, params(key, { ...(frame ? { frame: true } : {}), ...(legacyService ? {} : { viewId: viewId() }) }))
        const at = generation(key)
        const stamp = ++clock
        try {
          const answer = (await read().catch((cause: unknown) => {
            // An older service knows no views: asked again without.
            if (legacyService || !config.methods.legacy || !refusesViewId(cause)) throw cause
            legacyService = true
            return read()
          })).browser
          // An answer read before what this window may do there changed says nothing now; the next read does.
          // A read sent before a newer state was taken here says nothing now either (nor whether pictures arrive).
          const taken = generation(key) === at && put(key, answer, stamp)
          if (frame && taken && streamFresh(key, stamp)) setStream(key, { live: true })
        } catch (cause) {
          if (missingMethod(cause)) set({ unavailable: true })
          else if ((frame || watches.has(key)) && streamFresh(key, stamp)) setStream(key, { live: false, since: lastGood.get(key) ?? Date.now() })
        }
      },
      openPane: (key) => set({ pane: key, error: null, errorDetail: null }),
      closePane: (key) => {
        const closing = key ?? get().pane
        set({ pane: null, error: null, errorDetail: null })
        if (closing) void handBack(closing)
      },
      takeOver: (key, force, keep) => act(key, async () => {
        const legacy = config.methods.legacy
        if (!legacyService) {
          try {
            return await call(config.methods.hold, params(key, { viewId: viewId(), request: { op: 'take', ...(force ? { force: true } : {}), platform: viewerPlatform() } }))
          } catch (cause) {
            if (!legacy || !missingMethod(cause)) throw cause
            legacyService = true
          }
        }
        // An older service: its own Take over, with this window's input sent one at a time.
        const answer = await call(legacy!.control, params(key, { control: 'owner' }))
        adoptHold(key, { id: LEGACY_HOLD, lastSeq: 0, computer: 'this computer' })
        return answer
      }).then(() => { if (keep) keepHold(key) }),
      giveBack: (key) => act(key, async () => {
        const hold = get().holds[key]
        // What the person did before Give back reaches the page first.
        await channels.get(key)?.drain(1_500)
        if (hold && hold.id !== LEGACY_HOLD) givenBack.add(hold.id)
        dropHold(key)
        const legacy = config.methods.legacy
        if (legacy && (!hold || hold.id === LEGACY_HOLD)) return call(legacy.control, params(key, { control: 'bot' }))
        if (!hold) return { browser: get().views[key]! }
        return call(config.methods.hold, params(key, { viewId: viewId(), request: { op: 'release', holdId: hold.id } }))
      }),
      send(key, input, picture) {
        const channel = channels.get(key)
        if (!channel) return { seq: 0, done: Promise.resolve({ seq: 0, status: 'refused', reason: 'not-held', text: 'You don\'t hold the browser now' } satisfies WatchedBrowserAck) }
        // A tab is being shown, opened or closed: input made now was made on the tab being left, and never reaches the next.
        if (switching.has(key)) return { seq: 0, done: Promise.resolve({ seq: 0, status: 'refused', reason: 'page-changed', text: 'Switching tabs · try again' } satisfies WatchedBrowserAck) }
        if (activeInput(input)) armIdle(key)
        return channel.push(input, picture)
      },
      retry: (key) => channels.get(key)?.retry(),
      answered: (key) => { void handBack(key) },
      viewShown(key) {
        shown.set(key, (shown.get(key) ?? 0) + 1)
        const armed = unseen.get(key)
        if (armed) clearTimeout(armed)
        unseen.delete(key)
        let gone = false
        return () => {
          if (gone) return
          gone = true
          const left = (shown.get(key) ?? 1) - 1
          if (left > 0) {
            shown.set(key, left)
            return
          }
          shown.delete(key)
          // Armed whether or not it is held yet: a Take over still on its way when the view went is caught too.
          unseen.set(key, setTimeout(() => {
            unseen.delete(key)
            if (!shown.has(key)) void handBack(key)
          }, UNSEEN_GIVE_BACK_MS))
        }
      },
      open: (key, url) => act(key, () => {
        if (!config.methods.open) throw new Error('This browser opens when its agent uses it.')
        return call(config.methods.open, params(key, { ...(url ? { url } : {}), ...(legacyService ? {} : { viewId: viewId(), platform: viewerPlatform() }) }))
      }),
      tab: async (key, request) => {
        if (!config.methods.tab || legacyService) {
          set({ error: 'Update Mousse where this browser runs to use its tabs.', errorDetail: null })
          return
        }
        const turn = nextSwitch++
        switching.set(key, turn)
        latestTurn.set(key, turn)
        busyFor = { key, turn }
        set({ busy: true, error: null, errorDetail: null })
        const mine = () => busyFor?.key === key && busyFor.turn === turn
        try {
          // What the person did on the tab they leave reaches it first; what they do from now waits for the answer.
          const at = generation(key)
          await channels.get(key)?.drain(1_500)
          // Still the same connection and rights, still this operation, still offered: else it is not sent at all.
          const offeredNow = useStore.getState().views[key]?.tabOperations
          if (generation(key) !== at || switching.get(key) !== turn || (offeredNow !== undefined && !offeredNow.includes(request.op))) {
            if (mine()) set({ busy: false, error: 'The browser changed before that went. Try again.', errorDetail: null })
            return
          }
          const sentAt = ++clock
          const answer = await call(config.methods.tab, params(key, { viewId: viewId(), request: request.op === 'new' ? { ...request, platform: viewerPlatform() } : request })) as { browser: V; hold?: WatchedBrowserHold }
          const offered = useStore.getState().views[key]?.tabOperations
          // An answer to a call made before this window's rights or connection changed, or overtaken by a later
          // operation, is not used: a hold it brings is given back once (unless it is the one this window holds now).
          if (generation(key) !== at || switching.get(key) !== turn || (offered !== undefined && !offered.includes(request.op))) {
            if (answer.hold && answer.hold.id !== useStore.getState().holds[key]?.id && !givenBack.has(answer.hold.id)) {
              givenBack.add(answer.hold.id)
              void call(config.methods.hold, params(key, { viewId: viewId(), request: { op: 'release', holdId: answer.hold.id } })).catch(() => undefined)
            }
            // What the browser is now is read again (the answer may say it closed), unless a later operation is on its
            // way: its own answer says that.
            if (latestTurn.get(key) === turn) void get().load(key, false)
          } else {
            if (answer.hold) adoptHold(key, answer.hold)
            // The tab the person chose: what the stream says of another tab before it names this one is older.
            const target = request.op === 'show' ? request.tabId : request.op === 'new' ? answer.browser.tabId : undefined
            const leftKey = useStore.getState().views[key]?.frame?.pageKey
            // Unless the ordered stream already reached that tab since the call went: what it says next is that tab's.
            const reached = streamTab.get(key) === target && (pageAt.get(key) ?? 0) > sentAt
            if (target && answer.browser.tabOperations !== undefined) {
              if (reached) chosen.delete(key)
              else chosen.set(key, { tabId: target, ...(leftKey ? { leftKey } : {}) })
            }
            put(key, answer.browser, undefined, sentAt)
            // Opening, showing or closing a tab is using the browser: while it is theirs, it goes back that long from now.
            if (get().holds[key]) armIdle(key)
          }
          if (mine()) set({ busy: false })
        } catch (cause) {
          // An older operation's failure says nothing about the one waited for now.
          if (mine()) set({ busy: false, error: errorText(cause), errorDetail: null })
        } finally {
          if (mine()) busyFor = undefined
          // A later operation's wait is its own: an earlier answer never ends it.
          if (switching.get(key) === turn) switching.delete(key)
          if (latestTurn.get(key) === turn) latestTurn.delete(key)
        }
      },
      resume: async (key) => {
        const method = config.methods.resume
        const start = get()
        const view = start.views[key]
        const hold = start.holds[key]
        // Only this window's hold of the shown page, with that page's own ask; one Resume at a time.
        if (!method || legacyService || resuming.has(key) || !view?.ask || !hold || hold.id === LEGACY_HOLD || view.holder !== 'this-view' || view.ask.tabId !== view.tabId) return
        const { requestId } = view.ask
        const tabId = view.tabId
        const holdId = hold.id
        const still = () => {
          const now = get()
          return now.holds[key]?.id === holdId && now.views[key]?.tabId === tabId
        }
        resuming.add(key)
        set({ busy: true, error: null, errorDetail: null })
        try {
          // What the person did on the page reaches it before the agent goes on.
          await channels.get(key)?.drain(1_500)
          if (!still() || get().views[key]?.ask?.requestId !== requestId) {
            set({ busy: false })
            return
          }
          const answer = await call(method, params(key, { viewId: viewId(), holdId, requestId })) as { browser: V }
          if (!still()) {
            // The hold or the page changed while it went (a new tab, a take elsewhere): the browser is read again, and the
            // hold this window has now stays.
            set({ busy: false })
            void get().load(key, false)
            return
          }
          put(key, answer.browser)
          // The ask is answered, the hold kept: this window gives back that same hold, so its user works now.
          givenBack.add(holdId)
          dropHold(key)
          set({ busy: false })
          await call(config.methods.hold, params(key, { viewId: viewId(), request: { op: 'release', holdId } })).then((released: { browser: V }) => { if (released?.browser) put(key, released.browser) }).catch(() => undefined)
        } catch (cause) {
          // Refused (the ask or the hold went, or this computer may not), or the answer was lost: nothing is sent again,
          // and the browser is read as it is.
          set({ busy: false, error: errorText(cause), errorDetail: null })
          void get().load(key, false)
        } finally {
          resuming.delete(key)
        }
      },
      close: (key) => act(key, async () => {
        if (!config.methods.close) throw new Error('This browser closes from where it runs.')
        if (get().pane === key) set({ pane: null })
        dropHold(key)
        return await call(config.methods.close, params(key)) as { browser: V }
      }),
      chooseFiles: (key, chooser) => pausingIdle(key, async () => {
        const hold = get().holds[key]
        const choose = config.chooseFiles()
        if (!hold || hold.id === LEGACY_HOLD || !choose) return
        try {
          // The picker as shown now, taken before the dialog opens: the files go to it alone.
          const answer = await choose({ key, viewId: viewId(), holdId: hold.id, multiple: chooser.multiple, ...(chooser.site ? { site: chooser.site } : {}), ...(chooser.id !== undefined ? { chooserId: chooser.id } : {}) })
          // Cancelled in the dialog: the card stays, and the page waits.
          if (answer.cancelled) return
          if (answer.refused) {
            setInput(key, { note: answer.refused })
            return
          }
          if (answer.token) get().send(key, { kind: 'files', token: answer.token })
        } catch (cause) {
          setInput(key, { note: errorText(cause) })
        }
      })
    }
  })

  /**
   * While `work` runs (this computer's file dialog), the browser's idle time does not run: the person
   * is busy with it. It starts again from the end.
   */
  async function pausingIdle(key: string, work: () => Promise<void>): Promise<void> {
    idlePaused.add(key)
    const armed = idle.get(key)
    if (armed) clearTimeout(armed)
    idle.delete(key)
    try {
      await work()
    } finally {
      idlePaused.delete(key)
      armIdle(key)
    }
  }

  // -- this window's holds

  function setInput(key: string, patch: { health?: ChannelHealth | null; note?: string | null; detail?: string }): void {
    useStore.setState((state) => {
      const next: Partial<WatchedBrowserState<V>> = {}
      if (patch.health !== undefined) {
        const inputHealth = { ...state.inputHealth }
        if (patch.health && patch.health !== 'ok') inputHealth[key] = patch.health
        else delete inputHealth[key]
        next.inputHealth = inputHealth
      }
      if (patch.note !== undefined) {
        const inputNote = { ...state.inputNote }
        if (patch.note) inputNote[key] = { text: patch.note, at: Date.now(), ...(patch.detail ? { detail: patch.detail } : {}) }
        else delete inputNote[key]
        next.inputNote = inputNote
      }
      return next
    })
  }

  /**
   * The person's last input was now: the browser goes back by itself `WATCHED_BROWSER_IDLE_GIVE_BACK_MS` from now, unless
   * it was taken while the agent asked for them, or with the take-over toggle (`kept`).
   */
  function armIdle(key: string): void {
    const armed = idle.get(key)
    if (armed) clearTimeout(armed)
    idle.delete(key)
    const hold = useStore.getState().holds[key]
    if (!hold || hold.id === LEGACY_HOLD || hold.kept || idlePaused.has(key)) return
    idle.set(key, setTimeout(() => {
      idle.delete(key)
      if (useStore.getState().holds[key]?.id !== hold.id) return
      // The page waits on the person (its dialog, its file request): the time runs again from now.
      const view = useStore.getState().views[key]
      if (view?.dialog || view?.chooser) armIdle(key)
      else useStore.getState().answered(key)
    }, WATCHED_BROWSER_IDLE_GIVE_BACK_MS))
  }

  /** The hold this window has was taken with the take-over toggle: it stays until handed back, with no idle time. */
  function keepHold(key: string): void {
    const hold = useStore.getState().holds[key]
    if (!hold || hold.kept) return
    const armed = idle.get(key)
    if (armed) clearTimeout(armed)
    idle.delete(key)
    useStore.setState((state) => (state.holds[key]?.id === hold.id ? { holds: { ...state.holds, [key]: { ...hold, kept: true } } } : state))
  }

  /** This window holds the browser (taken now, or picked up again after a reload): its channel and heartbeat. */
  function adoptHold(key: string, hold: WatchedBrowserHold): void {
    if (givenBack.has(hold.id)) return
    const known = useStore.getState().holds[key]
    if (known?.id === hold.id && channels.has(key)) return
    // A hold that moves to another of its pages (a tab the person opens or shows) stays kept, if it was.
    const kept = known?.kept === true
    dropHold(key)
    const legacy = hold.id === LEGACY_HOLD
    const channel = new BrowserInputChannel({
      lastSeq: hold.lastSeq,
      send: legacy ? (inputs) => sendOneByOne(key, inputs) : (inputs) => call(config.methods.send, params(key, { viewId: viewId(), holdId: hold.id, inputs })),
      health: (health) => setInput(key, { health }),
      answered: (ack, input) => {
        // Nothing selected copies nothing: the clipboard keeps what it had, as in a browser.
        if (ack.copied && input.kind === 'copy') void writeClipboard(ack.copied)
        // A duplicate of one refused before says why it was.
        if (sayRefusal(ack) && worthSaying(input)) setInput(key, { note: ack.text ?? 'That did not reach the page', ...(ack.detail ? { detail: ack.detail } : {}) })
      }
    })
    channels.set(key, channel)
    useStore.setState((state) => ({ holds: { ...state.holds, [key]: { id: hold.id, computer: hold.computer, ...(kept ? { kept: true as const } : {}) } } }))
    if (legacy) return
    // Taken, or picked up after a reload with nothing done yet: it goes back unless the person uses it.
    armIdle(key)
    // Said every 5 seconds while this window holds it, whatever is on screen: a window that goes away lets it go after 2 minutes.
    let unanswered = false
    const beat = () => {
      void call(config.methods.hold, params(key, { viewId: viewId(), request: { op: 'renew', holdId: hold.id } })).then((answer: { browser: V; hold?: WatchedBrowserHold }) => {
        // The service answers again after it did not: the hold goes on at its last number, and what has no answer goes again.
        if (unanswered && answer.hold) channels.get(key)?.resume(answer.hold.lastSeq)
        unanswered = false
        put(key, answer.browser)
      }, (cause) => {
        if (holdGone(cause)) {
          dropHold(key, 'You don\'t hold the browser now')
          useStore.setState({ error: 'You no longer hold this browser: it went back while this window was away. Use the page to take it again.', errorDetail: null })
        } else unanswered = true
      })
    }
    // A window shown again asks at once: a hold that ended while it was hidden is said now, not at the next beat.
    const shown = () => { if (typeof document === 'undefined' || document.visibilityState === 'visible') beat() }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', shown)
    beats.set(key, { timer: setInterval(beat, WATCHED_BROWSER_HOLD_BEAT_MS), stop: () => { if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', shown) } })
  }

  /** This window no longer holds the browser: what it sent with no answer is refused here. */
  function dropHold(key: string, why?: string): void {
    const armed = idle.get(key)
    if (armed) clearTimeout(armed)
    idle.delete(key)
    const beat = beats.get(key)
    if (beat) {
      clearInterval(beat.timer)
      beat.stop()
    }
    beats.delete(key)
    channels.get(key)?.close(why)
    channels.delete(key)
    setInput(key, { health: null })
    useStore.setState((state) => {
      if (!state.holds[key]) return state
      const holds = { ...state.holds }
      delete holds[key]
      return { holds }
    })
  }

  /** An older service takes one input per call: answered as applied when it went, refused when it did not. */
  async function sendOneByOne(key: string, inputs: WatchedBrowserSent[]): Promise<{ acks: WatchedBrowserAck[]; lastSeq: number }> {
    const acks: WatchedBrowserAck[] = []
    for (const sent of inputs) {
      // An older service counts nothing: a skip is answered here.
      if ('skip' in sent) {
        acks.push({ seq: sent.seq, status: 'refused', reason: 'skipped' })
        continue
      }
      try {
        put(key, (await call(config.methods.legacy!.input, params(key, { input: sent.input }))).browser)
        acks.push({ seq: sent.seq, status: 'applied' })
      } catch (cause) {
        acks.push({ seq: sent.seq, status: 'refused', reason: 'failed', text: errorText(cause) })
      }
    }
    return { acks, lastSeq: inputs.at(-1)?.seq ?? 0 }
  }

  /** Puts a view read from the service: a view without a picture keeps the last one, and nothing new re-renders nothing. */
  /** Takes a view the service answered; `stamp`: a read's number, taken only if no newer state was taken since. */
  /**
   * `stamp`: a read's number, taken only if no newer state was taken since. `sentAt`: when the call it answers was sent
   * (a read's own number by default): page news the ordered stream gave since, of the same tab, outlives the answer.
   */
  function put(key: string, view: V, stamp?: number, sentAt: number | undefined = stamp): boolean {
    if (stamp !== undefined) {
      if (!fresh(key, stamp)) return false
      decided.set(key, stamp)
    } else decided.set(key, ++clock)
    // A host that offers tab operations says the browser closed (its last tab): this window holds nothing, and keeps no
    // picture or choice of the pages that closed.
    if (view.tabOperations !== undefined && !view.open) {
      if (useStore.getState().holds[key]) dropHold(key)
      chosen.delete(key)
      tabPages.delete(key)
      pictured.delete(key)
      const { frame: _gone, hold: _held, ...closed } = view
      view = closed as V
      useStore.setState((state) => {
        const previous = state.views[key]
        if (!previous?.frame) return state
        const { frame: _old, ...rest } = previous
        return { views: { ...state.views, [key]: rest as V } }
      })
    }
    // This window holds it (a window that reloaded picks its hold up again, at the service's last number).
    if (view.holder === 'this-view' && view.hold && !legacyService) adoptHold(key, view.hold)
    useStore.setState((state) => {
      const previous = state.views[key]
      const incoming = view.frame
      const old = previous?.frame
      const same = incoming && old && samePicture(incoming, old) && (incoming.pageKey === undefined || incoming.pageKey === old.pageKey)
      const pageKey = watchedPageKey(view)
      const obsolete = incoming?.pageKey !== undefined && incoming.pageKey !== pageKey && old?.pageKey === pageKey
      let frame = same || obsolete || !incoming ? old : { ...incoming, pageKey: incoming.pageKey ?? pageKey }
      // A host that offers tab operations: only a picture of the tab shown now is kept (an answer may bring the last
      // picture of the tab left behind).
      if (view.tabOperations !== undefined) {
        forgetClosed(key, view)
        if (incoming && frame !== old) {
          const of = pictureTab(key, undefined, incoming.pageKey)
          const fits = of !== undefined ? of === view.tabId : fitsChoice(key, view, undefined, incoming.pageKey)
          if (fits) setPictured(key, view.tabId)
          else frame = old
        }
        if (frame && view.tabId && pictured.get(key) !== undefined && pictured.get(key) !== view.tabId) frame = undefined
      } else if (frame !== old) pictured.delete(key)
      // The answer's own picture goes only as decided above.
      const { frame: _given, ...rest } = view
      // The stream already said more of this same tab's page after this call went: the page as it is now (address,
      // picture, dialog, file request...) stays; the rest (tabs, holder, offer) is the answer's.
      const streamNewer = sentAt !== undefined && previous !== undefined && view.tabOperations !== undefined && view.tabId !== undefined
        && previous.tabId === view.tabId && streamTab.get(key) === view.tabId && (pageAt.get(key) ?? 0) > sentAt
      if (streamNewer) {
        frame = old
        for (const field of [...PAGE_STATE, 'tab'] as const) {
          if (previous[field] !== undefined) (rest as Record<string, unknown>)[field] = previous[field]
          else delete (rest as Record<string, unknown>)[field]
        }
      }
      // A list older than the one shown (the pilot numbers its lists, `tabRevision`) never replaces it.
      if (previous && olderTabs(previous, view)) {
        (rest as Record<string, unknown>).tabs = previous.tabs
        ;(rest as Record<string, unknown>).tabRevision = previous.tabRevision
      }
      const next = { ...rest, ...(frame ? { frame } : {}) } as V
      if (previous && sameView(previous, next)) return state
      return { views: { ...state.views, [key]: next } }
    })
    return true
  }

  /** The tab a picture is of: the event's tab id, else the open tab last pictured with its page key. */
  function pictureTab(key: string, tabId: string | undefined, pageKey: string | undefined): string | undefined {
    if (tabId) return tabId
    if (!pageKey) return undefined
    for (const [tab, page] of tabPages.get(key) ?? []) if (page === pageKey) return tab
    return undefined
  }

  /** While the person's choice waits: a picture of no known tab fits it only by the chosen tab's own page key. */
  function fitsChoice(key: string, view: Pick<V, 'tabId' | 'tab'>, tabId: string | undefined, pageKey: string | undefined): boolean {
    const choice = chosen.get(key)
    if (choice === undefined) return true
    const want = choice.tabId
    if (tabId !== undefined) return tabId === want
    if (pageKey === undefined) return false
    const expected = tabPages.get(key)?.get(want) ?? (view.tabId === want ? view.tab?.pageKey : undefined)
    if (expected !== undefined) return pageKey === expected
    // The chosen tab's page key is not known yet: a page key that is not the left picture's, nor another tab's, is its.
    return pageKey !== choice.leftKey && pictureTab(key, undefined, pageKey) === undefined
  }

  /** Forgets what is known of tabs no longer open, and a choice of a tab that closed. */
  function forgetClosed(key: string, view: Pick<V, 'tabs'>): void {
    if (!view.tabs) return
    const open = new Set(view.tabs.map((tab) => tab.id))
    const want = chosen.get(key)?.tabId
    if (want !== undefined && !open.has(want)) chosen.delete(key)
    const pages = tabPages.get(key)
    if (pages) for (const tab of [...pages.keys()]) if (!open.has(tab)) pages.delete(tab)
  }

  function setPictured(key: string, tabId: string | undefined): void {
    if (tabId) pictured.set(key, tabId)
    else pictured.delete(key)
  }

  function learnPage(key: string, tabId: string | undefined, pageKey: string | undefined): void {
    if (!tabId || !pageKey) return
    const pages = tabPages.get(key) ?? new Map<string, string>()
    // One page key names one tab.
    for (const [tab, page] of pages) if (page === pageKey && tab !== tabId) pages.delete(tab)
    pages.set(tabId, pageKey)
    tabPages.set(key, pages)
  }

  function setStream(key: string, stream: WatchedBrowserStream): void {
    if (stream.live) lastGood.set(key, Date.now())
    useStore.setState((state) => {
      const current = state.streams[key]
      if (current && current.live === stream.live && (stream.live || (current as { since: number }).since === stream.since)) return state
      return { streams: { ...state.streams, [key]: stream } }
    })
  }

  // -- what is seen, and the one watch per browser it asks for

  function onFrame(event: E): void {
    const key = config.keyOf(event)
    if (key === undefined) return
    const watch = watches.get(key)
    if (!watch || watch.watchId !== event.watchId) return
    // What this window may do there changed (its tab operations, its connection, its hold): answers on their way are old.
    const before = useStore.getState().views[key]
    // Only a loss counts: Close added to what was offered leaves a New on its way valid; one taken away (even if given
    // back before the answer) does not.
    const lost = Boolean(event.tabOperations && before?.tabOperations?.some((op) => !event.tabOperations!.includes(op)))
    // A host that offers tab operations says its pictures stopped because the browser closed, as it already answered
    // (the last tab's Close): nothing is lost with it, and a New sent since stays valid.
    const closedNotice = Boolean(event.stalled && !REMOTE_STALLS.has(event.stalled) && before?.tabOperations !== undefined && before.open === false)
    const stalled = Boolean(event.stalled && !closedNotice)
    // The stall itself voids every answer on its way across it. Pictures coming back void nothing more: an operation
    // started since went to the browser as it is now, and its answer says so.
    if (lost || stalled || event.holdEnded) bump(key)
    // Lost: a tab operation on its way no longer holds the person's input back (its answer, if any, is not used).
    // The connection went: what was known of its pictures and the person's choice starts again.
    if (stalled) {
      chosen.delete(key)
      tabPages.delete(key)
      streamTab.delete(key)
      pageAt.delete(key)
    }
    // A stall or a lost hold is the newest word on this browser: a read sent before it is not taken after it.
    if (stalled || event.holdEnded) decided.set(key, ++clock)
    if (event.stalled) streamDecided.set(key, ++clock)
    if (stalled || event.holdEnded) {
      switching.delete(key)
      if (busyFor?.key === key) {
        busyFor = undefined
        useStore.setState({ busy: false })
      }
    }
    // A host that offers tab operations: what the stream says of another tab than the person's choice, before it names
    // or pictures that choice, is older than the choice and not used. A picture of another tab than the shown one is not
    // shown.
    const pilot = (event.tabOperations ?? before?.tabOperations) !== undefined
    let framesTab: string | undefined
    // A list older than the one shown (`tabRevision`) is not taken: the newer one already says what is open.
    if (before && event.tabs && olderTabs(before, event)) {
      const { tabs: _older, tabRevision: _revision, ...rest } = event
      event = rest as E
    }
    // The host lists no tab (its last one closed, here or in another view): closed now.
    const closing = Boolean(pilot && before && before.open !== false && event.tabs && event.tabs.length === 0)
    // Closed, and the host lists a page again: another view opened one.
    const reopening = Boolean(pilot && before && before.open === false && event.tabs?.length)
    if (closing) {
      if (useStore.getState().holds[key]) dropHold(key)
      decided.set(key, ++clock)
      chosen.delete(key)
      tabPages.delete(key)
      pictured.delete(key)
    }
    // An agent's ask names its own page: the host tells it for the page it follows now, which can be before the stream
    // names that page. It is never taken for the stream's tab, nor dropped as late news of another tab (only a close).
    const namedAsk = pilot && event.ask ? { ask: event.ask, ...(event.asks !== undefined ? { asks: event.asks } : {}) } : undefined
    if (pilot && before) {
      if (event.tabs) forgetClosed(key, { tabs: event.tabs } as Pick<V, 'tabs'>)
      learnPage(key, event.tabId, event.tab?.pageKey)
      learnPage(key, event.tabId, event.frame?.pageKey)
      // The ordered stream is on the tab it names, whatever the person chose since.
      if (event.tabId !== undefined) streamTab.set(key, event.tabId)
      else learnPage(key, streamTab.get(key), event.tab?.pageKey)
      const want = chosen.get(key)?.tabId
      // Closed (its last tab closed, as the host answered): what the stream still says of its pages is late.
      if (closing || (before.open === false && !reopening) || (want !== undefined && event.tabId !== undefined && event.tabId !== want)) {
        const { frame: _late, tabId: _tabId, ...rest } = event
        for (const field of PAGE_FIELDS) delete rest[field]
        event = rest as E
      } else {
        // The tab this event is about: its own id, else the tab the ordered stream last named (an event without an id is
        // about that tab), else, before the stream named any, the tab its picture's page key was last seen on.
        const onTab = event.tabId ?? streamTab.get(key)
        // What belongs to one page (its dialog, file request, cursor, focus, loading, problem, address) is taken only for
        // the tab shown, or the one the person chose; while the stream has not reached that choice, it is the old tab's.
        const target = want ?? before.tabId
        if (event.tabId === undefined && PAGE_FIELDS.some((field) => event[field] !== undefined) && (want !== undefined ? onTab !== want : onTab !== undefined && onTab !== target)) {
          const rest = { ...event }
          for (const field of PAGE_FIELDS) delete rest[field]
          event = rest
        }
      }
      if (event.frame && before.open !== false && !(want !== undefined && event.tabId !== undefined && event.tabId !== want)) {
        const known = event.tabId ?? streamTab.get(key)
        const of = known ?? pictureTab(key, undefined, event.frame.pageKey)
        const shown = event.tabId ?? before.tabId
        const fits = want !== undefined ? fitsChoice(key, before, of, event.frame.pageKey) : of === undefined || of === shown
        if (!fits) {
          const { frame: _late, ...rest } = event
          event = rest as E
        } else {
          framesTab = of ?? shown
          learnPage(key, framesTab, event.frame.pageKey)
        }
      }
      if (want !== undefined && (event.tabId === want || framesTab === want)) chosen.delete(key)
      if (event.tabId !== undefined || event.frame || PAGE_FIELDS.some((field) => event[field] !== undefined)) pageAt.set(key, ++clock)
      if (namedAsk && !closing && (before.open !== false || reopening)) event = { ...event, ...namedAsk } as E
    }
    useStore.setState((state) => {
      const previous = state.views[key]
      if (!previous) return state
      const viewport = event.viewport ?? previous.frame?.viewport ?? { width: 1280, height: 720 }
      const next: V = { ...previous }
      // Who holds the browser, as the service tells every view at once.
      if (event.control) next.control = event.control
      if (event.holder) next.holder = event.holder
      if (event.holder && event.holder !== 'this-view') delete next.hold
      if (event.dialog === null) delete next.dialog
      else if (event.dialog) next.dialog = event.dialog
      if (event.chooser === null) delete next.chooser
      else if (event.chooser) next.chooser = event.chooser
      if (event.closePrompt === null) delete next.closePrompt
      else if (event.closePrompt) next.closePrompt = event.closePrompt
      // The agents' asks: the list (oldest first; empty: none), the one on the shown page, and its reason.
      if (event.hostAsks) {
        if (event.hostAsks.length) next.hostAsks = event.hostAsks
        else delete next.hostAsks
      }
      if (event.ask === null) delete next.ask
      else if (event.ask) next.ask = event.ask
      if (event.asks === null) delete next.asks
      else if (typeof event.asks === 'string') next.asks = event.asks
      if (event.tab) next.tab = event.tab
      if (event.tabId) next.tabId = event.tabId
      // `[]` too: the view may use no tab operation now.
      if (event.tabOperations) next.tabOperations = event.tabOperations
      if (closing) {
        next.open = false
        for (const field of [...PAGE_STATE, 'tab', 'tabId', 'frame', 'closePrompt', 'hold'] as const) delete next[field as keyof V]
        if (next.holder === 'this-view') next.holder = 'bot'
      }
      if (reopening) next.open = true
      if (pilot) {
        // Another tab shown: what belonged to the last tab's page goes with it, unless this event says it of the new one.
        if (previous.tabId && next.tabId !== previous.tabId)
          for (const field of PAGE_STATE) {
            // An ask already told of the page now shown stays.
            if ((field === 'ask' || field === 'asks') && next.ask?.tabId === next.tabId) continue
            if (event[field] === undefined) delete next[field as keyof V]
          }
        if (!event.frame && next.frame && next.tabId && pictured.get(key) !== undefined && pictured.get(key) !== next.tabId) delete next.frame
        if (event.frame) setPictured(key, framesTab ?? next.tabId)
      }
      if (event.frame) {
        const { sharp: _sharp, ...frame } = event.frame
        const pageKey = watchedPageKey(next)
        // A delayed picture must never displace one we already have for this page.
        if (frame.pageKey === undefined || frame.pageKey === pageKey || previous.frame?.pageKey !== pageKey) {
          next.frame = { ...frame, viewport, pageKey: frame.pageKey ?? pageKey }
        }
      } else if (event.viewport && previous.frame) next.frame = { ...previous.frame, viewport }
      if (event.tabs) next.tabs = event.tabs
      if (event.tabRevision !== undefined) next.tabRevision = event.tabRevision
      if (event.cursor === null) delete next.cursor
      else if (event.cursor) next.cursor = event.cursor
      if (event.behind === true) next.behind = true
      else if (event.behind === false) delete next.behind
      if (event.loading === true) next.loading = true
      else if (event.loading === false) delete next.loading
      if (event.problem === null) delete next.problem
      else if (event.problem) next.problem = event.problem
      return { views: { ...state.views, [key]: next } }
    })
    // Only the service's word, or a new picture, changes whether pictures can arrive.
    if (event.stalled) setStream(key, { live: false, since: lastGood.get(key) ?? Date.now() })
    else if (event.live || event.frame) setStream(key, { live: true })
    // This window's hold ended without its Give back (taken in another window, run out), or another holds it now; or
    // the computer the browser is on stopped picturing it for this one (its access lowered, it went offline): a hold
    // there ends with it.
    const held = useStore.getState().holds[key]
    if (held && held.id !== LEGACY_HOLD && (event.holdEnded || (event.holder && event.holder !== 'this-view') || (event.stalled && REMOTE_STALLS.has(event.stalled)))) {
      dropHold(key, event.holdEnded === 'taken' || event.holder === 'another-view' ? 'Taken over in another window' : 'You don\'t hold the browser now')
    }
  }

  /** What the browser's seen views need together: the widest, the fastest, and the page size of the large view seen last. */
  function merged(key: string): WatchedBrowserNeed | undefined {
    const list = [...(needs.get(key)?.values() ?? [])]
    if (!list.length) return undefined
    const page = [...list].reverse().find((need) => need.page)?.page
    return { width: Math.max(...list.map((need) => need.width)), fps: Math.max(...list.map((need) => need.fps)), ...(page ? { page } : {}) }
  }

  /** Starts, changes or stops the browser's watch to match what is seen now. */
  function syncWatch(key: string): void {
    const need = merged(key)
    const store = useStore.getState()
    let watch = watches.get(key)
    if (store.unavailable) {
      stopWatch(key)
      return
    }
    if (!need) {
      // A moment's grace: a view that moves on the page (unmounted, then mounted again) keeps its watch.
      if (watch && !watch.stopping) watch.stopping = setTimeout(() => { if (!merged(key)) stopWatch(key) }, STOP_GRACE_MS)
      return
    }
    if (watch?.stopping) {
      clearTimeout(watch.stopping)
      watch.stopping = undefined
    }
    if (watch && watch.width === need.width && watch.fps === need.fps && samePage(watch.page, need.page)) return
    if (!watch) {
      watch = { watchId: `w${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`, width: need.width, fps: need.fps, retryMs: RETRY_MS, stopped: false }
      watches.set(key, watch)
      // A new stream: which tab its events are about is learned from it again.
      streamTab.delete(key)
      pageAt.delete(key)
      unsubscribeFrames ??= subscribeFrames(onFrame)
    }
    watch.width = need.width
    watch.fps = need.fps
    if (need.page) watch.page = need.page
    else delete watch.page
    if (store.polling) startPolling(key, watch)
    else void renew(key, watch)
  }

  async function renew(key: string, watch: Watch): Promise<void> {
    if (watch.renew) clearTimeout(watch.renew)
    watch.renew = undefined
    // A service that does not answer (it hangs, rather than fails) is not updating either.
    const unanswered = setTimeout(() => {
      if (!watch.stopped) setStream(key, { live: false, since: lastGood.get(key) ?? Date.now() })
    }, RENEW_ANSWER_MS)
    const stamp = ++clock
    try {
      // A host that offers tab operations (`tabOperations`) keeps each page at its own size: watching never lays it out
      // again at this view's.
      // Before this window has read the host at all, it does not know yet: the first watch is passive too, and a host that
      // turns out to offer none gets the size at once (below).
      const before = useStore.getState().views[key]
      const passive = !before || before.tabOperations !== undefined
      const at = generation(key)
      const ask = () => call(config.methods.watch, params(key, { watchId: watch.watchId, width: watch.width, fps: watch.fps, ...(legacyService ? {} : { viewId: viewId() }), ...(watch.page && !fixedPage && !passive ? { page: watch.page } : {}) }))
      const { browser } = await ask().catch((cause: unknown) => {
        // An older service lays every page out at one size: the view shows it whole, scaled.
        if (!fixedPage && watch.page && refusesPage(cause)) {
          fixedPage = true
          return ask()
        }
        if (legacyService || !config.methods.legacy || !refusesViewId(cause)) throw cause
        legacyService = true
        return ask()
      }) as { browser: V }
      clearTimeout(unanswered)
      if (watch.stopped) return
      // Renewed either way; only a renewal sent after the newest state taken here says what the browser and stream are.
      if (generation(key) === at) put(key, browser, stamp)
      // A host that offers no tab operations lays the page out at this view's size, as before, once that is known.
      const sizeNow = passive && watch.page && !fixedPage && browser.tabOperations === undefined && !legacyService && useStore.getState().views[key] !== undefined && useStore.getState().views[key]!.tabOperations === undefined
      if (sizeNow) {
        watch.renew = setTimeout(() => { void renew(key, watch) }, 0)
        if (generation(key) === at && streamFresh(key, stamp)) setStream(key, browser.stalled ? { live: false, since: lastGood.get(key) ?? Date.now() } : { live: true })
        return
      }
      // The service answers whether pictures can reach this view now: a renewal never makes it live by itself.
      if (generation(key) === at && streamFresh(key, stamp)) setStream(key, browser.stalled ? { live: false, since: lastGood.get(key) ?? Date.now() } : { live: true })
      watch.retryMs = RETRY_MS
      watch.renew = setTimeout(() => { void renew(key, watch) }, WATCHED_BROWSER_RENEW_MS)
    } catch (cause) {
      clearTimeout(unanswered)
      if (watch.stopped) return
      if (missingMethod(cause)) {
        if (!config.methods.legacy) {
          useStore.setState({ unavailable: true })
          stopWatch(key)
          return
        }
        // An older service: it answers a picture each time it is asked.
        useStore.setState({ polling: true })
        startPolling(key, watch)
        return
      }
      if (streamFresh(key, stamp)) setStream(key, { live: false, since: lastGood.get(key) ?? Date.now() })
      watch.renew = setTimeout(() => { void renew(key, watch) }, watch.retryMs)
      watch.retryMs = Math.min(WATCHED_BROWSER_RENEW_MS, watch.retryMs * 2)
    }
  }

  function startPolling(key: string, watch: Watch): void {
    if (watch.poll || watch.stopped) return
    const tick = async () => {
      const started = Date.now()
      await useStore.getState().load(key, true)
      if (watch.stopped) return
      // Start to start: the time a read takes is not added to the wait.
      watch.poll = setTimeout(() => { void tick() }, Math.max(0, WATCHED_BROWSER_FRAME_MS - (Date.now() - started)))
    }
    watch.poll = setTimeout(() => { void tick() }, 0)
  }

  function stopWatch(key: string): void {
    const watch = watches.get(key)
    if (!watch) return
    watch.stopped = true
    watches.delete(key)
    // Its stream ended: which tab it was on, and when it last spoke, go with it.
    streamTab.delete(key)
    pageAt.delete(key)
    if (watch.renew) clearTimeout(watch.renew)
    if (watch.poll) clearTimeout(watch.poll)
    if (watch.stopping) clearTimeout(watch.stopping)
    if (!useStore.getState().polling) void call(config.methods.unwatch, params(key, { watchId: watch.watchId })).catch(() => undefined)
    useStore.setState((state) => {
      if (!state.streams[key]) return state
      const streams = { ...state.streams }
      delete streams[key]
      return { streams }
    })
    if (!watches.size) {
      unsubscribeFrames?.()
      unsubscribeFrames = null
    }
  }

  // The page goes (a reload, the window closing): its watches end now, not when the service's lease runs out.
  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { for (const key of [...watches.keys()]) stopWatch(key) })

  /**
   * While `element` is on screen in a shown window, the browser is watched at `need`; scrolled out of
   * sight, the window hidden, or unmounted, it no longer is. Pass `need` undefined to need nothing.
   */
  function useWatch(key: string, element: RefObject<Element | null>, need: WatchedBrowserNeed | undefined): void {
    const id = useRef(0)
    if (!id.current) id.current = nextNeed++
    const width = need?.width
    const fps = need?.fps
    const pageWidth = need?.page?.width
    const pageHeight = need?.page?.height
    const pageScale = need?.page?.scale
    useEffect(() => {
      if (width === undefined || fps === undefined) return
      const slot = id.current
      const page = pageWidth !== undefined && pageHeight !== undefined ? { width: pageWidth, height: pageHeight, scale: pageScale ?? 1 } : undefined
      let onScreen = typeof IntersectionObserver === 'undefined'
      const update = () => {
        const list = needs.get(key) ?? new Map<number, WatchedBrowserNeed>()
        if (onScreen && windowShown()) list.set(slot, { width, fps, ...(page ? { page } : {}) })
        else list.delete(slot)
        if (list.size) needs.set(key, list)
        else needs.delete(key)
        syncWatch(key)
      }
      const target = element.current
      const observer = typeof IntersectionObserver === 'undefined' || !target ? undefined : new IntersectionObserver((entries) => {
        onScreen = entries.some((entry) => entry.isIntersecting)
        update()
      })
      if (observer && target) observer.observe(target)
      else onScreen = true
      document.addEventListener('visibilitychange', update)
      update()
      return () => {
        observer?.disconnect()
        document.removeEventListener('visibilitychange', update)
        const list = needs.get(key)
        list?.delete(slot)
        if (list && !list.size) needs.delete(key)
        syncWatch(key)
      }
    }, [key, element, width, fps, pageWidth, pageHeight, pageScale])
  }

  /**
   * Keeps a browser's state fresh while its surface is open: a light read every few seconds. Its
   * pictures come from what is seen of it (`useWatch`). `off` reads nothing.
   */
  function useBrowserState(key: string | undefined, off = false): V | undefined {
    // A new picture or a moving cursor alone hands back the view it had: the surface that keeps the state (a whole chat)
    // never re-renders at the pictures' pace. What shows the picture reads the store itself.
    const kept = useRef<V | undefined>(undefined)
    const view = useStore((state) => {
      const next = key ? state.views[key] : undefined
      if (next && kept.current && next !== kept.current && sameBesidesPicture(kept.current, next)) return kept.current
      kept.current = next
      return next
    })
    const unavailable = useStore((state) => state.unavailable)
    useEffect(() => {
      if (unavailable || off || !key) return
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const tick = async () => {
        if (windowShown()) await useStore.getState().load(key, false)
        if (!stopped) timer = setTimeout(() => { void tick() }, STATE_POLL_MS)
      }
      void tick()
      return () => { stopped = true; if (timer) clearTimeout(timer) }
    }, [key, unavailable, off])
    return unavailable ? undefined : view
  }

  /** Whether a browser's pictures can arrive now (undefined while nothing of it is watched). */
  function useStream(key: string): WatchedBrowserStream | undefined {
    return useStore((state) => state.streams[key])
  }

  /** The transport the store calls through, and where pushed pictures come from; tests pass fakes. */
  function setTransport(next: WatchedBrowserCall | null, frames?: WatchedBrowserFrames<E> | null): void {
    transport = next
    frameSource = frames ?? null
    for (const key of [...watches.keys()]) stopWatch(key)
    for (const key of [...channels.keys()]) dropHold(key)
    // Another service: its holds are its own.
    givenBack.clear()
    for (const armed of unseen.values()) clearTimeout(armed)
    unseen.clear()
    shown.clear()
    idlePaused.clear()
    legacyService = false
    fixedPage = false
    unsubscribeFrames?.()
    unsubscribeFrames = null
  }

  return { useStore, useWatch, useBrowserState, useStream, setTransport }
}
