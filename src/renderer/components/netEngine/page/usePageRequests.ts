import { useCallback, useMemo, useRef, useState } from 'react'
import { runningWorkOf } from '../../../../shared/bridge/workRunning'
import type { PlatformRequestMethod } from '../../../../shared/platform'
import { joinErrorWords } from '../../../lib/netDevices'
import { errorText } from '../../devices/useDaemonCall'
import { showToast } from '../../ui/Toast'
import type { PageApi } from './pageApi'
import type { RunningAsk } from './RunningDialog'

/** A failure that needs no words on the page: the old networking's lapsed pass is told by its own note. */
const TOLD_ELSEWHERE = 'bad_delegation'

/**
 * The requests of the page: one at a time, its last failure in plain words, and everything read again after each.
 * `asking`: a change of a device's access that waits for what becomes of the threads it runs here (`RunningDialog`).
 */
export function usePageRequests(
  reload: () => void,
  nameOf: (node: string) => string
): Pick<PageApi, 'busy' | 'act' | 'change' | 'attempt'> & { error: string; asking?: RunningAsk } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState<RunningAsk>()
  const names = useRef(nameOf)
  names.current = nameOf
  const act = useCallback(
    async (method: PlatformRequestMethod, params: Record<string, unknown>): Promise<unknown> => {
      setBusy(true)
      setError('')
      const send = (sent: Record<string, unknown>) =>
        window.mousse.platformRequest.request(method, sent)
      try {
        if (method !== 'bridge.policy') return (await send(params)) ?? true
        try {
          return (await send({ ...params, running: 'ask' })) ?? true
        } catch (cause) {
          const work = runningWorkOf(cause)
          if (!work) throw cause
          const running = await new Promise<Parameters<RunningAsk['onChoose']>[0]>((onChoose) =>
            setAsking({
              name: names.current(String(params.node)),
              work,
              off: params.blocked === true,
              onChoose
            })
          )
          setAsking(undefined)
          return running && ((await send({ ...params, running })) ?? true)
        }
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
      if ((await act(call.method, call.params)) === undefined) return false
      showToast({
        key: 'devices-change',
        message,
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
    () => ({ busy, error, asking, act, change, attempt }),
    [busy, error, asking, act, change, attempt]
  )
}
