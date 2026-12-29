import { useCallback, useEffect, useRef, useState } from 'react'
import type { ResponderComputer, ResponderComputerCalls, ResponderPlace } from '../../../shared/groupResponders'
import { useBotsStore } from '../../stores/botsStore'

const request = <M extends keyof ResponderComputerCalls>(method: M, input: ResponderComputerCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<ResponderComputerCalls[M][1]>
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code ?? 'failed'

type Choices = ResponderComputerCalls['groups.responders.choices'][1]

/**
 * What the computer picked (without `node`: this one) can run a Group bot on, as that computer says. An answer counts only
 * for the computer it was asked of, and only the newest one: another one's is never shown in its place.
 */
export function useGroupBotChoices({ groupId, channelId, memberId }: ResponderPlace, node: string | undefined, reachable: boolean) {
  const at = JSON.stringify([groupId, channelId, memberId, node ?? null])
  const [read, setRead] = useState<{ at: string; answer?: Choices; fresh: boolean; failed?: string }>()
  const asks = useRef(0)
  const load = useCallback(async () => {
    const ask = ++asks.current
    // What was read stays shown, but nothing is made with it until it is read again.
    setRead((before) => (before?.at === at ? { at, answer: before.answer, fresh: false } : undefined))
    if (!reachable) return
    try {
      const answer = await request('groups.responders.choices', { groupId, channelId, memberId, ...(node ? { node } : {}) })
      if (ask !== asks.current) return
      if (answer.node !== node) throw new Error('Another computer answered')
      setRead({ at, answer, fresh: true })
    } catch (error) {
      if (ask === asks.current) setRead((before) => ({ at, answer: before?.at === at ? before.answer : undefined, fresh: false, failed: codeOf(error) }))
    }
  }, [at, groupId, channelId, memberId, node, reachable])
  useEffect(() => {
    void load()
    return () => {
      asks.current++
    }
  }, [load])
  const here = read?.at === at ? read : undefined
  return { answer: here?.answer, ready: reachable && !!here?.fresh, failed: here?.failed, reload: load }
}

/** Changes when Mousse is told that one of the person's other computers came, went or changed its access. */
export const useComputersTold = () =>
  useBotsStore((s) => JSON.stringify(s.remoteComputers.map(({ node, name, offline }) => [node, name, !!offline])))

/** The person's other computers. Read on opening, and again when Mousse is told that one came, went or changed its access. */
export function useGroupBotComputers({ groupId, channelId, memberId }: ResponderPlace) {
  const [computers, setComputers] = useState<ResponderComputer[]>([])
  const [failed, setFailed] = useState(false)
  const told = useComputersTold()
  const asks = useRef(0)
  const load = useCallback(async () => {
    const ask = ++asks.current
    try {
      const answer = await request('groups.responders.computers', { groupId, channelId, memberId })
      if (ask !== asks.current) return
      setComputers(answer.computers)
      setFailed(false)
    } catch (error) {
      // An older service runs bots here alone.
      if (ask === asks.current) setFailed(codeOf(error) !== 'method_not_available')
    }
  }, [groupId, channelId, memberId])
  useEffect(() => {
    void load()
    return () => {
      asks.current++
    }
  }, [load, told])
  return { computers, failed, reload: load }
}
