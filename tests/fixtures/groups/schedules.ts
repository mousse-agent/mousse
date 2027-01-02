import type { RollupCalls, RollupSchedule } from '../../../src/shared/groupRollups'
import type { ChannelSchedule, ChannelScheduleCalls } from '../../../src/shared/groupSchedules'

const coded = (code: string, message = code) => Object.assign(new Error(message), { code })

/** Stands in for the service that keeps a channel's schedules. It posts nothing: no time ever comes here. */
export function schedules() {
  const done = new Map<string, string>()
  const state = {
    account: 'account-mina',
    byChannel: new Map<string, ChannelSchedule[]>(),
    rollups: new Map<string, RollupSchedule[]>(),
    /** Summaries of other channels can be posted. */
    others: false,
    rollupSaves: [] as RollupCalls['groups.rollups.schedule'][0][],
    saves: [] as ChannelScheduleCalls['groups.schedules.save'][0][],
    /** The next save is kept and its answer lost. */
    loseAnswer: false,
    /** Why the Group takes no schedule now. */
    refuse: ''
  }
  const here = (channelId: string) => state.byChannel.get(channelId) ?? []
  const rollups = (channelId: string) => state.rollups.get(channelId) ?? []
  const request = async (method: string, input: never): Promise<unknown> => {
    if (method === 'groups.rollups.schedules') {
      const { channelId } = input as RollupCalls['groups.rollups.schedules'][0]
      return structuredClone({ account: state.account, schedules: rollups(channelId), ...(state.others ? { others: true } : {}) })
    }
    if (method === 'groups.rollups.schedule') {
      const change = structuredClone(input as RollupCalls['groups.rollups.schedule'][0])
      state.rollupSaves.push(change)
      const { channelId, instanceId, model, when, opId } = change
      const id = change.change?.id ?? done.get(opId) ?? 'rollup-' + (done.size + 1)
      const old = rollups(channelId).find((s) => s.id === id)
      if (old) Object.assign(old, { instanceId, model, when })
      else state.rollups.set(channelId, [...rollups(channelId), { id, revision: '1', instanceId, model, when, paused: false, nextAt: new Date(Date.now() + 864e5).toISOString() }])
      done.set(opId, id)
      if (state.loseAnswer) {
        state.loseAnswer = false
        throw coded('timeout')
      }
      return { id }
    }
    if (method === 'groups.schedules.list') {
      const { channelId } = input as ChannelScheduleCalls['groups.schedules.list'][0]
      return structuredClone({ account: state.account, schedules: here(channelId) })
    }
    if (method === 'groups.schedules.pause') {
      const { channelId, id, paused } = input as ChannelScheduleCalls['groups.schedules.pause'][0]
      if (!paused && state.refuse) throw coded('schedule_refused', state.refuse)
      const one = [...here(channelId), ...rollups(channelId)].find((s) => s.id === id)!
      one.paused = paused
      delete one.pausedReason
      return {}
    }
    if (method === 'groups.schedules.remove') {
      const { channelId, id } = input as ChannelScheduleCalls['groups.schedules.remove'][0]
      state.byChannel.set(channelId, here(channelId).filter((s) => s.id !== id))
      state.rollups.set(channelId, rollups(channelId).filter((s) => s.id !== id))
      return {}
    }
    if (method !== 'groups.schedules.save') throw coded('method_not_available')
    const change = structuredClone(input as ChannelScheduleCalls['groups.schedules.save'][0])
    state.saves.push(change)
    if (state.refuse) throw coded('schedule_refused', state.refuse)
    const { channelId, botId, text, when } = change
    const old = here(channelId).find((s) => s.id === change.change?.id)
    if (change.change && old?.revision !== change.change.revision) throw coded('stale_revision')
    const id = change.change?.id ?? done.get(change.opId) ?? 'schedule-' + (done.size + 1)
    if (old) Object.assign(old, { botId, text, when, revision: old.revision + '+' })
    else if (!done.has(change.opId)) state.byChannel.set(channelId, [...here(channelId), { id, revision: '1', botId, text, when, paused: false, nextAt: new Date(Date.now() + 864e5).toISOString() }])
    done.set(change.opId, id)
    if (state.loseAnswer) {
      state.loseAnswer = false
      throw coded('timeout')
    }
    return { id }
  }
  return { state, request }
}
