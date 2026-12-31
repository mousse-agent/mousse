import type { BotSandboxGivenNetwork, BotSandboxNetworkKind, BotSandboxRuntime } from '../../../shared/bots/personal/sandbox'
import { botSandboxOsName } from '../../../shared/bots/personal/sandbox'
import type { BotSandboxSupport } from './BotSandboxResolver'
import type { BotConnectProxy } from './connectProxy'
import { linuxSandboxHelpers, type LinuxSandboxHelpers } from './linuxHelpers'
import { probeMousseRunner } from './mousseRunner'
import type { runProbe } from './probe'

/**
 * The resolver's adapter for Mousse's own runner (background commands, secret commands, and Pi's `bash`, whose
 * spawn Mousse owns): bubblewrap on Linux, `sandbox-exec` on macOS, none on Windows. `runtime` names who the owner is
 * told can't start it ("Mousse", or "Pi" for Pi's commands). `env`: the command's own environment, whose PATH the
 * probe reads. The public web is given by Mousse's runner on macOS, and on Linux when Mousse ships its relay (`linuxHelpers.ts`);
 * Pi's own `bash` has the network blocked or this computer's; on Public web Mousse's runner takes its commands (`stand`).
 */
export function mousseRunnerSupport(input: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; runtime?: Extract<BotSandboxRuntime, 'mousse' | 'pi'>; run?: typeof runProbe; helpers?: LinuxSandboxHelpers; proxy?: () => Promise<BotConnectProxy> }): BotSandboxSupport {
  const { platform, env } = input
  const runtime = input.runtime ?? 'mousse'
  const provider = runtime === 'pi' ? 'Pi' : 'Mousse'
  const helpers = platform === 'linux' ? input.helpers ?? linuxSandboxHelpers(platform) : {}
  // Linux reaches Mousse's proxy through the relay it ships; macOS on this computer's loopback, which Seatbelt opens to it alone.
  const publicWeb = runtime === 'mousse' && (platform === 'darwin' || Boolean(helpers.relay))
  const gives: BotSandboxNetworkKind[] = publicWeb ? ['blocked', 'public', 'direct'] : ['blocked', 'direct']
  return {
    runtime,
    networks: { gives, open: 'direct' },
    key: `${platform}\u0000${env.PATH ?? env.Path ?? ''}\u0000${helpers.bwrap ?? ''}\u0000${helpers.relay ?? ''}`,
    unsupported: () => (platform === 'linux' || platform === 'darwin' ? undefined : { reason: 'unsupported_os', provider, os: botSandboxOsName(platform), repair: 'none' }),
    probe: async (network: BotSandboxGivenNetwork) => {
      const failed = await probeMousseRunner({ platform, env, network, helpers, ...(input.run ? { run: input.run } : {}), ...(input.proxy ? { proxy: input.proxy } : {}) })
      return failed ? { ...failed, provider } : undefined
    },
    // Linux: the system's folders and the bot's only; macOS: everything but the home folder, as Claude Code's Seatbelt.
    reach: (network) => ({ reads: platform === 'linux' ? 0 : 1, writes: 0, network: network.kind !== 'blocked', ...(network.kind === 'public' ? { publicOnly: true } : {}) })
  }
}
