/**
 * The owner's command sandbox setting of a personal bot (docs/plans/bot-sandbox-setting.md), on a real `bots.db` through
 * the engine: the one-time default of a bot from before the setting, a new bot's default, the owner's change (and a stale
 * one), and a sandbox that can't start: what the bot and its owner are told, the one card, and work that waits for the
 * sandbox once and carries on when the owner turns it off.
 *
 * The inputs (test-the-claim §4):
 * - runtimes the bot ran on before the setting: Claude Code (Windows, Linux), Codex, Pi, Antigravity, unknown, none;
 * - the setting: on/off, network blocked/open, with and without the revision the window showed;
 * - the sandbox here: starts, or can't (a missing package);
 * - turns: a chat turn, work (twice), the work's end.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngineError } from '../../src/mms/bots/activation/BotEngine'
import { botInstructions } from '../../src/mms/bots/instructions'
import type { BotSandboxSupport } from '../../src/mms/bots/sandbox/BotSandboxResolver'
import { missingPackages } from '../../src/mms/bots/sandbox/probe'
import { sandboxInstallCommand } from '../../src/mms/bots/sandbox/install'
import { botSandboxUpgradeDefault, type BotSandboxRuntime } from '../../src/shared/bots/personal/sandbox'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { RpcContext } from '../../src/mms/net/contracts'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'
import { STARTING_SANDBOX } from './sandboxSupport'

describe('the one-time setting of a bot from before the switch', () => {
  const ON_BLOCKED = { sandbox: 'on', network: { kind: 'blocked' } }
  const OFF = { sandbox: 'off', network: { kind: 'blocked' } }
  it.each<[string, Array<BotSandboxRuntime | undefined>, string, object]>([
    // Every command path already ran outside any sandbox: off.
    ['Claude Code on Windows', ['claude'], 'win32', OFF],
    ['Pi', ['pi'], 'linux', OFF],
    ['Antigravity', ['antigravity'], 'darwin', OFF],
    ['Pi and Claude Code on Windows', ['pi', 'claude'], 'win32', OFF],
    // Held, mixed or unknown: on, with the network blocked as before.
    ['Claude Code on Linux (its sandbox may have failed to start)', ['claude'], 'linux', ON_BLOCKED],
    ['Claude Code on macOS', ['claude'], 'darwin', ON_BLOCKED],
    ['Pi and Codex', ['pi', 'codex'], 'linux', ON_BLOCKED],
    // Codex on Windows can't block the network (only through proxy settings): it keeps the network it had.
    ['Codex on Windows', ['codex'], 'win32', { sandbox: 'on', network: { kind: 'open' } }],
    ['Claude Code and Codex on Windows', ['claude', 'codex'], 'win32', { sandbox: 'on', network: { kind: 'open' } }],
    ['an entry with no sandbox adapter', [undefined], 'linux', ON_BLOCKED],
    ['no entry at all', [], 'win32', ON_BLOCKED]
  ])('%s', (_name, runtimes, platform, expected) => {
    expect(botSandboxUpgradeDefault(runtimes, platform)).toEqual(expected)
  })
})

describe("a bot's command sandbox setting", () => {
  let f: BotFixture
  let botId: string
  let support: BotSandboxSupport
  beforeEach(async () => {
    f = botFixture()
    support = STARTING_SANDBOX
    f.host.harness.botSandbox = () => support
    f.host.computerName = () => 'Laptop'
    f.host.instructions = (bot) => botInstructions(bot)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
  })
  afterEach(() => f.close())

  /** Work the owner asked for in the chat, on its first turn. */
  async function work(key: string) {
    await f.bots.service.chatSend({ botId, text: 'Check the build.', clientRequestId: `ask-${key}` })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const chat = await start(f, owner.id)
    const started = await f.bots.tools.work.start(botId, owner.id, { title: 'Check the build', brief: 'Run the tests.', key })
    await finish(f, chat.payload, 'completed', { text: 'On it.' })
    return { id: started.workId, ...(await start(f, started.workId)) }
  }
  const sandboxCards = () => chatOf(f, botId).flatMap((message) => message.cards ?? []).filter((card) => card.type === 'sandbox')

  it('a new bot starts with the sandbox on and the network open; a bot from before gets its default once, at the start', async () => {
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'on', network: { kind: 'open' }, revision: 1 })
    // As an older build left it: no row. Its entries run Claude Code on Windows, where its commands always ran open.
    f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
    f.host.platform = 'win32'
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'blocked' }, revision: 1 })
    // Written once: a later start leaves the owner's setting alone.
    f.host.platform = 'linux'
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'off' })
    // On Linux the same bot would have been held: on, network blocked.
    f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'on', network: { kind: 'blocked' }, revision: 1 })
  })

  it('the owner changes it; a change made from an older view is refused and changes nothing', async () => {
    const view = await f.bots.service.sandboxSet(botId, { network: { kind: 'blocked' }, expectedRevision: 1 })
    expect(view).toMatchObject({ setting: { sandbox: 'on', network: { kind: 'blocked' }, revision: 2 }, computer: 'Laptop', policy: { kind: 'held', network: { kind: 'blocked' } } })
    await expect(f.bots.service.sandboxSet(botId, { sandbox: 'off', expectedRevision: 1 })).rejects.toMatchObject({ code: 'stale' })
    await expect(f.bots.service.sandboxSet(botId, { sandbox: 'off', expectedRevision: 1 })).rejects.toBeInstanceOf(BotEngineError)
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'on', revision: 2 })
    // Off keeps the network choice for when it is on again.
    expect((await f.bots.service.sandboxSet(botId, { sandbox: 'off' })).policy).toEqual({ kind: 'open', revision: 3 })
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'blocked' }, revision: 3 })
  })

  it("each turn's commands run as the setting says, and the bot is told which", async () => {
    const held = await work('held')
    expect(held.prepared.authority.sandbox).toMatchObject({ computer: 'Laptop', policy: { kind: 'held', network: { kind: 'open' } } })
    expect(held.prepared.instructions).toContain('Your command sandbox is on. Commands can change files only in allowed folders and can use the network.')
    await finish(f, held.payload, 'completed', { text: 'Done.' })
    await f.bots.service.sandboxSet(botId, { sandbox: 'off' })
    const open = await work('open')
    expect(open.prepared.authority.sandbox.policy).toEqual({ kind: 'open', revision: 2 })
    expect(open.prepared.instructions).toContain("Your command sandbox is off. Commands run like your owner's own.")
  })

  it("a sandbox that can't start: the bot and its owner are told why, once; the work waits for it and carries on when the owner turns it off", async () => {
    // Another computer state (its PATH lost socat): only a start that worked is kept, so this one is probed.
    support = { ...STARTING_SANDBOX, key: 'no socat', probe: async () => missingPackages(['socat'], 'Claude Code') }
    const first = await work('w1')
    expect(first.prepared.authority.sandbox.policy).toMatchObject({ kind: 'unavailable', reason: 'missing_packages', missing: ['socat'], repair: 'install' })
    expect(first.prepared.instructions).toContain("Your command sandbox can't start on Laptop: Claude Code needs socat to start sandboxed commands. Commands can't run now.")
    expect(sandboxCards()).toEqual([{ type: 'sandbox', computer: 'Laptop', reason: 'missing_packages', text: 'Claude Code needs socat to start sandboxed commands.', repair: 'install' }])
    expect((await f.bots.service.sandboxGet(botId)).policy).toMatchObject({ kind: 'unavailable', repair: 'install' })
    // Its turn ends: it waits for the sandbox, holding no run slot, and says what it found.
    await finish(f, first.payload, 'completed', { text: "I couldn't run commands on Laptop." })
    expect(f.store.activation(first.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    // A second turn that meets the same reason posts no second card.
    const second = await work('w2')
    expect(second.prepared.authority.sandbox.policy.kind).toBe('unavailable')
    expect(sandboxCards()).toHaveLength(1)
    await finish(f, second.payload, 'completed', { text: 'Still no commands.' })
    // The owner turns the sandbox off: the waiting work carries on, with its commands open.
    await f.bots.service.sandboxSet(botId, { sandbox: 'off' })
    const resumed = f.store.activation(first.id)!
    expect(resumed.status).not.toBe('blocked')
    expect(resumed.endReason).toBeNull()
    expect(f.store.dispatch(first.id, 2)).toBeDefined()
  })

  it('only a person at a Mousse window changes it or asks for the install: never the CLI, an agent, MCP or a call through another device; reading it is open to the bot\'s Full devices', async () => {
    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const connection = { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() }
    const window = { connection: { ...connection, clientType: 'gui' } } as unknown as HandlerContext
    const callers = [
      ...['cli', 'agent', 'mcp', undefined].map((clientType) => ({ connection: { ...connection, clientType } })),
      { connection: { ...connection, clientType: 'gui', bridgeCaller: { node: 'phone' } } }
    ] as unknown as HandlerContext[]
    for (const caller of callers) {
      await expect(domains.dispatch(caller, 'bots.sandbox.set', { botId, sandbox: 'off' })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(domains.dispatch(caller, 'bots.sandbox.install', { botId })).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'on', revision: 1 })
    expect(await domains.dispatch(callers[0]!, 'bots.sandbox.get', { botId })).toMatchObject({ setting: { sandbox: 'on' } })
    expect(await domains.dispatch(window, 'bots.sandbox.set', { botId, sandbox: 'off' })).toMatchObject({ setting: { sandbox: 'off', revision: 2 } })

    // Another device's window, through its remote row: only with the router's person mark.
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach: { level: () => 'full', canReach: () => true } })
    const caller = { caller: { node: 'n_laptop', user: 'u' } } as unknown as RpcContext
    const call = async (method: string, params: Record<string, unknown>) => {
      const row = methods.find((each) => each.method === method)!
      const valid = row.validate!(params)
      row.authorize?.(valid, caller)
      await row.authorizeNew?.(valid, caller)
      return row.handle(valid, caller)
    }
    for (const [method, params] of [['bots.sandbox.set', { botId, sandbox: 'on' }], ['bots.sandbox.install', { botId }]] as const) {
      await expect(call(method, params)).rejects.toMatchObject({ code: 'bad_request' })
      await expect(call(method, { ...params, window: 'agent' })).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'person_only' } })
    }
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'off', revision: 2 })
    expect(await call('bots.sandbox.set', { botId, sandbox: 'on', network: { kind: 'blocked' }, expectedRevision: 2, window: 'person' })).toMatchObject({ setting: { sandbox: 'on', network: { kind: 'blocked' }, revision: 3 } })
    await expect(call('bots.sandbox.set', { botId, sandbox: 'off', expectedRevision: 2, window: 'person' })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'stale' } })
    expect(await call('bots.sandbox.get', { botId })).toMatchObject({ setting: { revision: 3 } })
  })

  it('Install what is missing: the distribution\'s own package manager, for the packages missing; none where none is known', () => {
    const os = (text: string) => () => text
    expect(sandboxInstallCommand(['socat'], os('ID=ubuntu\nID_LIKE=debian\n'))).toBe('sudo apt-get install -y socat')
    expect(sandboxInstallCommand(['socat', 'bubblewrap'], os('ID="fedora"\n'))).toBe('sudo dnf install -y socat bubblewrap')
    expect(sandboxInstallCommand(['bubblewrap'], os('ID=arch\n'))).toBe('sudo pacman -S --needed bubblewrap')
    expect(sandboxInstallCommand(['socat'], os('ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n'))).toBe('sudo zypper install -y socat')
    expect(sandboxInstallCommand(['socat'], os('ID=alpine\n'))).toBeUndefined()
    expect(sandboxInstallCommand(['socat'], () => { throw new Error('no file') })).toBeUndefined()
  })
})
