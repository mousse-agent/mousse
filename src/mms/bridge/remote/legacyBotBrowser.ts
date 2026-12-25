import { createHash } from 'node:crypto'
import { NetError, forbiddenReason, type ForbiddenReason } from '../../../shared/net'
import { botLevelReaches, type BotLevel } from '../../../shared/net/local'
import {
  BROWSER_HOST_INPUT_KEYS,
  BROWSER_HOST_MAX_INPUT_TEXT_LENGTH,
  BROWSER_HOST_MAX_WHEEL_DELTA,
  BrowserHostTransportError,
  clampBrowserHostPageSize,
  type BrowserHostFocus,
  type BrowserHostFrame,
  type BrowserHostInput,
  type BrowserHostInputKey,
  type BrowserHostLiveTab,
  type BrowserHostNavigateParams,
  type BrowserHostPageSize,
  type BrowserHostViewport
} from '../../../shared/browserHostTransport'
import { isWebUrl } from '../../../shared/nativeBrowser'
import type { TabControl, TabControls } from '../../browser/TabControl'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import type { BotReachPort } from '../../protocol/botReachPort'
import { toWireError, type Channel } from '../../netEngine/session/transport'
import type { EngineMessage } from '../../netEngine/session/frame'
import { engineLimits } from '../../netEngine/limits'

/**
 * The phone apps and the user's other computers (`RemoteBrowsers`) watch and use a bot's browser through the rows
 * `bots.browser.get`, `hold`, `send` (version 2, focus-checked typing), `tab` and `resume`, and its pictures on a
 * `mousse.botview` stream of their own. This keeps that contract over the native browser host, with the wire shapes the old bot browser had
 * (`WatchedBrowserView`, `WatchedBrowserUpdate`, holds and numbered input):
 *
 * - The browser is the bot's own tabs (`owns`): its threads' tabs in its session. Nothing else is listed or reached.
 * - A view follows one tab: the one its hold is on, else the one it chose (`show`), else the bot's newest.
 * - Pictures are taken here on a timer, one capture at a time per view and at most `LEGACY_VIEW_MAX_FPS` a second, and
 *   sent only when they differ from the last; the next waits for the viewer's ack of the one before and for the stream.
 * - A hold is a person's control of that tab (`TabControl`): its id names the control epoch it began at, and a picture's
 *   page key names the tab and its document version. Input lands only while the hold's control is still this device's,
 *   on the document the person saw (`page-changed` otherwise), and typed text only into the field it was typed for
 *   (`focus-changed`).
 * - Watching needs Use and the bot within the device's reach; holds and input need Full. Both are read again on each
 *   watch and call, and a device that loses them loses its views and holds at once (`reconcile`).
 */

/** The most pictures a second a view is sent: each is a fresh capture of the page. */
export const LEGACY_VIEW_MAX_FPS = 10
/** One part of a picture on the stream: under one engine message (64 KiB) with its header. */
export const LEGACY_VIEW_PART_BYTES = 48 * 1024
/** A watch not renewed for this long ends (the viewer renews every 5 s). */
export const LEGACY_WATCH_LEASE_MS = 15_000
/** A hold not renewed for this long ends, and the tab goes back to its bot (the viewer renews every 5 s). */
export const LEGACY_HOLD_LEASE_MS = 2 * 60_000
/** The most inputs in one `bots.browser.send`. */
export const LEGACY_MAX_SENT = 64
/** The most tabs a view is told of. */
const MAX_TABS = 64
/** How long a picture waits for the viewer's ack before the next goes anyway. */
const ACK_WAIT_MS = 5_000
/** How long a view waits before trying again when the browser does not answer. */
const RETRY_MS = 1_000
/** Picture numbers each view remembers, so input names the page the person saw there. */
const FRAMES_KEPT = 64

export const isWatchId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
export const isHoldId = (value: unknown): value is string => typeof value === 'string' && /^hold_[A-Za-z0-9-]{1,64}$/.test(value)
export const isRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)
const isTabId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)
const isCount = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key))

// ---------------------------------------------------------------- the wire, as the old bot browser had it

export type LegacyHolder = 'bot' | 'this-view' | 'another-view'
export type LegacyHoldEnd = 'expired' | 'taken' | 'closed' | 'tab-closed'
/** A release the tab answers busy is asked again this often, this many times. */
const RELEASE_TRIES = 20
const RELEASE_RETRY_MS = 50

export type LegacyRefusal = 'page-changed' | 'tab-closed' | 'not-held' | 'gap' | 'too-large' | 'busy' | 'failed' | 'skipped' | 'invalid' | 'focus-changed'

export interface LegacyTab { id: string; url: string; title: string }

/** An agent's open ask on the page this view shows (`ask`): what Resume names. */
export interface LegacyAskRef { tabId: string; requestId: string }

/** An agent's open ask on any tab of this browser (`hostAsks`). */
export interface LegacyHostAsk { requestId: string; tabId: string; reason: string }

/** A hold as the viewer is told it. */
export interface LegacyHold { id: string; lastSeq: number; computer: string }

/** What one view is told of the bot's browser (`WatchedBrowserView` of a bot). */
export interface LegacyBrowserView {
  open: boolean
  control: 'bot' | 'owner'
  holder: LegacyHolder
  tab?: { url: string; title: string; pageKey: string }
  tabId?: string
  tabs: LegacyTab[]
  tabOperations: LegacyTabOp[]
  loading: boolean
  windowed: false
  activations: string[]
  viewport?: BrowserHostViewport
  hold?: LegacyHold
  focus?: BrowserHostFocus
  ask?: LegacyAskRef
  hostAsks?: LegacyHostAsk[]
}

export type LegacyHoldRequest = { op: 'take'; force?: boolean } | { op: 'renew'; holdId: string } | { op: 'release'; holdId: string }
export type LegacyTabOp = 'show' | 'new' | 'close'
export type LegacyTabRequest =
  | { op: 'show'; tabId: string }
  | { op: 'new'; url?: string }
  | { op: 'close'; tabId: string; answer?: { promptId: string; leave: boolean } }
export type LegacyInput = { kind: string } & Record<string, unknown>
export type LegacySent = { seq: number; picture?: number; focus?: number; input: LegacyInput } | { seq: number; skip: true }

export interface LegacyAck {
  seq: number
  status: 'applied' | 'duplicate' | 'refused'
  reason?: LegacyRefusal
  text?: string
  focus?: BrowserHostFocus
}

/** A hold's request as the viewer sends it (`take` may name its platform, which the native browser does not need). */
export function legacyHoldRequest(value: unknown): LegacyHoldRequest {
  if (!isRecord(value)) throw new Error('request must take, renew or release a hold')
  if (value.op === 'take') {
    if (!only(value, ['op', 'force', 'platform'])) throw new Error('Unknown key')
    if (value.force !== undefined && typeof value.force !== 'boolean') throw new Error('force must be true or false')
    if (value.platform !== undefined && value.platform !== 'mac' && value.platform !== 'other') throw new Error('platform must be mac or other')
    return { op: 'take', ...(value.force ? { force: true } : {}) }
  }
  if (value.op === 'renew' || value.op === 'release') {
    if (!only(value, ['op', 'holdId']) || !isHoldId(value.holdId)) throw new Error('A hold id is required')
    return { op: value.op, holdId: value.holdId }
  }
  throw new Error('request must take, renew or release a hold')
}

/**
 * A view's tab operation: show a tab, open a new one (at a web address, or blank), or close one (with the answer to a
 * page's leave question the phone may add). Which of them a browser offers is its own (`LegacyScope.tabOps`).
 */
export function legacyTabRequest(value: unknown): LegacyTabRequest {
  if (!isRecord(value)) throw new Error('A tab operation shows, opens or closes a tab')
  if (value.op === 'show' && only(value, ['op', 'tabId']) && isTabId(value.tabId)) return { op: 'show', tabId: value.tabId }
  if (value.op === 'new' && only(value, ['op', 'url', 'platform'])) {
    if (value.platform !== undefined && value.platform !== 'mac' && value.platform !== 'other') throw new Error('platform must be mac or other')
    if (value.url === undefined) return { op: 'new' }
    if (typeof value.url !== 'string' || value.url.length > 8192 || !isWebUrl(value.url)) throw new Error('Only web addresses (http or https) open here')
    return { op: 'new', url: value.url }
  }
  if (value.op === 'close' && only(value, ['op', 'tabId', 'answer']) && isTabId(value.tabId)) {
    if (value.answer === undefined) return { op: 'close', tabId: value.tabId }
    const answer = value.answer
    if (!isRecord(answer) || !only(answer, ['promptId', 'leave']) || typeof answer.promptId !== 'string' || answer.promptId.length > 128 || typeof answer.leave !== 'boolean')
      throw new Error('An answer names its question and whether to leave')
    return { op: 'close', tabId: value.tabId, answer: { promptId: answer.promptId, leave: answer.leave } }
  }
  throw new Error('A tab operation shows, opens or closes a tab')
}

/** A hold's numbered inputs. Each input is an object with a kind; what the native browser can do with it is decided as it lands. */
export function legacySentInputs(value: unknown): LegacySent[] {
  if (!Array.isArray(value) || !value.length || value.length > LEGACY_MAX_SENT) throw new Error(`inputs must hold 1 to ${LEGACY_MAX_SENT} inputs`)
  return value.map((entry): LegacySent => {
    if (!isRecord(entry)) throw new Error('An input is an object')
    if ('skip' in entry) {
      if (!only(entry, ['seq', 'skip']) || !isSeq(entry.seq) || entry.skip !== true) throw new Error('A skip names its seq')
      return { seq: entry.seq, skip: true }
    }
    if (!only(entry, ['seq', 'picture', 'focus', 'input']) || !isSeq(entry.seq)) throw new Error('seq must be a whole number from 1')
    const whole = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
    if (entry.picture !== undefined && !whole(entry.picture)) throw new Error('picture must be a picture number')
    if (entry.focus !== undefined && !whole(entry.focus)) throw new Error('focus must be a focus generation')
    const input = entry.input
    if (!isRecord(input) || typeof input.kind !== 'string' || !/^[a-z]{1,16}$/.test(input.kind)) throw new Error('An input names its kind')
    // Files come from this computer's own file dialog alone.
    if (input.kind === 'files') throw new Error('Files are chosen on the computer')
    return {
      seq: entry.seq,
      ...(entry.picture !== undefined ? { picture: entry.picture as number } : {}),
      ...(entry.focus !== undefined ? { focus: entry.focus as number } : {}),
      input: input as LegacyInput
    }
  })
}

/** A watch, sent first on a view's stream and again to renew it; its scope names whose browser (`LegacyScope.watch`). */
interface Watch {
  t: string
  watchId: string
  width: number
  fps: number
  viewId?: string
  page?: unknown
  acks?: 1
}

function parseWatchPage(value: unknown): BrowserHostPageSize | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !only(value, ['width', 'height', 'scale'])) throw new Error('Invalid page size')
  if (!isCount(value.width, 1, 100_000) || !isCount(value.height, 1, 100_000)) throw new Error('page must give a width and a height in pixels')
  if (value.scale !== undefined && !isCount(value.scale, 0.1, 16)) throw new Error('page scale must be the screen pixel ratio')
  return clampBrowserHostPageSize(value) ?? undefined
}

const samePageSize = (a: BrowserHostPageSize | null | undefined, b: BrowserHostPageSize | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || Boolean(a && b && a.width === b.width && a.height === b.height && a.scale === b.scale)

// ---------------------------------------------------------------- the browser underneath

export interface LegacyBotBrowserSource {
  controls: TabControls
  latestTarget?(owned: BrowserHostLiveTab[]): string | undefined
  list(signal: AbortSignal): Promise<BrowserHostLiveTab[]>
  owns(botId: string, threadId: string): boolean
  capture(threadId: string, tabId: string, signal: AbortSignal): Promise<BrowserHostFrame>
  input(threadId: string, tabId: string, version: number, input: BrowserHostInput, signal: AbortSignal, focus?: number): Promise<{ documentVersion?: number; focus?: BrowserHostFocus }>
  /** Opens a tab of `threadId`, at `url` when given. */
  open?(threadId: string, url: string | undefined, signal: AbortSignal): Promise<BrowserHostLiveTab>
  /** Closes a tab. */
  close?(threadId: string, tabId: string, signal: AbortSignal): Promise<void>
  /** Notifies the host that a person closed a tab remotely so waiting runs wake up immediately. */
  personClosed?(threadId: string, tabId: string, runId: string | null): void
  /** Goes to an address in a tab, or back, forward or reloads it, on the page of `version`. */
  navigate?(threadId: string, tabId: string, version: number, to: BrowserHostNavigateParams['to'], signal: AbortSignal): Promise<void>
  /** Lays a tab out at a holding phone's CSS size and scale, or restores the desktop layout (`page: null`). */
  setPageSize?(threadId: string, tabId: string, page: BrowserHostPageSize | null, signal: AbortSignal): Promise<void>
}

/** Who calls: a device's node, with the caller it called as where its scope checks access by caller (a thread's). */
export type LegacyDevice = string | { node: string; caller: unknown }

/**
 * Whose browser the views see: a bot's (`LegacyBotBrowsers`) or a thread's (`LegacyThreadBrowsers`). Everything else,
 * holds, input, pictures and the stream, is the same for both.
 */
export interface LegacyScope {
  /** The watch that opens and renews a view's stream: its type, and the key that names whose browser. */
  watch: { t: string; key: string; isId(value: unknown): value is string }
  /** Whether a tab of `threadId` is this scope's own. */
  owns(source: LegacyBotBrowserSource, scopeId: string, threadId: string): boolean
  /** Throws unless the device may watch now (`forbidden`, or `stream_unknown` for one that is gone or not shared). */
  admit(node: string, caller: unknown, scopeId: string): void
  /** Whether the device may watch (`use`), or hold and use (`full`), now. */
  allowed(node: string, caller: unknown, scopeId: string, level: 'use' | 'full'): boolean
  /** Whether it is still there. */
  present(scopeId: string): boolean
  /** Hears every change of access, so views and holds end at once (`reconcile`); answers how to stop. */
  onChange?(listener: () => void): () => void
  /** What a take of a browser with no page says. */
  empty: string
  /** The tab operations it offers the view of a device that may only watch (`use`), and of one that may use it. */
  tabOps: Record<'use' | 'full', LegacyTabOp[]>
  /** The thread a new tab of it opens in; none where it opens none. */
  opensIn?(scopeId: string): string | undefined
}

interface Hold {
  id: string
  node: string
  /** The device and person that took it (`LegacyBrowsers.who`): only they carry it to another view of theirs. */
  who: string
  scopeId: string
  viewId: string
  tabId: string
  threadId: string
  /** The person's connection to the tab's control while the hold lasts. */
  owner: AbortController
  lastSeq: number
  lease?: ReturnType<typeof setTimeout>
  /** One send at a time, in order. */
  queue: Promise<unknown>
  ended?: LegacyHoldEnd | 'released'
  /** Where the left button went down and is still held (a long press), relative to the page. */
  pressed?: { x: number; y: number }
  /** The phone viewport size requested by the view that took this hold, applied only while it holds the tab. */
  page?: BrowserHostPageSize
  /** Detaches the watcher that notices a lost hold (e.g. desktop takeover) immediately. */
  stopWatching?: () => void
}

/** What a picture showed: input made on it lands on that page, at that size. */
interface Shown { tabId: string; documentVersion: number; viewport?: BrowserHostViewport }

interface Told {
  tabId?: string
  tab?: string
  tabs?: string
  tabOperations?: string
  control?: string
  holder?: string
  loading?: boolean
  focus?: string
  viewport?: string
  ask?: string
  hostAsks?: string
  open?: boolean
  stalled?: boolean
  picture?: string
}

interface View {
  node: string
  channel: Channel
  scopeId?: string
  watchId?: string
  viewId?: string
  page?: BrowserHostPageSize
  fps: number
  acks: boolean
  ended: boolean
  peerEnded: boolean
  linger?: ReturnType<typeof setTimeout>
  lifetime: AbortController
  renewedAt: number
  running: boolean
  told: Told
  /** The picture waiting for the viewer's ack. */
  unacked?: number
  /** The tab of the last picture that reached the viewer: the one the person looks at, wherever the agent went since. */
  seen?: string
  /** The pictures this view was sent, newest last: input made on one lands on that page, at that size. */
  frames: Map<number, Shown>
  holdEnded?: LegacyHoldEnd
  wake?: () => void
}

interface State {
  view: LegacyBrowserView
  page?: BrowserHostLiveTab
  hold?: Hold
}

const ENDED_TEXT: Record<LegacyRefusal, string> = {
  'page-changed': 'The page changed: look again, then try again',
  'tab-closed': 'The tab closed',
  'not-held': 'You don’t have control now',
  gap: 'An earlier input did not arrive',
  'too-large': 'Too long to type at once',
  busy: 'The page isn’t taking input now',
  failed: 'That can’t be done from here',
  skipped: 'Skipped',
  invalid: 'That can’t be sent to the page',
  'focus-changed': 'The focused field changed: check it, then type again'
}

const refused = (seq: number, reason: LegacyRefusal, focus?: BrowserHostFocus): LegacyAck => ({ seq, status: 'refused', reason, text: ENDED_TEXT[reason], ...(focus ? { focus } : {}) })

const KEYS: ReadonlySet<string> = new Set(BROWSER_HOST_INPUT_KEYS)
/** Inputs at a point of the page: each needs the picture the person made it on. */
const POINTED: ReadonlySet<string> = new Set(['click', 'scroll', 'pointer'])
const pageKey = (tabId: string, documentVersion: number): string => `${tabId}.${documentVersion}`
const focusKey = (focus: BrowserHostFocus | undefined): string | undefined => (focus ? `${focus.kind}:${focus.generation}` : undefined)
/** Why a hold ended on its own: the tab closed, a message to the agent gave it back, or someone else took it. */
const lostTo = (state: TabControl['current'] | undefined): LegacyHoldEnd =>
  !state || state.kind === 'closed' ? 'tab-closed' : state.kind === 'idle' ? 'expired' : 'taken'

const sleep = (ms: number, signal: AbortSignal, wake?: (resume: () => void) => void): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    wake?.(done)
  })

export class LegacyBrowsers {
  private readonly views = new Set<View>()
  private readonly holds = new Map<string, Hold>()
  /** Which tab each view chose (`show`), by device and view. */
  private readonly chosen = new Map<string, string>()
  /** The tabs input of a hold is on its way to: this adapter's own captures of them wait meanwhile. */
  private readonly typing = new Map<string, number>()
  /** This adapter's capture of each tab while it runs: input waits for it, so neither refuses the other as busy. */
  private readonly capturing = new Map<string, Promise<unknown>>()
  /** Where the keyboard last was in each tab, as a capture or an input read it. */
  private readonly focused = new Map<string, { documentVersion: number; focus: BrowserHostFocus }>()
  private readonly viewports = new Map<string, BrowserHostViewport>()
  /** Last `page` size each view sent on `watch`, keyed by `LegacyBrowsers.key(node, scopeId, viewId)`. */
  private readonly viewPages = new Map<string, BrowserHostPageSize>()
  /** Last page size sent via `source.setPageSize` per tab (absent means desktop default). */
  private readonly appliedPages = new Map<string, BrowserHostPageSize>()
  private pictures = 0
  private readonly offScope?: () => void
  /** The caller each device last called or watched as, for a scope that checks access by caller. */
  private readonly callers = new Map<string, unknown>()

  constructor(private readonly options: {
    source(): LegacyBotBrowserSource | undefined
    /** Whose browser: a bot's or a thread's, with its access and the tabs that are its own. */
    scope: LegacyScope
    /** This computer's name, as a hold tells it. */
    computer?(): string
    now?(): number
    lingerMs?: number
    /** Pictures each view remembers (tests); `FRAMES_KEPT` by default. */
    framesKept?: number
  }) {
    this.offScope = options.scope.onChange?.(() => this.reconcile())
  }

  // ---------------------------------------------------------------- access

  /** The device as a node, noting the caller it called as. */
  private seen(device: LegacyDevice): string {
    if (typeof device === 'string') return device
    this.callers.set(device.node, device.caller)
    return device.node
  }

  private allowed(node: string, scopeId: string, level: 'use' | 'full'): boolean {
    return this.options.scope.allowed(node, this.callers.get(node), scopeId, level)
  }

  private present(scopeId: string): boolean {
    return this.options.scope.present(scopeId)
  }

  private admit(node: string, scopeId: string): void {
    this.options.scope.admit(node, this.callers.get(node), scopeId)
  }

  /** Throws unless the device may still watch (`use`) or use (`full`) it: read again after a wait, before acting on it. */
  private still(node: string, scopeId: string, level: 'use' | 'full'): void {
    this.admit(node, scopeId)
    if (!this.allowed(node, scopeId, level)) throw new NetError('forbidden', undefined, { details: { reason: 'read_only' } })
  }

  /** The device and person behind a call: its node and the user it called as (a bot's rows name the node only). */
  private who(node: string): string {
    const caller = this.callers.get(node) as { user?: unknown } | undefined
    return `${node}\n${typeof caller?.user === 'string' ? caller.user : ''}`
  }

  /**
   * The hold `holdId` of this device and person on this browser, whichever of their views it is on now: a view the phone
   * restarted (its keyboard opened, it turned, it watched again) names the same hold from a new view id.
   */
  private holdOfDevice(node: string, scopeId: string, holdId?: string): Hold | undefined {
    const who = this.who(node)
    for (const hold of this.holds.values()) {
      if (hold.node !== node || hold.scopeId !== scopeId || hold.who !== who || (holdId !== undefined && hold.id !== holdId)) continue
      return this.live(hold) ? hold : undefined
    }
    return undefined
  }

  /** The hold goes on in view `viewId` of the same device and person: same id, same numbers, same tab. */
  private moveHold(hold: Hold, viewId: string): void {
    if (hold.viewId === viewId) return
    const before = LegacyBrowsers.key(hold.node, hold.scopeId, hold.viewId)
    if (this.holds.get(before) === hold) this.holds.delete(before)
    hold.viewId = viewId
    const next = LegacyBrowsers.key(hold.node, hold.scopeId, viewId)
    this.holds.set(next, hold)
    const viewPage = this.viewPages.get(next)
    if (viewPage && !samePageSize(viewPage, hold.page)) {
      hold.page = viewPage
      void this.syncTabPage(hold.tabId, hold.threadId)
    }
  }

  /**
   * Lays `tabId` out at its current holding phone's requested CSS size and scale (Option C), or restores the desktop
   * layout (`null`) when no phone hold owns it or that holder sent no `page`. Watching alone never calls this.
   */
  private async syncTabPage(tabId: string, threadId?: string): Promise<void> {
    const source = this.options.source()
    if (!source?.setPageSize) return
    let wanted: BrowserHostPageSize | null = null
    let ownerThread = threadId
    const control = source.controls.get(tabId)
    const now = control?.current
    if (now?.kind === 'human') {
      for (const hold of this.holds.values()) {
        if (!hold.ended && hold.tabId === tabId && hold.owner.signal === now.connection) {
          wanted = hold.page ?? null
          ownerThread = hold.threadId
          break
        }
      }
    }
    const current = this.appliedPages.get(tabId) ?? null
    if (samePageSize(wanted, current) || !ownerThread) return
    if (wanted) this.appliedPages.set(tabId, wanted)
    else this.appliedPages.delete(tabId)
    try {
      await source.setPageSize(ownerThread, tabId, wanted, new AbortController().signal)
    } catch {
      // If we were restoring desktop layout (wanted === null) or the tab is gone, never revert appliedPages to a stale size.
      if (wanted !== null && source.controls.get(tabId) && samePageSize(this.appliedPages.get(tabId) ?? null, wanted)) {
        if (current) this.appliedPages.set(tabId, current)
        else this.appliedPages.delete(tabId)
      }
    }
  }

  /** Notices a lost hold (desktop takeover, close, or run change) at once and restores the desktop layout. */
  private watchControl(hold: Hold, control: TabControl): void {
    let watched: AbortSignal | undefined
    const check = (): void => {
      watched?.removeEventListener('abort', check)
      watched = undefined
      if (hold.ended) return
      const state = control.current
      if (state.kind !== 'human' || state.connection !== hold.owner.signal) {
        this.endHold(hold, lostTo(state), false)
        return
      }
      watched = control.changeSignal
      watched.addEventListener('abort', check, { once: true })
    }
    hold.stopWatching = () => {
      watched?.removeEventListener('abort', check)
      watched = undefined
    }
    watched = control.changeSignal
    watched.addEventListener('abort', check, { once: true })
  }

  /** The tab operations this browser offers at `level`, as far as the browser underneath can carry them out. */
  private tabOps(level: 'use' | 'full'): LegacyTabOp[] {
    const source = this.options.source()
    return this.options.scope.tabOps[level].filter((op) => op === 'show' || (op === 'new' ? !!source?.open : !!source?.close))
  }

  private owns(scopeId: string, threadId: string): boolean {
    return this.options.scope.owns(this.source(), scopeId, threadId)
  }

  private source(): LegacyBotBrowserSource {
    const source = this.options.source()
    if (!source) throw new NetError('conflict', 'The browser is unavailable on this computer.')
    return source
  }

  // ---------------------------------------------------------------- state

  private static key(node: string, scopeId: string, viewId: string): string {
    return JSON.stringify([node, scopeId, viewId])
  }

  /** The hold still has the tab: its control is this device's. Ends it (and says why) when it no longer is. */
  private live(hold: Hold): TabControl | undefined {
    if (hold.ended) return undefined
    const control = this.options.source()?.controls.get(hold.tabId)
    const state = control?.current
    if (state?.kind === 'human' && state.connection === hold.owner.signal) return control
    this.endHold(hold, lostTo(state), false)
    return undefined
  }

  private holdOf(node: string, scopeId: string, viewId: string | undefined): Hold | undefined {
    if (!viewId) return undefined
    const hold = this.holds.get(LegacyBrowsers.key(node, scopeId, viewId))
    return hold && this.live(hold) ? hold : undefined
  }

  /** `aimed`: the tab a view that chose none is on, whatever the agent uses now. */
  private async state(node: string, scopeId: string, viewId: string | undefined, signal: AbortSignal, aimed?: string): Promise<State> {
    const source = this.source()
    const all = await source.list(signal)
    signal.throwIfAborted()
    this.still(node, scopeId, 'use')
    const owned = all.filter((tab) => this.owns(scopeId, tab.threadId))
    // What was known of tabs that closed goes with them.
    for (const map of [this.focused, this.viewports, this.appliedPages]) for (const id of map.keys()) if (!all.some((tab) => tab.id === id)) map.delete(id)
    const hold = this.holdOf(node, scopeId, viewId)
    const choiceKey = viewId ? LegacyBrowsers.key(node, scopeId, viewId) : undefined
    let chosen = choiceKey ? this.chosen.get(choiceKey) : undefined
    if (chosen && !owned.some((tab) => tab.id === chosen)) {
      this.chosen.delete(choiceKey!)
      chosen = undefined
    }
    const wanted = hold?.tabId ?? chosen ?? aimed ?? source.latestTarget?.(owned)
    const page = owned.find((tab) => tab.id === wanted) ?? owned.at(-1)
    const control = page ? source.controls.observe(page.id, page.documentVersion) : undefined
    const now = control?.current
    const holder: LegacyHolder = now?.kind !== 'human' ? 'bot' : hold && now.connection === hold.owner.signal ? 'this-view' : 'another-view'
    const listed = owned.slice(0, MAX_TABS)
    if (page && !listed.includes(page)) listed[listed.length - 1] = page
    const known = page ? this.focused.get(page.id) : undefined
    const focus = holder === 'this-view' && known && known.documentVersion === page!.documentVersion ? known.focus : undefined
    const viewport = page ? this.viewports.get(page.id) : undefined
    const canControl = this.allowed(node, scopeId, 'full')
    const hostAsks: LegacyHostAsk[] = []
    if (canControl) {
      for (const tab of owned) {
        const openAsk = source.controls.get(tab.id)?.openAsk
        if (openAsk) hostAsks.push({ requestId: openAsk.askId, tabId: tab.id, reason: openAsk.reason })
      }
    }
    const pageAsk = canControl ? control?.openAsk : undefined
    const ask: LegacyAskRef | undefined = page && pageAsk ? { tabId: page.id, requestId: pageAsk.askId } : undefined
    return {
      page,
      ...(hold ? { hold } : {}),
      view: {
        open: owned.length > 0,
        control: holder === 'bot' ? 'bot' : 'owner',
        holder,
        ...(page ? { tabId: page.id, tab: { url: page.url, title: page.title, pageKey: pageKey(page.id, page.documentVersion) } } : {}),
        tabs: listed.map(({ id, url, title }) => ({ id, url, title })),
        tabOperations: this.tabOps(canControl ? 'full' : 'use'),
        loading: page?.loading ?? false,
        windowed: false,
        activations: [],
        ...(viewport ? { viewport } : {}),
        ...(hold && holder === 'this-view' ? { hold: this.told(hold) } : {}),
        ...(focus ? { focus } : {}),
        ...(ask ? { ask } : {}),
        ...(hostAsks.length ? { hostAsks } : {})
      }
    }
  }

  private told(hold: Hold): LegacyHold {
    return { id: hold.id, lastSeq: hold.lastSeq, computer: this.options.computer?.() ?? 'This computer' }
  }

  private static within(signal: AbortSignal | undefined): AbortSignal {
    return signal ?? new AbortController().signal
  }

  // ---------------------------------------------------------------- the rows (after `remoteBotMethods`' gate)

  /** `bots.browser.get`: the browser's state, as this device's view sees it. */
  async get(device: LegacyDevice, scopeId: string, viewId?: string, signal?: AbortSignal): Promise<{ browser: LegacyBrowserView }> {
    const node = this.seen(device)
    return { browser: (await this.state(node, scopeId, viewId, LegacyBrowsers.within(signal))).view }
  }

  /** `bots.browser.hold`: take the followed tab (refused when someone else has it, unless `force`), keep the hold, or give it back. */
  async hold(device: LegacyDevice, scopeId: string, viewId: string, request: LegacyHoldRequest, signal?: AbortSignal): Promise<{ browser: LegacyBrowserView; hold?: LegacyHold }> {
    const node = this.seen(device)
    const within = LegacyBrowsers.within(signal)
    if (request.op !== 'take') {
      // The device's hold by its id, from whichever of its views: it may have moved to a newer one.
      const hold = this.holdOfDevice(node, scopeId, request.holdId)
      if (!hold) throw new NetError('conflict', "You don't hold this page now.", { details: { reason: 'hold_ended' } })
      if (request.op === 'renew') this.lease(hold)
      // A give-back from a view the hold has left (a restarted view's old one, sent as it closed) gives nothing back.
      else if (hold.viewId === viewId) {
        this.endHold(hold, 'released', true)
        await this.syncTabPage(hold.tabId, hold.threadId)
      }
      const { view } = await this.state(node, scopeId, viewId, within)
      return { browser: view, ...(request.op === 'renew' && !hold.ended && hold.viewId === viewId ? { hold: this.told(hold) } : {}) }
    }
    // This view's own hold is picked up again where it was; one of this device and person's other views passes it here.
    const mine = this.holdOf(node, scopeId, viewId) ?? this.holdOfDevice(node, scopeId)
    if (mine) {
      this.moveHold(mine, viewId)
      this.lease(mine)
      await this.syncTabPage(mine.tabId, mine.threadId)
      this.wakeViews(node, scopeId)
      const { view } = await this.state(node, scopeId, viewId, within)
      return { browser: view, hold: this.told(mine) }
    }
    // The tab the person sees, not the one the agent went to meanwhile; never another in place of one that closed.
    const aimed = this.chosen.get(LegacyBrowsers.key(node, scopeId, viewId)) ??
      [...this.views].find((view) => view.node === node && view.scopeId === scopeId && view.viewId === viewId)?.seen
    const { page } = await this.state(node, scopeId, viewId, within, aimed)
    if (!page) throw new NetError('conflict', this.options.scope.empty, { details: { reason: 'browser_tab_not_ready' } })
    if (aimed && page.id !== aimed) throw new NetError('conflict', 'The tab closed.', { details: { reason: 'browser_tab_not_ready' } })
    // Taken from another view mid long-press: its button is let go first, while that view still has the tab, after the
    // input it still has on its way (a drag's move, or the press itself).
    if (request.force === true) {
      for (const other of [...this.holds.values()]) {
        if (other.tabId === page.id) await this.inTurn(other, () => this.release(other, within)).catch(() => undefined)
      }
    }
    this.still(node, scopeId, 'full')
    this.take(node, scopeId, viewId, page, request.force === true)
    await this.syncTabPage(page.id, page.threadId)
    this.wakeScope(scopeId)
    const { view, hold } = await this.state(node, scopeId, viewId, within)
    return { browser: view, ...(hold ? { hold: this.told(hold) } : {}) }
  }

  /**
   * `bots.browser.resume` / `browser.view.resume`: answers the agent's open ask `requestId` on the tab this device's
   * hold `holdId` owns. Matches master's exact semantics: keeps the hold until the person hands back (giving the tab
   * back after Resume hands it to the waiting run; giving it back without Resume leaves the ask open).
   */
  async resume(device: LegacyDevice, scopeId: string, viewId: string, holdId: string, requestId: string, signal?: AbortSignal): Promise<{ browser: LegacyBrowserView }> {
    const node = this.seen(device)
    const within = LegacyBrowsers.within(signal)
    const hold = this.holdOfDevice(node, scopeId, holdId)
    const control = hold && this.live(hold)
    if (!hold || !control) throw new NetError('conflict', "You don't hold this page now.", { details: { reason: 'hold_ended' } })
    if (control.openAsk?.askId !== requestId) {
      throw new NetError('conflict', 'The agent no longer asks on this page.', { details: { reason: 'stale_ask' } })
    }
    try {
      control.answer(hold.owner.signal, control.current.epoch, requestId)
    } catch {
      throw new NetError('conflict', 'The agent no longer asks on this page.', { details: { reason: 'stale_ask' } })
    }
    this.wakeScope(scopeId)
    const { view } = await this.state(node, scopeId, viewId, within)
    return { browser: view }
  }

  private take(node: string, scopeId: string, viewId: string, page: BrowserHostLiveTab, force: boolean): Hold {
    const control = this.source().controls.observe(page.id, page.documentVersion)
    const now = control.current
    if (now.kind === 'closed') throw new NetError('conflict', 'The tab closed.', { details: { reason: 'browser_tab_not_ready' } })
    if (now.kind === 'human' && !force) throw new NetError('conflict', 'Someone else is using the page.', { details: { reason: 'held_elsewhere' } })
    const key = LegacyBrowsers.key(node, scopeId, viewId)
    const before = this.holds.get(key)
    if (before) this.endHold(before, 'released', true)
    const owner = new AbortController()
    try {
      control.takeOver(owner.signal, now.epoch)
    } catch {
      throw new NetError('conflict', 'The page changed. Try again.', { details: { reason: 'browser_tab_not_ready' } })
    }
    const holdPage = this.viewPages.get(key)
    // The hold's id is the control epoch it began at.
    const hold: Hold = {
      id: `hold_${control.current.epoch}`, node, who: this.who(node), scopeId, viewId, tabId: page.id, threadId: page.threadId,
      owner, lastSeq: 0, queue: Promise.resolve(), ...(holdPage ? { page: holdPage } : {})
    }
    this.holds.set(key, hold)
    this.watchControl(hold, control)
    this.lease(hold)
    return hold
  }

  private lease(hold: Hold): void {
    clearTimeout(hold.lease)
    hold.lease = setTimeout(() => this.endHold(hold, 'expired', true), LEGACY_HOLD_LEASE_MS)
    hold.lease.unref?.()
  }

  /**
   * Ends a hold: the tab goes back to its bot when this device still has it (`giveBack`), and the device's views of
   * that view hear why it ended (anything but its own release).
   */
  private endHold(hold: Hold, why: LegacyHoldEnd | 'released', giveBack: boolean): void {
    if (hold.ended) return
    hold.ended = why
    hold.stopWatching?.()
    hold.stopWatching = undefined
    clearTimeout(hold.lease)
    const key = LegacyBrowsers.key(hold.node, hold.scopeId, hold.viewId)
    if (this.holds.get(key) === hold) this.holds.delete(key)
    const control = this.options.source()?.controls.get(hold.tabId)
    const state = control?.current
    if (giveBack && control && state?.kind === 'human' && state.connection === hold.owner.signal) {
      try {
        control.handBack(hold.owner.signal, state.epoch)
      } catch {
        // Changed meanwhile: whoever has it now keeps it.
      }
    }
    hold.owner.abort()
    // Closed tab has nothing left to resize; drop tracking instead of dispatching setPageSize(null).
    if (why === 'tab-closed') this.appliedPages.delete(hold.tabId)
    // Defer restore when another device took over synchronously so its size wins without flashing desktop first.
    else if (why === 'taken') queueMicrotask(() => { void this.syncTabPage(hold.tabId, hold.threadId) })
    else void this.syncTabPage(hold.tabId, hold.threadId)
    if (why !== 'released') {
      for (const view of this.views) {
        if (view.node !== hold.node || view.scopeId !== hold.scopeId || view.viewId !== hold.viewId) continue
        view.holdEnded = why
        view.wake?.()
      }
    }
    this.wakeScope(hold.scopeId)
  }

  /** `bots.browser.tab`: show a tab in this view. A hold moves with it, unless someone else has the tab. */
  async tab(device: LegacyDevice, scopeId: string, viewId: string, request: LegacyTabRequest, signal?: AbortSignal): Promise<{ browser: LegacyBrowserView; hold?: LegacyHold }> {
    const node = this.seen(device)
    const within = LegacyBrowsers.within(signal)
    const source = this.source()
    if (!this.tabOps('full').includes(request.op)) throw new NetError('conflict', 'That can’t be done with this browser’s tabs.', { details: { reason: 'browser_tab_not_ready' } })
    const choice = LegacyBrowsers.key(node, scopeId, viewId)
    if (request.op === 'new') {
      // A new tab is this view's to follow, and its hold goes with it as a shown one would.
      const threadId = this.options.scope.opensIn?.(scopeId)
      if (!threadId) throw new NetError('conflict', 'That can’t be done with this browser’s tabs.', { details: { reason: 'browser_tab_not_ready' } })
      const opened = await source.open!(threadId, request.url, within)
      this.still(node, scopeId, 'full')
      const held = this.holdOf(node, scopeId, viewId)
      if (held) {
        this.take(node, scopeId, viewId, opened, false)
        await this.syncTabPage(opened.id, opened.threadId)
      }
      this.chosen.set(choice, opened.id)
    } else {
      const all = await source.list(within)
      this.still(node, scopeId, request.op === 'show' ? 'use' : 'full')
      const page = all.find((tab) => tab.id === request.tabId && this.owns(scopeId, tab.threadId))
      if (!page) throw new NetError('conflict', 'The tab closed.', { details: { reason: 'browser_tab_not_ready' } })
      if (request.op === 'show') {
        const held = this.holdOf(node, scopeId, viewId)
        if (held && held.tabId !== page.id) {
          this.take(node, scopeId, viewId, page, false)
          await this.syncTabPage(page.id, page.threadId)
        }
        this.chosen.set(choice, page.id)
      } else if (request.answer?.leave !== false) {
        // A tab someone else holds is theirs: closing it from here is refused as taking it would be.
        const now = source.controls.get(page.id)?.current
        const mine = this.holdOfDevice(node, scopeId)
        if (now?.kind === 'human' && !(mine && mine.tabId === page.id && now.connection === mine.owner.signal))
          throw new NetError('conflict', 'Someone else is using the page.', { details: { reason: 'held_elsewhere' } })
        const runId = now?.kind === 'agent' || now?.kind === 'asked' ? now.runId
          : now?.kind === 'human' || now?.kind === 'paused' ? now.interrupted : null
        await source.close!(page.threadId, page.id, within)
        source.personClosed?.(page.threadId, page.id, runId)
        if (this.chosen.get(choice) === page.id) this.chosen.delete(choice)
      }
    }
    this.wakeViews(node, scopeId)
    const { view, hold } = await this.state(node, scopeId, viewId, within)
    return { browser: view, ...(hold ? { hold: this.told(hold) } : {}) }
  }

  /**
   * `bots.browser.send`: a hold's numbered inputs, each applied once and in number order. A number already taken is a
   * duplicate; one past the next is a gap (its number is not used); `busy` leaves its number unused too.
   */
  send(device: LegacyDevice, scopeId: string, viewId: string, holdId: string, inputs: LegacySent[], signal?: AbortSignal): Promise<{ acks: LegacyAck[]; lastSeq: number }> {
    const node = this.seen(device)
    // The hold by its id, from any view of the device and person that has it: a restarted view sends on with it. Its
    // numbers go on across views, so an input the old view still had on its way is applied once.
    const hold = this.holdOfDevice(node, scopeId, holdId)
    if (!hold) return Promise.reject(new NetError('conflict', "You don't hold this page now.", { details: { reason: 'hold_ended' } }))
    return this.inTurn(hold, () => this.apply(hold, inputs, LegacyBrowsers.within(signal)))
  }

  /**
   * Runs `work` in the hold's input turn, after what it already has on its way. While a hold's input waits or goes,
   * this adapter takes no picture of its tab (its own capture would make it busy).
   */
  private inTurn<T>(hold: Hold, work: () => Promise<T>): Promise<T> {
    this.typing.set(hold.tabId, (this.typing.get(hold.tabId) ?? 0) + 1)
    const run = hold.queue.then(work).finally(() => {
      const left = (this.typing.get(hold.tabId) ?? 1) - 1
      if (left > 0) this.typing.set(hold.tabId, left)
      else this.typing.delete(hold.tabId)
      this.wakeViews(hold.node, hold.scopeId)
    })
    hold.queue = run.catch(() => undefined)
    return run
  }

  private async apply(hold: Hold, inputs: LegacySent[], signal: AbortSignal): Promise<{ acks: LegacyAck[]; lastSeq: number }> {
    const acks: LegacyAck[] = []
    for (const sent of inputs) {
      if (sent.seq <= hold.lastSeq) {
        acks.push({ seq: sent.seq, status: 'duplicate' })
        continue
      }
      if (sent.seq > hold.lastSeq + 1) {
        acks.push(refused(sent.seq, 'gap'))
        continue
      }
      if ('skip' in sent) {
        hold.lastSeq = sent.seq
        acks.push(refused(sent.seq, 'skipped'))
        continue
      }
      const ack = await this.one(hold, sent, signal)
      if (ack.reason !== 'busy') hold.lastSeq = sent.seq
      acks.push(ack)
    }
    return { acks, lastSeq: hold.lastSeq }
  }

  private async one(hold: Hold, sent: Extract<LegacySent, { input: LegacyInput }>, signal: AbortSignal): Promise<LegacyAck> {
    const ack = await this.dispatch(hold, sent, signal)
    const { input } = sent
    if (input.kind === 'pointer' && ack.status === 'applied') {
      if (input.type === 'up') hold.pressed = undefined
    } else if (input.kind === 'pointer' && input.type === 'up' && ack.reason !== 'busy' && hold.pressed) {
      // A release refused (its picture is gone, the page moved): the button is let go anyway, never left held.
      await this.release(hold, signal)
    }
    return ack
  }

  /**
   * Lets go of the left button where it went down, on the page the tab shows now. A tab busy for a moment is asked
   * again; the press is forgotten once the release went in, or once the hold or its tab is gone.
   */
  private async release(hold: Hold, signal: AbortSignal): Promise<void> {
    for (let tries = 0; tries < RELEASE_TRIES; tries++) {
      const at = hold.pressed
      const control = at && this.live(hold)
      if (!at || !control) {
        hold.pressed = undefined
        return
      }
      try {
        const source = this.source()
        const live = (await source.list(signal)).find((tab) => tab.id === hold.tabId)
        if (!live || !this.live(hold)) break
        const ownership = control.humanInput(hold.owner.signal, control.current.epoch)
        await source.input(hold.threadId, hold.tabId, live.documentVersion, { kind: 'pointer', type: 'up', ...at },
          AbortSignal.any([signal, ownership, hold.owner.signal]))
        break
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'busy' || signal.aborted) break
      }
      await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_MS))
    }
    hold.pressed = undefined
  }

  /**
   * Aborts when the hold's owner loses the tab. A new page under the same owner (the control's epoch moves on, a
   * single-page app's link included) does not: the input already on its way still lands, and answers for itself.
   */
  private whileHeld(hold: Hold, control: TabControl): { signal: AbortSignal; done(): void } {
    const lost = new AbortController()
    let watched: AbortSignal | undefined
    const watch = (): void => {
      watched?.removeEventListener('abort', watch)
      watched = undefined
      try {
        watched = control.humanInput(hold.owner.signal, control.current.epoch)
      } catch {
        lost.abort()
        return
      }
      watched.addEventListener('abort', watch, { once: true })
    }
    watch()
    return { signal: lost.signal, done: () => watched?.removeEventListener('abort', watch) }
  }

  private async dispatch(hold: Hold, sent: Extract<LegacySent, { input: LegacyInput }>, signal: AbortSignal): Promise<LegacyAck> {
    const { seq } = sent
    const control = this.live(hold)
    if (!control) return refused(seq, hold.ended === 'tab-closed' ? 'tab-closed' : 'not-held')
    const source = this.source()
    const known = this.focused.get(hold.tabId)
    // The page the person saw: the picture they acted on, which this view was sent, of this tab. An input at a point
    // needs one; keys and text are fenced by the last picture this view was sent, never a newer capture it never saw.
    const pictures = this.picturesOf(hold)
    const placed = POINTED.has(sent.input.kind)
    let shown: Shown | undefined
    if (sent.picture !== undefined) shown = pictures.get(sent.picture)
    else if (!placed) shown = [...pictures.values()].at(-1)
    if (!shown || shown.tabId !== hold.tabId) return refused(seq, 'page-changed', known?.focus)
    const typed = sent.input.kind === 'type' || sent.input.kind === 'paste'
    const mapped = this.mapped(sent.input, shown.viewport)
    if ('refusal' in mapped) return refused(seq, mapped.refusal, known?.focus)
    if (!('navigate' in mapped) && !mapped.input) return { seq, status: 'applied', ...(known ? { focus: known.focus } : {}) }
    const version = shown.documentVersion
    const held = this.whileHeld(hold, control)
    if (held.signal.aborted) return refused(seq, 'not-held')
    try {
      // This adapter's own capture of the tab finishes first: the input never meets it as busy.
      await this.capturing.get(hold.tabId)?.catch(() => undefined)
      if ('navigate' in mapped) {
        await source.navigate!(hold.threadId, hold.tabId, version, mapped.navigate, AbortSignal.any([signal, held.signal, hold.owner.signal]))
        return { seq, status: 'applied' }
      }
      const input = mapped.input!
      const result = await source.input(hold.threadId, hold.tabId, version, input, AbortSignal.any([signal, held.signal, hold.owner.signal]),
        typed && sent.focus !== undefined ? sent.focus : undefined)
      if (input.kind === 'pointer' && input.type !== 'up') hold.pressed = { x: input.x, y: input.y }
      // Applied: whatever moved since (the input's own navigation, say), it reached the page.
      if (result.focus) this.focused.set(hold.tabId, { documentVersion: result.documentVersion ?? version, focus: result.focus })
      return { seq, status: 'applied', ...(result.focus ? { focus: result.focus } : {}) }
    } catch (error) {
      const after = this.focused.get(hold.tabId)?.focus
      // Control lost (taken, run out, the tab closed) is not a navigation: only the first ends what the hold may do.
      if (hold.owner.signal.aborted || held.signal.aborted || !this.live(hold)) return refused(seq, hold.ended === 'tab-closed' ? 'tab-closed' : 'not-held')
      const code = error instanceof BrowserHostTransportError ? error.code : undefined
      if (code === 'focus_changed') return refused(seq, 'focus-changed', after)
      // The page moved on under a hold that is still this device's: the input did not land on what the person saw.
      if (code === 'stale_document' || (code === 'cancelled' && !signal.aborted)) return refused(seq, 'page-changed', after)
      if (code === 'busy') return refused(seq, 'busy', after)
      return refused(seq, 'failed', after)
    } finally {
      held.done()
    }
  }

  /** The pictures the views of a hold's device and view were sent. */
  /**
   * The pictures the hold's device was sent of this browser, in any of its views: a hold that moved to a restarted view
   * still knows what the old one showed, and each is checked against the page as it is now. Another device's never.
   */
  private picturesOf(hold: Hold): Map<number, Shown> {
    const pictures = new Map<number, Shown>()
    for (const view of this.views) {
      if (view.node !== hold.node || view.scopeId !== hold.scopeId) continue
      for (const [id, shown] of view.frames) pictures.set(id, shown)
    }
    return new Map([...pictures].sort(([a], [b]) => a - b))
  }

  /**
   * An input as the native browser takes it: a tap, a scroll, typed text or one of its keys, at the page's CSS pixels
   * made relative to the page. What it cannot do is refused in plain words, never faked. No input: nothing to do.
   */
  private mapped(input: LegacyInput, viewport: BrowserHostViewport | undefined): { input?: BrowserHostInput } | { navigate: BrowserHostNavigateParams['to'] } | { refusal: LegacyRefusal } {
    const at = (): { x: number; y: number } | undefined => {
      const { x, y } = input
      if (!viewport || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return undefined
      return { x: Math.min(1, Math.max(0, x / viewport.width)), y: Math.min(1, Math.max(0, y / viewport.height)) }
    }
    const delta = (value: unknown): number => {
      const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0
      return Math.max(-BROWSER_HOST_MAX_WHEEL_DELTA, Math.min(BROWSER_HOST_MAX_WHEEL_DELTA, n))
    }
    switch (input.kind) {
      case 'click': {
        const point = at()
        return point ? { input: { kind: 'click', ...point } } : { refusal: 'page-changed' }
      }
      case 'scroll': {
        const point = at()
        if (!point) return { refusal: 'page-changed' }
        const deltaX = delta(input.deltaX)
        const deltaY = delta(input.deltaY)
        return deltaX || deltaY ? { input: { kind: 'wheel', ...point, deltaX, deltaY } } : {}
      }
      case 'type':
      case 'paste': {
        if (typeof input.text !== 'string') return { refusal: 'invalid' }
        if (!input.text) return {}
        if (input.text.length > BROWSER_HOST_MAX_INPUT_TEXT_LENGTH) return { refusal: 'too-large' }
        return { input: { kind: 'text', text: input.text } }
      }
      case 'pointer': {
        // A press held and dragged (a long press on the phone) selects text: the left button only.
        const point = at()
        if (!point) return { refusal: 'page-changed' }
        if (input.type !== 'down' && input.type !== 'move' && input.type !== 'up') return { refusal: 'invalid' }
        if (input.button !== undefined && input.button !== 'left' && input.button !== 'none') return { refusal: 'failed' }
        // A move with the button up is a hover, which the native browser does not send: nothing to do.
        if (input.type === 'move' && (typeof input.buttons !== 'number' || (input.buttons & 1) === 0)) return {}
        return { input: { kind: 'pointer', type: input.type, ...point } }
      }
      // The address bar: an address of the web, or back, forward and reload, on the page the person saw.
      case 'navigate':
        if (typeof input.url !== 'string' || input.url.length > 8192 || !isWebUrl(input.url)) return { refusal: 'invalid' }
        return this.options.source()?.navigate ? { navigate: { url: input.url } } : { refusal: 'failed' }
      case 'back':
      case 'forward':
      case 'reload':
        return this.options.source()?.navigate ? { navigate: { history: input.kind } } : { refusal: 'failed' }
      case 'key':
      case 'keys': {
        if (typeof input.key !== 'string') return { refusal: 'invalid' }
        // A key goes down and up as one press: its release has nothing left to do.
        if (input.kind === 'keys' && input.type === 'up') return KEYS.has(input.key) ? {} : { refusal: 'failed' }
        if (input.kind === 'keys' && input.type !== 'down') return { refusal: 'invalid' }
        return KEYS.has(input.key) ? { input: { kind: 'key', key: input.key as BrowserHostInputKey } } : { refusal: 'failed' }
      }
      default:
        return { refusal: 'failed' }
    }
  }

  private wakeViews(node: string, scopeId: string): void {
    for (const view of this.views) if (view.node === node && view.scopeId === scopeId) view.wake?.()
  }

  private wakeScope(scopeId: string): void {
    for (const view of this.views) if (view.scopeId === scopeId) view.wake?.()
  }

  // ---------------------------------------------------------------- the live view (`mousse.botview`)

  /**
   * A view's stream another device opened, whose first message the engine already read (it passed the gate): answers the
   * listener for its messages, that first one included. Each watch checks the scope's access.
   */
  attach(device: LegacyDevice, channel: Channel): (message: EngineMessage) => void {
    const node = this.seen(device)
    const view: View = {
      node,
      channel,
      fps: 1,
      acks: false,
      ended: false,
      peerEnded: false,
      lifetime: new AbortController(),
      renewedAt: this.now(),
      running: false,
      told: {},
      frames: new Map()
    }
    this.views.add(view)
    channel.onEnd(() => {
      view.peerEnded = true
      clearTimeout(view.linger)
      this.end(view)
    })
    let queue = Promise.resolve()
    return (message) => {
      if (message.header.t === 'ack') {
        view.seen = view.frames.get(message.header.n as number)?.tabId ?? view.seen
        if (message.header.n === view.unacked) {
          view.unacked = undefined
          view.wake?.()
        }
        return
      }
      // One watch at a time, in order: each is answered before the next is read.
      queue = queue.then(() => this.watch(view, message)).catch(() => undefined)
    }
  }

  private async watch(view: View, message: EngineMessage): Promise<void> {
    if (view.ended) return
    const watch = message.header as Partial<Watch> & Record<string, unknown>
    const named = this.options.scope.watch
    const scopeId = watch[named.key]
    try {
      if (
        watch.t !== named.t ||
        !named.isId(scopeId) ||
        !isWatchId(watch.watchId) ||
        !isCount(watch.width, 1, 10_000) ||
        !isCount(watch.fps, 1, 60) ||
        (watch.viewId !== undefined && !isWatchId(watch.viewId)) ||
        (view.scopeId !== undefined && (view.scopeId !== scopeId || view.watchId !== watch.watchId))
      )
        throw new NetError('bad_request')
      const requestedPage = parseWatchPage(watch.page)
      this.admit(view.node, scopeId)
      view.scopeId = scopeId
      view.watchId = watch.watchId
      view.viewId = watch.viewId
      view.page = requestedPage
      if (watch.viewId) {
        const viewKey = LegacyBrowsers.key(view.node, scopeId, watch.viewId)
        const held = this.holdOf(view.node, scopeId, watch.viewId)
        if (requestedPage) {
          this.viewPages.set(viewKey, requestedPage)
          // If this view already holds a tab (e.g. phone rotated), update only the holder's size.
          if (held && !samePageSize(held.page, requestedPage)) {
            held.page = requestedPage
            void this.syncTabPage(held.tabId, held.threadId)
          }
        } else {
          this.viewPages.delete(viewKey)
          if (held && held.page !== undefined) {
            held.page = undefined
            void this.syncTabPage(held.tabId, held.threadId)
          }
        }
      }
      view.fps = Math.min(LEGACY_VIEW_MAX_FPS, Math.max(1, Math.round(watch.fps)))
      view.acks ||= watch.acks === 1
      view.renewedAt = this.now()
      const { view: browser } = await this.state(view.node, scopeId, watch.viewId, view.lifetime.signal)
      if (view.ended) return
      // The answer is the viewer's whole state: updates go on from it. The picture it has stays the one it has.
      view.told = {
        ...(view.told.picture ? { picture: view.told.picture } : {}),
        ...(view.told.stalled ? { stalled: true } : {}),
        ...(browser.focus ? { focus: focusKey(browser.focus) } : {}),
        open: browser.open,
        tabs: JSON.stringify(browser.tabs),
        tabOperations: JSON.stringify(browser.tabOperations),
        control: browser.control,
        holder: browser.holder,
        loading: browser.loading,
        ...(browser.tabId ? { tabId: browser.tabId, tab: JSON.stringify(browser.tab) } : {}),
        ...(browser.viewport ? { viewport: JSON.stringify(browser.viewport) } : {}),
        ...(browser.ask ? { ask: JSON.stringify(browser.ask) } : {}),
        ...(browser.hostAsks ? { hostAsks: JSON.stringify(browser.hostAsks) } : {})
      }
      view.channel.send({ t: 'view', browser, ...(view.acks ? { acks: true } : {}) })
      if (!view.running) void this.feed(view)
      else view.wake?.()
    } catch (error) {
      if (view.ended) return
      try {
        view.channel.send({ t: 'error', error: toWireError(error) })
      } catch {
        // Gone already.
      }
      this.reset(view, error instanceof NetError ? error.code : 'refused')
    }
  }

  /** What changed for this view since it was last told, as one update; undefined when nothing did. */
  private changes(view: View, state: LegacyBrowserView): Record<string, unknown> | undefined {
    const told = view.told
    const event: Record<string, unknown> = {}
    const tabs = JSON.stringify(state.tabs)
    if (tabs !== told.tabs) {
      event.tabs = state.tabs
      told.tabs = tabs
    }
    // What the device may do changed.
    const tabOperations = JSON.stringify(state.tabOperations)
    if (tabOperations !== told.tabOperations) {
      event.tabOperations = state.tabOperations
      told.tabOperations = tabOperations
    }
    if (state.tabId !== told.tabId || JSON.stringify(state.tab) !== told.tab) {
      if (state.tabId) {
        event.tabId = state.tabId
        event.tab = state.tab
      }
      told.tabId = state.tabId
      told.tab = JSON.stringify(state.tab)
      // Focus is of a tab: the new one's is told afresh.
      told.focus = undefined
    }
    if (state.control !== told.control || state.holder !== told.holder) {
      event.control = state.control
      event.holder = state.holder
      if (state.holder === 'this-view' && told.holder !== 'this-view') told.focus = undefined
      told.control = state.control
      told.holder = state.holder
    }
    if (state.loading !== told.loading) {
      event.loading = state.loading
      told.loading = state.loading
    }
    const ask = state.ask ? JSON.stringify(state.ask) : undefined
    if (ask !== told.ask) {
      event.ask = state.ask ?? null
      told.ask = ask
    }
    const hostAsks = state.hostAsks ? JSON.stringify(state.hostAsks) : undefined
    if (hostAsks !== told.hostAsks) {
      event.hostAsks = state.hostAsks ?? []
      told.hostAsks = hostAsks
    }
    if (view.holdEnded) {
      event.holdEnded = view.holdEnded
      view.holdEnded = undefined
    }
    if (told.stalled) {
      event.live = true
      told.stalled = false
    }
    return Object.keys(event).length ? { watchId: view.watchId, ...event } : undefined
  }

  /**
   * The view's pictures: a fresh capture of the followed tab at most `fps` times a second, sent when it differs from the
   * last one sent, after the viewer acked the one before and the stream took it. Stops with the view.
   */
  private async feed(view: View): Promise<void> {
    view.running = true
    const signal = view.lifetime.signal
    const wake = (resume: () => void): void => {
      view.wake = resume
    }
    while (!view.ended) {
      const started = this.now()
      if (started - view.renewedAt > LEGACY_WATCH_LEASE_MS) return this.finish(view, 'cancelled')
      const scopeId = view.scopeId!
      if (!this.allowed(view.node, scopeId, 'use') || !this.present(scopeId)) return this.finish(view, this.present(scopeId) ? 'forbidden' : 'stream_unknown')
      if (view.acks && view.unacked !== undefined) {
        const sentAt = this.now()
        await sleep(ACK_WAIT_MS, signal, wake)
        if (view.unacked !== undefined && this.now() - sentAt >= ACK_WAIT_MS) view.unacked = undefined
        continue
      }
      let pause = 1000 / view.fps
      try {
        const { view: browser, page } = await this.state(view.node, scopeId, view.viewId, signal)
        if (view.ended) return
        let event = this.changes(view, browser)
        if (!page) {
          if (event) view.channel.send({ t: 'update', event })
          await view.channel.drained()
          pause = RETRY_MS
        } else {
          let frame: BrowserHostFrame | undefined
          try {
            if (this.typing.has(page.id)) throw new BrowserHostTransportError('busy', 'Input is on its way')
            const capture = this.source().capture(page.threadId, page.id, signal)
            this.capturing.set(page.id, capture)
            try {
              frame = await capture
            } finally {
              if (this.capturing.get(page.id) === capture) this.capturing.delete(page.id)
            }
          } catch (error) {
            if (signal.aborted) return
            // Another capture or an input of the tab is on its way, or the page moved on: the next turn takes one.
            if (
              !(error instanceof BrowserHostTransportError) ||
              (error.code !== 'busy' && error.code !== 'host_error' && error.code !== 'stale_document' && error.code !== 'empty_frame')
            ) throw error
            pause = 100
          }
          if (view.ended) return
          if (frame && (frame.tabId !== page.id || frame.documentVersion !== page.documentVersion)) frame = undefined
          if (frame?.viewport) this.viewports.set(page.id, frame.viewport)
          if (frame?.focus) this.focused.set(page.id, { documentVersion: frame.documentVersion, focus: frame.focus })
          event = { ...(event ?? { watchId: view.watchId }), ...this.pageNews(view, browser, page, frame) }
          const key = frame && `${pageKey(page.id, frame.documentVersion)}:${createHash('sha256').update(frame.data).digest('base64url')}`
          if (frame && key !== view.told.picture) {
            view.told.picture = key
            await this.picture(view, event, page, frame)
          } else if (Object.keys(event).length > 1) {
            view.channel.send({ t: 'update', event })
            await view.channel.drained()
          }
        }
      } catch (error) {
        if (signal.aborted || view.ended) return
        if (error instanceof NetError && (error.code === 'stream_unknown' || error.code === 'forbidden')) return this.finish(view, error.code)
        // The browser does not answer now: the view says it is not updating until it does.
        if (!view.told.stalled) {
          view.told.stalled = true
          try {
            view.channel.send({ t: 'update', event: { watchId: view.watchId, stalled: 'The browser on the computer isn’t answering.' } })
          } catch {
            return this.end(view)
          }
        }
        pause = RETRY_MS
      }
      const left = pause - (this.now() - started)
      if (left > 0) await sleep(left, signal, wake)
    }
  }

  /** What a capture says of the page beyond its picture: where the keyboard is (to the view that holds it) and its size. */
  private pageNews(view: View, state: LegacyBrowserView, page: BrowserHostLiveTab, frame: BrowserHostFrame | undefined): Record<string, unknown> {
    const news: Record<string, unknown> = {}
    const focus = frame?.focus
    if (state.holder === 'this-view' && focus && frame!.documentVersion === page.documentVersion && focusKey(focus) !== view.told.focus) {
      news.focus = focus
      view.told.focus = focusKey(focus)
    }
    const viewport = frame?.viewport && JSON.stringify(frame.viewport)
    if (viewport && viewport !== view.told.viewport) {
      news.viewport = frame!.viewport
      view.told.viewport = viewport
    }
    return news
  }

  /** One picture: its head carries the update and the first part, then each further part, back to back. */
  private async picture(view: View, event: Record<string, unknown>, page: BrowserHostLiveTab, frame: BrowserHostFrame): Promise<void> {
    const id = ++this.pictures
    view.frames.set(id, { tabId: page.id, documentVersion: frame.documentVersion, ...(frame.viewport ? { viewport: frame.viewport } : {}) })
    if (view.frames.size > (this.options.framesKept ?? FRAMES_KEPT)) view.frames.delete(view.frames.keys().next().value as number)
    const bytes = Buffer.from(frame.data, 'base64')
    const parts: Uint8Array[] = []
    for (let at = 0; at < bytes.length; at += LEGACY_VIEW_PART_BYTES) parts.push(bytes.subarray(at, at + LEGACY_VIEW_PART_BYTES))
    // The phone reads every picture as a JPEG, which is what the native host captures.
    const meta = { mimeType: 'image/jpeg', width: frame.width, height: frame.height, at: this.now(), id, pageKey: pageKey(page.id, frame.documentVersion) }
    if (view.acks) view.unacked = id
    else view.seen = page.id
    view.channel.send({ t: 'update', event: { ...event, frame: meta }, pieces: parts.length, n: id }, [parts[0]!])
    for (const part of parts.slice(1)) view.channel.send({ t: 'part' }, [part])
    await view.channel.drained()
  }

  private reset(view: View, reason: string): void {
    if (view.ended) return
    view.channel.reset(reason)
    this.end(view)
  }

  private end(view: View): void {
    if (view.ended) return
    view.ended = true
    this.views.delete(view)
    if (view.scopeId && view.viewId) {
      const stillWatched = [...this.views].some((other) => other.node === view.node && other.scopeId === view.scopeId && other.viewId === view.viewId)
      if (!stillWatched) this.viewPages.delete(LegacyBrowsers.key(view.node, view.scopeId, view.viewId))
    }
    view.lifetime.abort()
    view.wake?.()
    // This side's half ends too; if the other side never ends its own, the stream is reset after a while.
    try {
      view.channel.end()
      if (!view.peerEnded) {
        view.linger = setTimeout(() => {
          if (!view.peerEnded) view.channel.reset('cancelled')
        }, this.options.lingerMs ?? engineLimits().tunnelCloseLingerMs)
        view.linger.unref?.()
      }
    } catch {
      view.channel.reset('cancelled')
    }
  }

  /** Ends a view in order on its stream: why it ends (`why`: what a refusal of its device says), then the stream's FIN. */
  private finish(view: View, reason: string): void {
    if (view.ended) return
    try {
      if (view.holdEnded && view.watchId) view.channel.send({ t: 'update', event: { watchId: view.watchId, holdEnded: view.holdEnded, control: 'bot', holder: 'bot' } })
      const why = reason === 'forbidden' ? this.refusalOf(view) : undefined
      view.channel.send({ t: 'end', reason, ...(why ? { why } : {}) })
    } catch {
      this.reset(view, reason)
      return
    }
    this.end(view)
  }

  private refusalOf(view: View): ForbiddenReason | undefined {
    try {
      if (view.scopeId !== undefined) this.admit(view.node, view.scopeId)
    } catch (error) {
      return error instanceof NetError ? forbiddenReason(error.details) : undefined
    }
    return undefined
  }

  /**
   * A device's reach changed, or a bot went: each view it may no longer watch ends at once, and each hold it may no
   * longer have ends (the tab goes back to its bot).
   */
  reconcile(): void {
    for (const hold of [...this.holds.values()]) {
      if (!this.allowed(hold.node, hold.scopeId, 'full') || !this.present(hold.scopeId)) this.endHold(hold, 'expired', true)
    }
    for (const view of [...this.views]) {
      if (view.scopeId === undefined) continue
      const reason = !this.present(view.scopeId) ? 'stream_unknown' : !this.allowed(view.node, view.scopeId, 'use') ? 'forbidden' : undefined
      if (reason) this.finish(view, reason)
    }
  }

  /** A device no longer reaches this computer: its views end and its holds end at once. */
  releaseNode(node: string): void {
    for (const hold of [...this.holds.values()]) if (hold.node === node) this.endHold(hold, 'expired', true)
    for (const view of [...this.views]) if (view.node === node) this.finish(view, 'forbidden')
    for (const key of [...this.chosen.keys()]) if ((JSON.parse(key) as string[])[0] === node) this.chosen.delete(key)
    for (const key of [...this.viewPages.keys()]) if ((JSON.parse(key) as string[])[0] === node) this.viewPages.delete(key)
    this.callers.delete(node)
  }

  /** The views open now (tests). */
  get viewCount(): number {
    return this.views.size
  }

  close(): void {
    this.offScope?.()
    for (const hold of [...this.holds.values()]) this.endHold(hold, 'closed', true)
    for (const view of [...this.views]) this.reset(view, 'closed')
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/** A bot's browser, as the released phones watch and use it (`bots.browser.*` and `mousse.botview`). */
export class LegacyBotBrowsers extends LegacyBrowsers {
  constructor(options: {
    source(): LegacyBotBrowserSource | undefined
    /** Whether the bot is there; throws when it is not. */
    bot(botId: string): void
    reach?: Pick<BotReachPort, 'level' | 'canReach'> & Partial<Pick<BotReachPort, 'onChange'>>
    computer?(): string
    now?(): number
    lingerMs?: number
    framesKept?: number
  }) {
    const { bot, reach, ...rest } = options
    super({ ...rest, scope: botScope({ bot, ...(reach ? { reach } : {}) }) })
  }
}

/** Watching needs Use and the bot within the device's reach, holds Full; a bot that is not there answers alike. */
function botScope(options: Pick<ConstructorParameters<typeof LegacyBotBrowsers>[0], 'bot' | 'reach'>): LegacyScope {
  const level = (node: string): BotLevel => {
    try {
      return options.reach?.level(node) ?? 'full'
    } catch {
      return 'off'
    }
  }
  const allowed = (node: string, botId: string, wanted: 'use' | 'full'): boolean => {
    if (!options.reach) return true
    return botLevelReaches(level(node), wanted) && options.reach.canReach(botId, node)
  }
  const present = (botId: string): boolean => {
    try {
      options.bot(botId)
      return true
    } catch {
      return false
    }
  }
  return {
    watch: { t: 'watch', key: 'botId', isId: isBotId },
    owns: (source, botId, threadId) => source.owns(botId, threadId),
    admit: (node, _caller, botId) => {
      if (level(node) === 'off') throw new NetError('forbidden', "This computer doesn't let this device reach its bots.", { details: { reason: 'off' } })
      if (!allowed(node, botId, 'use') || !present(botId)) throw new NetError('stream_unknown', 'This bot is gone.')
    },
    allowed: (node, _caller, botId, wanted) => allowed(node, botId, wanted),
    present,
    ...(options.reach?.onChange ? { onChange: (listener: () => void) => options.reach!.onChange!(listener) } : {}),
    empty: 'The bot has no page open.',
    // A bot's tabs are its own runs': a device shows one, or closes one (#3170) at Full; it opens none of its own.
    tabOps: { use: ['show'], full: ['show', 'close'] }
  }
}

/** The watch type of a thread view's stream (`routed.browser.view.stream`). */
export const THREAD_VIEW_WATCH = 'browser.watch'
const isThreadId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,160}$/.test(value)

/**
 * A thread's browser, as the user's other computers and its released phones watch and use it (issue #2706): the routed
 * rows `browser.view.get`, `hold`, `send` (version 2) and `tab`, and a view stream that is a `mousse.rpc` stream of the
 * thread's lane whose first message is a `browser.watch`. Its tabs are that thread's own native tabs. Access is the
 * routed family's: watching as a `browser.view.get` call would be checked (and only a thread this computer shares),
 * holding and input as `browser.view.hold`; both read again on every watch and on each change of a device's access.
 */
export class LegacyThreadBrowsers extends LegacyBrowsers {
  constructor(options: {
    source(): LegacyBotBrowserSource | undefined
    /** Throws unless `caller` may watch `threadId` here now (`forbidden`, or `stream_unknown` for a thread not shared). */
    admit(caller: unknown, threadId: string): void
    /** Throws unless `caller` may still take and use a thread's browser here. */
    mayUse(caller: unknown): void
    /** Whether this computer still shares the thread with the user's other devices. */
    shared(threadId: string): boolean
    /** Hears every change of a device's access. */
    onChange?(listener: () => void): () => void
    computer?(): string
    now?(): number
    lingerMs?: number
    framesKept?: number
  }) {
    const { admit, mayUse, shared, onChange, ...rest } = options
    const passes = (check: () => void): boolean => {
      try {
        check()
        return true
      } catch {
        return false
      }
    }
    const admitted = (caller: unknown, threadId: string): void => {
      if (caller === undefined) throw new NetError('forbidden', 'This device has not called this computer.')
      admit(caller, threadId)
    }
    super({
      ...rest,
      scope: {
        watch: { t: THREAD_VIEW_WATCH, key: 'threadId', isId: isThreadId },
        owns: (_source, threadId, tabThreadId) => tabThreadId === threadId,
        admit: (_node, caller, threadId) => admitted(caller, threadId),
        allowed: (_node, caller, threadId, level) =>
          passes(() => admitted(caller, threadId)) && (level === 'use' || passes(() => mayUse(caller))),
        present: shared,
        ...(onChange ? { onChange } : {}),
        empty: 'The thread has no page open.',
        // A thread's tabs: show one, open one (at an address), close one, as its released phones offer them.
        tabOps: { use: [], full: ['show', 'new', 'close'] },
        opensIn: (threadId) => threadId
      }
    })
  }
}
