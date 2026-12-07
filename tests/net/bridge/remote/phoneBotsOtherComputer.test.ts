/**
 * A phone of the account finds the bots of the owner's other computers too, not only those of the authority, over real
 * sessions: an authority, a second computer with its real profile services, Bridge and bots, and phones that join the
 * authority the way Mousse ID phones do. Only the authority records what each device is; the second computer asks it
 * (`net.nodeKinds`) and keeps the answer, so:
 *
 * - a phone already on the account with bot access on, never known as a phone there, is put on every bot once the
 *   authority's answer arrives (the state a computer was left in before the fix);
 * - a phone that joins later is put on every bot there as on the authority;
 * - Off to Use for a phone not known there yet asks the authority first, and a computer is never put on the bots.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { MmsProfileServices } from '../../../../src/mms/MmsProfileServices'
import { MousseConfigStore } from '../../../../src/mms/config/MousseConfigStore'
import { ProviderAuthService } from '../../../../src/mms/providers/ProviderAuthService'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import { NetService } from '../../../../src/mms/net/NetService'
import { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { accountDevices } from '../../../../src/mms/bridge/remote/botReach'
import { NODE_KINDS_METHOD } from '../../../../src/mms/net/nodeKinds'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

function directory(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  // Windows may hold a database file a moment after it closes; what is left goes with the temporary folder.
  cleanup.push(() => { try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* left for the temp folder */ } })
  return path
}

function profileAt(home: string) {
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.load(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID(), allowLegacyProjectData: false }
  )
  cleanup.push(() => services.stop())
  return services
}

/** The authority, and a second computer of the account with its own bots (`laptop`). */
async function account() {
  const authority = new NetService({ profileDir: directory('kinds-authority-') })
  cleanup.push(() => authority.shutdown())
  await authority.request('net.init', { name: 'desk', listen: true, port: 0 })
  await authority.request('net.protect', { passphrase: 'kinds-protection' })
  const keeper = authority.runtime().identity.self()!.node

  const home = directory('kinds-laptop-')
  const services = profileAt(home)
  vi.spyOn(services.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
  const laptop = new NetService({
    profileDir: home,
    composeRuntime: (runtime) => new BridgeProfileService({ services, runtime, net: laptop }).composition()
  })
  cleanup.push(() => laptop.shutdown())
  // Held until a test lets the laptop ask: the state a computer was in before it knew to ask.
  const held = vi.spyOn(laptop, 'refreshNodeKinds').mockResolvedValue(false)
  const invite = authority.runtime().enrollment.issueNodeInvite({ name: 'laptop', kind: 'computer' }).text
  const joined = (await laptop.request('bridge.join', { invite, name: 'laptop' })) as { node: NodeId }
  await vi.waitFor(() => expect(authority.status().peers).toContainEqual({ node: joined.node, state: 'open' }), { timeout: 15_000 })
  await vi.waitFor(() => expect(laptop.status().peers).toContainEqual({ node: keeper, state: 'open' }), { timeout: 15_000 })

  const make = async (name: string) =>
    (await services.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Keep the servers up', clientRequestId: `make-${name}` })).bot.id

  /** A phone added to the account at the authority, as a Mousse ID phone's request is approved there. */
  const phone = async (name: string): Promise<NodeId> => {
    const device = new NetService({ profileDir: directory('kinds-phone-') })
    cleanup.push(() => device.shutdown())
    const text = authority.runtime().enrollment.issueNodeInvite({ name, kind: 'phone' }).text
    const node = ((await device.request('bridge.join', { invite: text, name })) as { node: NodeId }).node
    // The laptop hears of it through the roster the authority sends it.
    await vi.waitFor(() => expect(accountDevices(laptop.runtime().identity)).toContain(node), { timeout: 15_000 })
    return node
  }
  const stored = () => JSON.parse(readFileSync(join(home, 'bots', 'device-access.json'), 'utf8')) as { bots: Record<string, { mode: string; nodes?: string[] }> }
  const reaches = (botId: string, node: NodeId) => services.botReach!.canReach(botId, node)
  return { authority, keeper, laptop, laptopNode: joined.node, services, held, make, phone, stored, reaches }
}

it('a phone already on the account with bot access on finds the other computer\'s bots once the authority says it is a phone, and one that joins later finds them at once', async () => {
  const a = await account()
  const keeper = await a.make('Server keeper')
  const writer = await a.make('Writer')
  const pocket = await a.phone('pocket')
  const watch = await a.phone('watch')
  // Before the laptop could tell it was a phone, the owner put the watch on Server keeper by hand, and not on Writer.
  a.services.botDeviceAccess.set(keeper, { mode: 'chosen', nodes: [watch] })
  // Before the laptop knows to ask: the phone is on the account with bot access on, and finds no bot here (the bug).
  expect(a.laptop.recordedNodeKind(pocket)).toBeUndefined()
  expect(a.reaches(keeper, pocket)).toBe(false)

  a.held.mockRestore()
  expect(await a.laptop.refreshNodeKinds()).toBe(true)
  expect(a.laptop.recordedNodeKind(pocket)).toBe('phone')
  expect(a.laptop.recordedNodeKind(a.keeper)).toBe('computer')
  await vi.waitFor(() => expect([a.reaches(keeper, pocket), a.reaches(writer, pocket)]).toEqual([true, true]))
  // Stored in each bot's About → Devices.
  expect(a.stored().bots[keeper]?.nodes).toContain(pocket)
  // The watch keeps the bots the owner chose for it; Writer, left off then, stays off.
  expect([a.reaches(keeper, watch), a.reaches(writer, watch)]).toEqual([true, false])

  // A bot the owner turns off for it stays off when the authority's answer comes again.
  a.services.botDeviceAccess.set(writer, { mode: 'this_computer' })
  await a.laptop.refreshNodeKinds()
  expect(a.reaches(writer, pocket)).toBe(false)

  // A phone that joins now is put on every bot here as it joins: the roster change makes the laptop ask.
  const tablet = await a.phone('tablet')
  await vi.waitFor(() => expect([a.reaches(keeper, tablet), a.reaches(writer, tablet)]).toEqual([true, true]), { timeout: 15_000 })
  // The authority itself is a computer: never put on the bots.
  expect(a.reaches(keeper, a.keeper)).toBe(false)
}, 120_000)

it('Off to Use on the other computer, for a phone it does not know yet, asks the authority and puts the phone on every bot; a computer stays off them', async () => {
  const a = await account()
  const keeper = await a.make('Server keeper')
  const pocket = await a.phone('pocket')
  expect(a.reaches(keeper, pocket)).toBe(false)

  // The authority can't be asked: nothing is known, and the phone never connected here, so nothing is guessed.
  await a.laptop.request('bridge.policy', { node: pocket, bots: 'off' })
  await a.laptop.request('bridge.policy', { node: pocket, bots: 'use' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(a.reaches(keeper, pocket)).toBe(false)

  a.held.mockRestore()
  await a.laptop.request('bridge.policy', { node: pocket, bots: 'off' })
  await a.laptop.request('bridge.policy', { node: pocket, bots: 'use' })
  await vi.waitFor(() => expect(a.reaches(keeper, pocket)).toBe(true), { timeout: 15_000 })

  // The authority, a computer, given bot access Off to Use here: about Devices of each bot decides, not this.
  await a.laptop.request('bridge.policy', { node: a.keeper, bots: 'off' })
  await a.laptop.request('bridge.policy', { node: a.keeper, bots: 'use' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(a.reaches(keeper, a.keeper)).toBe(false)
}, 120_000)

it('only the authority answers what each device is, and only to a device of the account', async () => {
  const a = await account()
  a.held.mockRestore()
  const pocket = await a.phone('pocket')
  const ask = (from: NetService, to: NodeId) => from.session(to).rpc(NODE_KINDS_METHOD, {}, { id: newId('rpc'), deadlineMs: 10_000 })
  expect(await ask(a.laptop, a.keeper)).toMatchObject({ v: 1, kinds: expect.arrayContaining([{ node: pocket, kind: 'phone' }, { node: a.laptopNode, kind: 'computer' }]) })
  // The laptop records nothing itself: asked, it refuses rather than pass on what it heard.
  await expect(ask(a.authority, a.laptopNode)).rejects.toSatisfy((error: unknown) => error instanceof NetError && error.code === 'forbidden')
  // Blocked at the authority: refused.
  await a.authority.request('bridge.policy', { node: a.laptopNode, blocked: true })
  await expect(ask(a.laptop, a.keeper)).rejects.toBeInstanceOf(NetError)
}, 120_000)

it('with no kind recorded anywhere, Off to Use puts a device on the bots only when everything it showed here says phone', async () => {
  const a = await account()
  const keeper = await a.make('Server keeper')
  const pocket = await a.phone('pocket')
  const db = a.laptop.runtime().db.database
  /** What the laptop remembers of a device's sessions here (`PeerPresence`). */
  const seen = (node: NodeId, row: { version?: string; legacy?: 1; route?: string } | undefined) => {
    db.prepare('DELETE FROM net_peer_presence WHERE node=?').run(node)
    if (row) db.prepare('INSERT INTO net_peer_presence(node,version,legacy,route,direction,last_seen_at) VALUES(?,?,?,?,?,?)').run(node, row.version ?? null, row.legacy ?? 0, row.route ?? 'phone-webrtc', 'in', Date.now())
  }
  // The authority answers nothing (an earlier build, or out of reach): the laptop's asks stay held.
  for (const [name, row, kind] of [
    ['never connected here', undefined, undefined],
    ['answered net.info as a computer does', { version: '0.2.1' }, undefined],
    ['refused net.info as an older computer does', { legacy: 1 }, undefined],
    // A computer may open a session with no routes record, and is not asked net.info then: only the phone app's link counts.
    ['came over the relay, nothing else known', { route: 'plus-relay' }, undefined],
    ['came over the LAN, nothing else known', { route: 'phone-lan' }, undefined],
    ['came directly, nothing else known', { route: 'direct' }, undefined],
    ['came over the phone app\'s WebRTC link, no grant, no net.info answer, no routes record', {}, 'phone']
  ] as const) {
    seen(pocket, row)
    expect(await a.laptop.deviceKind(pocket), name).toBe(kind)
  }
  // The authority is a computer by everything it showed: its grant and its routes record.
  seen(a.keeper, {})
  expect(await a.laptop.deviceKind(a.keeper)).toBeUndefined()

  // Settings → Devices on the laptop, Off then Use, for the phone it saw: every bot.
  await a.laptop.request('bridge.policy', { node: pocket, bots: 'off' })
  await a.laptop.request('bridge.policy', { node: pocket, bots: 'use' })
  await vi.waitFor(() => expect(a.reaches(keeper, pocket)).toBe(true), { timeout: 15_000 })
}, 120_000)

it('only the current authority\'s record counts: a former authority\'s own rows, and answers from an earlier authority, are not read', async () => {
  const a = await account()
  a.held.mockRestore()
  const pocket = await a.phone('pocket')
  await vi.waitFor(() => expect(a.laptop.recordedNodeKind(pocket)).toBe('phone'), { timeout: 15_000 })
  const db = a.laptop.runtime().db.database
  // A row the laptop would hold had it once kept the list itself: never read while another device keeps it.
  db.prepare('INSERT INTO net_enrollment_kinds(invite,node,kind) VALUES(?,?,?)').run('set_' + a.keeper, a.keeper, 'phone')
  expect(a.laptop.recordedNodeKind(a.keeper)).toBe('computer')
  // An answer the laptop kept from a device that no longer keeps the list: not read.
  db.prepare('UPDATE net_authority_node_kinds SET authority=?').run(newId('node'))
  expect(a.laptop.recordedNodeKind(pocket)).toBeUndefined()
  expect(await a.laptop.refreshNodeKinds()).toBe(true)
  expect(a.laptop.recordedNodeKind(pocket)).toBe('phone')
}, 120_000)

it('a refresh asked for while one is under way asks the authority once more when it ends', async () => {
  const a = await account()
  a.held.mockRestore()
  await a.phone('pocket')
  await vi.waitFor(() => expect(a.laptop.runtime().nodeKinds.kind(a.keeper, a.keeper)).toBe('computer'), { timeout: 15_000 })
  // The ask itself, held at its first call so a second refresh comes while it is under way (as a roster change would).
  const laptop = a.laptop as unknown as { askNodeKinds(): Promise<boolean> }
  const ask = laptop.askNodeKinds.bind(laptop)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let asked = 0
  vi.spyOn(laptop, 'askNodeKinds').mockImplementation(async () => {
    asked += 1
    if (asked === 1) await gate
    return ask()
  })
  const first = a.laptop.refreshNodeKinds()
  const second = a.laptop.refreshNodeKinds()
  release()
  expect(await Promise.all([first, second])).toEqual([true, true])
  expect(asked).toBe(2)
}, 120_000)
