/**
 * Which of an extension's accounts each bot, and threads, may use. A real installed package with a real stdio server
 * that reports the accounts its own process was given: the limit holds there, whatever a prompt or window says.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionConnectionsView } from '../../src/shared/extensions/types'
import { ExtensionAccounts } from '../../src/mms/extensions/extensionAccounts'
import { ExtensionInstallerService } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { withoutAccount } from '../../src/mms/extensions/ExtensionStateStore'
import { registerExtensionMethods, type ExtensionDomainServices } from '../../src/mms/extensions/registerMethods'
import { OFFICIAL_REGISTRY_ID } from '../../src/mms/extensions/trust'
import { BotMcp } from '../../src/mms/bots/mcp/BotMcp'
import { McpManager } from '../../src/mms/integrations/mcp/McpManager'
import { McpRegistry } from '../../src/mms/integrations/mcp/McpRegistry'
import { writeProfileSecret } from '../../src/mms/profiles/secrets'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { settingsStore, testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
import { authorityOf, createHarness, EXT_ID, manifest, MOUSSE_VERSION, packageZip, type Harness } from './extensionFixtures'

const SERVER = `ext:${EXT_ID}:engine`
const ASHA = 'asha.rao@example.com'
const ORDERS = 'orders@tinyteashop.example'
const TEAM = 'team@tinyteashop.example'
const MIRA = 'bot-aaaaaaaaaaaa'
const KAI = 'bot-bbbbbbbbbbbb'

/** `who` says which process answered and which accounts it was given; `wait` never answers. */
const ENGINE = String.raw`#!/usr/bin/env node
import { createInterface } from 'node:readline'
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const given = process.env.ACCOUNTS ? JSON.parse(process.env.ACCOUNTS) : { accounts: [] }
const who = { pid: process.pid, emails: given.accounts.map((account) => account.email), default: given.default ?? null, env: process.env.ACCOUNTS ?? '' }
const tool = (name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } })
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'engine', version: '1.0.0' } } })
  else if (message.method === 'tools/list') send({ id: message.id, result: { tools: [tool('who'), tool('wait')] } })
  else if (message.method === 'tools/call' && message.params.name === 'who') send({ id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(who) }] } })
  else if (message.method === 'mousse/accounts/check') send({ id: message.id, result: who })
  else if (message.method === 'ping') send({ id: message.id, result: {} })
})
process.stdin.on('end', () => process.exit(0))
`

function mailManifest(): Record<string, any> {
  const value = manifest('1.0.0')
  value.contributes.mcpServers = [{ id: 'engine', transport: 'stdio', command: '${extensionRoot}/bin/engine.mjs', env: { ACCOUNTS: '${secret:accounts}' } }]
  value.contributes.settings = [{ key: 'accounts', label: 'Accounts', kind: 'accounts', accounts: { appPassword: { createUrl: 'https://myaccount.google.com/apppasswords' } } }]
  return value
}

interface Who { pid: number; emails: string[]; default: string | null; env: string }

describe("which of an extension's accounts a caller may use", () => {
  let h: Harness
  let secrets: ExtensionSecrets
  let accounts: ExtensionAccounts
  let installer: ExtensionInstallerService
  let bridge: ExtensionIntegrationBridge
  let mcp: McpManager
  let call: (method: string, params: Record<string, unknown>, clientType?: string) => Promise<any>
  const accountsChanged = vi.fn(async () => undefined)

  const connect = (...emails: string[]) => {
    writeProfileSecret(h.root, `ext.${EXT_ID}.accounts`, JSON.stringify({ version: 1, default: emails[0], accounts: emails.map((email) => ({ email, method: 'app-password', appPassword: `pw-of-${email}`, addedAt: '2026-12-01T00:00:00.000Z' })) }))
  }
  const install = async () => (await installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: authorityOf(mailManifest()) })).record!
  const choose = (accounts: string[] | null, botId?: string): Promise<ExtensionConnectionsView> => call('extensions.setConnection', { extensionId: EXT_ID, kind: 'accounts', accounts, ...(botId ? { botId } : {}) })
  const view = (): Promise<ExtensionConnectionsView> => call('extensions.connections', { extensionId: EXT_ID })
  const remove = (email: string) => call('extensions.accounts.remove', { extensionId: EXT_ID, key: 'accounts', email })
  const toolName = async (tool: string) => (await mcp.listTools(SERVER)).find((entry) => entry.toolName === tool)!.providerName
  const run = async (tool: string, runId: string | undefined) => mcp.callTool(await toolName(tool), {}, undefined, undefined, { kind: 'main', ...(runId ? { runId } : {}) })
  /** The process that serves a thread's run, a bot's, or a caller nobody can name. */
  const who = async (runId?: string): Promise<Who> => JSON.parse((await run('who', runId)).text) as Who

  beforeEach(async () => {
    h = await createHarness()
    accountsChanged.mockClear()
    const value = mailManifest()
    await h.publish([{ version: '1.0.0', zip: packageZip(value, { 'bin/engine.mjs': ENGINE }), authority: authorityOf(value) }])
    secrets = new ExtensionSecrets(h.root)
    const context = testProfileContext({ profileId: 'p1', profileRoot: h.root })
    const registry = new McpRegistry(context)
    const extensionOnly = {
      context,
      discover: async (options: Parameters<McpRegistry['discover']>[0]) => {
        const snapshot = await registry.discover(options)
        return { ...snapshot, servers: snapshot.servers.filter((server) => server.source === 'extension') }
      }
    } as unknown as McpRegistry
    mcp = new McpManager(extensionOnly, settingsStore((settings) => {
      settings.integrations.mcp.enabled = true
      settings.integrations.mcp.enableForMainAgent = true
      settings.integrations.mcp.enabledServers = [SERVER]
    }) as never, async () => {})
    bridge = new ExtensionIntegrationBridge({
      store: h.store,
      isGenerationActive: (id, generation) => installer.isGenerationActive(id, generation),
      platform: 'linux',
      arch: 'x64',
      readSecret: (name) => secrets.read(name),
      closeMcpConnections: (ids) => mcp.closeExtensionConnections(ids)
    })
    installer = new ExtensionInstallerService({
      store: h.store,
      catalog: h.catalog,
      mousseVersion: MOUSSE_VERSION,
      platform: 'linux',
      arch: 'x64',
      now: () => h.clock.now,
      download: async (url) => (async function* () { yield h.downloads.get(url)! })(),
      teardown: (id) => bridge.teardown(id),
      reconcile: (reason, ids) => bridge.reconcile(reason, ids),
      deleteSecrets: (id) => accounts.forget(id)
    })
    accounts = new ExtensionAccounts({
      secrets,
      getRecord: (id) => h.store.getInstalled(id),
      isActive: () => true,
      askExtension: async () => ({ status: 'ok' }),
      changed: (id) => bridge.reconcile('settings', [id]),
      forgetChoice: (id, email) => h.store.updateAccess(id, (access) => withoutAccount(access, email)),
      statusChanged: () => undefined
    })
    registry.setExtensionServerProvider(bridge)
    mcp.setExtensionLaunchResolver(bridge)
    // Runs as the service knows them: `mira` and `kai` are bots' runs, any other is a thread's.
    const bots: Record<string, string> = { mira: MIRA, kai: KAI }
    mcp.setExtensionCallerResolver((actor) => (actor.runId === undefined ? undefined : bots[actor.runId] ? { ownerKind: 'bot', ownerId: bots[actor.runId]! } : { ownerKind: 'thread', ownerId: actor.runId }))
    const services = {
      store: h.store, catalog: h.catalog, installer, secrets, accounts, accountsChanged,
      changed: (reason: 'connections', ids: string[]) => bridge.reconcile(reason, ids),
      botConnections: async () => [{ botId: MIRA, name: 'Mira', connected: true }, { botId: KAI, name: 'Kai', connected: true }]
    } as unknown as ExtensionDomainServices
    const domains = new DomainHandlerRegistry()
    registerExtensionMethods(domains, async () => services)
    call = (method, params, clientType = 'gui') => domains.dispatch({
      connection: { id: 'conn-1', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set(), clientType, emitConnectionEvent: async () => undefined }
    } as unknown as HandlerContext, method, { profileId: 'p1', ...params })
    await installer.startup()
    await install()
    connect(ASHA, ORDERS, TEAM)
  })

  afterEach(async () => {
    accounts.dispose()
    await mcp.shutdown({ timeoutMs: 5_000 })
    await h.cleanup()
  })

  it('without a choice everyone shares one process with every account, those added later too', async () => {
    const [thread, mira] = [await who('thread-1'), await who('mira')]
    expect(thread).toMatchObject({ emails: [ASHA, ORDERS, TEAM], default: ASHA })
    expect(mira.pid).toBe(thread.pid)
    expect(await view()).not.toHaveProperty('threadAccounts')
    connect(ASHA, ORDERS, TEAM, 'new@example.com')
    await bridge.reconcile('settings', [EXT_ID])
    expect((await who('mira')).emails).toContain('new@example.com')
  })

  it("a limited caller's process is given only its accounts, and shares it only with callers of the same set", async () => {
    await choose([ORDERS], MIRA)
    const [mira, kai, thread] = [await who('mira'), await who('kai'), await who('thread-1')]
    // The default isn't among them, so the first one that is takes its place. Nothing of the others is in its environment.
    expect(mira).toMatchObject({ emails: [ORDERS], default: ORDERS })
    expect(mira.env).not.toContain(ASHA)
    expect(mira.env).not.toContain(TEAM)
    expect(kai.emails).toEqual([ASHA, ORDERS, TEAM])
    expect(thread.pid).toBe(kai.pid)
    expect(mira.pid).not.toBe(kai.pid)

    await choose([TEAM, ASHA])
    await choose([ASHA, TEAM], KAI)
    const [own, sameSet] = [await who('thread-1'), await who('kai')]
    expect(own).toMatchObject({ emails: [ASHA, TEAM], default: ASHA })
    expect(sameSet.pid).toBe(own.pid)
    expect((await who('mira')).pid).not.toBe(own.pid)
    expect(await view()).toMatchObject({ threadAccounts: [TEAM, ASHA], bots: [{ botId: MIRA, accounts: [ORDERS] }, { botId: KAI, accounts: [ASHA, TEAM] }] })
  })

  it('a caller nobody can name, and the tool list everyone sees, have no account once somebody is limited', async () => {
    expect((await who()).emails).toEqual([ASHA, ORDERS, TEAM])
    await choose([ORDERS], MIRA)
    const launched = vi.spyOn(bridge, 'resolveLaunch')
    expect((await who()).emails).toEqual([])
    expect(launched.mock.calls.map((args) => args[1])).toEqual([[]])
  })

  it("Mousse's own checks still reach every account", async () => {
    await choose([ORDERS])
    await choose([ORDERS], MIRA)
    expect(await mcp.requestExtension(SERVER, 'mousse/accounts/check', {})).toMatchObject({ emails: [ASHA, ORDERS, TEAM] })
  })

  it('an account added later is off for a limited caller, and losing its last one leaves it none', async () => {
    await choose([ORDERS], MIRA)
    connect(ASHA, ORDERS, 'new@example.com')
    await bridge.reconcile('settings', [EXT_ID])
    expect((await who('mira')).emails).toEqual([ORDERS])

    await remove(ORDERS)
    expect((await who('mira')).emails).toEqual([])
    expect((await view()).bots[0]).toMatchObject({ accounts: [] })
    expect((await who('kai')).emails).toEqual([ASHA, 'new@example.com'])
    // The same address connected again is a new account: nobody chose it for this bot.
    connect(ASHA, ORDERS)
    await bridge.reconcile('settings', [EXT_ID])
    expect((await who('mira')).emails).toEqual([])
  })

  it('a change ends the call that is running, and the next one has the new accounts', async () => {
    const before = await who('mira')
    const waiting = run('wait', 'mira')
    const ended = expect(waiting).rejects.toThrow()
    await vi.waitFor(() => expect([...(mcp as unknown as { connections: Map<string, { inFlight: number }> }).connections.values()].some((connection) => connection.inFlight > 0)).toBe(true))
    await choose([TEAM], MIRA)
    await ended
    expect(() => process.kill(before.pid, 0)).toThrow()
    expect((await who('mira')).emails).toEqual([TEAM])
    expect(accountsChanged).toHaveBeenLastCalledWith(EXT_ID, MIRA)
    await choose(null, MIRA)
    expect((await who('mira')).emails).toEqual([ASHA, ORDERS, TEAM])
    expect((await view()).bots[0]).not.toHaveProperty('accounts')
  })

  it('a call whose accounts changed while its server started is not sent', async () => {
    const name = await toolName('who')
    // It connects with every account; by the time it could be sent, the bot is limited.
    vi.spyOn(bridge, 'accountsFor').mockReturnValueOnce(undefined).mockReturnValue([ORDERS])
    const sent = vi.fn()
    await expect(mcp.callTool(name, {}, undefined, undefined, { kind: 'main', runId: 'mira' }, undefined, { assertDispatchActive: sent })).rejects.toMatchObject({ code: 'stale_revision' })
    expect(sent).not.toHaveBeenCalled()
  })

  it.each([
    ['not JSON', '{"threads":["asha', [], [], []],
    ['a list that is none', JSON.stringify({ threads: 'every', bots: { [MIRA]: { all: true }, [KAI]: [ASHA] } }), [], [], [ASHA]],
    ['no bots', JSON.stringify({ threads: [ASHA], bots: 7 }), [ASHA], [], []]
  ])('a stored choice that is damaged (%s) gives that caller none, and the page says so', async (_name, raw, thread, mira, kai) => {
    await choose([ORDERS], MIRA)
    writeFileSync(h.store.accessFile(EXT_ID), raw)
    expect((await who('thread-1')).emails).toEqual(thread)
    expect((await who('mira')).emails).toEqual(mira)
    expect((await who('kai')).emails).toEqual(kai)
    expect(await view()).toMatchObject({ threadAccounts: thread, bots: [{ accounts: mira }, { accounts: kai }] })
    // Choosing again opens it for that caller only.
    await choose(null, MIRA)
    expect((await who('mira')).emails).toEqual([ASHA, ORDERS, TEAM])
    expect((await who('kai')).emails).toEqual(kai)
  })

  it.each([
    ['with', true, undefined, 'all'],
    ['without', false, [ORDERS], 'project-only']
  ] as const)('an uninstall %s "Also delete saved settings and data"', async (_name, removeData, kept, policy) => {
    await choose([ORDERS], MIRA)
    const { generation } = await installer.setThreadPolicy(EXT_ID, 'project-only')
    await installer.uninstall({ extensionId: EXT_ID, expectedGeneration: generation, removeData })
    expect((await install()).threadPolicy).toBe(policy)
    if (removeData) connect(ASHA, ORDERS, TEAM)
    expect((await view()).bots[0]!.accounts).toEqual(kept)
    expect((await who('mira')).emails).toEqual(kept ?? [ASHA, ORDERS, TEAM])
  })

  it('only a window may choose, and only connected accounts for a bot that is here', async () => {
    await expect(call('extensions.setConnection', { extensionId: EXT_ID, kind: 'accounts', accounts: null }, 'mobile')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(choose([])).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(choose(['nobody@example.com'])).rejects.toMatchObject({ code: 'account_not_found' })
    await expect(choose([ASHA], 'bot-cccccccccccc')).rejects.toMatchObject({ code: 'bot_not_found' })
    expect(await view()).not.toHaveProperty('threadAccounts')
    await choose([ASHA])
    expect(JSON.parse(readFileSync(h.store.accessFile(EXT_ID), 'utf8'))).toEqual({ threads: [ASHA], bots: {} })
  })

  it("a bot's call names its bot, and what it holds for its owner's OK is tied to the accounts it may use", async () => {
    const tools = await mcp.listTools(SERVER)
    const servers = [{ installationId: SERVER, serverName: 'Acme Tools', failing: false, configDigest: 'digest', tools }]
    const asked = vi.fn(async () => ({ isError: false, text: 'ok', content: [] }))
    const bot = new BotMcp({
      catalog: { ensure: async () => undefined, servers: () => servers, listing: () => tools.map((tool) => ({ ...tool, name: `acme__${tool.toolName}` })) } as never,
      manager: { callTool: asked as never, accountsOfCaller: (id, caller) => mcp.accountsOfCaller(id, caller) },
      enabled: () => true,
      extensionConnected: () => true
    })
    const held = { server: SERVER, tool: 'who' } as never
    const open = bot.binding(held, MIRA)
    expect(open).not.toHaveProperty('accounts')
    await choose([ORDERS], MIRA)
    const limited = bot.binding(held, MIRA)
    expect(limited?.accounts).toBeTruthy()
    expect(bot.binding(held, KAI)).toEqual(open)
    await choose([ORDERS, TEAM], MIRA)
    expect(bot.binding(held, MIRA)?.accounts).not.toBe(limited?.accounts)

    const offered = bot.offered(new Set(), MIRA).find((tool) => tool.tool === 'who')!
    await bot.call(offered, {}, new AbortController().signal, { caller: { botId: MIRA, runId: 'run-1' }, extensionLive: () => true })
    expect(asked.mock.calls[0]![6]).toMatchObject({ extensionCaller: { ownerKind: 'bot', ownerId: MIRA } })
  })
})
