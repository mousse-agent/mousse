import type { BotSandboxReachLine } from '../../../shared/bots/personal/sandbox'
import { BotSandboxItem } from './BotSandboxItem'

/**
 * The Sandbox dialog's Files section (New bot's too): what commands can change today, the bot's own folders. Folders
 * the owner grants a bot will fill this slot; until then it only says what holds. `line`: the summary's Files row from
 * the bot's computer, for a made bot with the sandbox on. `botId`: the made bot (New bot has none).
 */
export function BotSandboxFiles({ on, line }: { on: boolean; line?: BotSandboxReachLine; botId?: string }) {
  const text = !on ? 'Like your own threads' : line?.text ?? 'Its folders only'
  const tip = !on ? 'The sandbox is off: commands reach the files you can.' : line?.tip ?? "Commands change files only in the bot's folders."
  return <BotSandboxItem title="Files" value={text} tip={tip} dimmed={!on} testId="bot-sandbox-files" />
}
