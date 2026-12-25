/**
 * The owner's network choice for a bot's sandboxed commands (Blocked, Public web, Direct, and `open` as saved before the
 * choice was split), as each launcher's resolver result gives it: what a launch runs with, and the choices a launcher
 * can't give, which are unavailable rather than swapped for a wider or narrower one. The probes are hand-authored
 * starts that succeed; they prove Mousse's side only.
 *
 * The inputs (test-the-claim §4):
 * - launchers: Claude Code (Mousse's public-only proxy), Codex (its own network switch), Mousse's runner;
 * - choices: blocked, public, direct, and a saved `open`;
 * - changes between choices, for what stops running commands (tighter) and what doesn't (wider).
 */
import { describe, expect, it } from 'vitest'
import { BotSandboxResolver, type BotSandboxSupport } from '../../../src/mms/bots/sandbox/BotSandboxResolver'
import { claudeSandboxSupport } from '../../../src/mms/bots/sandbox/claudeSupport'
import { mousseRunnerSupport } from '../../../src/mms/bots/sandbox/runnerSupport'
import { bubblewrapArgs } from '../../../src/mms/bots/sandbox/mousseRunner'
import { antigravityBotSandbox } from '../../../src/mms/harness/drivers/antigravity'
import { codexBotSandboxSupport, type CodexSandboxProgram } from '../../../src/mms/harness/vendors/codex/botSandbox'
import { BOT_SANDBOX_RUNTIME_NAMES, botSandboxNetworkWidens, type BotSandboxNetwork, type BotSandboxPolicy } from '../../../src/shared/bots/personal/sandbox'
import { commandsWithin } from '../../../src/shared/bots/personal/subagentHold'

const ok = async () => ({ code: 0, output: '' })
const program: CodexSandboxProgram = { launch: { path: '/opt/codex/bin/codex', command: '/opt/codex/bin/codex', args: [] }, env: { PATH: '/usr/bin' }, args: [], codexPackage: '/opt/codex' }
const LAUNCHERS: Record<string, BotSandboxSupport> = {
  claude: claudeSandboxSupport({ platform: 'darwin', env: { PATH: '/usr/bin' }, run: ok, proxy: async () => ({ port: 1 }) }),
  codex: codexBotSandboxSupport({ platform: 'darwin', program, run: ok }),
  runner: mousseRunnerSupport({ platform: 'darwin', env: { PATH: '/usr/bin' }, run: ok, proxy: async () => ({ port: 1, close: async () => {} }) })
}

async function resolve(launcher: string, network: BotSandboxNetwork): Promise<BotSandboxPolicy> {
  const resolver = new BotSandboxResolver({ setting: () => ({ sandbox: 'on', network, revision: 4 }), support: () => LAUNCHERS[launcher] })
  return resolver.resolve('bot-1', { runner: 'mousse' }, 'work')
}

const held = (kind: 'blocked' | 'public' | 'direct') => ({ kind: 'held', network: { kind } })
const cannot = (provider: string, network: 'public' | 'direct') => ({ kind: 'unavailable', reason: 'network_mode', provider, network, repair: 'none' })

describe('what each launcher gives for the network chosen', () => {
  it.each<[string, BotSandboxNetwork['kind'], object]>([
    ['claude', 'blocked', held('blocked')],
    ['claude', 'public', held('public')],
    // Its sandbox reaches the network only through a proxy: never this computer's network in its place.
    ['claude', 'direct', cannot('Claude Code', 'direct')],
    // Saved before the split: what it meant there, the public web through Mousse's proxy.
    ['claude', 'open', held('public')],
    ['codex', 'blocked', held('blocked')],
    // No proxy route: never the whole network in place of the public web.
    ['codex', 'public', cannot('Codex', 'public')],
    ['codex', 'direct', held('direct')],
    ['codex', 'open', held('direct')],
    ['runner', 'blocked', held('blocked')],
    // macOS: Seatbelt lets its commands reach Mousse's proxy on this computer's loopback, and nothing else.
    ['runner', 'public', held('public')],
    ['runner', 'direct', held('direct')],
    ['runner', 'open', held('direct')]
  ])('%s, %s', async (launcher, kind, expected) => {
    expect(await resolve(launcher, { kind })).toMatchObject({ revision: 4, ...expected })
  })

  it.each<[BotSandboxNetwork['kind'], object]>([
    ['blocked', held('blocked')],
    // Through Mousse's relay to Mousse's proxy, which takes public addresses only.
    ['public', held('public')],
    ['direct', held('direct')],
    ['open', held('direct')]
  ])("the runner on Linux with Mousse's relay, %s", async (kind, expected) => {
    const runner = mousseRunnerSupport({ platform: 'linux', env: { PATH: '/usr/bin' }, run: ok, helpers: { bwrap: '/m/bwrap/bwrap', relay: '/m/relay/mousse-sandbox-relay' } })
    const resolver = new BotSandboxResolver({ setting: () => ({ sandbox: 'on', network: { kind }, revision: 4 }), support: () => runner })
    expect(resolver.resolveNow('bot-1', { runner: 'mousse' }, 'work')).toMatchObject(expected)
    expect(runner.reach(kind === 'open' ? { kind: 'direct' } : { kind })).toMatchObject({ network: kind !== 'blocked', ...(kind === 'public' ? { publicOnly: true } : {}) })
  })

  it("Pi's commands, and the runner on Linux without the relay, can't give the public web", () => {
    expect(mousseRunnerSupport({ platform: 'linux', env: {}, runtime: 'pi', helpers: { relay: '/m/relay/mousse-sandbox-relay' } }).networks.gives).not.toContain('public')
    expect(mousseRunnerSupport({ platform: 'linux', env: {}, helpers: {} }).networks.gives).not.toContain('public')
  })

  it("the runner's own launch never opens this computer's network for anything but Direct", () => {
    const folders = { cwd: '/home/me/bot', writable: ['/home/me/bot'], readOnly: [] }
    const publicWeb = { relay: '/m/relay/mousse-sandbox-relay', socket: '/tmp/mousse-proxy-x/proxy.sock' }
    expect(bubblewrapArgs('true', { ...folders, network: { kind: 'public' }, publicWeb }, { exists: () => false, link: () => undefined })).toContain('--unshare-net')
    expect(() => bubblewrapArgs('true', { ...folders, network: { kind: 'public' } }, { exists: () => false, link: () => undefined })).toThrow()
    expect(bubblewrapArgs('true', { ...folders, network: { kind: 'direct' } }, { exists: () => false, link: () => undefined })).not.toContain('--unshare-net')
  })

  it('a subagent on this computer\'s network is never within work held to the public web', () => {
    const publicWeb = LAUNCHERS.claude!.reach({ kind: 'public' })
    const direct = LAUNCHERS.codex!.reach({ kind: 'direct' })
    expect(commandsWithin({ ...direct, reads: 0 }, { ...publicWeb, reads: 1 })).toBe(false)
    expect(commandsWithin({ ...publicWeb, reads: 0 }, { ...direct, reads: 1 })).toBe(true)
  })
})

/**
 * What a bot's work gets on each provider entry, with Mousse's runner beside it: every network choice, by the provider's
 * own sandbox where it gives it, else by the runner (`runner`). The inputs: the provider (one it gives nothing on, and
 * one its owner's own rules stop included), the choice, the computer, and a runner or a provider that can't start.
 */
describe('every network choice holds on every provider', () => {
  const run = ok
  const support = (platform: NodeJS.Platform, over: { runnerRun?: typeof ok; claudeRun?: typeof ok; rules?: boolean } = {}): Record<string, BotSandboxSupport> => {
    const env = { PATH: '/usr/bin' }
    const helpers = { bwrap: '/m/bwrap/bwrap', socat: '/m/socat/socat', relay: '/m/relay/mousse-sandbox-relay' }
    const codex = codexBotSandboxSupport({ platform, program, run })
    return {
      claude: claudeSandboxSupport({ platform, env, run: over.claudeRun ?? run, proxy: async () => ({ port: 1 }), helpers, wsl1: () => false }),
      codex: over.rules ? { ...codex, unsupported: () => ({ reason: 'command_rules', provider: 'Codex', repair: 'none' }) } : codex,
      pi: mousseRunnerSupport({ platform, env, run, runtime: 'pi', helpers }),
      antigravity: antigravityBotSandbox(platform),
      mousse: mousseRunnerSupport({ platform, env, run: over.runnerRun ?? run, helpers, proxy: async () => ({ port: 1, socket: '/tmp/p.sock', close: async () => {} }) as never })
    }
  }
  const resolver = (launchers: Record<string, BotSandboxSupport>, kind: BotSandboxNetwork['kind'], sandbox: 'on' | 'off' = 'on') =>
    new BotSandboxResolver({ setting: () => ({ sandbox, network: { kind }, revision: 4 }), support: (target) => launchers['runner' in target ? 'mousse' : target.instanceId] })

  const OWN: Record<string, readonly string[]> = { claude: ['blocked', 'public'], codex: ['blocked', 'direct'], pi: ['blocked', 'direct'], antigravity: [] }
  it.each(['linux', 'darwin'] as const)('on %s', async (platform) => {
    const launchers = support(platform)
    for (const [entry, own] of Object.entries(OWN)) for (const kind of ['blocked', 'public', 'direct'] as const) {
      const at = resolver(launchers, kind)
      const policy = await at.resolve('bot-1', { instanceId: entry }, 'work')
      const byRunner = !own.includes(kind)
      expect(policy, `${entry} ${kind}`).toEqual({ kind: 'held', revision: 4, network: { kind }, ...(byRunner ? { runner: true } : {}) })
      expect(at.launcher('bot-1', { instanceId: entry }), `${entry} ${kind}`).toEqual(byRunner ? { runner: 'mousse' } : { instanceId: entry })
      // How far its commands reach is the launcher's that holds them, for the subagent hold rule and About.
      expect(at.reach('bot-1', { instanceId: entry })).toEqual((byRunner ? launchers.mousse! : launchers[entry]!).reach({ kind }))
    }
  })

  it('on Windows each provider says it has no sandbox, as before; off, every one is open', async () => {
    const launchers = support('win32')
    for (const entry of Object.keys(OWN)) {
      expect(await resolver(launchers, 'blocked').resolve('bot-1', { instanceId: entry }, 'work')).toMatchObject({ kind: 'unavailable', provider: BOT_SANDBOX_RUNTIME_NAMES[launchers[entry]!.runtime] })
      expect(await resolver(launchers, 'direct', 'off').resolve('bot-1', { instanceId: entry }, 'work')).toEqual({ kind: 'open', revision: 4 })
    }
  })

  it("the owner's own Codex command rules no longer stop the bot's commands: the runner holds them, whatever the network", async () => {
    for (const kind of ['blocked', 'public', 'direct'] as const)
      expect(await resolver(support('linux', { rules: true }), kind).resolve('bot-1', { instanceId: 'codex' }, 'work')).toEqual({ kind: 'held', revision: 4, network: { kind }, runner: true })
  })

  it("a runner that can't start is the runner's failure, waited for as the runner's; a provider that can't start is held by the runner, and keeps its own failure when neither can", async () => {
    const refused = async () => ({ code: 1, output: 'bwrap: setting up uid map: Permission denied' })
    const at = resolver(support('linux', { runnerRun: refused }), 'blocked')
    expect(await at.resolve('bot-1', { instanceId: 'antigravity' }, 'work')).toMatchObject({ kind: 'unavailable', reason: 'userns_blocked', provider: 'Mousse' })
    expect(at.probed('bot-1', { instanceId: 'antigravity' })).toBe(true)
    expect(at.resolveNow('bot-1', { runner: 'mousse' }, 'watcher').kind).toBe('unavailable')
    const claude = resolver(support('linux', { claudeRun: refused }), 'blocked')
    expect(await claude.resolve('bot-1', { instanceId: 'claude' }, 'work')).toEqual({ kind: 'held', revision: 4, network: { kind: 'blocked' }, runner: true })
    expect(claude.probed('bot-1', { instanceId: 'claude' })).toBe(true)
    expect(claude.launcher('bot-1', { instanceId: 'claude' })).toEqual({ runner: 'mousse' })
    const neither = resolver(support('linux', { claudeRun: refused, runnerRun: refused }), 'blocked')
    for (let turn = 0; turn < 2; turn++) expect(await neither.resolve('bot-1', { instanceId: 'claude' }, 'work')).toMatchObject({ kind: 'unavailable', reason: 'userns_blocked', provider: 'Claude Code' })
  })
})

/**
 * Ubuntu's AppArmor profile for `/usr/bin/bwrap` starts a sandbox but refuses a user namespace in it, which Claude Code
 * makes for each command: its probe finds that, and Mousse's runner, which needs none, holds the commands.
 */
it("a bubblewrap that starts but refuses a namespace inside it: Claude Code's commands run on Mousse's runner", async () => {
  const run = async (_program: string, args: readonly string[]) => (args.includes('--unshare-user') ? { code: 1, output: 'bwrap: No permissions to create a new namespace' } : { code: 0, output: '' })
  const env = { PATH: '/usr/bin' }
  const helpers = { bwrap: '/m/bwrap/bwrap', socat: '/m/socat/socat', relay: '/m/relay/mousse-sandbox-relay' }
  const launchers = { claude: claudeSandboxSupport({ platform: 'linux', env, run, proxy: async () => ({ port: 1 }), helpers, wsl1: () => false }), mousse: mousseRunnerSupport({ platform: 'linux', env, run, helpers }) }
  const at = new BotSandboxResolver({ setting: () => ({ sandbox: 'on', network: { kind: 'blocked' }, revision: 1 }), support: (target) => ('runner' in target ? launchers.mousse : launchers.claude) })
  expect(await launchers.claude.probe({ kind: 'blocked' })).toMatchObject({ reason: 'userns_blocked' })
  expect(await at.resolve('bot-1', { instanceId: 'claude' }, 'work')).toMatchObject({ kind: 'held', runner: true })
})

/**
 * What the owner keeps allowing from a card (`BotSandboxAllowance`) covers only what the card stated. The inputs: the
 * launch (a background command, a secret command, the work), the reason the runner can't start now (the allowance's,
 * another), the network that can't be given (the allowance's, another), and the sandbox off.
 */
describe('what Keep allowing lets through', () => {
  const outside = { id: 'sa-1', access: 'outside', reason: 'unsupported_os', at: '2026-12-01T00:00:00.000Z' } as const
  const direct = { id: 'sa-2', access: 'direct', reason: 'network_mode', network: 'public', at: '2026-12-01T00:00:00.000Z' } as const
  /** A runner that can't start for `reason`, or gives only `gives`. */
  const runner = (unsupported?: 'unsupported_os' | 'missing_packages', gives: Array<'blocked' | 'public' | 'direct'> = ['blocked', 'direct']): BotSandboxSupport => ({
    runtime: 'mousse', key: 'r', networks: { gives, open: 'direct' }, probe: async () => undefined,
    unsupported: () => (unsupported ? { reason: unsupported, provider: 'Mousse', repair: 'none' } : undefined),
    reach: (network) => ({ reads: 0, writes: 0, network: network.kind !== 'blocked' })
  })
  async function resolveWith(support: BotSandboxSupport, allowance: typeof outside | typeof direct, launch: 'watcher' | 'secret' | 'work', network: BotSandboxNetwork['kind'] = 'public', sandbox: 'on' | 'off' = 'on') {
    const resolver = new BotSandboxResolver({ setting: () => ({ sandbox, network: { kind: network }, revision: 4, allowances: [allowance] }), support: () => support })
    const now = resolver.resolveNow('bot-1', { runner: 'mousse' }, launch)
    const probed = await resolver.resolve('bot-1', { runner: 'mousse' }, launch)
    expect(now).toEqual(probed)
    return probed
  }

  it.each<[string, BotSandboxSupport, typeof outside | typeof direct, 'watcher' | 'secret' | 'work', BotSandboxNetwork['kind'], object]>([
    ['a background command, for its reason: outside the sandbox', runner('unsupported_os'), outside, 'watcher', 'public', { kind: 'open', allowance: 'sa-1' }],
    ['a secret command: still unavailable', runner('unsupported_os'), outside, 'secret', 'public', { kind: 'unavailable', reason: 'unsupported_os' }],
    ['the work: still unavailable', runner('unsupported_os'), outside, 'work', 'public', { kind: 'unavailable', reason: 'unsupported_os' }],
    ['another reason: still unavailable, for a card of its own', runner('missing_packages'), outside, 'watcher', 'public', { kind: 'unavailable', reason: 'missing_packages' }],
    ['the sandbox starts again: held again', runner(), outside, 'watcher', 'direct', { kind: 'held', network: { kind: 'direct' } }],
    ["a network the runner can't give: Direct in its place, still held", runner(), direct, 'watcher', 'public', { kind: 'held', network: { kind: 'direct' }, allowance: 'sa-2' }],
    ['a network it can give now: as chosen', runner(undefined, ['blocked', 'public', 'direct']), direct, 'watcher', 'public', { kind: 'held', network: { kind: 'public' } }],
    ['the network allowance does not cover Blocked', runner(undefined, ['direct']), direct, 'watcher', 'blocked', { kind: 'unavailable', reason: 'network_mode', network: 'blocked' }]
  ])('%s', async (_name, support, allowance, launch, network, expected) => {
    const policy = await resolveWith(support, allowance, launch, network)
    expect(policy).toMatchObject({ revision: 4, ...expected })
    if (!('allowance' in expected)) expect(policy).not.toHaveProperty('allowance')
  })
})

describe('which changes of the network stop what runs under the old one', () => {
  it.each<[BotSandboxNetwork['kind'], BotSandboxNetwork['kind'], boolean]>([
    // From Blocked, nothing that runs loses anything.
    ['blocked', 'public', true],
    ['blocked', 'direct', true],
    ['blocked', 'open', true],
    ['public', 'public', true],
    // Any other change can narrow a launcher, or leave it unable to give the new choice (Public web to Direct on
    // Claude Code), so what runs under the old one stops.
    ['public', 'direct', false],
    ['public', 'blocked', false],
    ['direct', 'public', false],
    ['direct', 'blocked', false],
    ['open', 'direct', false],
    ['open', 'public', false],
    ['open', 'blocked', false]
  ])('%s to %s leaves what runs: %s', (before, after, widens) => {
    expect(botSandboxNetworkWidens(before, after)).toBe(widens)
  })
})
