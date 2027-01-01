import { useGroupRead, useOffered } from '../../stores/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import { CHECKING, list } from './readerWords'

const MOST_NAMES = 4

/** Who can use an active bot: by name for those who may set it, and for everyone else whether they can. */
export function useWhoCanUse({ group: { groupId, myMemberId, members } }: GroupView, botId: string): string | undefined {
  const offers = useOffered(groupId)
  const offered = offers('groups.rights.read')
  const { value, failed } = useGroupRead('groups.rights.read', offered ? { groupId, botId } : undefined)
  const { value: listed, failed: unlisted } = useGroupRead('groups.roles.list', value?.canEdit && offers('groups.roles.list') ? { groupId } : undefined)
  if (!value) return offered && !failed ? CHECKING : undefined
  const abilities = value.set === false ? [] : value.abilities.filter((a) => !a.paused)
  if (!value.canEdit) return abilities.length ? 'You can use it' : 'You can’t use it yet'
  const to = abilities.flatMap((a) => a.to)
  if (to.some((h) => h.kind === 'everyone')) return 'Everyone can use it'
  if (!listed && to.some((h) => h.kind === 'role')) return unlisted ? undefined : CHECKING
  // A role that was deleted and a person who left have no name here, and nothing that was given to them.
  const named = new Set(to.flatMap((h) =>
    (h.kind === 'role' ? listed!.roles.find((r) => r.roleId === h.roleId)?.name
      : h.kind === 'person' && h.memberId !== myMemberId ? members.find((m) => m.memberId === h.memberId)?.name : undefined) ?? []))
  // The owner of a personal bot always can.
  const me = value.personal || to.some((h) => h.kind === 'person' && h.memberId === myMemberId)
  if (!named.size) return me ? 'Only you can use it' : 'Nobody can use it yet'
  const names = [...(me ? ['You'] : []), ...named]
  return `${list(names.length > MOST_NAMES ? [...names.slice(0, MOST_NAMES - 1), `${names.length - MOST_NAMES + 1} more`] : names)} can use it`
}
