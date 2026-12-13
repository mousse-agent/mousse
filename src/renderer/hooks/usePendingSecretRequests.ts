import { useCallback, useEffect, useState } from 'react'
import type { SecretRequestView } from '../../shared/secretRequests'
import { isQualifiedId } from '../../shared/threadRef'
import { errorCodeOf } from '../lib/threadSetup'
import type { SecretsClient } from '../services/secretsClient'

/**
 * The open secret cards of the thread on screen (#595). They are read from the daemon when the thread changes and
 * whenever it says that thread's cards changed. A thread another computer runs has its cards read there, through this
 * computer (`secrets.requests.list`, routed), and answered the same way; the value goes only to that computer.
 *
 * `outdated`: the thread's computer runs a Mousse from before routed cards, so they are answered there
 * (`useSecretRequestsElsewhere`).
 */
export function usePendingSecretRequests(threadId: string | null | undefined, client: SecretsClient): { requests: SecretRequestView[]; outdated: boolean; refresh(): void } {
  const [requests, setRequests] = useState<SecretRequestView[]>([])
  const [outdated, setOutdated] = useState(false)
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration((value) => value + 1), [])

  useEffect(() => {
    if (!threadId) {
      setRequests([])
      setOutdated(false)
      return
    }
    let live = true
    client.requests(threadId).then(
      // Each card is answered under the id this window knows the thread by: another computer's, qualified.
      (next) => { if (live) { setOutdated(false); setRequests(next.map((request) => ({ ...request, threadId }))) } },
      (error: unknown) => {
        if (!live) return
        setRequests([])
        setOutdated(isQualifiedId(threadId) && errorCodeOf(error) === 'computer_outdated')
      }
    )
    return () => { live = false }
  }, [client, threadId, generation])

  useEffect(() => {
    const off = window.mousse?.orchestrator?.onSecretRequestsChanged?.((payload) => {
      if (payload.threadId === threadId) refresh()
    })
    return () => off?.()
  }, [threadId, refresh])

  return { requests, outdated, refresh }
}
