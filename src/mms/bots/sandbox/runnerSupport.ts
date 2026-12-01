import type { BotSandboxGivenNetwork, BotSandboxRuntime } from '../../../shared/bots/personal/sandbox'
import { botSandboxOsName } from '../../../shared/bots/personal/sandbox'
import type { BotSandboxSupport } from './BotSandboxResolver'
import { probeMousseRunner } from './mousseRunner'
import type { runProbe } from './probe'

/**
 * The resolver's adapter for Mousse's own runner (background commands, secret commands, and Pi's `bash`, whose
 * spawn Mousse owns): bubblewrap on Linux, `sandbox-exec` on macOS, none on Windows. `runtime` names who the owner is
 * told can't start it ("Mousse", or "Pi" for Pi's commands). `env`: the command's own environment, whose PATH the
 * probe reads.
 */
export function mousseRunnerSupport(input: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; runtime?: Extract<BotSandboxRuntime, 'mousse' | 'pi'>; run?: typeof runProbe }): BotSandboxSupport {
  const { platform, env } = input
  const runtime = input.runtime ?? 'mousse'
  const provider = runtime === 'pi' ? 'Pi' : 'Mousse'
  return {
    runtime,
    // No proxy route yet: the network is none, or this computer's as it is.
    networks: { gives: ['blocked', 'direct'], open: 'direct' },
    key: `${platform}\u0000${env.PATH ?? env.Path ?? ''}`,
    unsupported: () => (platform === 'linux' || platform === 'darwin' ? undefined : { reason: 'unsupported_os', provider, os: botSandboxOsName(platform), repair: 'none' }),
    probe: async (network: BotSandboxGivenNetwork) => {
      const failed = await probeMousseRunner({ platform, env, network, ...(input.run ? { run: input.run } : {}) })
      return failed ? { ...failed, provider } : undefined
    },
    // Linux: the system's folders and the bot's only; macOS: everything but the home folder, as Claude Code's Seatbelt.
    reach: (network) => ({ reads: platform === 'linux' ? 0 : 1, writes: 0, network: network.kind !== 'blocked' })
  }
}
