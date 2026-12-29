import type { BotSummary } from '../../../shared/bots/personal/chat'
import { unqualifyId } from '../../../shared/threadRef'
import { sameNames } from './sameNames'

/** Why a bot of another computer can or can't be added from here now (docs/plans/groups-add-bot-from-any-computer.md). */
export type ElsewhereState = 'ready' | 'offline' | 'not_in_group' | 'not_available'

/** Disambiguates duplicate computer names by the start of their ID (`nod_` prefix skipped). */
export function computerDisplayNames(computers: ReadonlyArray<{ node: string; name: string }>): Map<string, string> {
  const unique = new Map(computers.map((c) => [c.node, c.name]))
  // Node IDs all start with `nod_`: tell computers apart by what follows.
  const marks = sameNames([...unique].map(([id, name]) => ({ id: id.replace(/^nod_/, ''), name })))
  const out = new Map<string, string>()
  for (const [node, name] of unique) {
    const mark = marks.get(node.replace(/^nod_/, ''))
    out.set(node, mark ? `${name} (${mark})` : name)
  }
  return out
}

/** One of the owner's bots that lives on another of their computers, as the Add sheet lists it. */
export interface BotElsewhere {
  /** As the Bots list knows it: `<node>:<botId>`. */
  id: string
  /** As that computer and the Group know it. */
  mousseBotId: string
  name: string
  look: BotSummary['look']
  node: string
  /** The computer's name, with the start of its ID when another computer has the same name. */
  computer: string
  state: ElsewhereState
}

/**
 * The bots of the owner's other computers that could join this Group, from the Bots list (`bots.remote.list`): the ones
 * already in it (`joined`, any computer's, as the Group lists them) are left out. Offline computers keep their bots, so the
 * owner sees them. Being listed here proves nothing about the account: a row is chosen only once its computer answered.
 */
export function botsElsewhere(all: readonly BotSummary[], joined: readonly string[] = []): BotElsewhere[] {
  const left = new Set(joined)
  const there = all.filter((bot) => bot.lives && !left.has(unqualifyId(bot.id)))
  const names = computerDisplayNames(there.map((bot) => ({ node: bot.lives!.node, name: bot.lives!.name })))
  const rows = there.map((bot): BotElsewhere => {
    const { node, name, offline } = bot.lives!
    return {
      id: bot.id,
      mousseBotId: unqualifyId(bot.id),
      name: bot.name,
      look: bot.look,
      node,
      computer: names.get(node) ?? name,
      state: offline ? 'offline' : 'ready'
    }
  })
  // Each computer's bots together, as the sheet groups them.
  return rows.sort((a, b) => a.computer.localeCompare(b.computer) || a.node.localeCompare(b.node) || a.name.localeCompare(b.name))
}

/** What a row of another computer says under its name. */
export function elsewhereWords({ computer, state, joining }: Pick<BotElsewhere, 'computer' | 'state'> & { joining?: boolean }): string {
  if (state === 'offline') return `${computer} is offline`
  if (state === 'not_in_group') return joining ? `${computer} is still joining this Group` : `${computer} isn’t in this Group`
  if (state === 'not_available') return `${computer} isn’t available`
  return `On ${computer}`
}
