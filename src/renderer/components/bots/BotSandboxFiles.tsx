import type { BotSandboxReachLine } from '../../../shared/bots/personal/sandbox'
import { BotFileAccessSection } from './BotFileAccessSection'
import { BotSandboxItem } from './BotSandboxItem'

/**
 * The Sandbox dialog's Files section (New bot's too): what commands can change today, then, for a made bot, the folders
 * it reaches on its computer with their access (`BotFileAccessSection`). New bot has no folders yet: its owner grants
 * them once the bot is made, so only the summary shows. `line`: the summary's Files row from the bot's computer, for a
 * made bot with the sandbox on. `botId`: the made bot (New bot has none).
 */
export function BotSandboxFiles({ on, line, botId }: { on: boolean; line?: BotSandboxReachLine; botId?: string }) {
  const text = !on ? 'Like your own threads' : line?.text ?? 'Its folders only'
  const tip = !on ? 'The sandbox is off: commands reach the files you can.' : line?.tip ?? "Commands change files only in the bot's folders."
  const summary = <BotSandboxItem title="Files" value={text} tip={tip} dimmed={!on} testId="bot-sandbox-files" />
  if (!botId) return summary
  return <>
    {summary}
    <BotFileAccessSection botId={botId} />
  </>
}
