import type { BotSummary } from '../../shared/bots/personal/chat'
import { DEFAULT_BOT_LOOK, type BotLook } from '../../shared/bots/personal/look'

/** What the pill needs of a bot: who it is and how its face looks. */
export type PillBot = Pick<BotSummary, 'id' | 'name' | 'look' | 'builtIn'>

/** Voice bot's face before the bot list has been read, so the bead is never empty. Its look is the built-in bot's. */
export const MOUSSE_FACE: { name: string; look: BotLook } = { name: 'Voice bot', look: { ...DEFAULT_BOT_LOOK, kind: 'mousse' } }

/** The bots the pill can show: this profile's, on this computer. A bot of another computer carries `lives`. */
export function pillBotsOf(bots: readonly BotSummary[]): PillBot[] {
  return bots.filter((bot) => !bot.lives).map(({ id, name, look, builtIn }) => ({ id, name, look, ...(builtIn ? { builtIn } : {}) }))
}

/**
 * The pill's bot (rule 2): the bot `botId` names when it is still listed, else the built-in Voice bot. Null until the
 * list has Voice bot in it, which the pill then draws as `MOUSSE_FACE`.
 */
export function currentPillBot(bots: readonly PillBot[], botId: string | null | undefined): PillBot | null {
  return (botId ? bots.find((bot) => bot.id === botId) : undefined) ?? bots.find((bot) => bot.builtIn === 'mousse') ?? null
}

/** The bot list: the owner's bots in the order the service lists them, then the built-in ones. */
export function botListGroups(bots: readonly PillBot[]): { own: PillBot[]; builtIn: PillBot[] } {
  return { own: bots.filter((bot) => !bot.builtIn), builtIn: bots.filter((bot) => bot.builtIn) }
}

/** The stored choice for a bot: null for the built-in Voice bot, which is the default, so the choice survives its id. */
export function botIdToStore(bot: PillBot): string | null {
  return bot.builtIn === 'mousse' ? null : bot.id
}
