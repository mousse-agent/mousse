import { useSyncExternalStore, type ReactNode } from 'react'
import type { GroupAudience } from '../../../shared/groupPermissions'
import { Eye, Lock } from '../../lib/icons'
import { useGroupPermissions, useGroupRead, useOffered } from '../../stores/groupPermissions'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { RosterAvatar } from './GroupEditors'
import { because, CANT_CHECK, readerWords } from './readerWords'

const never = () => () => {}
/** A disconnected or refused watch can miss a change to who reads a conversation. */
export function useServerAway(): boolean {
  const chat = useGroupsStore((s) => s.chat)
  return useSyncExternalStore(chat?.store.subscribe ?? never, () => {
    const live = chat?.store.getState().live
    return live === 'reconnecting' || live === 'full'
  })
}
/**
 * Who can read the channel shown. The service says so. An older one does not: then only what the Group's own details
 * confirm is said, its members, and nothing at all when those are not complete.
 */
export function useChannelAudience(view: GroupView): GroupAudience | undefined {
  const { group, channel } = view
  const online = useGroupsStore((s) => s.online)
  const chat = useGroupsStore((s) => s.chat)
  const away = useServerAway()
  // The messages come first: until those of this channel, as it is now, are there, nobody is asked who can read them.
  const ready = useSyncExternalStore(chat?.store.subscribe ?? never, () => {
    if (!chat) return true
    const { read, told } = chat.store.getState()
    return read === view && !(told?.groupId === group.groupId && BigInt(told.revision) > BigInt(group.revision))
  })
  const offered = useOffered(group.groupId, ready)('groups.audience')
  const asks = useGroupPermissions((s) => s.offered.has('groups.audience') && s.offered.has('groups.features'))
  const { value: features } = useGroupRead('groups.features', { groupId: group.groupId }, ready)
  const { value } = useGroupRead('groups.audience', offered ? { groupId: group.groupId, channelId: channel.channelId } : undefined, ready)
  if (!online || away) return undefined
  // Whether this Group's service can tell is not known yet.
  if (asks && !features) return undefined
  if (offered) return value?.unconfirmed ? undefined : value
  if (channel.revision !== group.revision || channel.groupId !== group.groupId) return undefined
  const readers = channel.memberIds.map((id) => group.members.find((m) => m.memberId === id))
  const bots = channel.botIds.map((id) => group.bots.find((b) => b.botId === id))
  if (readers.includes(undefined) || bots.includes(undefined)) return undefined
  // A bot's owner runs it, so they read what it reads. One who is not in the channel would be missing from the names.
  if (bots.some((b) => !channel.memberIds.includes(b!.ownerMemberId))) return undefined
  return {
    version: 0,
    everyone: channel.isGeneral,
    readers: readers.map((m) => ({ memberId: m!.memberId, name: m!.name, why: m!.memberId === group.myMemberId ? 'you' : 'member' })),
    bots: bots.map((b) => ({ botId: b!.botId, name: b!.name })),
    laterReadEarlier: true
  }
}

/** At the top of a conversation: who can read it. Pressed, it shows every name. */
export function AudienceLine({ audience, me, onOpen }: { audience: GroupAudience | undefined; me: string; onOpen?: () => void }) {
  const words = !audience
    ? CANT_CHECK
    : audience.everyone
      ? 'Everyone in the Group can read this'
      : `${readerWords(audience, me, { most: 4 }).replace(/^you/, 'You')} can read this`
  const full = audience && !audience.everyone ? readerWords(audience, me) : undefined
  const inside = (
    <>
      <Eye size={13} aria-hidden="true" />
      <span>{words}</span>
    </>
  )
  return onOpen ? (
    <button type="button" className="group-audience" title={full} onClick={onOpen}>
      {inside}
    </button>
  ) : (
    <p className="group-audience" title={full}>
      {inside}
    </p>
  )
}

/** Above the box of a private conversation, before anything is typed. A closed lock is not "only me and the bot". */
export function PrivateReaders({ audience, me, children }: { audience: GroupAudience; me: string; children?: ReactNode }) {
  return (
    <p className="group-private-readers">
      <Lock size={13} aria-hidden="true" />
      <span role="status">Only {readerWords(audience, me)}</span>
      {children}
    </p>
  )
}

/** Every reader, with why. */
export function ReaderRows({ audience, me, title = 'Who can read' }: { audience: GroupAudience; me: string; title?: string }) {
  return (
    <SettingsGroup
      title={`${title} · ${audience.readers.length}`}
      description={audience.laterReadEarlier ? 'People added later can read earlier messages too.' : 'People added later read only from then on.'}
    >
      {audience.readers.map((reader) => (
        <SettingsRow
          key={reader.memberId}
          leading={<RosterAvatar name={reader.name} />}
          title={reader.name + (reader.memberId === me ? ' (you)' : '')}
          control={<span className="group-reader-why">{because(reader, audience.bots)}</span>}
        />
      ))}
    </SettingsGroup>
  )
}
