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
import { codexBotSandboxSupport, type CodexSandboxProgram } from '../../../src/mms/harness/vendors/codex/botSandbox'
import { botSandboxNetworkWidens, type BotSandboxNetwork, type BotSandboxPolicy } from '../../../src/shared/bots/personal/sandbox'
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

  it('with the sandbox off, every launch is open and no allowance is named', async () => {
    expect(await resolveWith(runner('unsupported_os'), outside, 'watcher', 'public', 'off')).toEqual({ kind: 'open', revision: 4 })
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
