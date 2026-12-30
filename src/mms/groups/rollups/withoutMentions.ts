import type { GroupInfo } from '../../../shared/groups'

const literal = (name: string) => name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** Words of a channel that are said again address nobody: a bot's tag becomes its name, and an "@" before a name goes. */
export function withoutMentions(text: string, { members, bots }: Pick<GroupInfo, 'members' | 'bots'>): string {
  const named = new Map(bots.map((bot) => [bot.botId, bot.name]))
  const untagged = text.replace(/<@+([0-9a-f]{32})>/gi, (_, id: string) => named.get(id.toLowerCase()) ?? 'a former bot').replace(/<@+/g, '<')
  const names = [...members, ...bots].map(({ name }) => literal(name)).filter(Boolean)
  return names.length ? untagged.replace(new RegExp(`@+(?=${names.join('|')})`, 'giu'), '') : untagged
}
