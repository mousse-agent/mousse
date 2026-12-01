/**
 * Local servers (docs/plans/bot-sandbox-setting.md "Local servers"): with the sandbox on, the owner chooses Inside only or
 * Ask to open; with Ask to open the bot asks (permission_ask `{server: {port}}`), the owner opens it from the card to
 * their browser or a port, the forward shows under Local servers and closes when removed or when the setting tightens.
 *
 * The bot's own sandbox network is faked here (`BotLocalNetworks`, hand-authored: it records what it was asked to open
 * and close); the real namespace, forward and close are proven in tests/bots/sandbox/localNetwork.test.ts on Linux.
 *
 * Inputs listed: where its servers are held (sandbox off, network Direct, macOS Blocked, Linux without a shared network,
 * Linux shared), the owner's choice (Inside only, Ask to open), its network running or not, the port already open;
 * actors: the card's Open in browser and Open on port N, a plain Allow from an older window, a second device answering
 * the same card, a stale revision, Don't allow then asking again before and after the owner writes, a tighter setting,
 * a remote call without a person.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { BOT_SERVER_ASK_CHOOSE_TEXT } from '../../src/mms/bots/activation/BotEngine'
import type { BotLocalNetworks } from '../../src/mms/bots/sandbox/localNetwork'
import { mousseRunnerSupport } from '../../src/mms/bots/sandbox/runnerSupport'
import { validateRemoteBotParams } from '../../src/mms/bridge/remote/RemoteBots'
import { botInstructions } from '../../src/mms/bots/instructions'
import { botServerAlreadyOpen, botServerAskRefusal, botServerDeclinedLine, botServersSystemLine, type BotLocalForward } from '../../src/shared/bots/personal/localServers'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

/** A bot's own sandbox network, faked: running once a command asked for it, forwards kept as opened. */
function fakeNetworks(options: { unavailable?: string; problem?: string } = {}) {
  const running = new Set<string>()
  const forwards = new Map<string, BotLocalForward[]>()
  let next = 0
  const fake = {
    closed: [] as string[],
    unavailable: () => options.unavailable,
    problem: () => options.problem,
    bots: () => [...running],
    ensure: async (botId: string) => { running.add(botId); return { enter: ['/usr/bin/nsenter', '--'] } },
    entryNow: (botId: string) => (running.has(botId) ? { enter: ['/usr/bin/nsenter', '--'] } : undefined),
    running: (botId: string) => running.has(botId),
    forwards: (botId: string) => [...(forwards.get(botId) ?? [])],
    open: async (botId: string, port: number, to: 'browser' | number, revision: number) => {
      const forward = { id: `f${++next}`, port, hostPort: to === 'browser' ? 50_000 + next : to, browser: to === 'browser', revision }
      forwards.set(botId, [...(forwards.get(botId) ?? []), forward])
      return forward
    },
    close: (botId: string, id: string) => {
      const list = forwards.get(botId) ?? []
      if (!list.some((forward) => forward.id === id)) return false
      forwards.set(botId, list.filter((forward) => forward.id !== id))
      fake.closed.push(id)
      return true
    },
    closeAll: (botId: string) => {
      const list = forwards.get(botId) ?? []
      for (const forward of list) fake.close(botId, forward.id)
      return list.length
    },
    stop: (botId: string) => { fake.closeAll(botId); running.delete(botId) },
    stopRelay: () => undefined,
    stopAll: () => undefined
  }
  return fake
}

describe('Local servers: from the ask to the card, the forward and back', () => {
  let f: BotFixture
  afterEach(() => f.close())

  async function setUp(platform = 'linux', networks = fakeNetworks()) {
    // Mousse's runner as on that system, starting there (hand-authored: this test may run anywhere).
    const runner = { ...mousseRunnerSupport({ platform: platform as NodeJS.Platform, env: process.env, helpers: {} }), probe: async () => undefined }
    f = botFixture({ platform, localNetworks: networks as unknown as BotLocalNetworks, runnerSandbox: runner })
    f.host.instructions = (bot) => botInstructions(bot)
    const { botId } = await createBot(f, { name: 'Penny', reply: 'Hello.' })
    const on = await f.bots.service.sandboxSet(botId, { sandbox: 'on', network: { kind: 'blocked' } })
    return { botId, networks, revision: on.setting.revision }
  }

  async function ask(botId: string, id: string, permission: unknown) {
    const activation = await f.bots.activate({ botId, input: 'Show me the site', clientRequestId: id })
    const turn = await start(f, activation.id)
    const answer = turn.prepared.authority.escalate!({ permission: permission as never, reason: 'So you can look at the page.' })
    await finish(f, turn.payload, 'completed', { text: 'Asked.' })
    return answer
  }

  it('Ask to open: the card opens it to the browser, it shows under Local servers, removing it closes it', async () => {
    const { botId, networks } = await setUp()
    // Inside only is every bot's start: no card, and the bot is told why.
    await networks.ensure(botId)
    expect(await ask(botId, 'r0', { server: { port: 3000 } })).toBe(botServerAskRefusal('inside_only', 3000, 'this computer'))
    const asking = await f.bots.service.sandboxSet(botId, { servers: 'ask', expectedRevision: (await f.bots.service.sandboxGet(botId)).setting.revision })
    expect(asking.setting.servers).toBe('ask')
    expect(asking.servers).toMatchObject({ hold: 'inside', forwards: [] })

    await ask(botId, 'r1', { server: { port: 3000 } })
    const card = f.store.openAsks(botId)[0]!
    expect(card.permission).toEqual({ server: { port: 3000 } })
    expect(card.title).toBe('open port 3000 on this computer')
    // An older window's plain Allow opens nothing and says where to answer.
    await expect(f.bots.service.answer(botId, card.id, 'allow')).rejects.toThrow(BOT_SERVER_ASK_CHOOSE_TEXT)
    // Only the port it asked for, to the browser or the port the card names.
    await expect(f.bots.service.sandboxForward(botId, { open: { port: 3001, to: 'browser' } }, asking.setting.revision, card.id)).rejects.toMatchObject({ code: 'invalid_answer' })
    await expect(f.bots.service.sandboxForward(botId, { open: { port: 3000, to: 9999 } }, asking.setting.revision, card.id)).rejects.toMatchObject({ code: 'invalid_answer' })

    const opened = await f.bots.service.sandboxForward(botId, { open: { port: 3000, to: 'browser' } }, asking.setting.revision, card.id)
    expect(opened.servers!.forwards).toMatchObject([{ port: 3000, browser: true, revision: asking.setting.revision }])
    expect(opened.opened).toEqual(opened.servers!.forwards[0])
    expect(f.store.escalation(card.id)!.status).toBe('allowed_bot')
    // A second device answering the same card: answered already, and nothing more opens.
    await expect(f.bots.service.sandboxForward(botId, { open: { port: 3000, to: 3000 } }, asking.setting.revision, card.id)).rejects.toMatchObject({ code: 'ask_answered' })
    expect((await f.bots.service.sandboxGet(botId)).servers!.forwards).toHaveLength(1)
    // Asking for it again: it is open, and the bot is told where.
    expect(await ask(botId, 'r2', { server: { port: 3000 } })).toBe(botServerAlreadyOpen(opened.opened!, 'this computer'))
    expect(opened.opened!.browser && botServerAlreadyOpen(opened.opened!, 'x')).toContain('.localhost:')

    const closed = await f.bots.service.sandboxForward(botId, { close: opened.servers!.forwards[0]!.id }, asking.setting.revision)
    expect(closed.servers!.forwards).toEqual([])
    await expect(f.bots.service.sandboxForward(botId, { close: opened.servers!.forwards[0]!.id }, asking.setting.revision)).rejects.toMatchObject({ code: 'forward_not_found' })
  })

  it('a stale revision opens nothing; a tighter setting or Inside only closes what is open; a wider one keeps it', async () => {
    const { botId, networks } = await setUp()
    await networks.ensure(botId)
    let view = await f.bots.service.sandboxSet(botId, { servers: 'ask' })
    await expect(f.bots.service.sandboxForward(botId, { open: { port: 8080, to: 8080 } }, view.setting.revision - 1)).rejects.toMatchObject({ code: 'stale' })
    expect(networks.forwards(botId)).toEqual([])

    await f.bots.service.sandboxForward(botId, { open: { port: 8080, to: 8080 } }, view.setting.revision)
    // Blocked to Public web is wider: it stays.
    view = await f.bots.service.sandboxSet(botId, { network: { kind: 'public' } })
    expect(view.servers!.forwards).toHaveLength(1)
    // Public web to Blocked is narrower: it closes.
    view = await f.bots.service.sandboxSet(botId, { network: { kind: 'blocked' } })
    expect(view.servers!.forwards).toEqual([])

    await networks.ensure(botId)
    await f.bots.service.sandboxForward(botId, { open: { port: 8080, to: 8080 } }, view.setting.revision)
    view = await f.bots.service.sandboxSet(botId, { servers: 'inside' })
    expect(view.servers!.forwards).toEqual([])
    expect(networks.closed).toHaveLength(2)
  })

  it("Don't allow holds the port until the owner writes", async () => {
    const { botId, networks } = await setUp()
    await networks.ensure(botId)
    await f.bots.service.sandboxSet(botId, { servers: 'ask' })
    await ask(botId, 'r1', { server: { port: 5173 } })
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'not_now')
    // The same port, whatever port here it asks for.
    expect(await ask(botId, 'r2', { server: { port: 5173, hostPort: 8000 } })).toBe(botServerDeclinedLine(5173))
    expect(f.store.openAsks(botId)).toEqual([])
    await f.bots.service.chatSend({ botId, text: 'ok, open it', clientRequestId: 'm1' })
    f.clock.now += 60_000
    await ask(botId, 'r3', { server: { port: 5173 } })
    expect(f.store.openAsks(botId).map((open) => open.permission)).toEqual([{ server: { port: 5173 } }])
  })

  it.each([
    ['the sandbox off', 'linux', undefined, 'off', 'on_host'],
    ['the network Direct', 'linux', undefined, 'direct', 'on_host'],
    ['macOS with the network Blocked (no sandbox network of its own)', 'darwin', undefined, 'blocked', 'cant_listen'],
    ['Linux without a shared sandbox network', 'linux', 'no nsenter', 'blocked', 'unavailable']
  ] as const)('%s: no card, and the bot is told why', async (_name, platform, unavailable, setting, refusal) => {
    const { botId, networks } = await setUp(platform, fakeNetworks(unavailable ? { unavailable } : {}))
    await networks.ensure(botId)
    await f.bots.service.sandboxSet(botId, { servers: 'ask', ...(setting === 'off' ? { sandbox: 'off' as const } : { network: { kind: setting } }) })
    expect(await ask(botId, 'r1', { server: { port: 3000 } })).toBe(botServerAskRefusal(refusal, 3000, 'this computer'))
    expect(f.store.openAsks(botId)).toEqual([])
  })

  it.each(['Run commands switched off', 'the bot deleted'])('%s: its network stops and its forwards close, with no command running', async (action) => {
    const { botId, networks } = await setUp()
    await networks.ensure(botId)
    const view = await f.bots.service.sandboxSet(botId, { servers: 'ask' })
    await f.bots.service.sandboxForward(botId, { open: { port: 8080, to: 8080 } }, view.setting.revision)
    if (action === 'the bot deleted') await f.bots.service.delete(botId)
    else f.bots.service.setPermission(botId, f.bots.service.get(botId).permissions.find((item) => item.title === 'run commands')!.id, false)
    expect(networks.running(botId)).toBe(false)
    expect(networks.closed).toHaveLength(1)
  })

  it("a public web relay that failed: the row says its commands each got their own network, and nothing opens", async () => {
    const { botId, networks } = await setUp('linux', fakeNetworks({ problem: 'The public web relay could not start.' }))
    await networks.ensure(botId)
    const view = await f.bots.service.sandboxSet(botId, { servers: 'ask' })
    expect(view.servers).toMatchObject({ hold: 'each', note: 'The public web relay could not start.' })
    expect(await ask(botId, 'r1', { server: { port: 3000 } })).toBe(botServerAskRefusal('unavailable', 3000, 'this computer'))
  })

  it('the bot is told where its servers listen and what its owner chose; nothing where they are not held apart', async () => {
    const instructions = async (id: string) => {
      const activation = await f.bots.activate({ botId, input: 'Start the site', clientRequestId: id })
      const turn = await start(f, activation.id)
      await finish(f, turn.payload, 'completed', { text: 'Done.' })
      return turn.prepared.instructions
    }
    const { botId } = await setUp()
    expect(await instructions('i1')).toContain(botServersSystemLine('inside', 'inside', 'Claude Code')!)
    await f.bots.service.sandboxSet(botId, { servers: 'ask' })
    expect(await instructions('i2')).toContain(botServersSystemLine('inside', 'ask', 'Claude Code')!)
    await f.bots.service.sandboxSet(botId, { network: { kind: 'direct' } })
    expect(await instructions('i3')).not.toContain('Start servers on 127.0.0.1')
  })

  it('nothing running in its sandbox: no card, and the bot is told to start the server first', async () => {
    const { botId } = await setUp()
    await f.bots.service.sandboxSet(botId, { servers: 'ask' })
    expect(await ask(botId, 'r1', { server: { port: 3000 } })).toBe(botServerAskRefusal('not_running', 3000, 'this computer'))
  })
})

describe('who may open a bot\'s server from another device', () => {
  it('a person at a Mousse window only', () => {
    const params = { botId: 'b1', change: { open: { port: 3000, to: 'browser' } }, expectedRevision: 2 }
    expect(() => validateRemoteBotParams('bots.sandbox.forward', params)).toThrow()
    expect(() => validateRemoteBotParams('bots.sandbox.forward', { ...params, window: 'agent' })).toThrow(/Only a person/)
    expect(validateRemoteBotParams('bots.sandbox.forward', { ...params, window: 'person' })).toMatchObject({ botId: 'b1' })
    expect(() => validateRemoteBotParams('bots.sandbox.forward', { ...params, change: { open: { port: 3000, to: 80 } }, window: 'person' })).toThrow()
  })
})
