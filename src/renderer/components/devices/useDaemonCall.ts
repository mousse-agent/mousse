import { useCallback, useEffect, useRef, useState } from 'react'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { ipcErrorLine, serviceFailureLine } from '../../lib/errorText'

/** One word or several joined by `_`, `-`, `.` or `:`, in small letters: a code meant for a log, never a sentence. */
const BARE_CODE = /^[a-z0-9]+(?:[_.:-][a-z0-9]+)*$/

/** A failed call as the devices pages say it: always a sentence. A failure that is only a code goes to the log. */
export function errorText(cause: unknown): string {
  const known = serviceFailureLine(cause)
  if (known) return known
  const line = ipcErrorLine(cause)
  if (line && line !== '[object Object]' && !BARE_CODE.test(line)) return line
  console.warn('[devices] A request failed without words:', line || cause)
  return 'That didn’t work. Try again.'
}

/**
 * One daemon call at a time for a dialog: `busy` while it runs, its rejection as `error`, and
 * nothing set after the dialog unmounts. `call` resolves `{ value }`, or undefined when the call
 * failed or the dialog is gone, so callers stop there.
 */
export function useDaemonCall() {
  const alive = useRef(true)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const call = useCallback(async <T>(method: PlatformRequestMethod, params: unknown): Promise<{ value: T } | undefined> => {
    setBusy(true); setError('')
    try {
      const result = await window.mousse.platformRequest.request<T>(method, params)
      return alive.current ? { value: result } : undefined
    } catch (cause) {
      if (alive.current) setError(errorText(cause))
      return undefined
    } finally {
      if (alive.current) setBusy(false)
    }
  }, [])
  return { busy, error, setError, call, alive }
}
