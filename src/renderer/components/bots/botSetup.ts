import type { BotSummary } from '../../../shared/bots/personal/chat'

/**
 * Whether the bot can be set up from this window (About, Rename, Change look, Pause or Resume, Make private, Delete, its
 * models), and when not, why in words (the greyed item's tooltip). This computer's bots always can. A bot
 * of another computer can only while that computer is reached and gives this one Full bot access there; at Use it is
 * only used from here.
 */
export function botSetupBlock(bot: Pick<BotSummary, 'lives'>): string | undefined {
  const lives = bot.lives
  if (!lives) return undefined
  if (lives.offline) return `${lives.name} is offline`
  if (lives.level === 'full') return undefined
  return `Needs Full control on ${lives.name}`
}

/** The bot shows only on its own computer. A bot of another computer never says so here. */
export const isPrivateBot = (bot: Pick<BotSummary, 'reach' | 'lives'>): boolean => !bot.lives && bot.reach === 'this_computer'

/** The one entry of a bot's menus that makes it private and shows it again, with its tooltip. */
export function privateEntry(bot: Pick<BotSummary, 'reach' | 'lives'>): { on: boolean; label: string; title: string } {
  if (isPrivateBot(bot)) return { on: false, label: 'Show on my other devices', title: 'Only this computer shows it now' }
  return { on: true, label: 'Make private', title: bot.lives ? `Only ${bot.lives.name} and this computer show it` : 'Only this computer shows it' }
}
