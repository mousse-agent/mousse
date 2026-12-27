import type { GroupAudience, GroupReader } from '../../../shared/groupPermissions'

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
export function readerWords(audience: GroupAudience, me: string, { most = Infinity, bots = true }: { most?: number; bots?: boolean } = {}): string {
  const mine = audience.readers.find((r) => r.memberId === me)
  const others = audience.readers.filter((r) => r !== mine)
  // Those who did not have to be chosen are named first after the bots: they are the ones a person may not expect.
  const chosen = others.filter((r) => !because(r, audience.bots))
  const brought = others.filter((r) => because(r, audience.bots))
  const names = [
    ...(mine ? ['you'] : []),
    ...(bots ? audience.bots.map((b) => b.name) : []),
    ...chosen.map((r) => r.name),
    ...brought.map((r) => `${r.name} (${because(r, audience.bots)})`)
  ]
  if (names.length <= most) return list(names)
  // Cutting never hides somebody who was not chosen.
  const kept = names.filter((_, i) => i < most - brought.length || i >= names.length - brought.length)
  return list([...kept, `${names.length - kept.length} more`])
}
