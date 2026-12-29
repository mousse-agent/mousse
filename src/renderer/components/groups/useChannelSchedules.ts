import { useCallback, useEffect, useRef, useState } from 'react'
import { CHANNEL_SCHEDULE_REFUSED, type ChannelSchedule, type ChannelScheduleCalls, type ChannelScheduleChange } from '../../../shared/groupSchedules'
import { settled, useGroupsStore, type GroupView } from '../../stores/groupsStore'

type Listed = ChannelScheduleCalls['groups.schedules.list'][1]
type Failure = { code?: string; message?: string } | null
const request = <M extends keyof ChannelScheduleCalls>(method: M, input: ChannelScheduleCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<ChannelScheduleCalls[M][1]>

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

const same = (a: ChannelSchedule, b: ChannelScheduleChange) =>
  a.botId === b.botId && a.text === b.text && JSON.stringify([a.when.days, a.when.time, a.when.timeZone]) === JSON.stringify([b.when.days, b.when.time, b.when.timeZone])

/** This person's schedules of the channel shown. Read when it opens and when the Groups or the connection changed (a run posted, say), never on a timer. */
export function useChannelSchedules(view: GroupView) {
  const { groupId, myMemberId: memberId, revision } = view.group
  const { channelId } = view.channel
  const online = useGroupsStore((s) => s.online)
  const [read, setRead] = useState<{ at: string; listed?: Listed }>()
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
      const listed = await request('groups.schedules.list', { groupId, channelId, memberId })
      // An answer for another channel, or one that a later read has overtaken, is not shown.
      if (shown.current !== at || ask !== asks.current) return
      setRead({ at, listed })
      return listed
    } catch {
      // What was read stays: an answer that did not come says nothing about the schedules.
    }
  }, [at, groupId, channelId, memberId])
  useEffect(() => {
    void load()
  }, [load, revision, online])
  useEffect(() => window.mousse.chats?.onGroupsChanged?.(() => void load()), [load])

  const listed = read?.at === at ? read.listed : undefined

  async function save(change: ChannelScheduleChange): Promise<ScheduleOutcome> {
    let failure: Failure = null
    try {
      await request('groups.schedules.save', change)
    } catch (error) {
      failure = (error ?? {}) as Failure
    }
    const now = await load()
    if (!failure) return 'saved'
    // An earlier try whose answer was lost had changed it already.
    if (failure.code === 'stale_revision' && now?.schedules.some((one) => one.id === change.change?.id && same(one, change))) return 'saved'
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
