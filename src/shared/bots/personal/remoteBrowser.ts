import {
  BROWSER_HOST_INPUT_KEYS, BROWSER_HOST_MAX_FRAME_BYTES, BROWSER_HOST_MAX_INPUT_TEXT_LENGTH,
  BROWSER_HOST_MAX_WHEEL_DELTA, parseBrowserHostInput, type BrowserHostInput, type BrowserHostInputKey
} from '../../browserHostTransport'
import { imageTypeOfBase64, isCanonicalBase64 } from '../../inlineImageData'

export const REMOTE_BOT_BROWSER_VIEW_METHOD = 'bots.remote.browserView' as const
export const REMOTE_BOT_BROWSER_CONTROL_METHOD = 'bots.remote.browserControl' as const
/** The same view and control for the browser of a thread of another computer, named by its qualified id. */
export const REMOTE_THREAD_BROWSER_METHODS = ['threads.remote.browserView', 'threads.remote.browserControl'] as const

export const MAX_REMOTE_BROWSER_TABS = 48
export const MAX_REMOTE_BROWSER_TAB_ID_LENGTH = 64
export const MAX_REMOTE_BROWSER_TITLE_LENGTH = 64
export const MAX_REMOTE_BROWSER_PART_CHARS = 40 * 1024
export const MAX_REMOTE_BROWSER_FRAME_BYTES = BROWSER_HOST_MAX_FRAME_BYTES
export const MAX_REMOTE_BROWSER_FRAME_BASE64_CHARS = Math.ceil(MAX_REMOTE_BROWSER_FRAME_BYTES / 3) * 4
export const MAX_REMOTE_BROWSER_PARTS = Math.ceil(MAX_REMOTE_BROWSER_FRAME_BASE64_CHARS / MAX_REMOTE_BROWSER_PART_CHARS) + 1
export const MAX_REMOTE_BROWSER_EDGE = 8192
export const MAX_REMOTE_BROWSER_TEXT = BROWSER_HOST_MAX_INPUT_TEXT_LENGTH
export const MAX_REMOTE_BROWSER_DELTA = BROWSER_HOST_MAX_WHEEL_DELTA
export const REMOTE_BOT_BROWSER_KEYS = BROWSER_HOST_INPUT_KEYS
export type RemoteBotBrowserKey = BrowserHostInputKey
export type RemoteBotBrowserInput = BrowserHostInput

export interface RemoteBotBrowserTab {
  id: string
  title: string
}

export interface RemoteBotBrowserControl {
  epoch: number
  held: boolean
}

export type RemoteBotBrowserMimeType = 'image/jpeg' | 'image/png'

export interface RemoteBotBrowserAsk {
  requestId: string
  reason: string
}

export interface RemoteBotBrowserFrame {
  tabId: string
  mimeType: RemoteBotBrowserMimeType
  width: number
  height: number
  documentVersion: number
  data: string
  control?: RemoteBotBrowserControl
  ask?: RemoteBotBrowserAsk
}

export interface RemoteBotBrowserViewParams {
  botId: string
  tabId?: string
}

export interface RemoteBotBrowserViewResult {
  tabs: RemoteBotBrowserTab[]
  frame?: RemoteBotBrowserFrame
}

export type RemoteBotBrowserControlAction =
  | { op: 'take' | 'release' | 'close' }
  | { op: 'resume'; requestId: string }
  | { op: 'input'; input: RemoteBotBrowserInput }

export type RemoteBotBrowserControlParams = {
  botId: string
  tabId: string
  epoch: number
  documentVersion: number
} & RemoteBotBrowserControlAction

const TAB_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const REQUEST_ID_RE = /^[A-Za-z0-9:_-]{1,160}$/
const MAX_ASK_REASON_LENGTH = 500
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

export function isRemoteBrowserTabId(value: unknown): value is string {
  return typeof value === 'string' && TAB_ID_RE.test(value)
}

export function isRemoteBrowserPositiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return isPositiveInt(value, max)
}

export const parseRemoteBrowserInput = parseBrowserHostInput

export function parseRemoteBrowserAsk(value: unknown): RemoteBotBrowserAsk | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['requestId', 'reason'])) return null
  if (typeof value.requestId !== 'string' || !REQUEST_ID_RE.test(value.requestId)) return null
  if (typeof value.reason !== 'string' || value.reason.length === 0 || value.reason.length > MAX_ASK_REASON_LENGTH) return null
  return { requestId: value.requestId, reason: value.reason }
}

export function parseRemoteBrowserControl(value: unknown): RemoteBotBrowserControl | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['epoch', 'held'])) return null
  if (!isPositiveInt(value.epoch) || typeof value.held !== 'boolean') return null
  return { epoch: value.epoch, held: value.held }
}

export function parseRemoteBrowserTabs(value: unknown): RemoteBotBrowserTab[] | null {
  if (!Array.isArray(value) || value.length > MAX_REMOTE_BROWSER_TABS) return null
  const tabs: RemoteBotBrowserTab[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isPlainRecord(entry) || !hasOnlyKeys(entry, ['id', 'title'])) return null
    if (!isRemoteBrowserTabId(entry.id) || seen.has(entry.id)) return null
    if (typeof entry.title !== 'string' || Array.from(entry.title).length > MAX_REMOTE_BROWSER_TITLE_LENGTH) return null
    seen.add(entry.id)
    tabs.push({ id: entry.id, title: entry.title })
  }
  return tabs
}

export function parseRemoteBrowserControlAction(
  value: unknown
): { tabId: string; epoch: number; documentVersion: number } & RemoteBotBrowserControlAction | null {
  if (!isPlainRecord(value)) return null
  if (!isRemoteBrowserTabId(value.tabId) || !isPositiveInt(value.epoch) || !isPositiveInt(value.documentVersion)) return null
  if (value.op === 'take' || value.op === 'release' || value.op === 'close') {
    if (Object.hasOwn(value, 'input') || Object.hasOwn(value, 'requestId')) return null
    return { tabId: value.tabId, epoch: value.epoch, documentVersion: value.documentVersion, op: value.op }
  }
  if (value.op === 'resume') {
    if (Object.hasOwn(value, 'input') || typeof value.requestId !== 'string' || !REQUEST_ID_RE.test(value.requestId)) return null
    return { tabId: value.tabId, epoch: value.epoch, documentVersion: value.documentVersion, op: 'resume', requestId: value.requestId }
  }
  if (value.op === 'input') {
    if (Object.hasOwn(value, 'requestId')) return null
    const input = parseRemoteBrowserInput(value.input)
    if (!input) return null
    return { tabId: value.tabId, epoch: value.epoch, documentVersion: value.documentVersion, op: 'input', input }
  }
  return null
}

export interface RemoteBrowserFrameAssembler {
  push(chunk: unknown): boolean
  finish(raw: unknown, requestedTabId?: string): RemoteBotBrowserViewResult | null
  clear(): void
}

/**
 * Strictly reassembles ordered base64 progress chunks from `bots.browser.view` and validates final metadata,
 * part count, byte limit, canonical base64, and JPEG/PNG magic bytes. Holds chunks in memory only for the
 * lifetime of one call; always call `clear()` in a `finally` block.
 */
export function createRemoteBrowserFrameAssembler(): RemoteBrowserFrameAssembler {
  let parts: string[] = []
  let totalChars = 0
  let failed = false

  const clear = (): void => {
    parts = []
    totalChars = 0
    failed = false
  }

  return {
    push(chunk: unknown): boolean {
      if (failed) return false
      if (!isPlainRecord(chunk) || !hasOnlyKeys(chunk, ['part', 'data'])) {
        failed = true
        parts = []
        return false
      }
      if (chunk.part !== parts.length || parts.length >= MAX_REMOTE_BROWSER_PARTS) {
        failed = true
        parts = []
        return false
      }
      if (typeof chunk.data !== 'string' || chunk.data.length === 0 || chunk.data.length > MAX_REMOTE_BROWSER_PART_CHARS) {
        failed = true
        parts = []
        return false
      }
      const nextTotal = totalChars + chunk.data.length
      if (nextTotal > MAX_REMOTE_BROWSER_FRAME_BASE64_CHARS) {
        failed = true
        parts = []
        return false
      }
      parts.push(chunk.data)
      totalChars = nextTotal
      return true
    },

    finish(raw: unknown, requestedTabId?: string): RemoteBotBrowserViewResult | null {
      try {
        if (failed || !isPlainRecord(raw) || !hasOnlyKeys(raw, ['tabs', 'frame'])) return null
        const tabs = parseRemoteBrowserTabs(raw.tabs)
        if (!tabs) return null
        if (raw.frame === undefined) {
          return parts.length === 0 ? { tabs } : null
        }
        const meta = raw.frame
        if (!isPlainRecord(meta) || !hasOnlyKeys(meta, ['tabId', 'mimeType', 'width', 'height', 'documentVersion', 'parts', 'control', 'ask'])) {
          return null
        }
        if (!isRemoteBrowserTabId(meta.tabId)) return null
        if (requestedTabId !== undefined && meta.tabId !== requestedTabId) return null
        if (!tabs.some((tab) => tab.id === meta.tabId)) return null
        if (meta.mimeType !== 'image/jpeg' && meta.mimeType !== 'image/png') return null
        if (!isPositiveInt(meta.width, MAX_REMOTE_BROWSER_EDGE) || !isPositiveInt(meta.height, MAX_REMOTE_BROWSER_EDGE)) {
          return null
        }
        if (!isPositiveInt(meta.documentVersion)) return null
        if (!isPositiveInt(meta.parts, MAX_REMOTE_BROWSER_PARTS) || meta.parts !== parts.length) return null
        let control: RemoteBotBrowserControl | undefined
        if (meta.control !== undefined) {
          const parsed = parseRemoteBrowserControl(meta.control)
          if (!parsed) return null
          control = parsed
        }
        let ask: RemoteBotBrowserAsk | undefined
        if (meta.ask !== undefined) {
          const parsed = parseRemoteBrowserAsk(meta.ask)
          if (!parsed) return null
          ask = parsed
        }
        const data = parts.join('')
        if (!data || data.length > MAX_REMOTE_BROWSER_FRAME_BASE64_CHARS || !isCanonicalBase64(data)) return null
        const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
        const bytes = (data.length / 4) * 3 - padding
        if (bytes < 1 || bytes > MAX_REMOTE_BROWSER_FRAME_BYTES) return null
        if (imageTypeOfBase64(data) !== meta.mimeType) return null
        return {
          tabs,
          frame: {
            tabId: meta.tabId,
            mimeType: meta.mimeType,
            width: meta.width,
            height: meta.height,
            documentVersion: meta.documentVersion,
            data,
            ...(control ? { control } : {}),
            ...(ask ? { ask } : {})
          }
        }
      } finally {
        clear()
      }
    },

    clear
  }
}

/** Validates a fully assembled frame returned across the local IPC boundary before displaying it. */
export function isValidRemoteBrowserImageData(mimeType: unknown, data: unknown): data is string {
  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') return false
  if (typeof data !== 'string' || !data || data.length > MAX_REMOTE_BROWSER_FRAME_BASE64_CHARS || !isCanonicalBase64(data)) {
    return false
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  const bytes = (data.length / 4) * 3 - padding
  if (bytes < 1 || bytes > MAX_REMOTE_BROWSER_FRAME_BYTES) return false
  return imageTypeOfBase64(data) === mimeType
}
