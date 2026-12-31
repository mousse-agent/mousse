import type { GroupAudience, GroupReader } from '../../../shared/groupPermissions'

export const CANT_CHECK = 'Can’t check who can read this right now.'
export const CHECKING = 'Checking…'

/** Who can read, in words. `why` in brackets is for those the person did not choose. */
export function because({ why, botId }: GroupReader, bots: GroupAudience['bots']): string {
  const bot = bots.find((b) => b.botId === botId)?.name
  if (why === 'bot_owner') return bot ? `${bot}’s owner` : 'owns a bot here'
  if (why === 'runs_computer') return bot ? `runs ${bot}’s computer` : 'runs a bot’s computer'
  return why === 'group_owner' ? 'Group owner' : ''
}
/** "Ana, Ben and Cem". */
export const list = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/** The others who read it. Those who did not have to be chosen come last, with why: a person may not expect them. */
function people({ readers, bots }: GroupAudience, me: string) {
  const others = readers.filter((r) => r.memberId !== me)
  return {
    chosen: others.filter((r) => !because(r, bots)).map((r) => r.name),
    brought: others.filter((r) => because(r, bots)).map((r) => `${r.name} (${because(r, bots)})`)
  }
}

/**
 * Everyone an answer goes to, before it is allowed: every name, never a count. Another bot there gets it too, also where
 * everyone in the Group does. The one that answers wrote it, and is not named again.
 */
export function willRead(audience: GroupAudience, me: string, answering: string): string {
  const { chosen, brought } = people(audience, me)
  return list([
    ...(audience.everyone ? ['everyone in the Group'] : [...(audience.readers.some((r) => r.memberId === me) ? ['you'] : []), ...chosen, ...brought]),
    ...audience.bots.filter((b) => b.botId !== answering).map((b) => b.name),
    ...(audience.everyone || audience.laterReadEarlier ? ['people who join later'] : [])
  ])
}

/** "Only you, Scout, Sam (Scout’s owner) and Ana (Group owner)". */
export function readerWords(audience: GroupAudience, me: string, { most = Infinity }: { most?: number } = {}): string {
  const mine = audience.readers.some((r) => r.memberId === me)
  const { chosen, brought } = people(audience, me)
  const names = [...(mine ? ['you'] : []), ...audience.bots.map((b) => b.name), ...chosen, ...brought]
  if (names.length <= most) return list(names)
  // Cutting never hides somebody who was not chosen.
  const kept = names.filter((_, i) => i < most - brought.length || i >= names.length - brought.length)
  return list([...kept, `${names.length - kept.length} more`])
}
