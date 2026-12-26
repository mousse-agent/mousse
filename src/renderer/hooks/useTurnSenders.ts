import { useEffect, useState } from 'react'
import type { ThreadSenders } from '../../shared/people'
import type { TurnSenders } from '../chat/adapters/mousseToUI'
import { useComputersStore } from '../lib/computers'
import { levelThere } from '../lib/levelThere'

/**
 * Who sent the messages of the open thread, so the transcript can say "from <name>" on those of another device. It is
 * asked for a thread of this computer that one of them has sent in (`sentIn`, from the thread's own record), for a thread
 * of a computer (`node`) that gives this one Full, and again when `messages`, what it has sent and waiting, changes. A computer without
 * Networking, or an older one, answers an error and the messages carry no label.
 */
export function useTurnSenders(threadId: string | null | undefined, node: string | undefined, sentIn: boolean, messages: string): TurnSenders | undefined {
  const [known, setKnown] = useState<{ threadId: string; senders: TurnSenders }>()
  const full = useComputersStore((state) => {
    const there = node ? state.devices.find((device) => device.node === node)?.there : undefined
    return there !== undefined && levelThere(there) === 'full'
  })
  const ask = node ? full : sentIn
  useEffect(() => {
    if (!threadId || !ask) return
    let alive = true
    void window.mousse.platformRequest.request<ThreadSenders>('threads.senders', { threadId }).then(
      ({ senders }) => { if (alive) setKnown({ threadId, senders }) },
      () => undefined
    )
    return () => { alive = false }
  }, [threadId, ask, messages])
  return ask && known?.threadId === threadId ? known?.senders : undefined
}
