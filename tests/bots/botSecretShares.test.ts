/**
 * `/secform` for a bot, through its own methods (`bots.secrets.*`), as a window here calls them and as another computer's
 * window does through the bot's remote rows: the values go once into this computer's secret store for the bot's chat,
 * its chat gets the chip's line with the names only, the chips are listed and revoked, and only a person at a Mousse
 * window may do any of it. A secret value is no part of what the request ledger matches a retry on.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotRouter } from '../../src/mms/bridge/routed/BotRouter'
import { qualifyId } from '../../src/shared/threadRef'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { RpcContext } from '../../src/mms/net/contracts'
import { SecretShares } from '../../src/mms/secrets/SecretShares'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { SECFORM_LINE_PREFIX, type SecretShareView } from '../../src/shared/secform'
import { botFixture, chatOf, createBot, type BotFixture } from './botFixture'

const TOKEN = 'ghp_SyntheticTokenForTestsOnly0123456789'
const PASSWORD = 'pw-Synthetic-For-Tests-Only-7'

const connection = { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() }
const window = { connection: { ...connection, clientType: 'gui' } } as unknown as HandlerContext

let f: BotFixture
let home: string
let vault: SecretVault
let domains: DomainHandlerRegistry
let botId: string
let chatThread: string

beforeEach(async () => {
  f = botFixture()
  home = mkdtempSync(join(tmpdir(), 'bot-secform-'))
  vault = new SecretVault({ profileRoot: home, threadAlive: () => true })
  const shares = new SecretShares({ profileRoot: home, vault, threadAlive: () => true, botHome: (id) => f.bots.service.secretHome(id) })
  // As the profile wires it once its bots are open.
  f.bots.service.setSecretShares(() => shares)
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Clay', reply: 'Hello!' })).botId
  chatThread = f.store.registry(botId)!.homeThreadId!
})

afterEach(() => {
  f.close()
  rmSync(home, { recursive: true, force: true })
})

const form = { fields: [{ name: 'GITHUB_TOKEN', label: 'GitHub token' }, { name: 'DB_PASS' }], values: [TOKEN, PASSWORD], expiry: '1d' }

/** Every file of the secret folder but the store itself. */
const besideTheStore = (): string => readdirSync(join(home, 'secrets'), { recursive: true })
  .map((entry) => join(home, 'secrets', String(entry)))
  .filter((path) => statSync(path).isFile() && !path.endsWith('refs.json'))
  .map((path) => readFileSync(path, 'utf8'))
  .join('\n')

/** Another computer's call to a remote row, through admission, its first check and its run. */
function remote() {
  const methods = remoteBotMethods({ bots: () => f.bots.service, reach: { level: () => 'use', canReach: () => true } })
  const caller = { caller: { node: 'n_laptop', user: 'u' } } as unknown as RpcContext
  const row = (method: string) => methods.find((each) => each.method === method)!
  const call = async (method: string, params: Record<string, unknown>) => {
    const valid = row(method).validate!(params)
    row(method).authorize?.(valid, caller)
    await row(method).authorizeNew?.(valid, caller)
    return row(method).handle(valid, caller)
  }
  return { row, call }
}

describe('shared with a bot of this computer', () => {
  it("keeps every value for the bot's chat, posts the chip's line with the names only, and lists and revokes it", async () => {
    const { share } = await domains.dispatch(window, 'bots.secrets.share', { botId, ...form }) as { share: SecretShareView }
    expect(share).toMatchObject({ names: ['GITHUB_TOKEN', 'DB_PASS'], state: 'saved', botId })
    expect(vault.value('GITHUB_TOKEN')).toBe(TOKEN)
    expect(vault.usableIn('GITHUB_TOKEN', chatThread)).toBe(true)
    expect(vault.usableIn('GITHUB_TOKEN', 'another-thread')).toBe(false)

    const line = chatOf(f, botId).find((message) => message.id === `${SECFORM_LINE_PREFIX}${share.shareId}`)
    expect(line?.text).toContain('GITHUB_TOKEN')
    for (const value of [TOKEN, PASSWORD]) {
      expect(JSON.stringify(share)).not.toContain(value)
      expect(JSON.stringify(chatOf(f, botId))).not.toContain(value)
      expect(besideTheStore()).not.toContain(value)
    }

    const listed = await domains.dispatch(window, 'bots.secrets.list', { botId }) as { shares: SecretShareView[] }
    expect(listed.shares.map((each) => [each.shareId, each.state])).toEqual([[share.shareId, 'saved']])
    const revoked = await domains.dispatch(window, 'bots.secrets.revoke', { botId, shareId: share.shareId }) as { share: SecretShareView }
    expect(revoked.share.state).toBe('revoked')
    expect(vault.has('GITHUB_TOKEN')).toBe(false)
  })

  it('only from a person at a window here: never the CLI, an agent, MCP or a call that came through another device', async () => {
    const callers = [
      ...['cli', 'agent', 'mcp', undefined].map((clientType) => ({ connection: { ...connection, clientType } })),
      { connection: { ...connection, clientType: 'gui', bridgeCaller: { node: 'n_phone' } } }
    ] as unknown as HandlerContext[]
    for (const caller of callers) {
      await expect(domains.dispatch(caller, 'bots.secrets.share', { botId, ...form })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(domains.dispatch(caller, 'bots.secrets.list', { botId })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(domains.dispatch(caller, 'bots.secrets.revoke', { botId, shareId: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(vault.has('GITHUB_TOKEN')).toBe(false)
  })

  it('a refusal never repeats a value, and keeps nothing', async () => {
    const reused = { botId, fields: [{ name: 'GITHUB_TOKEN' }, { name: 'PATH' }], values: [TOKEN, PASSWORD], expiry: '1d' }
    const refused = await domains.dispatch(window, 'bots.secrets.share', reused).catch((error: Error) => error) as Error & { code: string }
    expect(refused.code).toBe('invalid_params')
    expect(refused.message).not.toContain(TOKEN)
    expect(refused.message).not.toContain(PASSWORD)
    expect(vault.has('GITHUB_TOKEN')).toBe(false)
    // An unknown key is refused without naming it: it might hold a value.
    const named = await domains.dispatch(window, 'bots.secrets.share', { botId, ...form, [TOKEN]: true }).catch((error: Error) => error) as Error
    expect(named.message).not.toContain(TOKEN)
  })
})

describe('shared from a window of another computer', () => {
  it("is kept here for the bot's chat with the router's person mark, and posts its line; without the mark it is refused", async () => {
    const { call } = remote()
    // A call with no mark is missing a key the row needs; one marked as anything but a person is no person's.
    await expect(call('bots.secrets.share', { botId, ...form })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(call('bots.secrets.share', { botId, ...form, window: 'agent' })).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'person_only' } })
    await expect(call('bots.secrets.list', { botId, window: 'agent' })).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'person_only' } })
    expect(vault.has('GITHUB_TOKEN')).toBe(false)

    const { share } = await call('bots.secrets.share', { botId, ...form, singleUse: true, window: 'person' }) as { share: SecretShareView }
    expect(share).toMatchObject({ names: ['GITHUB_TOKEN', 'DB_PASS'], singleUse: true, state: 'saved' })
    expect(vault.value('DB_PASS')).toBe(PASSWORD)
    expect(vault.usableIn('DB_PASS', chatThread)).toBe(true)
    expect(chatOf(f, botId).some((message) => message.id === `${SECFORM_LINE_PREFIX}${share.shareId}`)).toBe(true)

    const listed = await call('bots.secrets.list', { botId, window: 'person' }) as { shares: SecretShareView[] }
    expect(listed.shares.map((each) => each.shareId)).toEqual([share.shareId])
    const revoked = await call('bots.secrets.revoke', { botId, shareId: share.shareId, window: 'person' }) as { share: SecretShareView }
    expect(revoked.share.state).toBe('revoked')
    expect(vault.has('DB_PASS')).toBe(false)
  })

  it('leaves the values out of what the request ledger matches a retry on, and keeps the rest', () => {
    const share = remote().row('bots.secrets.share')
    const params = { botId, ...form, window: 'person' }
    const matched = share.ledgerMatch!(share.validate!(params))
    expect(matched).toEqual({ botId, fields: form.fields, expiry: '1d', window: 'person' })
    expect(JSON.stringify(matched)).not.toContain(TOKEN)
    // Rows that hold no secret are matched on all of their params, as before.
    expect(remote().row('bots.secrets.revoke').ledgerMatch).toBeUndefined()
  })
})

describe("a window's call here for a bot of another computer", () => {
  const LAPTOP = 'nod_00000000000000000000000001'
  const PC = 'nod_00000000000000000000000002'
  const routerWith = (callBot: ReturnType<typeof vi.fn>) => new BotRouter({
    client: { callBot, botVersions: vi.fn() } as never,
    registry: { row: () => undefined, rows: () => [], onChange: () => () => undefined, chats: { open: vi.fn(), messages: () => [] } } as never,
    online: () => true,
    name: () => 'PC',
    self: () => LAPTOP,
    enabled: () => true,
    emit: () => undefined
  })

  it("goes to that computer as its own bot's call, marked as a person's; the command line's carries no mark", async () => {
    const callBot = vi.fn(async () => ({ share: { shareId: 's1', names: ['GITHUB_TOKEN', 'DB_PASS'], state: 'saved' } }))
    const router = routerWith(callBot)
    const remoteBot = qualifyId(PC, 'bot-0123456789ab')
    await router.dispatch({ connection: { clientType: 'gui', id: 'w1' } } as unknown as HandlerContext, 'bots.secrets.share', { botId: remoteBot, ...form })
    expect(callBot).toHaveBeenCalledWith(PC, 'bots.secrets.share', { botId: 'bot-0123456789ab', ...form, window: 'person' }, expect.objectContaining({ write: true }))
    // A mark the caller sets itself is not taken: only the router marks a window's call.
    await router.dispatch({ connection: { clientType: 'cli', id: 'c1' } } as unknown as HandlerContext, 'bots.secrets.list', { botId: remoteBot, window: 'person' })
    expect(callBot).toHaveBeenLastCalledWith(PC, 'bots.secrets.list', { botId: 'bot-0123456789ab' }, expect.objectContaining({ write: false }))
  })
})
