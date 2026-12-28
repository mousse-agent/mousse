import { useSyncExternalStore } from 'react'
import type { GroupAudience, GroupReader } from '../../../shared/groupPermissions'
import { Eye } from '../../lib/icons'
import { useGroupPermissions, useGroupRead, useOffered } from '../../stores/groupPermissions'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'

export const CANT_CHECK = 'Can’t check who can read this right now.'

/** Who can read, in words. `why` in brackets is for those the person did not choose. */
export function because({ why, botId }: GroupReader, bots: GroupAudience['bots']): string {
  const bot = bots.find((b) => b.botId === botId)?.name
  if (why === 'bot_owner') return bot ? `${bot}’s owner` : 'owns a bot here'
  if (why === 'runs_computer') return bot ? `runs ${bot}’s computer` : 'runs a bot’s computer'
  return why === 'group_owner' ? 'Group owner' : ''
}
const list = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/** "Only you, Scout, Sam (Scout’s owner) and Ana (Group owner)". */
export function readerWords(audience: GroupAudience, me: string, { most = Infinity }: { most?: number } = {}): string {
  const mine = audience.readers.find((r) => r.memberId === me)
  const others = audience.readers.filter((r) => r !== mine)
  // Those who did not have to be chosen are named first after the bots: they are the ones a person may not expect.
  const chosen = others.filter((r) => !because(r, audience.bots))
  const brought = others.filter((r) => because(r, audience.bots))
  const names = [
    ...(mine ? ['you'] : []),
    ...audience.bots.map((b) => b.name),
    ...chosen.map((r) => r.name),
    ...brought.map((r) => `${r.name} (${because(r, audience.bots)})`)
  ]
  if (names.length <= most) return list(names)
  // Cutting never hides somebody who was not chosen.
  const kept = names.filter((_, i) => i < most - brought.length || i >= names.length - brought.length)
  return list([...kept, `${names.length - kept.length} more`])
}

const never = () => () => {}
/**
 * Who can read the channel shown. The service says so. An older one does not: then only what the Group's own details
 * confirm is said, its members, and nothing at all when those are not complete.
 */
export function useChannelAudience(view: GroupView): GroupAudience | undefined {
  const { group, channel } = view
  const online = useGroupsStore((s) => s.online)
  const chat = useGroupsStore((s) => s.chat)
  // A disconnected or refused watch can miss a change to who reads the channel.
  const away = useSyncExternalStore(chat?.store.subscribe ?? never, () => {
    const live = chat?.store.getState().live
    return live === 'reconnecting' || live === 'full'
  })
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
export function AudienceLine({ audience, me, onOpen }: { audience: GroupAudience | undefined; me: string; onOpen: () => void }) {
  const words = !audience
    ? CANT_CHECK
    : audience.everyone
      ? 'Everyone in the Group can read this'
      : `${readerWords(audience, me, { most: 4 }).replace(/^you/, 'You')} can read this`
  const full = audience && !audience.everyone ? readerWords(audience, me) : undefined
  return (
    <button type="button" className="group-audience" title={full} onClick={onOpen}>
      <Eye size={13} aria-hidden="true" />
      <span>{words}</span>
    </button>
  )
}
