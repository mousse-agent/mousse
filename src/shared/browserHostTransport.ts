import { imageTypeOfBase64, isCanonicalBase64 } from './inlineImageData'
import { isWebUrl, type BrowserSession, type NativeBrowserTab } from './nativeBrowser'

/**
 * Local-only MMS <-> Electron main browser host transport contract.
 *
 * Uses the existing authenticated local MMS socket/pipe:
 * - MMS pushes typed requests and cancellations to the bound local GUI main connection
 *   over a non-replayed `connection_event` (`BROWSER_HOST_CONNECTION_EVENT`).
 * - Electron main attaches, detaches, and sends typed responses via local profile-scoped
 *   domain RPCs (`BROWSER_HOST_METHODS`), guarded by an opt-in GUI-only capability
 *   (`BROWSER_HOST_CAPABILITY`) never requested by renderer window sessions or exposed
 *   over Bridge/Net.
 */

export const BROWSER_HOST_CAPABILITY = 'browser.host.v1'
export const BROWSER_HOST_CONNECTION_EVENT = 'browser.host.message' as const

export const BROWSER_HOST_METHODS = [
  'browser.host.attach',
  'browser.host.detach',
  'browser.host.respond',
  'browser.host.control'
] as const

/** Maximum concurrent in-flight host requests per profile (matches connection_event pending cap); more wait their turn. */
export const BROWSER_HOST_MAX_PENDING_REQUESTS = 8
/** Default timeout for a single browser host request before cancelling it. */
export const BROWSER_HOST_DEFAULT_TIMEOUT_MS = 15_000
/** Maximum live tabs returned in one listTabs snapshot. */
export const BROWSER_HOST_MAX_TABS = 256
/** The most tabs agents, and the pages they use, keep open in one browser: a thread's, or a bot's across its threads. */
export const AGENT_TABS_MAX = 12
/** Maximum serialized UTF-8 byte length of non-frame `browser.host.respond` payloads. */
export const BROWSER_HOST_MAX_RESPONSE_BYTES = 256 * 1024
/** Maximum raw encoded bytes of one captured remote frame (fits inside DomainHandlerRegistry 512 KiB limit as base64). */
export const BROWSER_HOST_MAX_FRAME_BYTES = 320 * 1024
/** Maximum base64 characters for `BROWSER_HOST_MAX_FRAME_BYTES`. */
export const BROWSER_HOST_MAX_FRAME_BASE64_CHARS = Math.ceil(BROWSER_HOST_MAX_FRAME_BYTES / 3) * 4
/** Maximum serialized UTF-8 byte length of a `captureFrame` `browser.host.respond` payload. */
export const BROWSER_HOST_MAX_FRAME_RESPONSE_BYTES = 460 * 1024
/** Maximum pixel edge of a captured frame. */
export const BROWSER_HOST_MAX_FRAME_EDGE = 8192
/** Bounded deduplication window of processed request IDs per host session on the client. */
export const BROWSER_HOST_MAX_SEEN_REQUEST_IDS = 512
export const BROWSER_HOST_MAX_URL_LENGTH = 8192
export const BROWSER_HOST_MAX_TITLE_LENGTH = 1024
export const BROWSER_HOST_MAX_ERROR_MESSAGE_LENGTH = 1000
export const BROWSER_HOST_MAX_INPUT_TEXT_LENGTH = 1024
export const BROWSER_HOST_MAX_WHEEL_DELTA = 10_000
/** Maximum character length of bounded visible page text returned by `readPage` / `captureFrame`. */
export const BROWSER_HOST_MAX_PAGE_TEXT_CHARS = 4_000
/** Maximum length of a human-handoff ask message shown in the panel/PiP/phone. */
export const BROWSER_TAB_ASK_MAX_LENGTH = 500
/** Maximum recent download records carried in one frame/input metadata payload. */
export const BROWSER_DOWNLOAD_MAX_RECORDS = 8
/** Maximum character length of a saved download path in metadata. */
export const BROWSER_DOWNLOAD_MAX_PATH_LENGTH = 4096

export const BROWSER_HOST_INPUT_KEYS = [
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Delete'
] as const
export type BrowserHostInputKey = (typeof BROWSER_HOST_INPUT_KEYS)[number]

/** Narrow typed input actions accepted by the local Electron browser host. */
export type BrowserHostInput =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'text'; text: string }
  | { kind: 'key'; key: BrowserHostInputKey }
  /** The left button pressed, moved while held, or released at a point: a press held and dragged selects text. */
  | { kind: 'pointer'; type: 'down' | 'move' | 'up'; x: number; y: number }

/** A live native tab reported by Electron main for the bound profile. */
export interface BrowserHostLiveTab extends NativeBrowserTab {
  documentVersion: number
  threadId: string
  /** Requested http(s) URL while a main-frame navigation is pending and differs from `url`. */
  pendingUrl?: string
  /** Who opened the tab, or for a page's own new tab whoever was using that page. */
  openedBy: BrowserTabOpener
  /** Counts the pages the tab has shown: a load that is refused or becomes a download is none. */
  pageCount: number
  /** The tab is on screen in this computer's window. */
  onScreen?: true
  /** Its page was unloaded to save memory: it loads again once it is read, captured or shown. */
  unloaded?: true
}

export type BrowserTabOpener = 'agent' | 'person'

export type BrowserHostFrameMimeType = 'image/jpeg' | 'image/png'

export const BROWSER_HOST_IMAGE_STATUSES = ['ok', 'unavailable', 'empty', 'timeout', 'changed', 'failed'] as const
export type BrowserHostImageStatus = (typeof BROWSER_HOST_IMAGE_STATUSES)[number]

/** What kind of field has the keyboard in a tab's page: only its kind, never its value, name or label. */
export const BROWSER_HOST_FOCUS_KINDS = ['text', 'password', 'textarea', 'contenteditable', 'none'] as const
export type BrowserHostFocusKind = (typeof BROWSER_HOST_FOCUS_KINDS)[number]

/**
 * The field that has the keyboard in a tab. `generation` rises with every focus change and every new document, so text
 * typed for one generation is refused (`focus_changed`) once it has moved on.
 */
export interface BrowserHostFocus {
  kind: BrowserHostFocusKind
  generation: number
}

/** The page's size in CSS pixels that a frame shows whole. */
export interface BrowserHostViewport {
  width: number
  height: number
}

/** One fresh captured frame of a live tab, tagged with its document version for stale input rejection. */
export interface BrowserHostFrame {
  tabId: string
  threadId: string
  documentVersion: number
  mimeType: BrowserHostFrameMimeType
  /** Canonical base64 of the encoded image bytes. */
  data: string
  width: number
  height: number
  /** The page's size in CSS pixels it shows, when main knows it. */
  viewport?: BrowserHostViewport
  /** Where the keyboard was as it was taken, when main could read it. */
  focus?: BrowserHostFocus
  /** Downloads the page started: how many so far, the last one's file name, and saved/failed details when available. */
  downloads?: BrowserHostDownloads
  /** Bounded visible page text read in an isolated world (no input/password values), when requested with `observe`. */
  text?: string
  /** True when `text` was truncated at `BROWSER_HOST_MAX_PAGE_TEXT_CHARS`. */
  textTruncated?: boolean
  /** Committed URL when requested with `observe`. */
  url?: string
  /** Current page title when requested with `observe`. */
  title?: string
  /** Requested http(s) URL while a main-frame navigation is pending and differs from the committed URL. */
  pendingUrl?: string
  /** Whether the tab's page was still loading when read. */
  loading?: boolean
}

/** Bounded visible text snapshot of a live tab, without a picture (for no-image models or failed captures). */
export interface BrowserHostPageSnapshot {
  tabId: string
  threadId: string
  documentVersion: number
  url: string
  pendingUrl?: string
  title: string
  loading: boolean
  text: string
  textTruncated?: boolean
  downloads?: BrowserHostDownloads
}

export type BrowserHostDownloadStatus = 'saved' | 'cancelled' | 'failed'

export interface BrowserHostDownloadRecord {
  name: string
  status: BrowserHostDownloadStatus
  path?: string
  size?: number
  error?: string
}

export interface BrowserHostDownloads {
  count: number
  last: string
  status?: BrowserHostDownloadStatus
  path?: string
  size?: number
  error?: string
  recent?: BrowserHostDownloadRecord[]
}

export type BrowserHostListTabsParams = Record<string, never>

export interface BrowserHostOpenTabParams {
  threadId: string
  session: BrowserSession
  openedBy: BrowserTabOpener
  url?: string
  /** Absolute directory on this computer where the tab saves downloads without a Save dialog. */
  downloadDir?: string
}

export interface BrowserHostCaptureFrameParams {
  threadId: string
  tabId: string
  /** Agent observations only: wait briefly for loading content and include bounded visible text. Omitted for remote streaming. */
  observe?: true
}

export interface BrowserHostReadPageParams {
  threadId: string
  tabId: string
}

export interface BrowserHostSendInputParams {
  threadId: string
  tabId: string
  documentVersion: number
  input: BrowserHostInput
  /** For `text` only: the focus generation it was typed for. Main refuses it whole (`focus_changed`) once that moved on. */
  focus?: number
  /**
   * For `text` only: the text is a saved sign-in password for this origin. Main types it only into the focused password
   * field of a page on exactly this origin (`sign_in_refused` otherwise, nothing typed), clears that field if the page
   * later shows it as plain text, and never reports it back.
   */
  signIn?: string
}

export interface BrowserHostSendInputResult {
  tabId: string
  threadId: string
  documentVersion: number
  /** Where the keyboard is after the input, when main could read it. */
  focus?: BrowserHostFocus
  /** Downloads the page started, if any. */
  downloads?: BrowserHostDownloads
}

export interface BrowserHostCloseTabParams {
  threadId: string
  tabId: string
}

/**
 * A person at another device goes to an address in a tab they hold, or back, forward or reloads it, or an agent loads its
 * next page in its own tab (`navigate`): only on the page they saw (`documentVersion`), and only a web address.
 */
export interface BrowserHostNavigateParams {
  threadId: string
  tabId: string
  documentVersion: number
  to: { url: string } | { history: 'back' | 'forward' | 'reload' }
}

/** Bounds for a phone's requested CSS viewport (`setPageSize`), matching master's `WATCHED_BROWSER_PAGE`. */
export const BROWSER_HOST_PAGE_BOUNDS = {
  min: { width: 320, height: 240 },
  max: { width: 3840, height: 2160 },
  maxScale: 2,
  maxPicture: { width: 3840, height: 2160 }
} as const

/** The CSS viewport and device scale factor a phone asks the tab to lay out at while it holds control. */
export interface BrowserHostPageSize {
  width: number
  height: number
  scale: number
}

/** Clamps a phone's requested CSS viewport and scale into `BROWSER_HOST_PAGE_BOUNDS` (quarter-step scale >= 1). */
export function clampBrowserHostPageSize(asked: { width?: unknown; height?: unknown; scale?: unknown }): BrowserHostPageSize | null {
  const positive = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  const width = positive(asked.width)
  const height = positive(asked.height)
  if (width === undefined || height === undefined) return null
  const bounds = BROWSER_HOST_PAGE_BOUNDS
  const w = Math.round(Math.min(bounds.max.width, Math.max(bounds.min.width, width)))
  const h = Math.round(Math.min(bounds.max.height, Math.max(bounds.min.height, height)))
  const ratio = Math.min(positive(asked.scale) ?? 1, bounds.maxScale, bounds.maxPicture.width / w, bounds.maxPicture.height / h)
  return { width: w, height: h, scale: Math.max(1, Math.floor(ratio * 4) / 4) }
}

/** Parses a `BrowserHostPageSize` carried over the host transport. */
export function parseBrowserHostPageSize(value: unknown): BrowserHostPageSize | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['width', 'height', 'scale'])) return null
  if (typeof value.width !== 'number' || !Number.isSafeInteger(value.width) || value.width < BROWSER_HOST_PAGE_BOUNDS.min.width || value.width > BROWSER_HOST_PAGE_BOUNDS.max.width) return null
  if (typeof value.height !== 'number' || !Number.isSafeInteger(value.height) || value.height < BROWSER_HOST_PAGE_BOUNDS.min.height || value.height > BROWSER_HOST_PAGE_BOUNDS.max.height) return null
  if (typeof value.scale !== 'number' || !Number.isFinite(value.scale) || value.scale < 1 || value.scale > BROWSER_HOST_PAGE_BOUNDS.maxScale) return null
  return { width: value.width, height: value.height, scale: value.scale }
}

/** Lays `tabId` out at the holding phone's CSS size and scale, or restores the desktop layout when `page` is null. */
export interface BrowserHostSetPageSizeParams {
  threadId: string
  tabId: string
  page: BrowserHostPageSize | null
}

/** A bot's browser session (shared by its threads) or a thread's own, by what names its partition. */
export type BrowserHostForgottenSession = { kind: 'bot'; botId: string } | { kind: 'thread'; threadId: string }

export interface BrowserHostForgetSessionParams {
  session: BrowserHostForgottenSession
  /** Also erase its site data (cookies, storage, cache): the bot or thread is gone for good. Otherwise its tabs close only. */
  erase: boolean
}

export interface BrowserHostRequestMap {
  listTabs: {
    params: BrowserHostListTabsParams
    result: { tabs: BrowserHostLiveTab[] }
  }
  openTab: {
    params: BrowserHostOpenTabParams
    result: { tab: BrowserHostLiveTab }
  }
  captureFrame: {
    params: BrowserHostCaptureFrameParams
    result: { frame: BrowserHostFrame }
  }
  readPage: {
    params: BrowserHostReadPageParams
    result: { page: BrowserHostPageSnapshot }
  }
  sendInput: {
    params: BrowserHostSendInputParams
    result: { input: BrowserHostSendInputResult }
  }
  closeTab: {
    params: BrowserHostCloseTabParams
    result: { closed: { tabId: string } }
  }
  navigate: {
    params: BrowserHostNavigateParams
    /** `left` is false when the page objected to being left (unsaved input), so the tab still shows it. */
    result: { navigated: { tabId: string; left: boolean } }
  }
  setPageSize: {
    params: BrowserHostSetPageSizeParams
    result: { sized: { tabId: string } }
  }
  forgetSession: {
    params: BrowserHostForgetSessionParams
    result: { forgotten: { tabs: number } }
  }
}

export type BrowserHostOp = keyof BrowserHostRequestMap
export type BrowserHostResult = BrowserHostRequestMap[BrowserHostOp]['result']

export const BROWSER_HOST_ERROR_CODES = [
  'no_host',
  'host_disconnected',
  'unauthorized_thread',
  'stale_document',
  'empty_frame',
  /** Text sent for a focus generation that moved on: none of it was typed. */
  'focus_changed',
  /** A saved password whose field is not the focused password field of its own site: nothing was typed. */
  'sign_in_refused',
  'invalid_request',
  'busy',
  'cancelled',
  'timeout',
  'host_error'
] as const
export type BrowserHostErrorCode = (typeof BROWSER_HOST_ERROR_CODES)[number]

export interface BrowserHostErrorPayload {
  code: BrowserHostErrorCode
  message: string
}

export type BrowserHostRequestMessage = {
  [Op in BrowserHostOp]: {
    kind: 'request'
    hostSessionId: string
    requestId: string
    op: Op
    params: BrowserHostRequestMap[Op]['params']
  }
}[BrowserHostOp]

/**
 * Who controls a live tab, as main is told: nobody (`idle`), an agent's run, the agent waiting on a person to act
 * (`asked`, with `asks`), a person (`person`; `lease` names the desktop surface of this host session that holds it,
 * absent for a person on another device; `interrupted` when a run waits for them to give it back), `paused` after the
 * person who interrupted a run left, or `closed`. Never names a run or a remote connection.
 */
export type BrowserTabHolder = 'idle' | 'agent' | 'asked' | 'person' | 'paused' | 'closed'

export interface BrowserHostTabControl {
  tabId: string
  epoch: number
  holder: BrowserTabHolder
  lease?: string
  interrupted?: true
  /** What the agent asked a person to do in this tab when `holder === 'asked'`. */
  asks?: string
}

/** Messages pushed from MMS -> Electron main over `connection_event`. Never sequenced or replayed. */
export type BrowserHostDownstreamMessage =
  | BrowserHostRequestMessage
  | { kind: 'target'; hostSessionId: string; threadId: string; tabId: string | null; homeThreadId?: string }
  | ({ kind: 'control'; hostSessionId: string } & BrowserHostTabControl)
  | {
      kind: 'cancel'
      hostSessionId: string
      requestId: string
      reason?: string
    }

export interface BrowserHostAttachResult {
  hostSessionId: string
  profileId: string
  profileEpoch: number
}

export interface BrowserHostDetachParams {
  hostSessionId?: string
}

/**
 * A person at a desktop surface of this host takes a tab over or hands it back (`browser.host.control`), or the surface
 * went away (`end`: its window page closed, reloaded or changed profile), which leaves a run it interrupted paused.
 * `lease` names the surface for this host session; `epoch` is the control epoch the person's surface last showed.
 * `open` comes before the surface opens a tab of `threadId`: an erase still waiting for its browser session runs first,
 * and a failed one refuses the open. `used` says the person pressed or typed on a page nobody else's hold kept them off:
 * it takes a free tab for them, and never changes who has any other. `gone` is no person's: a page closed its own tab.
 */
export type BrowserHostControlParams =
  | { hostSessionId: string; lease: string; op: 'take' | 'release'; threadId: string; tabId: string; epoch: number; documentVersion: number }
  | { hostSessionId: string; lease: string; op: 'used'; threadId: string; tabId: string; documentVersion: number }
  | { hostSessionId: string; lease: string; op: 'closed'; threadId: string; tabId: string }
  | { hostSessionId: string; lease: string; op: 'open'; threadId: string }
  | { hostSessionId: string; op: 'gone' }
  | { hostSessionId: string; lease: string; op: 'end' }

export interface BrowserHostControlResult {
  control?: BrowserHostTabControl
  /** Download folder for `op: 'open'`, resolved authoritatively by MMS. */
  downloadDir?: string
}

export type BrowserHostRespondParams =
  | {
      hostSessionId: string
      requestId: string
      ok: true
      result: BrowserHostResult
    }
  | {
      hostSessionId: string
      requestId: string
      ok: false
      error: BrowserHostErrorPayload
    }

/** Typed failure for browser host transport requests on both MMS and main sides. */
export class BrowserHostTransportError extends Error {
  constructor(
    readonly code: BrowserHostErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'BrowserHostTransportError'
  }
}

const HOST_SESSION_ID_RE = /^bh_[A-Za-z0-9_-]{8,64}$/
const LEASE_RE = /^bl_[A-Za-z0-9_-]{8,64}$/
const HOLDERS: ReadonlySet<string> = new Set<BrowserTabHolder>(['idle', 'agent', 'asked', 'person', 'paused', 'closed'])
const REQUEST_ID_RE = /^br_[A-Za-z0-9_-]{8,64}$/
const ERROR_CODE_SET: ReadonlySet<string> = new Set(BROWSER_HOST_ERROR_CODES)
const INPUT_KEY_SET: ReadonlySet<string> = new Set(BROWSER_HOST_INPUT_KEYS)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return false
  }
  return true
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return false
  }
  return true
}

function isPositiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max
}

function isUnitCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function isWheelDelta(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    Math.abs(value) <= BROWSER_HOST_MAX_WHEEL_DELTA
  )
}

export function isValidDocumentVersion(value: unknown): value is number {
  return isPositiveInt(value)
}

export function parseBrowserHostInput(value: unknown): BrowserHostInput | null {
  if (!isPlainRecord(value)) return null
  switch (value.kind) {
    case 'click':
      if (!hasOnlyKeys(value, ['kind', 'x', 'y']) || !isUnitCoord(value.x) || !isUnitCoord(value.y)) return null
      return { kind: 'click', x: value.x, y: value.y }
    case 'wheel':
      if (
        !hasOnlyKeys(value, ['kind', 'x', 'y', 'deltaX', 'deltaY']) ||
        !isUnitCoord(value.x) ||
        !isUnitCoord(value.y) ||
        !isWheelDelta(value.deltaX) ||
        !isWheelDelta(value.deltaY)
      ) {
        return null
      }
      return { kind: 'wheel', x: value.x, y: value.y, deltaX: value.deltaX, deltaY: value.deltaY }
    case 'text':
      if (
        !hasOnlyKeys(value, ['kind', 'text']) ||
        typeof value.text !== 'string' ||
        value.text.length === 0 ||
        value.text.length > BROWSER_HOST_MAX_INPUT_TEXT_LENGTH
      ) {
        return null
      }
      return { kind: 'text', text: value.text }
    case 'key':
      if (!hasOnlyKeys(value, ['kind', 'key']) || typeof value.key !== 'string' || !INPUT_KEY_SET.has(value.key)) {
        return null
      }
      return { kind: 'key', key: value.key as BrowserHostInputKey }
    case 'pointer':
      if (!hasOnlyKeys(value, ['kind', 'type', 'x', 'y']) || (value.type !== 'down' && value.type !== 'move' && value.type !== 'up') ||
        !isUnitCoord(value.x) || !isUnitCoord(value.y)) {
        return null
      }
      return { kind: 'pointer', type: value.type, x: value.x, y: value.y }
    default:
      return null
  }
}

const FOCUS_KIND_SET: ReadonlySet<string> = new Set(BROWSER_HOST_FOCUS_KINDS)

/** A sign-in page's origin as a saved password names it: http(s), with no path, user name or trailing slash. */
export function isSignInOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > BROWSER_HOST_MAX_URL_LENGTH) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value
  } catch {
    return false
  }
}

/** A focus generation: a whole number from 0. */
export function isValidFocusGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseBrowserHostFocus(value: unknown): BrowserHostFocus | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['kind', 'generation'])) return null
  if (typeof value.kind !== 'string' || !FOCUS_KIND_SET.has(value.kind) || !isValidFocusGeneration(value.generation)) return null
  return { kind: value.kind as BrowserHostFocusKind, generation: value.generation }
}

const DOWNLOAD_STATUSES: ReadonlySet<string> = new Set<BrowserHostDownloadStatus>(['saved', 'cancelled', 'failed'])

function parseDownloadRecord(value: unknown): BrowserHostDownloadRecord | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['name', 'status', 'path', 'size', 'error'])) return null
  if (typeof value.name !== 'string' || value.name.length > 255) return null
  if (typeof value.status !== 'string' || !DOWNLOAD_STATUSES.has(value.status)) return null
  if (value.path !== undefined && (typeof value.path !== 'string' || value.path.length === 0 || value.path.length > BROWSER_DOWNLOAD_MAX_PATH_LENGTH || value.path.includes('\0'))) return null
  if (value.size !== undefined && (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0)) return null
  if (value.error !== undefined && (typeof value.error !== 'string' || value.error.length > 256)) return null
  return {
    name: value.name,
    status: value.status as BrowserHostDownloadStatus,
    ...(value.path !== undefined ? { path: value.path } : {}),
    ...(value.size !== undefined ? { size: value.size } : {}),
    ...(value.error !== undefined ? { error: value.error } : {})
  }
}

function parseDownloads(value: unknown): BrowserHostDownloads | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['count', 'last', 'status', 'path', 'size', 'error', 'recent'])) return null
  if (!isPositiveInt(value.count) || typeof value.last !== 'string' || value.last.length > 255) return null
  if (value.status !== undefined && (typeof value.status !== 'string' || !DOWNLOAD_STATUSES.has(value.status))) return null
  if (value.path !== undefined && (typeof value.path !== 'string' || value.path.length === 0 || value.path.length > BROWSER_DOWNLOAD_MAX_PATH_LENGTH || value.path.includes('\0'))) return null
  if (value.size !== undefined && (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0)) return null
  if (value.error !== undefined && (typeof value.error !== 'string' || value.error.length > 256)) return null
  let recent: BrowserHostDownloadRecord[] | undefined
  if (value.recent !== undefined) {
    if (!Array.isArray(value.recent) || value.recent.length > BROWSER_DOWNLOAD_MAX_RECORDS) return null
    recent = []
    for (const item of value.recent) {
      const parsed = parseDownloadRecord(item)
      if (!parsed) return null
      recent.push(parsed)
    }
  }
  return {
    count: value.count,
    last: value.last,
    ...(value.status !== undefined ? { status: value.status as BrowserHostDownloadStatus } : {}),
    ...(value.path !== undefined ? { path: value.path } : {}),
    ...(value.size !== undefined ? { size: value.size } : {}),
    ...(value.error !== undefined ? { error: value.error } : {}),
    ...(recent ? { recent } : {})
  }
}

function isValidDownloadDir(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= BROWSER_DOWNLOAD_MAX_PATH_LENGTH && !value.includes('\0')
}

function parseForgottenSession(value: unknown): BrowserHostForgottenSession | null {
  if (!isPlainRecord(value)) return null
  if (value.kind === 'bot' && hasOnlyKeys(value, ['kind', 'botId']) && isValidLocalThreadId(value.botId)) return { kind: 'bot', botId: value.botId }
  if (value.kind === 'thread' && hasOnlyKeys(value, ['kind', 'threadId']) && isValidLocalThreadId(value.threadId)) return { kind: 'thread', threadId: value.threadId }
  return null
}

function parseViewport(value: unknown): BrowserHostViewport | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['width', 'height'])) return null
  if (!isPositiveInt(value.width, BROWSER_HOST_MAX_FRAME_EDGE) || !isPositiveInt(value.height, BROWSER_HOST_MAX_FRAME_EDGE)) return null
  return { width: value.width, height: value.height }
}

export function isValidHostSessionId(value: unknown): value is string {
  return typeof value === 'string' && HOST_SESSION_ID_RE.test(value)
}

/** A desktop surface's control lease (`bl_...`), minted by main per window page. */
export function isValidBrowserLease(value: unknown): value is string {
  return typeof value === 'string' && LEASE_RE.test(value)
}

export function parseBrowserHostTabControl(value: unknown): BrowserHostTabControl | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['kind', 'hostSessionId', 'tabId', 'epoch', 'holder', 'lease', 'interrupted', 'asks'])) return null
  if (!isValidBrowserTabId(value.tabId) || !isPositiveInt(value.epoch) || typeof value.holder !== 'string' || !HOLDERS.has(value.holder)) return null
  if (value.lease !== undefined && (value.holder !== 'person' || !isValidBrowserLease(value.lease))) return null
  if (value.interrupted !== undefined && (value.holder !== 'person' || value.interrupted !== true)) return null
  if (value.asks !== undefined && (value.holder !== 'asked' || typeof value.asks !== 'string' || value.asks.length === 0 || value.asks.length > BROWSER_TAB_ASK_MAX_LENGTH)) return null
  return {
    tabId: value.tabId,
    epoch: value.epoch,
    holder: value.holder as BrowserTabHolder,
    ...(value.lease !== undefined ? { lease: value.lease } : {}),
    ...(value.interrupted ? { interrupted: true as const } : {}),
    ...(value.asks !== undefined ? { asks: value.asks } : {})
  }
}

/** `browser.host.control` params from main, checked field by field. */
export function parseBrowserHostControlParams(value: unknown): BrowserHostControlParams | null {
  if (!isPlainRecord(value) || !isValidHostSessionId(value.hostSessionId)) return null
  if (value.op === 'gone') return hasOnlyKeys(value, ['profileId', 'hostSessionId', 'op']) ? { hostSessionId: value.hostSessionId, op: 'gone' } : null
  if (!isValidBrowserLease(value.lease)) return null
  if (value.op === 'end') {
    if (!hasOnlyKeys(value, ['profileId', 'hostSessionId', 'lease', 'op'])) return null
    return { hostSessionId: value.hostSessionId, lease: value.lease, op: 'end' }
  }
  if (value.op === 'open') {
    if (!hasOnlyKeys(value, ['profileId', 'hostSessionId', 'lease', 'op', 'threadId']) || !isValidLocalThreadId(value.threadId)) return null
    return { hostSessionId: value.hostSessionId, lease: value.lease, op: 'open', threadId: value.threadId }
  }
  if (value.op === 'closed') {
    if (!hasOnlyKeys(value, ['profileId', 'hostSessionId', 'lease', 'op', 'threadId', 'tabId']) ||
      !isValidLocalThreadId(value.threadId) || !isValidBrowserTabId(value.tabId)) return null
    return { hostSessionId: value.hostSessionId, lease: value.lease, op: 'closed', threadId: value.threadId, tabId: value.tabId }
  }
  if (value.op === 'used') {
    if (!hasOnlyKeys(value, ['profileId', 'hostSessionId', 'lease', 'op', 'threadId', 'tabId', 'documentVersion']) ||
      !isValidLocalThreadId(value.threadId) || !isValidBrowserTabId(value.tabId) || !isValidDocumentVersion(value.documentVersion)) return null
    return { hostSessionId: value.hostSessionId, lease: value.lease, op: 'used', threadId: value.threadId, tabId: value.tabId, documentVersion: value.documentVersion }
  }
  if (value.op !== 'take' && value.op !== 'release') return null
  if (!hasOnlyKeys(value, ['profileId', 'hostSessionId', 'lease', 'op', 'threadId', 'tabId', 'epoch', 'documentVersion'])) return null
  if (!isValidLocalThreadId(value.threadId) || !isValidBrowserTabId(value.tabId) || !isPositiveInt(value.epoch) || !isValidDocumentVersion(value.documentVersion)) return null
  return { hostSessionId: value.hostSessionId, lease: value.lease, op: value.op, threadId: value.threadId, tabId: value.tabId, epoch: value.epoch, documentVersion: value.documentVersion }
}

export function isValidBrowserHostRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_RE.test(value)
}

export function isValidLocalThreadId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes(':')
}

export function isValidBrowserTabId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
}

export function isValidBrowserHostErrorCode(value: unknown): value is BrowserHostErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value)
}

export function parseBrowserHostLiveTab(value: unknown): BrowserHostLiveTab | null {
  if (!isPlainRecord(value)) return null
  if (
    !hasOnlyKeys(value, [
      'id',
      'url',
      'title',
      'loading',
      'canGoBack',
      'canGoForward',
      'documentVersion',
      'openerId',
      'tied',
      'threadId',
      'pendingUrl',
      'openedBy',
      'pageCount',
      'onScreen',
      'unloaded'
    ])
  ) {
    return null
  }
  if (!isPositiveInt(value.documentVersion) || !isValidBrowserTabId(value.id)) return null
  if (
    typeof value.url !== 'string' ||
    value.url.length > BROWSER_HOST_MAX_URL_LENGTH ||
    (value.url !== '' && !isWebUrl(value.url))
  ) {
    return null
  }
  if (
    value.pendingUrl !== undefined &&
    (typeof value.pendingUrl !== 'string' || value.pendingUrl.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(value.pendingUrl))
  ) {
    return null
  }
  if (typeof value.title !== 'string' || value.title.length > BROWSER_HOST_MAX_TITLE_LENGTH) return null
  if (
    typeof value.loading !== 'boolean' ||
    typeof value.canGoBack !== 'boolean' ||
    typeof value.canGoForward !== 'boolean'
  ) {
    return null
  }
  if (value.openerId !== undefined && !isValidBrowserTabId(value.openerId)) return null
  if (!isValidLocalThreadId(value.threadId)) return null
  if (!isTabOpener(value.openedBy) || !isPositiveInt(value.pageCount) || (value.onScreen !== undefined && value.onScreen !== true) ||
    (value.unloaded !== undefined && value.unloaded !== true) ||
    (value.tied !== undefined && value.tied !== true)) return null
  return {
    id: value.id,
    url: value.url,
    title: value.title,
    loading: value.loading,
    canGoBack: value.canGoBack,
    canGoForward: value.canGoForward,
    ...(value.openerId !== undefined ? { openerId: value.openerId } : {}),
    ...(value.tied ? { tied: true as const } : {}),
    ...(value.pendingUrl !== undefined ? { pendingUrl: value.pendingUrl } : {}),
    documentVersion: value.documentVersion,
    threadId: value.threadId,
    openedBy: value.openedBy,
    pageCount: value.pageCount,
    ...(value.onScreen ? { onScreen: true as const } : {}),
    ...(value.unloaded ? { unloaded: true as const } : {})
  }
}

function isTabOpener(value: unknown): value is BrowserTabOpener {
  return value === 'agent' || value === 'person'
}

export function parseBrowserHostFrame(value: unknown): BrowserHostFrame | null {
  if (!isPlainRecord(value)) return null
  if (!hasOnlyKeys(value, ['tabId', 'threadId', 'documentVersion', 'mimeType', 'data', 'width', 'height', 'viewport', 'focus', 'downloads', 'text', 'textTruncated', 'url', 'title', 'pendingUrl', 'loading'])) {
    return null
  }
  const downloads = value.downloads === undefined ? undefined : parseDownloads(value.downloads)
  if (downloads === null) return null
  const viewport = value.viewport === undefined ? undefined : parseViewport(value.viewport)
  const focus = value.focus === undefined ? undefined : parseBrowserHostFocus(value.focus)
  if (viewport === null || focus === null) return null
  if (value.text !== undefined && (typeof value.text !== 'string' || value.text.length > BROWSER_HOST_MAX_PAGE_TEXT_CHARS)) return null
  if (value.textTruncated !== undefined && typeof value.textTruncated !== 'boolean') return null
  if (value.url !== undefined && (typeof value.url !== 'string' || value.url.length > BROWSER_HOST_MAX_URL_LENGTH || (value.url !== '' && !isWebUrl(value.url)))) return null
  if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > BROWSER_HOST_MAX_TITLE_LENGTH)) return null
  if (value.pendingUrl !== undefined && (typeof value.pendingUrl !== 'string' || value.pendingUrl.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(value.pendingUrl))) return null
  if (value.loading !== undefined && typeof value.loading !== 'boolean') return null
  if (!isValidBrowserTabId(value.tabId) || !isValidLocalThreadId(value.threadId)) return null
  if (!isPositiveInt(value.documentVersion)) return null
  if (value.mimeType !== 'image/jpeg' && value.mimeType !== 'image/png') return null
  if (!isPositiveInt(value.width, BROWSER_HOST_MAX_FRAME_EDGE) || !isPositiveInt(value.height, BROWSER_HOST_MAX_FRAME_EDGE)) {
    return null
  }
  if (
    typeof value.data !== 'string' ||
    value.data.length === 0 ||
    value.data.length > BROWSER_HOST_MAX_FRAME_BASE64_CHARS ||
    !isCanonicalBase64(value.data)
  ) {
    return null
  }
  const padding = value.data.endsWith('==') ? 2 : value.data.endsWith('=') ? 1 : 0
  const bytes = (value.data.length / 4) * 3 - padding
  if (bytes < 1 || bytes > BROWSER_HOST_MAX_FRAME_BYTES) return null
  if (imageTypeOfBase64(value.data) !== value.mimeType) return null
  return {
    tabId: value.tabId,
    threadId: value.threadId,
    documentVersion: value.documentVersion,
    mimeType: value.mimeType,
    data: value.data,
    width: value.width,
    height: value.height,
    ...(viewport ? { viewport } : {}),
    ...(focus ? { focus } : {}),
    ...(downloads ? { downloads } : {}),
    ...(value.text !== undefined ? { text: value.text } : {}),
    ...(value.textTruncated !== undefined ? { textTruncated: value.textTruncated } : {}),
    ...(value.url !== undefined ? { url: value.url } : {}),
    ...(value.title !== undefined ? { title: value.title } : {}),
    ...(value.pendingUrl !== undefined ? { pendingUrl: value.pendingUrl } : {}),
    ...(value.loading !== undefined ? { loading: value.loading } : {})
  }
}

export function parseBrowserHostPageSnapshot(value: unknown): BrowserHostPageSnapshot | null {
  if (!isPlainRecord(value)) return null
  if (!hasOnlyKeys(value, ['tabId', 'threadId', 'documentVersion', 'url', 'pendingUrl', 'title', 'loading', 'text', 'textTruncated', 'downloads'])) {
    return null
  }
  const downloads = value.downloads === undefined ? undefined : parseDownloads(value.downloads)
  if (downloads === null) return null
  if (!isValidBrowserTabId(value.tabId) || !isValidLocalThreadId(value.threadId) || !isPositiveInt(value.documentVersion)) return null
  if (typeof value.url !== 'string' || value.url.length > BROWSER_HOST_MAX_URL_LENGTH || (value.url !== '' && !isWebUrl(value.url))) return null
  if (value.pendingUrl !== undefined && (typeof value.pendingUrl !== 'string' || value.pendingUrl.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(value.pendingUrl))) return null
  if (typeof value.title !== 'string' || value.title.length > BROWSER_HOST_MAX_TITLE_LENGTH) return null
  if (typeof value.loading !== 'boolean') return null
  if (typeof value.text !== 'string' || value.text.length > BROWSER_HOST_MAX_PAGE_TEXT_CHARS) return null
  if (value.textTruncated !== undefined && typeof value.textTruncated !== 'boolean') return null
  return {
    tabId: value.tabId,
    threadId: value.threadId,
    documentVersion: value.documentVersion,
    url: value.url,
    ...(value.pendingUrl !== undefined ? { pendingUrl: value.pendingUrl } : {}),
    title: value.title,
    loading: value.loading,
    text: value.text,
    ...(value.textTruncated !== undefined ? { textTruncated: value.textTruncated } : {}),
    ...(downloads ? { downloads } : {})
  }
}

type OpParsers = {
  [Op in BrowserHostOp]: {
    parseParams: (raw: unknown) => BrowserHostRequestMap[Op]['params'] | null
    resultKey: keyof BrowserHostRequestMap[Op]['result']
    maxResponseBytes: number
    parseResult: (raw: unknown) => BrowserHostRequestMap[Op]['result'] | null
  }
}

const OP_PARSERS: OpParsers = {
  listTabs: {
    parseParams: (raw) => (isPlainRecord(raw) && Object.keys(raw).length === 0 ? {} : null),
    resultKey: 'tabs',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['tabs']) || !Array.isArray(raw.tabs) || raw.tabs.length > BROWSER_HOST_MAX_TABS) {
        return null
      }
      const tabs: BrowserHostLiveTab[] = []
      for (const item of raw.tabs) {
        const parsed = parseBrowserHostLiveTab(item)
        if (!parsed) return null
        tabs.push(parsed)
      }
      return { tabs }
    }
  },
  openTab: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'session', 'openedBy', 'url', 'downloadDir'])) return null
      if (!isValidLocalThreadId(raw.threadId) || !isPlainRecord(raw.session) || !isTabOpener(raw.openedBy)) return null
      let session: BrowserSession
      if (raw.session.kind === 'thread' && hasOnlyKeys(raw.session, ['kind'])) session = { kind: 'thread' }
      else if (raw.session.kind === 'bot' && hasOnlyKeys(raw.session, ['kind', 'botId']) && isValidLocalThreadId(raw.session.botId)) {
        session = { kind: 'bot', botId: raw.session.botId }
      } else return null
      if (raw.url !== undefined && (typeof raw.url !== 'string' || raw.url.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(raw.url))) {
        return null
      }
      if (raw.downloadDir !== undefined && !isValidDownloadDir(raw.downloadDir)) return null
      return {
        threadId: raw.threadId,
        session,
        openedBy: raw.openedBy,
        ...(raw.url !== undefined ? { url: raw.url } : {}),
        ...(raw.downloadDir !== undefined ? { downloadDir: raw.downloadDir } : {})
      }
    },
    resultKey: 'tab',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['tab'])) return null
      const tab = parseBrowserHostLiveTab(raw.tab)
      return tab ? { tab } : null
    }
  },
  captureFrame: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'tabId', 'observe'])) return null
      if (!isValidLocalThreadId(raw.threadId) || !isValidBrowserTabId(raw.tabId)) return null
      if (raw.observe !== undefined && raw.observe !== true) return null
      return { threadId: raw.threadId, tabId: raw.tabId, ...(raw.observe ? { observe: true as const } : {}) }
    },
    resultKey: 'frame',
    maxResponseBytes: BROWSER_HOST_MAX_FRAME_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['frame'])) return null
      const frame = parseBrowserHostFrame(raw.frame)
      return frame ? { frame } : null
    }
  },
  readPage: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'tabId'])) return null
      if (!isValidLocalThreadId(raw.threadId) || !isValidBrowserTabId(raw.tabId)) return null
      return { threadId: raw.threadId, tabId: raw.tabId }
    },
    resultKey: 'page',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['page'])) return null
      const page = parseBrowserHostPageSnapshot(raw.page)
      return page ? { page } : null
    }
  },
  sendInput: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'tabId', 'documentVersion', 'input', 'focus', 'signIn'])) return null
      if (!isValidLocalThreadId(raw.threadId) || !isValidBrowserTabId(raw.tabId) || !isPositiveInt(raw.documentVersion)) {
        return null
      }
      const input = parseBrowserHostInput(raw.input)
      if (!input) return null
      // A focus check goes with text alone.
      if (raw.focus !== undefined && (input.kind !== 'text' || !isValidFocusGeneration(raw.focus))) return null
      if (raw.signIn !== undefined && (input.kind !== 'text' || !isSignInOrigin(raw.signIn))) return null
      return { threadId: raw.threadId, tabId: raw.tabId, documentVersion: raw.documentVersion, input,
        ...(raw.focus !== undefined ? { focus: raw.focus } : {}), ...(raw.signIn !== undefined ? { signIn: raw.signIn } : {}) }
    },
    resultKey: 'input',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['input']) || !isPlainRecord(raw.input)) return null
      const input = raw.input
      if (
        !hasOnlyKeys(input, ['tabId', 'threadId', 'documentVersion', 'focus', 'downloads']) ||
        !isValidBrowserTabId(input.tabId) ||
        !isValidLocalThreadId(input.threadId) ||
        !isPositiveInt(input.documentVersion)
      ) {
        return null
      }
      const focus = input.focus === undefined ? undefined : parseBrowserHostFocus(input.focus)
      const downloads = input.downloads === undefined ? undefined : parseDownloads(input.downloads)
      if (focus === null || downloads === null) return null
      return {
        input: {
          tabId: input.tabId,
          threadId: input.threadId,
          documentVersion: input.documentVersion,
          ...(focus ? { focus } : {}),
          ...(downloads ? { downloads } : {})
        }
      }
    }
  },
  closeTab: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'tabId'])) return null
      if (!isValidLocalThreadId(raw.threadId) || !isValidBrowserTabId(raw.tabId)) return null
      return { threadId: raw.threadId, tabId: raw.tabId }
    },
    resultKey: 'closed',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['closed']) || !isPlainRecord(raw.closed)) return null
      if (!hasOnlyKeys(raw.closed, ['tabId']) || !isValidBrowserTabId(raw.closed.tabId)) return null
      return { closed: { tabId: raw.closed.tabId } }
    }
  },
  navigate: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'tabId', 'documentVersion', 'to']) || !isPlainRecord(raw.to)) return null
      if (!isValidLocalThreadId(raw.threadId) || !isValidBrowserTabId(raw.tabId) || !isValidDocumentVersion(raw.documentVersion)) return null
      const to = raw.to
      if (hasOnlyKeys(to, ['url']) && typeof to.url === 'string' && to.url.length <= BROWSER_HOST_MAX_URL_LENGTH && isWebUrl(to.url))
        return { threadId: raw.threadId, tabId: raw.tabId, documentVersion: raw.documentVersion, to: { url: to.url } }
      if (hasOnlyKeys(to, ['history']) && (to.history === 'back' || to.history === 'forward' || to.history === 'reload'))
        return { threadId: raw.threadId, tabId: raw.tabId, documentVersion: raw.documentVersion, to: { history: to.history } }
      return null
    },
    resultKey: 'navigated',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['navigated']) || !isPlainRecord(raw.navigated)) return null
      if (!hasOnlyKeys(raw.navigated, ['tabId', 'left']) || !isValidBrowserTabId(raw.navigated.tabId) || typeof raw.navigated.left !== 'boolean') return null
      return { navigated: { tabId: raw.navigated.tabId, left: raw.navigated.left } }
    }
  },
  setPageSize: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['threadId', 'tabId', 'page'])) return null
      if (!isValidLocalThreadId(raw.threadId) || !isValidBrowserTabId(raw.tabId)) return null
      if (raw.page === null) return { threadId: raw.threadId, tabId: raw.tabId, page: null }
      const page = parseBrowserHostPageSize(raw.page)
      return page ? { threadId: raw.threadId, tabId: raw.tabId, page } : null
    },
    resultKey: 'sized',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['sized']) || !isPlainRecord(raw.sized)) return null
      if (!hasOnlyKeys(raw.sized, ['tabId']) || !isValidBrowserTabId(raw.sized.tabId)) return null
      return { sized: { tabId: raw.sized.tabId } }
    }
  },
  forgetSession: {
    parseParams: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['session', 'erase']) || typeof raw.erase !== 'boolean') return null
      const session = parseForgottenSession(raw.session)
      return session ? { session, erase: raw.erase } : null
    },
    resultKey: 'forgotten',
    maxResponseBytes: BROWSER_HOST_MAX_RESPONSE_BYTES,
    parseResult: (raw) => {
      if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['forgotten']) || !isPlainRecord(raw.forgotten)) return null
      const tabs = raw.forgotten.tabs
      if (!hasOnlyKeys(raw.forgotten, ['tabs']) || typeof tabs !== 'number' || !Number.isSafeInteger(tabs) || tabs < 0) return null
      return { forgotten: { tabs } }
    }
  }
}

export function parseBrowserHostResult(
  value: unknown
): { op: BrowserHostOp; maxResponseBytes: number; result: BrowserHostResult } | null {
  if (!isPlainRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1) return null
  const key = keys[0]
  for (const op of Object.keys(OP_PARSERS) as BrowserHostOp[]) {
    const spec = OP_PARSERS[op]
    if (spec.resultKey !== key) continue
    const result = spec.parseResult(value)
    return result ? { op, maxResponseBytes: spec.maxResponseBytes, result } : null
  }
  return null
}

export function parseBrowserHostDownstreamMessage(value: unknown): BrowserHostDownstreamMessage | null {
  if (!isPlainRecord(value)) return null
  if (value.kind === 'target') {
    if (!hasOnlyKeys(value, ['kind', 'hostSessionId', 'threadId', 'tabId', 'homeThreadId']) ||
      !isValidHostSessionId(value.hostSessionId) || !isValidLocalThreadId(value.threadId) ||
      (value.tabId !== null && !isValidBrowserTabId(value.tabId)) ||
      (value.homeThreadId !== undefined && !isValidLocalThreadId(value.homeThreadId))) return null
    return { kind: 'target', hostSessionId: value.hostSessionId, threadId: value.threadId, tabId: value.tabId,
      ...(value.homeThreadId ? { homeThreadId: value.homeThreadId } : {}) }
  }
  if (value.kind === 'control') {
    if (!isValidHostSessionId(value.hostSessionId)) return null
    const control = parseBrowserHostTabControl(value)
    return control ? { kind: 'control', hostSessionId: value.hostSessionId, ...control } : null
  }
  if (!isValidHostSessionId(value.hostSessionId) || !isValidBrowserHostRequestId(value.requestId)) {
    return null
  }
  if (value.kind === 'cancel') {
    if (!hasOnlyKeys(value, ['kind', 'hostSessionId', 'requestId', 'reason'])) return null
    if (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > 256)) {
      return null
    }
    return {
      kind: 'cancel',
      hostSessionId: value.hostSessionId,
      requestId: value.requestId,
      ...(value.reason !== undefined ? { reason: value.reason } : {})
    }
  }
  if (value.kind === 'request') {
    if (!hasOnlyKeys(value, ['kind', 'hostSessionId', 'requestId', 'op', 'params'])) return null
    if (typeof value.op !== 'string' || !Object.prototype.hasOwnProperty.call(OP_PARSERS, value.op)) return null
    const op = value.op as BrowserHostOp
    const params = OP_PARSERS[op].parseParams(value.params)
    if (!params) return null
    return {
      kind: 'request',
      hostSessionId: value.hostSessionId,
      requestId: value.requestId,
      op,
      params
    } as BrowserHostRequestMessage
  }
  return null
}
