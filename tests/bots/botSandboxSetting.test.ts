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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotEngineError } from '../../src/mms/bots/activation/BotEngine'
import { botInstructions } from '../../src/mms/bots/instructions'
import type { BotSandboxResolver, BotSandboxSupport } from '../../src/mms/bots/sandbox/BotSandboxResolver'
import { missingPackages } from '../../src/mms/bots/sandbox/probe'
import { sandboxInstallCommand } from '../../src/mms/bots/sandbox/install'
import { botSandboxUpgradeDefault, botSandboxUpgradeNotice, type BotSandboxRuntime } from '../../src/shared/bots/personal/sandbox'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { RpcContext } from '../../src/mms/net/contracts'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'
import { STARTING_SANDBOX } from './sandboxSupport'
import { oldSecretRunnerBubblewrap } from '../../src/mms/bots/sandbox/probe'

describe('the one-time setting of a bot from before the switch', () => {
  const ON_BLOCKED = { sandbox: 'on', network: { kind: 'blocked' } }
  const OFF = { sandbox: 'off', network: { kind: 'blocked' } }
  it.each<[string, Array<BotSandboxRuntime | undefined>, string, boolean, object]>([
    // Every command path already ran outside any sandbox: off.
    ['Claude Code on Windows', ['claude'], 'win32', false, OFF],
    ['Pi on macOS', ['pi'], 'darwin', false, OFF],
    ['Antigravity on macOS', ['antigravity'], 'darwin', false, OFF],
    ['Pi on Linux without bubblewrap', ['pi'], 'linux', false, OFF],
    ['Pi and Claude Code on Windows', ['pi', 'claude'], 'win32', false, OFF],
    // Its secret commands ran in bubblewrap without the network: on, blocked, not widened to off.
    ['Pi on Linux with bubblewrap', ['pi'], 'linux', true, ON_BLOCKED],
    ['Antigravity on Linux with bubblewrap', ['antigravity'], 'linux', true, ON_BLOCKED],
    // Held, mixed or unknown: on, with the network blocked as before.
    ['Claude Code on Linux (its sandbox may have failed to start)', ['claude'], 'linux', false, ON_BLOCKED],
    ['Claude Code on macOS', ['claude'], 'darwin', false, ON_BLOCKED],
    ['Pi and Codex', ['pi', 'codex'], 'linux', true, ON_BLOCKED],
    ['Codex on Windows', ['codex'], 'win32', false, ON_BLOCKED],
    ['an entry with no sandbox adapter', [undefined], 'linux', true, ON_BLOCKED],
    ['no entry at all', [], 'win32', false, ON_BLOCKED]
  ])('%s', (_name, runtimes, platform, bubblewrap, expected) => {
    expect(botSandboxUpgradeDefault(runtimes, platform, bubblewrap)).toEqual(expected)
  })

  it('a bot set on is told once which of its command paths are held now; one set off is told nothing', () => {
    expect(botSandboxUpgradeNotice({ sandbox: 'on' }, ['pi'], 'linux', true)).toBe("Sandbox commands is now on for this bot. This bot's background commands and commands on Pi now run in the sandbox too, without the network. You can change this in About → Can use.")
    expect(botSandboxUpgradeNotice({ sandbox: 'on' }, ['claude'], 'darwin', false)).toBe("Sandbox commands is now on for this bot. This bot's background commands and secret commands now run in the sandbox too, without the network. You can change this in About → Can use.")
    expect(botSandboxUpgradeNotice({ sandbox: 'on' }, ['codex'], 'win32', false)).toBe("Sandbox commands is now on for this bot. On Windows, no sandbox can hold this bot's background commands, secret commands and commands on Codex, so they can't run while it's on. You can change this in About → Can use.")
    expect(botSandboxUpgradeNotice({ sandbox: 'on' }, ['codex'], 'linux', true)).toBe("Sandbox commands is now on for this bot. This bot's background commands now run in the sandbox too, without the network. You can change this in About → Can use.")
    expect(botSandboxUpgradeNotice({ sandbox: 'off' }, ['claude'], 'win32', false)).toBeUndefined()
  })
})

describe('bubblewrap, as the secret runner before the setting found it', () => {
  it('in /usr/bin or /bin even when PATH leaves them out, else on PATH', () => {
    expect(oldSecretRunnerBubblewrap('', (file) => file === '/usr/bin/bwrap')).toBe('/usr/bin/bwrap')
    expect(oldSecretRunnerBubblewrap('/opt/x', (file) => file === '/bin/bwrap')).toBe('/bin/bwrap')
    expect(oldSecretRunnerBubblewrap('/opt/tools:/opt/x', (file) => file === '/opt/tools/bwrap')).toBe('/opt/tools/bwrap')
    expect(oldSecretRunnerBubblewrap('/opt/x', () => false)).toBeUndefined()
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
  const upgradeNotices = () => chatOf(f, botId).filter((message) => message.id === `bm_sandbox_upgrade_${botId}`).map((message) => message.text)
  const sandboxCards = () => chatOf(f, botId).flatMap((message) => message.cards ?? []).filter((card) => card.type === 'sandbox')

  it('a new bot starts with the sandbox on and the network open; a bot from before gets its default once, at the start', async () => {
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'on', network: { kind: 'open' }, revision: 1 })
    // As an older build left it: no row. Its entries run Claude Code on Windows, where its commands always ran open.
    f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
    f.host.platform = 'win32'
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'blocked' }, revision: 1 })
    expect(upgradeNotices()).toEqual([])
    // Written once: a later start leaves the owner's setting alone.
    f.host.platform = 'linux'
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'off' })
    // On Linux the same bot would have been held: on, network blocked.
    f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'on', network: { kind: 'blocked' }, revision: 1 })
    // Its owner is told once, in its chat, which paths are held now.
    expect(upgradeNotices()).toEqual([expect.stringContaining("This bot's background commands")])
    // Written with the setting, in one transaction: a notice that can't be written leaves no setting either, so the next
    // start writes both.
    f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
    f.store.run('DELETE FROM bot_messages WHERE id = ?', `bm_sandbox_upgrade_${botId}`)
    const chat = (f.bots as unknown as { chat: { post: (...args: unknown[]) => unknown } }).chat
    const post = vi.spyOn(chat, 'post').mockImplementationOnce(() => { throw new Error('disk full') })
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toBeUndefined()
    post.mockRestore()
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'on', revision: 1 })
    expect(upgradeNotices()).toHaveLength(1)
    await f.bots.reconcileOnStartup()
    expect(upgradeNotices()).toHaveLength(1)
  })

  it('a first write that failed at the start is made with its notice wherever the setting is next read or changed', async () => {
    // Linux: the bot is set on, with a notice.
    f.host.platform = 'linux'
    const chat = (f.bots as unknown as { chat: { post: (...args: unknown[]) => unknown } }).chat
    const failedStart = async () => {
      f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
      f.store.run('DELETE FROM bot_messages WHERE id = ?', `bm_sandbox_upgrade_${botId}`)
      const post = vi.spyOn(chat, 'post').mockImplementationOnce(() => { throw new Error('disk full') })
      await f.bots.reconcileOnStartup()
      post.mockRestore()
      expect(f.store.sandboxSetting(botId)).toBeUndefined()
    }
    // About opened before the next start: the setting and its notice, together.
    await failedStart()
    expect((await f.bots.service.sandboxGet(botId)).setting).toMatchObject({ sandbox: 'on', network: { kind: 'blocked' }, revision: 1 })
    expect(upgradeNotices()).toHaveLength(1)
    // The next start finds the row and writes no second notice.
    await f.bots.reconcileOnStartup()
    expect(upgradeNotices()).toHaveLength(1)
    // The owner's change before the next start: the first setting with its notice, then the change.
    await failedStart()
    expect((await f.bots.service.sandboxSet(botId, { network: { kind: 'open' } })).setting).toMatchObject({ sandbox: 'on', network: { kind: 'open' }, revision: 2 })
    expect(upgradeNotices()).toHaveLength(1)
    // While the write keeps failing, the default is read but nothing is kept, so a later read still writes both.
    await failedStart()
    const post = vi.spyOn(chat, 'post').mockImplementation(() => { throw new Error('disk full') })
    expect((await f.bots.service.sandboxGet(botId)).setting).toMatchObject({ sandbox: 'on', revision: 0 })
    expect(f.store.sandboxSetting(botId)).toBeUndefined()
    post.mockRestore()
    await f.bots.service.sandboxGet(botId)
    expect(f.store.sandboxSetting(botId)).toMatchObject({ revision: 1 })
    expect(upgradeNotices()).toHaveLength(1)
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
    expect(sandboxCards()).toEqual([{ type: 'sandbox', computer: 'Laptop', reason: 'missing_packages', text: 'Claude Code needs socat to start sandboxed commands.', repair: 'install', provider: 'Claude Code', entry: expect.any(String) }])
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

  it("Mousse's runner can't start where the work's provider can: About and the card name it, and the work waits for it", async () => {
    // Windows: the work's provider holds its commands, but background and secret commands have no Mousse sandbox there.
    f.host.platform = 'win32'
    const turn = await work('runner')
    expect(turn.prepared.authority.sandbox.policy.kind).toBe('held')
    expect(await turn.prepared.authority.sandbox.runner('watcher')).toMatchObject({ kind: 'unavailable', reason: 'unsupported_os', provider: 'Mousse' })
    expect(sandboxCards()).toEqual([expect.objectContaining({ reason: 'unsupported_os', provider: 'Mousse', text: 'Mousse has no command sandbox on Windows.' })])
    await finish(f, turn.payload, 'completed', { text: "I couldn't start the background command." })
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    const view = await f.bots.service.sandboxGet(botId)
    expect(view.policy.kind).toBe('held')
    expect(view.runner).toMatchObject({ kind: 'unavailable', reason: 'unsupported_os' })
    // Reading About while the runner still can't start leaves the work waiting.
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    // Mousse restarts: what the work waits for was kept with it, so its provider starting doesn't wake it either.
    await f.restart()
    await f.bots.service.sandboxGet(botId)
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    // So does another turn whose provider starts: the runner, which parked it, still can't.
    const next = await work('runner-2')
    expect(next.prepared.authority.sandbox.policy.kind).toBe('held')
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    await finish(f, next.payload, 'completed', { text: 'Done without it.' })
    await f.bots.service.sandboxSet(botId, { sandbox: 'off' })
    expect(f.store.activation(turn.id)!.status).not.toBe('blocked')
  })

  it("About reads each bot's own folder: one bot's command rules on a shared entry leave another bot's sandbox alone", async () => {
    // As Codex's rules of a project only one bot works in (hand-authored support).
    const other = (await createBot(f, { name: 'Bo', reply: 'Hi.' })).botId
    const ruled = f.bots.filesFolder(botId)
    support = { ...STARTING_SANDBOX, unsupported: (_network, bot) => (bot?.folder === ruled ? { reason: 'command_rules', provider: 'Codex', repair: 'none' } : undefined) }
    expect((await f.bots.service.sandboxGet(botId)).policy).toMatchObject({ kind: 'unavailable', reason: 'command_rules' })
    expect((await f.bots.service.sandboxGet(other)).policy).toMatchObject({ kind: 'held' })
  })

  it("a bot's thread setup that finds its command rules marks only that bot: another bot on the entry stays held, and the bot itself starts once they are gone", async () => {
    const other = (await createBot(f, { name: 'Bo', reply: 'Hi.' })).botId
    let rules = true
    const ruled = f.bots.filesFolder(botId)
    support = { ...STARTING_SANDBOX, unsupported: (_network, bot) => (rules && bot?.folder === ruled ? { reason: 'command_rules', provider: 'Codex', repair: 'none' } : undefined) }
    // The bot's turn: its Codex thread setup finds the rules and reports them as its sandbox's start failure.
    const turn = await work('rules')
    turn.prepared.authority.sandbox.startFailed?.({ reason: 'command_rules', provider: 'Codex', repair: 'none' })
    // As a turn is prepared, between its probe and its start (`resolveNow`, which starts nothing).
    const sandboxes = (f.bots as unknown as { sandboxes: BotSandboxResolver }).sandboxes
    const entry = { instanceId: f.store.activation(turn.id)!.selection!.instanceId }
    expect(sandboxes.resolveNow(botId, entry, 'work')).toMatchObject({ kind: 'unavailable', reason: 'command_rules' })
    // Another bot on the same entry never reads that failure.
    expect(sandboxes.resolveNow(other, entry, 'work')).toMatchObject({ kind: 'held' })
    // The owner removes the rules: the bot starts again, with no probe needed to forget them.
    rules = false
    expect(sandboxes.resolveNow(botId, entry, 'work')).toMatchObject({ kind: 'held' })
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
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
