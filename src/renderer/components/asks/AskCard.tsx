import type { BotAskCard as BotAskData } from '../../../shared/bots/personal/chat'

/** Allow, Not now, or Allow once (a command's ask only). */
export type AskAnswer = 'allow' | 'allow_once' | 'not_now'

/**
 * The one line a bot's answered ask becomes. A run's Allow says what happens now: the work carries on with it, the bot
 * has it from its next run, or nothing of the bot is running and it has it from now on.
 */
export function askAnswerLine(ask: BotAskData, fromRun = false): string {
  if (ask.status === 'allowed') {
    if (ask.allowedOnce) return `Allowed once: ${ask.title}`
    if (ask.kind === 'export_memory') return 'Saved its memory to the folder you picked'
    if (ask.carriesOn) return (ask.carried ?? 0) > 1 ? `Allowed: ${ask.title}. ${ask.carried} pieces of work carry on now.` : `Allowed: ${ask.title}. It carries on with this now.`
    if (!fromRun) return `Allowed: ${ask.title}`
    return ask.idle ? `Allowed: ${ask.title}. Nothing is running now; it has this from now on.` : `Allowed: ${ask.title}. It uses it from the next run.`
  }
  if (ask.status === 'not_now') return `Not now: ${ask.title}`
  return `No longer needed: ${ask.title}`
}
