import {
  BROWSER_HOST_INPUT_KEYS, BROWSER_HOST_MAX_FRAME_BYTES, BROWSER_HOST_MAX_INPUT_TEXT_LENGTH,
  BROWSER_HOST_MAX_WHEEL_DELTA, parseBrowserHostInput, type BrowserHostInput, type BrowserHostInputKey
} from '../../browserHostTransport'
import { imageTypeOfBase64, isCanonicalBase64 } from '../../inlineImageData'

/** The same view and control for the browser of a thread of another computer, named by its qualified id. */
export const REMOTE_THREAD_BROWSER_METHODS = ['threads.remote.browserView', 'threads.remote.browserControl'] as const

export const MAX_REMOTE_BROWSER_TABS = 48
export const MAX_REMOTE_BROWSER_TITLE_LENGTH = 64
export const MAX_REMOTE_BROWSER_FRAME_BYTES = BROWSER_HOST_MAX_FRAME_BYTES
export const MAX_REMOTE_BROWSER_FRAME_BASE64_CHARS = Math.ceil(MAX_REMOTE_BROWSER_FRAME_BYTES / 3) * 4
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

function isPositiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max
}

export function isRemoteBrowserTabId(value: unknown): value is string {
  return typeof value === 'string' && TAB_ID_RE.test(value)
}

export const parseRemoteBrowserInput = parseBrowserHostInput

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
