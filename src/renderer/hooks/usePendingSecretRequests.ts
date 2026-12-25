import { useCallback, useEffect, useState } from 'react'
import type { SecretRequestView } from '../../shared/secretRequests'
import { isQualifiedId } from '../../shared/threadRef'
import { errorCodeOf } from '../lib/threadSetup'
import type { SecretsClient } from '../services/secretsClient'

const NONE: SecretRequestView[] = []

/**
 * The open secret cards of the thread on screen (#595). They are read from the daemon when the thread changes and
 * whenever it says that thread's cards changed. A thread another computer runs has its cards read there, through this
 * computer (`secrets.requests.list`, routed), and answered the same way; the value goes only to that computer. A bot of
 * another computer stands where a thread does, by its qualified id, with a client that asks for its cards (`BotSecretRequests`).
 *
 * `outdated`: the thread's computer runs a Mousse from before routed cards, so they are answered there
 * (`useSecretRequestsElsewhere`).
 */
export function usePendingSecretRequests(threadId: string | null | undefined, client: Pick<SecretsClient, 'requests'>, listedOpen = 0): { requests: SecretRequestView[]; outdated: boolean; refresh(): void } {
  // Each read is kept with its thread: another thread's cards are never shown or answered while this one's are read.
  const [read, setRead] = useState<{ threadId: string; requests: SecretRequestView[] } | null>(null)
  const [outdated, setOutdated] = useState(false)
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration((value) => value + 1), [])

  useEffect(() => {
    if (!threadId) {
      setRead(null)
      setOutdated(false)
      return
    }
    let live = true
    client.requests(threadId).then(
      // Each card is answered under the id this window knows the thread by: another computer's, qualified.
      (next) => { if (live) { setOutdated(false); setRead({ threadId, requests: next.map((request) => ({ ...request, threadId })) }) } },
      (error: unknown) => {
        if (!live) return
        setRead({ threadId, requests: [] })
        setOutdated(isQualifiedId(threadId) && errorCodeOf(error) === 'computer_outdated')
      }
    )
    return () => { live = false }
    // `listedOpen`: the thread's row counts its open cards (`Thread.openSecretRequests`). A change there reads them again,
    // so cards missed while the thread's computer was out of reach come back with its list.
  }, [client, threadId, generation, listedOpen])

  useEffect(() => {
    const off = window.mousse?.orchestrator?.onSecretRequestsChanged?.((payload) => {
      if ((payload.threadId ?? payload.botId) === threadId) refresh()
    })
    return () => off?.()
  }, [threadId, refresh])

  const requests = read && read.threadId === threadId ? read.requests : NONE
  return { requests, outdated, refresh }
}
