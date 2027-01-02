import { useCallback, useEffect, useRef, useState } from 'react'
import type { BotReads, GroupAccessCalls } from '../../../shared/groupAccess'
import type { GroupCreatorCalls } from '../../../shared/groupCreator'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { whoRow } from './GroupFace'
import { openInGroup } from './groupSection'

type Calls = GroupAccessCalls & GroupCreatorCalls
/** What this computer keeps of them can't be opened (`accessStore`): those bots don't answer, which the owner is told. */
const UNOPENED = new Set<unknown>(['unprotected', 'storage_unavailable'])
const request = <M extends keyof Calls>(method: M, input: Calls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<Calls[M][1]>

/**
 * The person's own bots that read other channels: those that answer here, those that read this one, and the one that made
 * the Group for them, when their yes covered all they can read. Only they see it. While reading doesn't work here, it says so
 * of each, and Stop works as always.
 */
export function GroupChannelReads({ view: { group, channel } }: { view: GroupView }) {
  const { groupId, revision } = group
  const { channelId } = channel
  const online = useGroupsStore((s) => s.online)
  const [read, setRead] = useState<{ groupId: string; account: string; bots: BotReads[]; reading?: true; creator?: string }>()
  const [busy, setBusy] = useState(false)
  /** The one whose Stop holds but could not be saved: its row is gone already, and it would come back with a restart. */
  const [failed, setFailed] = useState<{ botId: string; from: string } | null>(null)
  /** The Group whose kept reads can't be opened: that is said, rather than that none of the person's bots read elsewhere. */
  const [unread, setUnread] = useState<string | null>(null)
  const shown = useRef<string | null>(groupId)
  const asks = useRef(0)
  const load = useCallback(async () => {
    const ask = ++asks.current
    // An answer for another Group, or one that a later read has overtaken, is not shown.
    const latest = () => shown.current === groupId && ask === asks.current
    try {
      const [listed, made] = await Promise.all([
        request('groups.access.list', { groupId }),
        // A service from before this, or what can't be read: no bot has it then.
        request('groups.creator.read', { groupId }).catch(() => undefined)
      ])
      if (!latest()) return
      setRead({ groupId, ...listed, creator: made?.account === listed.account && made.creator?.reads ? made.creator.botId : undefined })
      setUnread(null)
    } catch (error) {
      if (!latest()) return
      setRead(undefined)
      // Otherwise not known for now (offline, signed out, the window changed): it is read again with the next change.
      setUnread(UNOPENED.has((error as { code?: unknown } | null)?.code) ? groupId : null)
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

  if (read?.groupId !== groupId)
    return unread === groupId ? (
      <SettingsGroup title="Reads across channels">
        <p role="alert">
          Can’t open what your bots may read of other channels on this computer. Any that may read some don’t answer until it opens.{' '}
          <button type="button" className="settings-btn" onClick={() => void load()}>Try again</button>
        </p>
      </SettingsGroup>
    ) : null
  const rows = read.bots.flatMap((bot) => bot.reads
    .filter((one) => bot.channelId === channelId || one.channelId === channelId)
    .map((one) => ({ bot, ...one })))
  const maker = group.bots.find((one) => one.botId === read.creator)
  if (!rows.length && !failed && !maker) return null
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
      {maker && (
        <SettingsRow
          {...whoRow(group, maker)}
          description={read.reading ? 'Reads every channel you can, when you ask it something' : 'May read every channel you can, but that doesn’t work yet'}
          control={
            <button type="button" className="settings-btn" aria-label={`Manage what ${maker.name} can do in this Group`} onClick={() => void openInGroup(groupId, 'group', 'bots')}>
              Manage
            </button>
          }
        />
      )}
      {rows.map(({ bot, channelId: from, also }) => {
        const who = group.bots.find((one) => one.botId === bot.botId)
        const told = group.members.filter((one) => also.includes(one.memberId)).map((one) => one.name)
        const what = read.reading
          ? from === channelId ? `Reads this channel for ${nameOf(bot.channelId)}` : `Reads ${nameOf(from)}`
          : `May read ${from === channelId ? `this channel for ${nameOf(bot.channelId)}` : nameOf(from)}, but that doesn’t work yet`
        return (
          <SettingsRow
            key={bot.botId + from}
            {...(who ? whoRow(group, who) : { title: 'Former bot' })}
            description={told.length && read.reading ? `${what} · also tells ${told.join(', ')}` : what}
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
