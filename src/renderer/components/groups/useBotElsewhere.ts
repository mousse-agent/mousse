import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Responder, ResponderComputerCalls } from '../../../shared/groupResponders'
import type { GroupView } from '../../stores/groupsStore'
import { useComputersTold } from './useGroupBotChoices'
import { runsOn, type GroupResponders } from './useGroupResponders'

type Found = ResponderComputerCalls['groups.responders.find'][1]

/**
 * A bot of this person that another of their computers runs, with the same controls as one that runs here (`responders`):
 * each goes to that computer, never to this one instead. It is asked for when `wanted`, and again only when the Group
 * changed, a change was made, or Mousse is told that a computer came, went, changed its access or changed a bot. Never by
 * time.
 */
export function useBotElsewhere(view: GroupView, botId: string, wanted: boolean, responders: GroupResponders) {
  const { groupId, myMemberId: memberId, revision } = view.group
  const { channelId } = view.channel
  const at = JSON.stringify([groupId, channelId, memberId, botId, responders.listed?.account])
  const told = useComputersTold()
  const [read, setRead] = useState<{ at: string; found?: Found; failed?: true }>()
  const asks = useRef(0)
  const load = useCallback(async () => {
    const ask = ++asks.current
    if (!wanted) return setRead(undefined)
    let found: Found | undefined
    try {
      found = (await window.mousse.platformRequest.request('groups.responders.find' as never, { groupId, channelId, memberId, botId } as never)) as Found
    } catch (error) {
      // An older service knows of no other computer.
      if ((error as { code?: string } | null)?.code === 'method_not_available') found = {}
    }
    if (ask !== asks.current) return
    setRead((before) => {
      if (!found) return { at, failed: true, found: before?.at === at ? before.found : undefined }
      // One that only went offline still runs it: what it said stays in sight, and nothing can be changed. One that this
      // person has no access to any more shows nothing.
      const last = before?.at === at ? before.found : undefined
      const home = last?.bot?.computer
      const gone = !found.bot && home && found.unchecked?.find((c) => c.node === home.id && c.offline)
      return { at, found: gone ? { ...last, bot: { ...last!.bot!, computer: { ...home, offline: true } } } : found }
    })
  }, [at, wanted, groupId, channelId, memberId, botId])
  useEffect(() => {
    void load()
    return () => {
      asks.current++
    }
  }, [load, revision, told])
  // A word that comes during a read starts another one, and only the newest answer counts.
  useEffect(() => {
    if (!wanted) return
    return (window.mousse as Partial<typeof window.mousse> | undefined)?.chats?.onGroupBotsChanged?.(({ node }) => {
      if (node) void load()
    })
  }, [load, wanted])

  const here = wanted && read?.at === at ? read : undefined
  const found = here?.found
  const account = responders.listed?.account
  const listed = useMemo(() => {
    if (!found?.bot || !account) return
    const providers = found.providers ?? []
    const models = providers.flatMap(({ instanceId, label, models }) =>
      instanceId ? models.map((m) => ({ instanceId, model: m.id, label: label + ' · ' + m.label })) : [])
    return { account, providers, models, bots: [found.bot] }
  }, [found, account])

  const remote = listed && {
    ...responders,
    listed,
    reload: load as unknown as GroupResponders['reload'],
    save: async (...sent: Parameters<GroupResponders['save']>) => {
      const done = await responders.save(sent[0], sent[1], runsOn(listed.bots[0]!, listed.account))
      if (done !== 'closed') void load()
      return done
    },
    pause: (bot: Responder) => responders.pause(bot).then(load),
    resume: (bot: Responder) => responders.resume(bot).then(load)
  } satisfies GroupResponders
  return {
    remote,
    looking: wanted && !here,
    failed: !!here?.failed,
    unchecked: found?.bot ? [] : (found?.unchecked ?? []),
    reload: load
  }
}
