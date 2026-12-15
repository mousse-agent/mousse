/**
 * Which devices reach a bot, over real sessions: an owner computer with its real profile services and Bridge, and two
 * phones that joined it. What crosses the wire is checked here: an earlier build's "every device" reaches no phone
 * until the one-time snapshot, which gives it the devices linked then (none on a computer with no networking set up); a
 * phone that joins later with bot access on is put on every bot once, and a bot turned off for it later stays off until
 * its bot access goes Off and on again; a bot left out of a phone's list is not there for that phone, a phone whose
 * switch is off reaches no bot, and each phone's lists stream is its own.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { PeerDirectory } from '../../../../src/mms/bridge/peers'
import { MmsProfileServices } from '../../../../src/mms/MmsProfileServices'
import { MousseConfigStore } from '../../../../src/mms/config/MousseConfigStore'
import { ProviderAuthService } from '../../../../src/mms/providers/ProviderAuthService'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import { NetService } from '../../../../src/mms/net/NetService'
import { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { NetError, newId, type NodeId, type StreamDescriptor } from '../../../../src/shared/net'
import { EventEmitter } from 'node:events'
import { ThreadDisplayProjection } from '../../../../src/mms/bridge/remote/ThreadDisplayProjection'
import { LISTS_STREAM_THREAD_ID } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'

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
    MousseConfigStore.load(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId, allowLegacyProjectData: false }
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
  // What the earlier build stored for it: every device.
  mkdirSync(join(home, 'bots'), { recursive: true })
  writeFileSync(join(home, 'bots', 'device-access.json'), JSON.stringify({ version: 1, bots: { [made.bot.id]: { mode: 'all' } } }))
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
    const watch = (descriptor: StreamDescriptor) => {
      if (!device.runtime().streams.getStream(descriptor.id)) device.runtime().streams.createStream(descriptor, 1)
      const seen = { ready: false, error: undefined as string | undefined }
      const subscription = device.session(self.node).subscribe(descriptor.id, {
        onRecord: () => undefined,
        onCaughtUp: () => { seen.ready = true },
        onSnapshotInstalled: () => { seen.ready = true },
        onError: (code) => { seen.error = code }
      })
      cleanup.push(() => subscription.close())
      /** The bots in the newest lists snapshot this phone stored from the stream. */
      const bots = (): string[] | undefined => {
        const reader = device.runtime().streams.openSnapshot(descriptor.id)
        const projection = new ThreadDisplayProjection(LISTS_STREAM_THREAD_ID)
        let snapshot: { bots?: Array<{ id: string }> } | undefined
        try {
          for (;;) {
            const page = reader.next(4 * 1024 * 1024)
            for (const record of page.records) {
              const update = projection.accept(decodeEnvelope(record.envelope).envelope)
              if (update?.kind === 'snapshot') snapshot = update.value as typeof snapshot
            }
            if (page.done) return snapshot?.bots?.map((bot) => bot.id).sort()
          }
        } finally {
          reader.close()
        }
      }
      return Object.assign(seen, { bots })
    }
    return { node: joined.node, rpc, answer, watch }
  }
  return { services, net, phone, bridge: () => bridge! }
}

it('a phone left out of a bot\'s list finds no such bot, a phone switched off finds none, and each phone reads only its own lists', async () => {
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
  Object.defineProperty(o.services, 'personalBots', { value: { service, liveActivity: () => undefined, events: new EventEmitter() }, configurable: true })
  const mine = await o.phone('pocket')
  const sisters = await o.phone('tablet')

  // A bot without a choice reaches this computer alone: neither phone finds it.
  const missing = await sisters.answer('bots.get', { botId: 'bot-ffffffffffff' })
  expect(missing).toMatchObject({ code: 'stream_unknown' })
  expect(await mine.answer('bots.get', { botId: bot.id })).toEqual(missing)
  expect(await sisters.answer('bots.get', { botId: bot.id })).toEqual(missing)

  // About → Devices: both phones turned on.
  o.services.botDeviceAccess.set(bot.id, { mode: 'chosen', nodes: [mine.node, sisters.node] })
  expect(await mine.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { id: bot.id, name: 'Server keeper' } } })
  expect(await sisters.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { id: bot.id } } })

  // About → Devices: only the owner's phone.
  o.services.botDeviceAccess.set(bot.id, { mode: 'chosen', nodes: [mine.node] })
  // At Full bot access, so even a Full row (renaming) answers as for a bot that is not there.
  await o.net.request('bridge.policy', { node: sisters.node, bots: 'full' })
  const before = reached.length
  for (const [method, params] of [
    ['bots.get', { botId: bot.id }],
    ['bots.chat.list', { botId: bot.id }],
    ['bots.memory.list', { botId: bot.id }],
    ['bots.chat.send', { botId: bot.id, text: 'Shut the servers down', clientRequestId: 'tablet-1' }],
    ['bots.update', { botId: bot.id, name: 'Mine now' }]
  ] as const)
    expect(await sisters.answer(method, params), method).toEqual(missing)
  // Nothing the hidden bot holds was read or changed for the tablet: no call reached the bot at all.
  expect(reached.length).toBe(before)
  expect(await mine.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { name: 'Server keeper' } } })

  // Settings → Devices → Bots on this computer, Off for the owner's own phone: it reaches no bot either. At Use it
  // reads the bot again, but may not rename it.
  await o.net.request('bridge.policy', { node: mine.node, bots: 'off' })
  expect(await mine.answer('bots.get', { botId: bot.id })).toMatchObject({ code: 'forbidden', details: { reason: 'bots_off' } })
  await o.net.request('bridge.policy', { node: mine.node, bots: 'use' })
  expect(await mine.answer('bots.get', { botId: bot.id })).toMatchObject({ ok: { summary: { id: bot.id } } })
  expect(await mine.answer('bots.update', { botId: bot.id, name: 'Mine now' })).toMatchObject({ code: 'forbidden', details: { reason: 'bots_full_needed' } })

  // Each phone opens lists of its own; the other phone can't read them, even knowing the stream's id.
  const ownLists = (await mine.rpc('bridge.lists.open', {})) as { descriptor: StreamDescriptor }
  const theirLists = (await sisters.rpc('bridge.lists.open', {})) as { descriptor: StreamDescriptor }
  expect(ownLists.descriptor.id).not.toBe(theirLists.descriptor.id)
  const reading = mine.watch(ownLists.descriptor)
  const guessing = sisters.watch(ownLists.descriptor)
  await vi.waitFor(() => expect(reading.ready).toBe(true), { timeout: 15_000 })
  await vi.waitFor(() => expect(guessing.error).toBe('forbidden'), { timeout: 15_000 })
  expect(guessing.ready).toBe(false)
  // The lists each phone reads carry the bots it reaches.
  const listed = (node: NodeId) => (o.services.botReach!.hiddenFor(node)?.(bot.id) ? [] : [bot.id])
  expect(listed(mine.node)).toEqual([bot.id])
  expect(listed(sisters.node)).toEqual([])
}, 120_000)

const storedAt = (home: string) => JSON.parse(readFileSync(join(home, 'bots', 'device-access.json'), 'utf8')) as { version: number; bots: Record<string, unknown> }

it('on a computer with networking set up, an old bot reaches no phone until the account\'s devices can be read, then the devices linked then', async () => {
  const home = directory('bot-devices-owner-')
  const profileId = randomUUID()
  const botId = await oldBot(home, profileId, 'Server keeper')
  // Networking was set up before the update.
  const earlier = new NetService({ profileDir: home })
  await earlier.request('net.init', { name: 'desk', listen: true, port: 0 })
  await earlier.shutdown()
  // The engine is still starting: the account's devices can't be read yet.
  const unread = vi.spyOn(PeerDirectory.prototype, 'accountDevices').mockReturnValue(undefined)
  const o = await owner({ home, profileId })
  const mine = await o.phone('pocket')
  const missing = await mine.answer('bots.get', { botId: 'bot-ffffffffffff' })
  expect(missing).toMatchObject({ code: 'stream_unknown' })
  expect(storedAt(home).version).toBe(1)
  expect(await mine.answer('bots.get', { botId })).toEqual(missing)

  // The devices can be read: the next time Bridge reads them (here a second phone joining), every old bot gets them.
  unread.mockRestore()
  const sisters = await o.phone('tablet')
  await vi.waitFor(() => expect(storedAt(home).version).toBe(2))
  expect((storedAt(home).bots[botId] as { nodes: string[] }).nodes.sort()).toEqual([mine.node, sisters.node].sort())
  expect(await mine.answer('bots.get', { botId })).toMatchObject({ ok: { summary: { id: botId } } })
  expect(await sisters.answer('bots.get', { botId })).toMatchObject({ ok: { summary: { id: botId } } })
}, 120_000)

it('on a computer with no networking set up, an old bot becomes this computer\'s alone when the bots open; a phone linked later reaches it only because it joined with bot access on', async () => {
  const home = directory('bot-devices-owner-')
  const profileId = randomUUID()
  const botId = await oldBot(home, profileId, 'Server keeper')
  // Networking is set up after the update, on an account that already has a device: the first list Bridge reads holds it.
  const already = newId('node')
  const joined = vi.spyOn(PeerDirectory.prototype, 'accountDevices').mockReturnValue([already as NodeId])
  const o = await owner({ home, profileId })
  expect(storedAt(home)).toEqual({ version: 2, bots: { [botId]: { mode: 'this_computer' } } })
  expect(o.services.botReach!.canReach(botId, already)).toBe(false)
  joined.mockRestore()
  // The snapshot gave the bot no device. A phone that joins from another computer of the account with bot access on (Use, the default) is
  // then put on every bot, as Yes to a paired phone's bot access question would (`offerBotsToPhones`); the device that
  // was already on the account is not.
  const mine = await o.phone('pocket')
  await vi.waitFor(() => expect(storedAt(home)).toEqual({ version: 2, bots: { [botId]: { mode: 'chosen', nodes: [mine.node] } } }))
  expect(await mine.answer('bots.get', { botId })).toMatchObject({ ok: { summary: { id: botId } } })
  expect(o.services.botReach!.canReach(botId, already)).toBe(false)
}, 120_000)

it('a phone that joins from another computer of the account finds every bot; a bot turned off for it stays off through roster changes and Use to Full, until its bot access goes Off and back on', async () => {
  const o = await owner()
  vi.spyOn(o.services.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
  const make = async (name: string) =>
    (await o.services.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Keep the servers up', clientRequestId: `make-${name}` })).bot.id
  const keeper = await make('Server keeper')
  const writer = await make('Writer')
  const mine = await o.phone('pocket')
  // What the phone's lists stream lists (`MmsListsSource` filters with this, and repushes when the reach changes).
  const finds = (node: NodeId) => [keeper, writer].filter((botId) => !o.services.botReach!.hiddenFor(node)?.(botId))
  await vi.waitFor(() => expect(finds(mine.node)).toEqual([keeper, writer]))
  expect(await mine.answer('bots.get', { botId: writer })).toMatchObject({ ok: { summary: { id: writer } } })

  // The phone's own lists stream, opened once and kept open through every change below.
  const lists = mine.watch(((await mine.rpc('bridge.lists.open', {})) as { descriptor: StreamDescriptor }).descriptor)
  await vi.waitFor(() => expect(lists.bots()).toEqual([keeper, writer].sort()), { timeout: 15_000 })

  // About → Devices of Writer: the phone turned off.
  o.services.botDeviceAccess.set(writer, { mode: 'this_computer' })
  await vi.waitFor(() => expect(lists.bots()).toEqual([keeper]), { timeout: 15_000 })
  const missing = await mine.answer('bots.get', { botId: 'bot-ffffffffffff' })
  expect(await mine.answer('bots.get', { botId: writer })).toEqual(missing)
  // Another phone joining (a roster change, and a connection) and Use to Full leave Writer off for it.
  const sisters = await o.phone('tablet')
  // The tablet is new here: it gets every bot, Writer too.
  await vi.waitFor(() => expect(finds(sisters.node)).toEqual([keeper, writer]))
  await o.net.request('bridge.policy', { node: mine.node, bots: 'full' })
  expect(await mine.answer('bots.get', { botId: writer })).toEqual(missing)
  expect(finds(mine.node)).toEqual([keeper])

  // Settings → Devices: Off, then Use. Every bot again, as soon as the setting is saved.
  await o.net.request('bridge.policy', { node: mine.node, bots: 'off' })
  await o.net.request('bridge.policy', { node: mine.node, bots: 'use' })
  expect(finds(mine.node)).toEqual([keeper, writer])
  expect(await mine.answer('bots.get', { botId: writer })).toMatchObject({ ok: { summary: { id: writer } } })
  // The same open stream gets both bots, with no reconnect.
  await vi.waitFor(() => expect(lists.bots()).toEqual([keeper, writer].sort()), { timeout: 15_000 })
  expect(lists.error).toBeUndefined()
}, 120_000)

it('a bot turn held to a phone acts up to the phone\'s limit here, and only reads once the phone is blocked, off, off the bot\'s list or out of the account', async () => {
  const botId = 'bot-0123456789ab'
  const o = await owner()
  const mine = await o.phone('pocket')
  const limit = () => o.services.botReach!.turnLimit!(botId, mine.node)
  o.services.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [mine.node] })
  await o.net.request('bridge.policy', { node: mine.node, maxPermissionMode: 'auto', bots: 'use' })
  expect(limit()).toBe('auto')
  await o.net.request('bridge.policy', { node: mine.node, maxPermissionMode: 'ask' })
  expect(limit()).toBe('ask')

  // Blocked in Settings → Devices.
  await o.net.request('bridge.policy', { node: mine.node, blocked: true })
  expect(limit()).toBeNull()
  await o.net.request('bridge.policy', { node: mine.node, blocked: false })
  expect(limit()).toBe('ask')

  // Bots switched Off for the phone.
  await o.net.request('bridge.policy', { node: mine.node, bots: 'off' })
  expect(limit()).toBeNull()
  await o.net.request('bridge.policy', { node: mine.node, bots: 'use' })
  expect(limit()).toBe('ask')

  // Left off the bot's Devices list.
  o.services.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [] })
  expect(limit()).toBeNull()
  o.services.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [mine.node] })
  expect(limit()).toBe('ask')

  // Left the account.
  const left = vi.spyOn(PeerDirectory.prototype, 'accountDevices').mockReturnValue([])
  cleanup.push(() => left.mockRestore())
  expect(limit()).toBeNull()
}, 120_000)
