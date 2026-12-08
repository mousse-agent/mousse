import type { BotSandboxSupport } from '../../src/mms/bots/sandbox/BotSandboxResolver'
import type { BotStore } from '../../src/mms/bots/store/BotStore'

/**
 * A provider entry whose command sandbox starts here with any network (hand-authored): what the bot tests' harness
 * answers for every entry, so a bot with the sandbox on runs commands held, as on a computer where the sandbox starts.
 * A saved `open` is the public web on it, as on Claude Code.
 */
export const STARTING_SANDBOX: BotSandboxSupport = Object.freeze({
  runtime: 'claude',
  key: 'test',
  networks: Object.freeze({ gives: Object.freeze(['blocked', 'public', 'direct'] as const), open: 'public' as const }),
  probe: async () => undefined,
  reach: (network) => ({ reads: 0, writes: 0, network: network.kind !== 'blocked' })
})

/**
 * The owner has turned the bot's sandbox on (every bot starts off), keeping its revision, so a test about held commands
 * starts from a bot that holds them. `network`: the choice stored with it (open, as a new bot's).
 */
export function sandboxOn(store: Pick<BotStore, 'run'>, botId: string, network: 'open' | 'blocked' = 'open'): void {
  store.run("UPDATE bot_sandbox SET sandbox = 'on', network_json = ? WHERE bot_id = ?", JSON.stringify({ kind: network }), botId)
}
