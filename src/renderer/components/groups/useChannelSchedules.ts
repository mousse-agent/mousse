import { useCallback, useEffect, useRef, useState } from 'react'
import type { RollupCalls, RollupSchedule, RollupScheduleChange } from '../../../shared/groupRollups'
import { CHANNEL_SCHEDULE_REFUSED, type ChannelSchedule, type ChannelScheduleCalls, type ChannelScheduleChange } from '../../../shared/groupSchedules'
import { settled, useGroupsStore, type GroupView } from '../../stores/groupsStore'

type Failure = { code?: string; message?: string } | null
type Calls = ChannelScheduleCalls & RollupCalls
const request = <M extends keyof Calls>(method: M, input: Calls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<Calls[M][1]>

/** The service said what became of a change. Anything else (a timeout, a lost connection) leaves it unknown. */
const answered = (code?: string) =>
  settled(code) || code === CHANNEL_SCHEDULE_REFUSED || code === 'not_found' || code === 'unprotected' || code === 'method_not_available'

function why(error: Failure) {
  const code = error?.code
  if (code === CHANNEL_SCHEDULE_REFUSED && error?.message) return error.message
  if (code === 'not_found') return 'This schedule isn’t here any more.'
  if (code === 'stale_revision') return 'This schedule changed. Close this and open it again.'
  if (code === 'access_denied') return 'You can’t post in this channel.'
  if (code === 'unprotected') return 'Schedules need secure storage on this computer. Check that it’s available and unlocked.'
  if (code === 'invalid_params') return 'Check your choices and try again.'
  return 'Can’t check this Group right now. Try again.'
}

/** `unanswered`: whether it was saved is not known, so the next try must send exactly the same. */
export type ScheduleOutcome = 'saved' | { error: string; unanswered: boolean }

/** One kind of schedule: how it is read and saved, and whether one already is what a change asked for. */
type Kind<S, C> = {
  list: (place: ChannelScheduleCalls['groups.schedules.list'][0]) => Promise<{ account: string; schedules: S[]; others?: true }>
  save: (change: C) => Promise<unknown>
  same: (one: S, change: C) => boolean
}
const sameTime = ({ when: a }: Pick<ChannelSchedule, 'when'>, { when: b }: Pick<ChannelSchedule, 'when'>) =>
  JSON.stringify([a.days, a.time, a.timeZone]) === JSON.stringify([b.days, b.time, b.timeZone])
const QUESTIONS: Kind<ChannelSchedule, ChannelScheduleChange> = {
  list: (place) => request('groups.schedules.list', place),
  save: (change) => request('groups.schedules.save', change),
  same: (a, b) => a.botId === b.botId && a.text === b.text && sameTime(a, b)
}
const ROLLUPS: Kind<RollupSchedule, RollupScheduleChange> = {
  list: (place) => request('groups.rollups.schedules', place),
  save: (change) => request('groups.rollups.schedule', change),
  same: (a, b) => a.instanceId === b.instanceId && a.model === b.model && String(a.from ?? '') === String(b.from ?? '') && sameTime(a, b)
}
export const useChannelSchedules = (view: GroupView) => useSchedules(view, QUESTIONS)
export const useRollupSchedules = (view: GroupView) => useSchedules(view, ROLLUPS)

/** This person's schedules of the channel shown. Read when it opens and when the Groups or the connection changed (a run posted, say), never on a timer. */
function useSchedules<S extends { id: string }, C extends { change?: { id: string } }>(view: GroupView, kind: Kind<S, C>) {
  const { groupId, myMemberId: memberId, revision } = view.group
  const { channelId } = view.channel
  const online = useGroupsStore((s) => s.online)
  const [read, setRead] = useState<{ at: string; listed?: { account: string; schedules: S[]; others?: true } }>()
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<{ at: string; text: string } | null>(null)
  const at = JSON.stringify([groupId, channelId, memberId])
  const shown = useRef<string | null>(at)
  const asks = useRef(0)
  useEffect(() => {
    shown.current = at
    return () => {
      shown.current = null
    }
  }, [at])

  const load = useCallback(async () => {
    const ask = ++asks.current
    try {
      const listed = await kind.list({ groupId, channelId, memberId })
      // An answer for another channel, or one that a later read has overtaken, is not shown.
      if (shown.current !== at || ask !== asks.current) return
      setRead({ at, listed })
      return listed
    } catch {
      // What was read stays: an answer that did not come says nothing about the schedules.
    }
  }, [at, groupId, channelId, memberId, kind])
  useEffect(() => {
    void load()
  }, [load, revision, online])
  useEffect(() => window.mousse.chats?.onGroupsChanged?.(() => void load()), [load])

  const listed = read?.at === at ? read.listed : undefined

  async function save(change: C): Promise<ScheduleOutcome> {
    let failure: Failure = null
    try {
      await kind.save(change)
    } catch (error) {
      failure = (error ?? {}) as Failure
    }
    const now = await load()
    if (!failure) return 'saved'
    // An earlier try whose answer was lost had changed it already.
    if (failure.code === 'stale_revision' && now?.schedules.some((one) => one.id === change.change?.id && kind.same(one, change))) return 'saved'
    const known = answered(failure.code)
    return { error: known ? why(failure) : 'Can’t confirm yet. Try again to finish.', unanswered: !known }
  }

  async function act(work: (place: { groupId: string; channelId: string; memberId: string; account: string }) => Promise<unknown>) {
    if (!listed) return
    setBusy(true)
    setAlert(null)
    try {
      await work({ groupId, channelId, memberId, account: listed.account })
    } catch (error) {
      if (shown.current === at) setAlert({ at, text: why(error as Failure) })
    } finally {
      await load()
      setBusy(false)
    }
  }

  return {
    online,
    /** Undefined until it was read. */
    listed,
    busy,
    alert: alert?.at === at ? alert.text : null,
    save,
    pause: (id: string, paused: boolean) => act((place) => request('groups.schedules.pause', { ...place, id, paused })),
    remove: (id: string) => act((place) => request('groups.schedules.remove', { ...place, id }))
  }
}
export type ChannelSchedulesState = ReturnType<typeof useChannelSchedules>
export type RollupSchedulesState = ReturnType<typeof useRollupSchedules>
