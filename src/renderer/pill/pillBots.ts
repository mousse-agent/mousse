import type { BotSummary } from '../../shared/bots/personal/chat'
import { DEFAULT_BOT_LOOK, type BotLook } from '../../shared/bots/personal/look'
import { isQualifiedId } from '../../shared/threadRef'
import type { PersonalBotsClient } from '../services/personalBotsClient'

/** What the pill needs of a bot: who it is, how its face looks, and the computer it lives on when that is another. */
export type PillBot = Pick<BotSummary, 'id' | 'name' | 'look' | 'builtIn' | 'lives'>

/** Voice bot's face before the bot list has been read, so the bead is never empty. Its look is the built-in bot's. */
export const MOUSSE_FACE: { name: string; look: BotLook } = { name: 'Voice bot', look: { ...DEFAULT_BOT_LOOK, kind: 'mousse' } }

export interface PillBotList {
  /** This computer's bots, then those of the owner's other computers (`lives`). */
  bots: BotSummary[]
  /** The other computers' bots could not be listed now: what is missing of theirs is not known to be gone. */
  elsewhereUnread: boolean
}

/**
 * The bots the pill can be: this computer's (`bots.personal.list`) and those of the owner's other computers
 * (`bots.remote.list`, which lists only computers that let this one have their bots). When the others can't be listed
 * now, the ones in `known` stay, shown as offline.
 */
export async function readPillBots(client: Pick<PersonalBotsClient, 'list' | 'remoteList'>, known: readonly BotSummary[]): Promise<PillBotList> {
  const [here, elsewhere] = await Promise.all([
    client.list(),
    // A service without its Bridge says `unavailable`, and an older one refuses the method.
    Promise.resolve()
      .then(() => client.remoteList())
      .then((listed) => (listed.unavailable ? undefined : listed.bots.filter((bot) => bot.lives)))
      .catch(() => undefined)
  ])
  const kept = () => known.flatMap((bot) => (bot.lives ? [{ ...bot, lives: { ...bot.lives, offline: true as const } }] : []))
  return { bots: [...here.filter((bot) => !bot.lives), ...(elsewhere ?? kept())], elsewhereUnread: !elsewhere }
}

export function pillBotsOf(bots: readonly BotSummary[]): PillBot[] {
  return bots.map(({ id, name, look, builtIn, lives }) => ({ id, name, look, ...(builtIn ? { builtIn } : {}), ...(lives ? { lives } : {}) }))
}

/**
 * The pill's bot (rule 2): the bot `botId` names when it is listed, else this computer's Voice bot. Null until the list
 * has Voice bot in it, and while `botId` is a bot of another computer that can't be listed (`elsewhereUnread`): no other
 * bot answers in its place. The pill draws null as `MOUSSE_FACE`.
 */
export function currentPillBot(bots: readonly PillBot[], botId: string | null | undefined, elsewhereUnread = false): PillBot | null {
  const chosen = botId ? bots.find((bot) => bot.id === botId) : undefined
  if (chosen) return chosen
  if (elsewhereUnread && isQualifiedId(botId)) return null
  return bots.find((bot) => bot.builtIn === 'mousse' && !bot.lives) ?? null
}

/**
 * The bot list: the owner's bots in the order the service lists them, then the built-in ones, then the bots of other
 * computers, the owner's first there too.
 */
export function botListGroups(bots: readonly PillBot[]): { own: PillBot[]; builtIn: PillBot[]; elsewhere: PillBot[] } {
  const here = bots.filter((bot) => !bot.lives)
  const there = bots.filter((bot) => bot.lives)
  return {
    own: here.filter((bot) => !bot.builtIn),
    builtIn: here.filter((bot) => bot.builtIn),
    elsewhere: [...there.filter((bot) => !bot.builtIn), ...there.filter((bot) => bot.builtIn)]
  }
}

/** The stored choice for a bot: null for this computer's Voice bot, which is the default, so the choice survives its id. */
export function botIdToStore(bot: PillBot): string | null {
  return bot.builtIn === 'mousse' && !bot.lives ? null : bot.id
}
