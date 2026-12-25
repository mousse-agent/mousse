import { useEffect, useMemo, useState } from 'react'
import type { MessageSenders } from '../../shared/bridge/deviceActivity'
import type { PeopleView } from '../../shared/people'
import type { TurnSenders } from '../chat/adapters/mousseToUI'
import { isMe, personOf, usePeople } from '../lib/people'

/**
 * The turns another device sent, by run id, from the daemon's answer: whose they are when they are somebody else's, or
 * which of my devices. Anything else reads as none.
 */
export function turnSendersFrom(answer: Partial<MessageSenders> | undefined, people?: PeopleView): TurnSenders {
  const senders: Record<string, TurnSenders[string]> = {}
  for (const [runId, who] of Object.entries(answer?.runs ?? {})) {
    if (typeof who?.name !== 'string' || !who.name) continue
    const person = personOf(people, [who.node])
    senders[runId] = { device: who.name, ...(person && !isMe(person.id) ? { person: person.name } : {}) }
  }
  return senders
}

/**
 * Which turns of the open thread came from another device, so the transcript can say "from <name>". It is asked only
 * for a thread of this computer that one of them has sent in (`sentIn`, from the thread's own record), and again when
 * the thread has more turns. A computer without Networking, or an older daemon, answers an error and the turns carry no
 * label.
 */
export function useTurnSenders(threadId: string | null | undefined, sentIn: boolean, turns: number): TurnSenders | undefined {
  const [known, setKnown] = useState<{ threadId: string; answer: MessageSenders }>()
  const { people } = usePeople(undefined, sentIn)
  useEffect(() => {
    if (!threadId || !sentIn) return
    let alive = true
    void window.mousse.platformRequest.request<MessageSenders>('bridge.messageSenders', { threadId }).then(
      (answer) => { if (alive) setKnown({ threadId, answer }) },
      () => undefined
    )
    return () => { alive = false }
  }, [threadId, sentIn, turns])
  const answer = sentIn && known?.threadId === threadId ? known?.answer : undefined
  return useMemo(() => answer && turnSendersFrom(answer, people), [answer, people])
}
