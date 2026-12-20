import type { Thread } from './types'

/**
 * User-controlled thread hiding: keeps a thread out of the default sidebar without stopping running work.
 * - `until`: hidden until an absolute ISO timestamp, then wakes on its own (including on next daemon start).
 * - `until_reply`: hidden until a turn completes or asks for input/approval, or the user sends a message.
 * - `forever`: hidden until the user unhides it or sends a message.
 */
export type ThreadHide =
  | { mode: 'until'; until: string }
  | { mode: 'until_reply' }
  | { mode: 'forever' }

export type HideDurationPreset = '1h' | '4h' | '1d' | '1w'

export const HIDE_DURATION_PRESETS: readonly { id: HideDurationPreset; label: string; ms: number }[] = [
  { id: '1h', label: 'For 1 hour', ms: 60 * 60 * 1000 },
  { id: '4h', label: 'For 4 hours', ms: 4 * 60 * 60 * 1000 },
  { id: '1d', label: 'For 1 day', ms: 24 * 60 * 60 * 1000 },
  { id: '1w', label: 'For 1 week', ms: 7 * 24 * 60 * 60 * 1000 }
]

export const MIN_HIDE_MS = 60 * 1000
export const MAX_HIDE_MS = 365 * 24 * 60 * 60 * 1000

export function hideUntilAfter(ms: number, now = Date.now()): ThreadHide {
  return { mode: 'until', until: new Date(now + ms).toISOString() }
}

export function isThreadUserHidden(
  thread: Pick<Thread, 'hide'>,
  now = Date.now()
): boolean {
  const hide = thread.hide
  if (!hide) return false
  if (hide.mode === 'forever' || hide.mode === 'until_reply') return true
  if (hide.mode === 'until') {
    const at = Date.parse(hide.until)
    return Number.isFinite(at) && at > now
  }
  return false
}

export function isThreadHiddenAny(
  thread: { hide?: ThreadHide; hidden?: boolean },
  now = Date.now()
): boolean {
  return Boolean(thread.hidden) || isThreadUserHidden(thread, now)
}

export function hideRefusal(hide: unknown, now = Date.now()): string | undefined {
  if (!hide || typeof hide !== 'object' || Array.isArray(hide)) {
    return 'hide must be an object or null'
  }
  const value = hide as Record<string, unknown>
  const keys = Object.keys(value)
  if (value.mode === 'until') {
    if (keys.some((key) => key !== 'mode' && key !== 'until')) {
      return 'hide with mode "until" accepts only mode and until'
    }
    if (typeof value.until !== 'string') return 'hide.until must be an ISO time'
    const at = Date.parse(value.until)
    if (!Number.isFinite(at) || new Date(at).toISOString() !== value.until) {
      return 'hide.until must be an ISO time'
    }
    if (at - now < MIN_HIDE_MS) return 'Hide duration must be at least a minute'
    if (at - now > MAX_HIDE_MS) return 'Hide duration can be at most a year'
    return undefined
  }
  if (value.mode === 'until_reply' || value.mode === 'forever') {
    if (keys.some((key) => key !== 'mode')) {
      return `hide with mode "${value.mode}" takes no extra fields`
    }
    return undefined
  }
  return 'hide.mode must be "until", "until_reply", or "forever"'
}

export function parseThreadHide(raw: unknown): ThreadHide | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (value.mode === 'forever' && Object.keys(value).length === 1) return { mode: 'forever' }
  if (value.mode === 'until_reply' && Object.keys(value).length === 1) return { mode: 'until_reply' }
  if (
    value.mode === 'until' &&
    typeof value.until === 'string' &&
    Object.keys(value).every((key) => key === 'mode' || key === 'until') &&
    Number.isFinite(Date.parse(value.until))
  ) {
    return { mode: 'until', until: value.until }
  }
  return undefined
}

export function hideUntilLabel(hide: ThreadHide | undefined, now = Date.now()): string {
  if (!hide || hide.mode === 'forever') return 'Hidden'
  if (hide.mode === 'until_reply') return 'Hidden until reply'
  const left = Date.parse(hide.until) - now
  if (!Number.isFinite(left) || left <= 0) return 'Hidden'
  const minutes = Math.ceil(left / 60_000)
  if (minutes < 60) return `Hidden for ${minutes}m`
  const hours = Math.round(left / 3_600_000)
  if (hours < 48) return `Hidden for ${hours}h`
  const days = Math.round(left / 86_400_000)
  return `Hidden for ${days}d`
}
