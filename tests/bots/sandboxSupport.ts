import type { BotSandboxSupport } from '../../src/mms/bots/sandbox/BotSandboxResolver'

/**
 * A provider entry whose command sandbox starts here (hand-authored): what the bot tests' harness answers for every
 * entry, so a bot with the sandbox on runs commands held, as on a computer where the sandbox starts.
 */
export const STARTING_SANDBOX: BotSandboxSupport = Object.freeze({
  runtime: 'claude',
  key: 'test',
  probe: async () => undefined,
  reach: (network) => ({ reads: 0, writes: 0, network: network.kind === 'open' })
})
