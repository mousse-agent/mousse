import { useCallback, useMemo, useState } from 'react'
import type { PlatformRequestMethod } from '../../../../shared/platform'
import { joinErrorWords } from '../../../lib/netDevices'
import { errorText } from '../../devices/useDaemonCall'
import { showToast } from '../../ui/Toast'
import type { PageApi } from './pageApi'

/** A failure that needs no words on the page: the old networking's lapsed pass is told by its own note. */
const TOLD_ELSEWHERE = 'bad_delegation'

/** The requests of the page: one at a time, its last failure in plain words, and everything read again after each. */
export function usePageRequests(reload: () => void): Pick<PageApi, 'busy' | 'act' | 'fail' | 'change' | 'attempt'> & { error: string } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = useCallback(
    async (method: PlatformRequestMethod, params: Record<string, unknown>): Promise<unknown> => {
      setBusy(true)
      setError('')
      try {
        return (await window.mousse.platformRequest.request(method, params)) ?? true
      } catch (cause) {
        const failure = cause as { code?: unknown; details?: unknown; message?: unknown }
        if (method === 'net.join.retry') setError(joinErrorWords(failure))
        else if (failure?.code !== TOLD_ELSEWHERE) setError(errorText(cause))
        return undefined
      } finally {
        setBusy(false)
        reload()
      }
    },
    [reload]
  )
  const change = useCallback<PageApi['change']>(
    async (message, call, undo) => {
      const answer = await act(call.method, call.params)
      if (answer === undefined) return false
      const said = typeof message === 'string' ? message : message(answer)
      if (said)
        showToast({
          key: 'devices-change',
          message: said,
          ...(undo
            ? { action: { label: 'Undo', run: () => void act(undo.method, undo.params) } }
            : {})
        })
      return true
    },
    [act]
  )
  const attempt = useCallback<PageApi['attempt']>(
    async ({ method, params }) => {
      try {
        await window.mousse.platformRequest.request(method, params)
        return undefined
      } catch (cause) {
        return errorText(cause)
      } finally {
        reload()
      }
    },
    [reload]
  )
  return useMemo(
    () => ({ busy, error, act, fail: setError, change, attempt }),
    [busy, error, act, change, attempt]
  )
}
