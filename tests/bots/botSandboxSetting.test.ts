/**
 * The owner's command sandbox setting of a personal bot (docs/plans/bot-sandbox-setting.md), on a real `bots.db` through
 * the engine: the default of a new bot and of one from before the setting (off), the owner's change (and a stale one),
 * and, once the owner has turned it on, a sandbox that can't start: what the bot and its owner are told, the one card,
 * and work that waits for the sandbox once and carries on when the owner turns it off.
 *
 * The inputs (test-the-claim §4):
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
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { RpcContext } from '../../src/mms/net/contracts'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'
import { STARTING_SANDBOX, sandboxOn } from './sandboxSupport'
import { botSandboxAllowanceForBot } from '../../src/shared/bots/personal/sandbox'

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
    // Every bot starts off; these tests are about a bot whose owner turned it on.
    sandboxOn(f.store, botId)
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

  it('every bot starts off, with the network open for when it is turned on: a new one, and one from before, once at the start, with nothing in its chat', async () => {
    const fresh = (await createBot(f, { name: 'Bo', reply: 'Hi.' })).botId
    expect(f.store.sandboxSetting(fresh)).toEqual({ sandbox: 'off', network: { kind: 'open' }, servers: 'inside', revision: 1 })
    expect((await f.bots.service.sandboxGet(fresh)).policy).toEqual({ kind: 'open', revision: 1 })
    // As an older build left it: no row. Linux, where its commands would have been held before.
    const before = chatOf(f, fresh).length
    f.store.run('DELETE FROM bot_sandbox WHERE bot_id = ?', fresh)
    f.host.platform = 'linux'
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(fresh)).toEqual({ sandbox: 'off', network: { kind: 'open' }, servers: 'inside', revision: 1 })
    expect(chatOf(f, fresh)).toHaveLength(before)
    // Written once: a later start leaves the owner's setting alone.
    await f.bots.service.sandboxSet(fresh, { sandbox: 'on' })
    await f.bots.reconcileOnStartup()
    expect(f.store.sandboxSetting(fresh)).toEqual({ sandbox: 'on', network: { kind: 'open' }, servers: 'inside', revision: 2 })
  })

  it('the owner changes it; a change made from an older view is refused and changes nothing', async () => {
    const view = await f.bots.service.sandboxSet(botId, { network: { kind: 'blocked' }, expectedRevision: 1 })
    expect(view).toMatchObject({ setting: { sandbox: 'on', network: { kind: 'blocked' }, revision: 2 }, computer: 'Laptop', policy: { kind: 'held', network: { kind: 'blocked' } } })
    await expect(f.bots.service.sandboxSet(botId, { sandbox: 'off', expectedRevision: 1 })).rejects.toMatchObject({ code: 'stale' })
    await expect(f.bots.service.sandboxSet(botId, { sandbox: 'off', expectedRevision: 1 })).rejects.toBeInstanceOf(BotEngineError)
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'on', revision: 2 })
    // Off keeps the network choice for when it is on again.
    expect((await f.bots.service.sandboxSet(botId, { sandbox: 'off' })).policy).toEqual({ kind: 'open', revision: 3 })
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'blocked' }, servers: 'inside', revision: 3 })
  })

  it("each turn's commands run as the setting says, and the bot is told which", async () => {
    const held = await work('held')
    expect(held.prepared.authority.sandbox).toMatchObject({ computer: 'Laptop', policy: { kind: 'held', network: { kind: 'public' } } })
    expect(held.prepared.instructions).toContain('Your command sandbox is on. Commands can change files only in allowed folders and can reach public internet sites only.')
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

  it("after a restart, work parked for another entry's sandbox waits for that entry's own probe: not probed is not started", async () => {
    // A subagent's entry (`second`) misses socat; the work's own entry and Mousse's runner start (as on Linux).
    f.host.platform = 'linux'
    let socat = false
    const second: BotSandboxSupport = { ...STARTING_SANDBOX, key: 'second', probe: async () => (socat ? undefined : missingPackages(['socat'], 'Claude Code')) }
    f.host.harness.botSandbox = (instanceId) => (instanceId === 'second' ? second : support)
    const sandboxes = () => (f.bots as unknown as { sandboxes: BotSandboxResolver }).sandboxes
    const turn = await work('second')
    // As a subagent's start on that entry finds it (`sandboxOf` for the subagent's launch).
    const unavailable = await sandboxes().resolve(botId, { instanceId: 'second' }, 'subagent')
    expect(unavailable).toMatchObject({ kind: 'unavailable', reason: 'missing_packages' })
    ;(f.bots as unknown as { sandboxUnavailable(row: unknown, policy: unknown, entry: string): void }).sandboxUnavailable(f.store.activation(turn.id)!, unavailable, 'second')
    await finish(f, turn.payload, 'completed', { text: "My subagent couldn't run commands." })
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    // Mousse restarts: nothing of `second` is known here, and About probes only the work's entry and the runner.
    await f.restart()
    expect(sandboxes().probed(botId, { instanceId: 'second' })).toBe(false)
    await f.bots.service.sandboxGet(botId)
    // `second` is probed for the waiting work, still misses socat, and the work waits.
    await vi.waitFor(() => expect(sandboxes().probed(botId, { instanceId: 'second' })).toBe(true))
    await new Promise((done) => setTimeout(done, 20))
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    // The owner installs it, while the work's own entry and Mousse's runner can't start: the next look still probes
    // `second` again, and the work carries on.
    f.host.platform = 'win32'
    support = { ...STARTING_SANDBOX, key: 'broken', probe: async () => missingPackages(['bubblewrap'], 'Claude Code') }
    socat = true
    const view = await f.bots.service.sandboxGet(botId)
    expect(view.policy.kind).toBe('unavailable')
    expect(view.runner?.kind ?? 'unavailable').toBe('unavailable')
    await vi.waitFor(() => expect(f.store.activation(turn.id)!.status).not.toBe('blocked'))
  })

  it("About reads each bot's own folder: one bot's command rules on a shared entry leave another bot's sandbox alone", async () => {
    // As Codex's rules of a project only one bot works in (hand-authored support).
    const other = (await createBot(f, { name: 'Bo', reply: 'Hi.' })).botId
    sandboxOn(f.store, other)
    const ruled = f.bots.filesFolder(botId)
    support = { ...STARTING_SANDBOX, unsupported: (_network, bot) => (bot?.folder === ruled ? { reason: 'command_rules', provider: 'Codex', repair: 'none' } : undefined) }
    expect((await f.bots.service.sandboxGet(botId)).policy).toMatchObject({ kind: 'unavailable', reason: 'command_rules' })
    expect((await f.bots.service.sandboxGet(other)).policy).toMatchObject({ kind: 'held' })
  })

  it("a bot's thread setup that finds its command rules marks only that bot: another bot on the entry stays held, and the bot itself starts once they are gone", async () => {
    const other = (await createBot(f, { name: 'Bo', reply: 'Hi.' })).botId
    sandboxOn(f.store, other)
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

  it("what the owner kept allowing is saved with the setting, removed only from a window, here or another device's; no window can add one", async () => {
    const allowance = { id: 'sa-1', access: 'outside', reason: 'unsupported_os', at: '2026-12-01T00:00:00.000Z' } as const
    // Kept allowing from a card (the engine's own change): the revision goes up; another of the same reason replaces it.
    await f.bots.setSandbox(botId, { addAllowance: allowance })
    await f.bots.setSandbox(botId, { addAllowance: { ...allowance, id: 'sa-2' } })
    expect(f.store.sandboxSetting(botId)).toEqual({ sandbox: 'on', network: { kind: 'open' }, servers: 'inside', revision: 3, allowances: [{ ...allowance, id: 'sa-2' }] })
    // A list this build can't read reads as none, never as more.
    f.store.run("UPDATE bot_sandbox SET allowances_json = '[{\"id\":\"x\",\"access\":\"everything\"}]' WHERE bot_id = ?", botId)
    expect(f.store.sandboxSetting(botId)).not.toHaveProperty('allowances')
    await f.bots.setSandbox(botId, { addAllowance: allowance })

    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const connection = { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() }
    const window = { connection: { ...connection, clientType: 'gui' } } as unknown as HandlerContext
    const agent = { connection: { ...connection, clientType: 'agent' } } as unknown as HandlerContext
    await expect(domains.dispatch(agent, 'bots.sandbox.set', { botId, removeAllowance: 'sa-1' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(domains.dispatch(window, 'bots.sandbox.set', { botId, addAllowance: { ...allowance, id: 'sa-9' } })).rejects.toBeDefined()
    expect(f.store.sandboxSetting(botId)!.allowances).toEqual([allowance])
    const removed = await domains.dispatch(window, 'bots.sandbox.set', { botId, removeAllowance: 'sa-1', expectedRevision: 4 }) as { setting: object }
    expect(removed.setting).toEqual({ sandbox: 'on', network: { kind: 'open' }, servers: 'inside', revision: 5 })

    // Another device's window: with the router's person mark only.
    await f.bots.setSandbox(botId, { addAllowance: allowance })
    const row = remoteBotMethods({ bots: () => f.bots.service, reach: { level: () => 'full', canReach: () => true } }).find((each) => each.method === 'bots.sandbox.set')!
    const caller = { caller: { node: 'n_laptop', user: 'u' } } as unknown as RpcContext
    const valid = row.validate!({ botId, removeAllowance: 'sa-1', expectedRevision: 6, window: 'person' })
    row.authorize?.(valid, caller)
    await row.authorizeNew?.(valid, caller)
    expect(await row.handle(valid, caller)).toMatchObject({ setting: { revision: 7 } })
    expect(f.store.sandboxSetting(botId)).not.toHaveProperty('allowances')
  })

  it("the bot is told what its owner keeps allowing, only while Mousse's runner is what applies it", async () => {
    const allowance = { id: 'sa-1', access: 'outside', reason: 'unsupported_os', at: '2026-12-01T00:00:00.000Z' } as const
    await f.bots.setSandbox(botId, { addAllowance: allowance })
    const told = botSandboxAllowanceForBot(allowance, 'Laptop')
    const runner = await work('runner')
    expect(runner.prepared.instructions).toContain(told)
    await finish(f, runner.payload, 'completed', { text: 'Done.' })
    vi.stubEnv('MOUSSE_BOT_RUNNER', 'legacy')
    try {
      const legacy = await work('legacy')
      expect(legacy.prepared.instructions).not.toContain(told)
      await finish(f, legacy.payload, 'completed', { text: 'Done.' })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("New bot's Sandbox step is written with the bot, before its first turn, here and from another device; an old `open` or a stray key is refused", async () => {
    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const window = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>(), clientType: 'gui' } } as unknown as HandlerContext
    const create = (key: string, sandbox: unknown) => domains.dispatch(window, 'bots.create', { look: { colour: 'teal', accessory: 'cap' }, description: 'Watch the build.', clientRequestId: key, sandbox }) as Promise<{ bot: { id: string } }>
    const made = await create('sb-1', { sandbox: 'on', network: { kind: 'direct' } })
    expect(f.store.sandboxSetting(made.bot.id)).toEqual({ sandbox: 'on', network: { kind: 'direct' }, servers: 'inside', revision: 1 })
    // Its first turn reads it: the chat turn that says hello already runs under it.
    const first = f.store.listActivations(made.bot.id).find((activation) => activation.lane === 'chat')!
    expect((await start(f, first.id)).prepared.authority.sandbox.policy).toMatchObject({ kind: 'held', network: { kind: 'direct' }, revision: 1 })
    for (const sandbox of [{ sandbox: 'on', network: { kind: 'open' } }, { sandbox: 'on' }, { sandbox: 'on', network: { kind: 'public' }, extra: 1 }])
      await expect(create(`sb-bad-${JSON.stringify(sandbox)}`, sandbox)).rejects.toMatchObject({ code: 'invalid_params' })

    // Another device's New bot: its step reaches the bot's computer as it was set (the devices it reaches are not this test's).
    const service = f.bots.service
    const port = new Proxy(service, { get: (target, key) => key === 'create' ? (input: Parameters<typeof service.create>[0]) => { const { access: _access, ...rest } = input; return service.create(rest) } : Reflect.get(target, key, target) })
    const methods = remoteBotMethods({ bots: () => port, reach: { level: () => 'full', canReach: () => true } })
    const row = methods.find((each) => each.method === 'bots.create')!
    const caller = { caller: { node: 'n_laptop', user: 'u' } } as unknown as RpcContext
    const params = row.validate!({ look: { colour: 'teal', accessory: 'cap' }, description: 'Watch the build.', clientRequestId: 'sb-remote', sandbox: { sandbox: 'on', network: { kind: 'blocked' } } })
    row.authorize?.(params, caller)
    await row.authorizeNew?.(params, caller)
    const remote = await row.handle(params, caller) as { bot: { id: string } }
    expect(f.store.sandboxSetting(remote.bot.id.split(':').at(-1)!)).toMatchObject({ sandbox: 'on', network: { kind: 'blocked' } })
    expect(() => row.validate!({ look: { colour: 'teal', accessory: 'cap' }, description: 'x', clientRequestId: 'sb-r2', sandbox: { sandbox: 'on', network: { kind: 'open' } } })).toThrow()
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
