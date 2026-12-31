import { useCallback, useEffect, useRef, useState } from 'react'
import type { BotReads, GroupAccessCalls } from '../../../shared/groupAccess'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { whoRow } from './GroupFace'

const request = <M extends keyof GroupAccessCalls>(method: M, input: GroupAccessCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<GroupAccessCalls[M][1]>

/** The person's own bots that read other channels: those that answer here, and those that read this one. Only they see it. */
export function GroupChannelReads({ view: { group, channel } }: { view: GroupView }) {
  const { groupId, revision } = group
  const { channelId } = channel
  const online = useGroupsStore((s) => s.online)
  const [read, setRead] = useState<{ groupId: string; account: string; bots: BotReads[] }>()
  const [busy, setBusy] = useState(false)
  /** The one whose Stop holds but could not be saved: its row is gone already, and it would come back with a restart. */
  const [failed, setFailed] = useState<{ botId: string; from: string } | null>(null)
  const shown = useRef<string | null>(groupId)
  const asks = useRef(0)
  const load = useCallback(async () => {
    const ask = ++asks.current
    // An answer for another Group, or one that a later read has overtaken, is not shown.
    const latest = () => shown.current === groupId && ask === asks.current
    try {
      const listed = await request('groups.access.list', { groupId })
      if (latest()) setRead({ groupId, ...listed })
    } catch {
      // Not known: nothing is said rather than that there are none.
      if (latest()) setRead(undefined)
    }
  }, [groupId])
  useEffect(() => {
    shown.current = groupId
    setFailed(null)
    void load()
    return () => {
      shown.current = null
    }
  }, [groupId, channelId, revision, online, load])

  if (read?.groupId !== groupId) return null
  const rows = read.bots.flatMap((bot) => bot.reads
    .filter((one) => bot.channelId === channelId || one.channelId === channelId)
    .map((one) => ({ bot, ...one })))
  if (!rows.length && !failed) return null
  const nameOf = (id: string) => '#' + (group.channels.find((one) => one.channelId === id)?.name ?? 'former channel')

  async function stop(botId: string, from: string) {
    setBusy(true)
    setFailed(null)
    try {
      await request('groups.access.revoke', { groupId, account: read!.account, botId, channelId: from })
    } catch {
      if (shown.current === groupId) setFailed({ botId, from })
    } finally {
      await load()
      setBusy(false)
    }
  }

  return (
    <SettingsGroup title="Reads across channels">
      {rows.map(({ bot, channelId: from, also }) => {
        const who = group.bots.find((one) => one.botId === bot.botId)
        const told = group.members.filter((one) => also.includes(one.memberId)).map((one) => one.name)
        const what = from === channelId ? `Reads this channel for ${nameOf(bot.channelId)}` : `Reads ${nameOf(from)}`
        return (
          <SettingsRow
            key={bot.botId + from}
            {...(who ? whoRow(group, who) : { title: 'Former bot' })}
            description={told.length ? `${what} · also tells ${told.join(', ')}` : what}
            control={
              <button type="button" className="settings-btn" disabled={busy} aria-label={`Stop ${who?.name ?? 'former bot'} reading ${nameOf(from)}`} onClick={() => void stop(bot.botId, from)}>
                Stop
              </button>
            }
          />
        )
      })}
      {failed && (
        <p role="alert">
          Stopped for now, but this computer couldn’t save it.{' '}
          <button type="button" className="settings-btn" disabled={busy} onClick={() => void stop(failed.botId, failed.from)}>Try again</button>
        </p>
      )}
    </SettingsGroup>
  )
}
