/**
 * Who sees a bot, over real sessions: an owner computer with its real profile services and Bridge, and two phones that
 * joined it. What crosses the wire is checked here: a private bot is not there for any phone, nor in its lists; a phone
 * of somebody without Full finds none; and an old profile's bots are private or not by the lists it was left with.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { MmsProfileServices } from '../../../../src/mms/MmsProfileServices'
import { MousseConfigStore } from '../../../../src/mms/config/MousseConfigStore'
import { ProviderAuthService } from '../../../../src/mms/providers/ProviderAuthService'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import { NetService } from '../../../../src/mms/net/NetService'
import { letGoOf, letThem, mine } from '../../../access/people'
import { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { EventEmitter } from 'node:events'
import { readLists } from '../live/readSource'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function directory(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  // Windows may hold a database file a moment after it closes; what is left goes with the temporary folder.
  cleanup.push(() => { try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* left for the temp folder */ } })
  return path
}

/** The owner's profile services over `home`, as the app opens them. */
function profileAt(home: string, profileId: string) {
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.loadProfile(home),
    { homeDir: home, repoRoot: home, headless: true },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId }
  )
  cleanup.push(() => services.stop())
  return services
}

/** A real bot in the profile's `bots.db`, made by an earlier build: its first turn is not what is tested. */
async function oldBot(home: string, profileId: string, name: string): Promise<string> {
  const services = profileAt(home, profileId)
  vi.spyOn(services.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
  const made = await services.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Keep the servers up', clientRequestId: `old-${name}` })
  await services.stop()
  // The earlier build knew no private bots.
  rmSync(join(home, 'bots', 'private.json'), { force: true })
  return made.bot.id
}

async function owner(at?: { home: string; profileId: string }) {
  const home = at?.home ?? directory('bot-devices-owner-')
  const services = profileAt(home, at?.profileId ?? randomUUID())
  let bridge: BridgeProfileService | undefined
  const net = new NetService({
    profileDir: home,
    composeRuntime: (runtime) => (bridge = new BridgeProfileService({ services, runtime, net })).composition()
  })
  cleanup.push(() => net.shutdown())
  await net.request('net.init', { name: 'desk', listen: true, port: 0 })
  await net.request('net.protect', { passphrase: 'bot-devices-protection' })
  const self = net.runtime().identity.self()!
  const phone = async (name: string) => {
    const device = new NetService({ profileDir: directory('bot-devices-phone-') })
    cleanup.push(() => device.shutdown())
    const invite = net.runtime().enrollment.issueNodeInvite({ name, kind: 'phone' }).text
    const joined = (await device.request('bridge.join', { invite, name })) as { node: NodeId }
    mine(net.runtime().people, joined.node)
    await vi.waitFor(() => expect(net.status().peers).toContainEqual({ node: joined.node, state: 'open' }), { timeout: 15_000 })
    await vi.waitFor(() => expect(device.status().peers).toContainEqual({ node: self.node, state: 'open' }), { timeout: 15_000 })
    const rpc = (method: string, params: unknown) => device.session(self.node).rpc(method, params, { id: newId('rpc'), deadlineMs: 10_000 })
    const answer = async (method: string, params: unknown): Promise<{ ok: unknown } | { code: string; details?: unknown }> => {
      try {
        return { ok: await rpc(method, params) }
      } catch (error) {
        expect(error).toBeInstanceOf(NetError)
        return { code: (error as NetError).code, ...((error as NetError).details ? { details: (error as NetError).details } : {}) }
      }
    }
    return { node: joined.node, answer }
  }
  return { services, net, phone, bridge: () => bridge! }
}

it('a private bot is not there for any phone, one shown again is, and a phone of somebody without Full finds none', async () => {
  // The profile's bots as the bridge reads them, with one bot. A real bot would start its first turn on the computer's
  // own providers; what is tested here is what crosses the wire, not the bot.
  const bot = { id: 'bot-0123456789ab', name: 'Server keeper' }
  const o = await owner()
  const reached: string[] = []
  const service = {
    list: () => ({ bots: [bot] }),
    get: (botId: string) => {
      if (botId !== bot.id) throw Object.assign(new Error('No such bot.'), { code: 'bot_not_found' })
      reached.push('get')
      return { summary: bot, permissions: [], runs: [] }
    },
    chatList: () => { reached.push('chatList'); return { messages: [] } },
    chatListShown: async () => { reached.push('chatList'); return { messages: [] } },
    filesFolderOf: () => '/no-files',
    memoryList: () => { reached.push('memoryList'); return { entries: [], gauge: '' } },
    chatAccept: async () => { reached.push('chatAccept'); return { message: {} } },
    update: () => { reached.push('update'); return { bot } },
    withdrawQueued: async () => 0
  }
  Object.defineProperty(o.services, 'personalBots', { value: { service, liveActivity: () => undefined, events: new EventEmitter(), cancelRemindersOf: () => undefined }, configurable: true })
  const own = await o.phone('pocket')
  const sisters = await o.phone('tablet')

  o.services.botPrivacy.set(bot.id, true)
  const missing = await sisters.answer('bots.get', { botId: 'bot-ffffffffffff' })
  expect(missing).toMatchObject({ code: 'stream_unknown' })
  expect(await own.answer('bots.get', { botId: bot.id })).toEqual(missing)
  expect(await sisters.answer('bots.get', { botId: bot.id })).toEqual(missing)

  o.services.botPrivacy.set(bot.id, false)
  expect(await own.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { id: bot.id, name: 'Server keeper' } } })
  expect(await sisters.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { id: bot.id } } })

  o.services.botPrivacy.set(bot.id, true)
  // With Full access here, so even a Full row (renaming) answers as for a bot that is not there.
  const before = reached.length
  for (const [method, params] of [
    ['bots.get', { botId: bot.id }],
    ['bots.chat.list', { botId: bot.id }],
    ['bots.memory.list', { botId: bot.id }],
    ['bots.chat.send', { botId: bot.id, text: 'Shut the servers down', clientRequestId: 'tablet-1' }],
    ['bots.update', { botId: bot.id, name: 'Mine now' }]
  ] as const)
    expect(await sisters.answer(method, params), method).toEqual(missing)
  // Nothing the private bot holds was read or changed for the tablet: no call reached the bot at all.
  expect(reached.length).toBe(before)
  expect(readLists(o.services, sisters.node).bots).toEqual([])
  o.services.botPrivacy.set(bot.id, false)
  expect(await own.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { name: 'Server keeper' } } })

  // A phone of somebody who is Off or may only read reaches no bot either; with Full again it does.
  for (const [level, reason] of [['off', 'off'], ['read', 'read_only']] as const) {
    letThem(o.net.runtime().people, own.node, level)
    expect(await own.answer('bots.get', { botId: bot.id }), level).toMatchObject({ code: 'forbidden', details: { reason } })
  }
  letThem(o.net.runtime().people, own.node, 'full')
  await letGoOf(o.net.runtime().people, own.node)
  expect(await own.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { id: bot.id } } })

  letThem(o.net.runtime().people, own.node, 'read')
  expect([own, sisters].map((phone) => readLists(o.services, phone.node).bots.map((row) => row.id))).toEqual([[], [bot.id]])
}, 120_000)

it('at the update, a bot kept to its computer is private and one on other devices isn\'t, from the first call on', async () => {
  const home = directory('bot-devices-owner-')
  const profileId = randomUUID()
  const [shown, hidden] = [await oldBot(home, profileId, 'Server keeper'), await oldBot(home, profileId, 'Diary')]
  const lists = join(home, 'bots', 'device-access.json')
  writeFileSync(lists, JSON.stringify({ version: 2, bots: { [shown]: { mode: 'chosen', nodes: [newId('node')] } } }))
  const o = await owner({ home, profileId })
  const phone = await o.phone('pocket')
  expect(await phone.answer('bots.get', { botId: shown })).toMatchObject({ ok: { summary: { id: shown } } })
  expect(await phone.answer('bots.get', { botId: hidden })).toEqual(await phone.answer('bots.get', { botId: 'bot-ffffffffffff' }))
  expect(existsSync(lists)).toBe(false)
}, 120_000)
