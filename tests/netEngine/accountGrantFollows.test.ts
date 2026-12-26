import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { NetDatabase } from '../../src/mms/net/store/database'
import { isUnplaced, SqlitePeople } from '../../src/mms/net/store/people'
import { ME } from '../../src/shared/accessByPerson'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { EnginePeerStore, accountReservation } from '../../src/mms/netEngine/store'
import type { AccountPort } from '../../src/mms/netEngine/account'
import { give, mine, own, personHere } from '../access/people'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { Fabric, eventually, rowFor, type Computer } from './checks/harness'
import { readView } from './watchedView'

let made = 0

/** The pairings of a computer, and what its Mousse ID tells them. */
const inside = (on: Computer) => {
  const engine = on.mms.netEngine as unknown as { started: { peers: EnginePeerStore }; plus: { account: { port: AccountPort } } }
  return { peers: engine.started.peers, port: engine.plus.account.port }
}

describe('access under a Plus account grant', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  function computer(name: string, devices = fabric): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    devices.network.routes.set(identity, [`tcp://192.168.66.${++made}:47100`])
    devices.network.ports.set(identity, 47100)
    return devices.computer(name)
  }

  /** An owner on Mousse ID with a private bot and one more, and a computer the account links to it. */
  async function linked(fabric: Fabric, name: string) {
    fabric.network.minor = 2
    fabric.network.features.push('account-computers')
    const owner = await computer(`${name}-owner`, fabric)
    // Its identity is 32 bytes (`endpoint-` and 23 more), as a real one: only such a device has a key of its own.
    const laptop = await computer(`${name}-laptop`.padEnd(23, '-'), fabric)
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const make = async (bot: string) => (await owner.mms.personalBots!.service.create({
      look: { colour: 'teal', accessory: 'cap' }, name: bot, description: bot, clientRequestId: `${name}-${bot}`
    })).bot.id
    const [hidden, shown] = [await make('Hidden'), await make('Shown')]
    owner.mms.botPrivacy.set(hidden, true)
    /** The account gives the laptop this grant under this binding: the row it has from then on. */
    const link = async (grant: number, binding: string) => {
      fabric.network.accountGrants.add(String(grant))
      fabric.network.computerBindings.set(String(grant), binding.repeat(64))
      fabric.network.grant(owner.endpoint, laptop.endpoint, grant, 'work')
      owner.fake!.emit({ ev: 'account' })
      await eventually(() => expect(rowFor(owner, laptop)).toMatchObject({ grant: String(grant), computerBinding: binding.repeat(64) }))
      return rowFor(owner, laptop)!.localId
    }
    const reaches = (node: NodeId) => [hidden, shown].map((bot) => owner.mms.botReach!.canReach(bot, node))
    return { owner, laptop, link, reaches }
  }

  it('a computer is still the same person\'s when its account binding changes, one that is Off too, and never finds a private bot', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const { owner, link, reaches } = await linked(fabric, 'rebound')
    const first = await link(9320, 'a')
    // The Mousse ID says nothing of whose it is: it does nothing here until its owner does.
    expect(personHere(owner, first)).toMatchObject({ name: '', level: 'off' })
    expect(reaches(first)).toEqual([false, false])
    give(owner, first, 'full')
    expect(reaches(first)).toEqual([false, true])
    const kim = personHere(owner, first)
    const second = await link(9321, 'b')
    expect(second).not.toBe(first)
    expect(personHere(owner, second)).toEqual(kim)
    expect(reaches(second)).toEqual([false, true])

    give(owner, second, 'off')
    const fourth = await link(9323, 'd')
    expect(personHere(owner, fourth)).toEqual({ ...kim, level: 'off' })
    expect(reaches(fourth)).toEqual([false, false])
    give(owner, fourth, 'full')
    expect(reaches(fourth)).toEqual([false, true])
  }, 120_000)

  it('a computer that is away keeps when it was last seen, and its version, when the account gives it a new grant', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const { owner, laptop, link } = await linked(fabric, 'seen')
    const node = await link(9340, 'a')
    const shown = () => owner.mms.netEngine.rows().find((row) => row.node === node)
    fabric.network.accountGrants.add('9342')
    fabric.network.computerBindings.set('9342', 'a'.repeat(64))
    fabric.network.grant(laptop.endpoint, owner.endpoint, 9342, 'work')
    laptop.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(laptop, owner)?.grant).toBe('9342'))
    for (const { endpoint } of [owner, laptop]) fabric.network.nearby.add(endpoint)
    fabric.network.dial(laptop.fake!, owner.endpoint)
    await eventually(() => expect(shown()).toMatchObject({ connection: 'connected', version: expect.any(String) }))
    await laptop.mms.netEngine.stop()
    await eventually(() => expect(shown()?.connection).toBe('disconnected'))
    const { version, lastSeenAt } = shown()!
    expect(lastSeenAt).toBeGreaterThan(0)
    const away = Date.now()

    // Each start of Mousse gives every computer of the Mousse ID a new grant, those that are away too.
    expect(await link(9341, 'a')).toBe(node)
    expect(shown()?.version).toBe(version)
    await fabric.restartEngine(owner)
    await eventually(() => expect(shown()).toMatchObject({ connection: 'disconnected', version }))
    // The time on disk is written just before or after the one shown until now: it may be a moment off, never from now.
    expect(shown()!.lastSeenAt).toBeGreaterThan(lastSeenAt! - 1_000)
    expect(shown()!.lastSeenAt).toBeLessThanOrEqual(away)
  }, 60_000)

  it('signing out disconnects every one, and one left out of a bot is still left out once they are back', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const { owner, laptop, link, reaches } = await linked(fabric, 'opt-out')
    const studio = await computer('opt-out-studio', fabric)
    fabric.network.accountGrants.add('9331')
    fabric.network.computerBindings.set('9331', '2'.repeat(64))
    fabric.network.grant(owner.endpoint, studio.endpoint, 9331, 'work')
    const node = await link(9330, '1')
    own(owner, node)
    await eventually(() => expect(rowFor(owner, studio)?.grant).toBe('9331'))
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    for (const grant of [9330, 9331]) fabric.network.revoke(owner.endpoint, grant)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect([laptop, studio].filter((peer) => rowFor(owner, peer))).toEqual([]))
    owner.fake!.answer('account.status', () => ({ state: 'active', account: 'me' }))
    expect(reaches(await link(9332, '1'))).toEqual([false, true])
  }, 120_000)

  it('an automatic computer gets both directions and no access; let in, only the bots on every device', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    fabric.network.minor = 2
    fabric.network.features.push('account-computers')
    const owner = await computer('auto-owner', fabric)
    const caller = await computer('auto-caller', fabric)
    for (const endpoint of [owner.endpoint, caller.endpoint])
      fabric.network.relayed.set(endpoint, 'relay://relay-eu1.mousse.work:443')
    function allow(host: Computer, peer: Computer, grant: number, binding: string) {
      fabric.network.accountGrants.add(String(grant))
      fabric.network.computerBindings.set(String(grant), binding.repeat(64))
      fabric.network.grant(host.endpoint, peer.endpoint, grant, 'work')
      host.fake!.emit({ ev: 'account' })
    }
    allow(owner, caller, 9305, 'a')
    allow(caller, owner, 9306, 'b')
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBe('9305'))
    await eventually(() => expect(rowFor(caller, owner)?.grant).toBe('9306'))
    const node = rowFor(owner, caller)!.localId
    const host = rowFor(caller, owner)!.localId
    const person = (id = node) => personHere(owner, id)
    expect(person()).toMatchObject({ name: '', level: 'off' })
    own(owner, node)
    expect(rowFor(owner, caller)?.ways).toBeUndefined()
    expect(rowFor(caller, owner)?.ways).toBeUndefined()
    // The helper's keeper reports both paths without a desktop pairing or dial.
    fabric.network.dial(caller.fake!, owner.endpoint)
    fabric.network.dial(owner.fake!, caller.endpoint)
    await eventually(() => expect(caller.mms.netEngine.online(host)).toBe(true))
    await eventually(() => expect(owner.mms.netEngine.online(node)).toBe(true))
    expect(owner.mms.netEngine.status().devices.find((d) => d.node === node)?.route).toBe('relay')
    const client = caller.mms.netEngine.client(host)
    // Account access cannot be turned into a permanent outgoing peer by sending pairback.
    await expect(client.pairback({ routes: [] }, 5_000)).rejects.toMatchObject({ code: 'bad_request' })
    const opens = (botId: string) => readView(client, { kind: 'bot', botId })
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const made = async (name: string) => (await owner.mms.personalBots!.service.create({
      look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `auto-${name}`
    })).bot.id
    const hidden = await made('Private')
    owner.mms.botPrivacy.set(hidden, true)
    await expect(opens(hidden)).rejects.toMatchObject({ code: 'stream_unknown' })
    const shared = await made('Shared')
    await expect(opens(shared)).resolves.toMatchObject({ bot: { id: shared } })
    allow(owner, caller, 9307, 'c')
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBe('9307'))
    const next = rowFor(owner, caller)!.localId
    expect(next).not.toBe(node)
    expect(rowFor(owner, caller)?.computerBinding).toBe('c'.repeat(64))
    // Another sign-in of the same computer: it is still its owner's.
    expect(person(next).id).toBe(ME)
    const engine = owner.mms.netEngine
    expect(engine.status().devices.find((d) => d.node === next)).toMatchObject({ automaticComputer: true })
    expect(engine.helperEnvironment().MOUSSE_NET_ACCOUNT_COMPUTERS).toBe('1')
    give(owner, next, 'off')
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    fabric.network.revoke(owner.endpoint, 9307)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    expect(engine.online(next)).toBe(false)
    owner.fake!.answer('account.status', () => ({ state: 'active', account: 'me' }))
    // Signed in again, the helper verifies the list and issues a fresh grant for the same membership.
    allow(owner, caller, 9308, 'c')
    await eventually(() => expect(rowFor(owner, caller)?.computerBinding).toBe('c'.repeat(64)))
    const returning = rowFor(owner, caller)!.localId
    expect(returning).not.toBe(next)
    expect(engine.isEngine(returning)).toBe(true)
    expect(person(returning)).toMatchObject({ name: 'Kim', level: 'off' })
  }, 120_000)

  /**
   * The owner and a phone whose grant there the account holds; then the helper lets it in again as `grant`, at the
   * role it held (a role edit would close its connections, which is not what this checks).
   */
  async function letInAgain(name: string, grant: number) {
    const owner = await computer(`${name}-owner`),
      phone = await computer(`${name}-phone`)
    const { ownerOnCaller } = await fabric.pair(owner, phone)
    const held = fabric.network.grantsAt(owner.endpoint).find((item) => item.caller === phone.endpoint)!
    fabric.network.accountGrants.add(String(held.grant))
    fabric.network.accountGrants.add(String(grant))
    fabric.network.grant(owner.endpoint, phone.endpoint, grant, held.role)
    return { owner, phone, ownerOnCaller }
  }

  it('a phone removed here and allowed again on another computer belongs to nobody; Allow here says whose it is', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const owner = await computer('phone-back-owner', fabric)
    const { peers, port } = inside(owner)
    const endpoint = '6'.repeat(64)
    const comes = (grant: string) =>
      peers.add({ endpoint, fingerprint: 'fp', grant, name: 'Phone', state: 'connected', source: 'account', deviceKind: 'phone', pairedAt: 1 }, accountReservation(endpoint)).localId
    port.place(endpoint, 'me')
    const first = comes('9401')
    expect(personHere(owner, first)).toMatchObject({ id: ME, level: 'full' })
    peers.prune(first)
    const second = comes('9402')
    expect(personHere(owner, second)).toMatchObject({ id: second, level: 'off' })
    peers.prune(second)
    port.place(endpoint, { name: 'Kim', level: 'read' })
    expect(personHere(owner, comes('9403'))).toMatchObject({ name: 'Kim', level: 'read' })
  }, 120_000)

  it('an Allow here for a device already paired says whose it is from then on', async ({ onTestFinished }) => {
    const { owner, phone } = await letInAgain('merge', 9311)
    const node = rowFor(owner, phone)!.localId
    const { people, access } = owner.mms.net.runtime()
    const before = people.personOf(node)
    if (isUnplaced(before, node)) people.place([node], ME)
    // The computer stops before what was going ends: the handover is on disk with the new person.
    const revoke = vi.spyOn(access, 'revokePerson').mockResolvedValue()
    onTestFinished(() => revoke.mockRestore())
    inside(owner).port.place(phone.endpoint, { name: 'Kim', level: 'read' })
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9311'))
    expect(rowFor(owner, phone)!.localId).toBe(node)
    expect(personHere(owner, node)).toMatchObject({ name: 'Kim', level: 'read' })
    expect(people.unfinished([node])).toHaveLength(1)
  }, 120_000)

  it('serves a connection after the account projects its explicit grant', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('next-conn', 9301)
    const release = owner.fake!.hold('grants.list')
    owner.fake!.emit({ ev: 'account' })
    try {
      await fabric.restartHelper(phone)
      await eventually(() => expect(owner.fake!.requests.some((request) => request.op === 'grants.list')).toBe(true))
      expect(rowFor(owner, phone)!.grant).not.toBe('9301')
    } finally {
      release()
    }
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9301'))
    await fabric.connect(phone, ownerOnCaller)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('reached only through the Mousse relay, it is served and keeps getting answers past ten seconds', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('relay', 9304)
    // From here the phone reaches the computer only through the Mousse relay, as an account phone does.
    fabric.network.relayed.set(owner.endpoint, 'relay://relay-eu1.mousse.work:443')
    owner.fake!.emit({ ev: 'account' })
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9304'))
    await eventually(() => expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true), 30_000)
    const node = rowFor(owner, phone)!.localId
    expect(owner.mms.netEngine.status().devices.find((row) => row.node === node)?.route).toBe('relay')
    // Answers keep coming for more than ten seconds: nothing refuses or closes the session after its hello.
    const path = fabric.folder()
    const until = Date.now() + 12_000
    while (Date.now() < until) {
      const project = await phone.dispatch('projects.open', { node: ownerOnCaller, path })
      expect((project.project ?? project).id).toBeTruthy()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true)
  }, 120_000)

  it('a connection whose wait ends with its row replaced is attached again under the new row', async () => {
    const owner = await computer('replaced-owner'),
      phone = await computer('replaced-phone')
    const { ownerOnCaller } = await fabric.pair(owner, phone)
    const old = rowFor(owner, phone)!
    const held = fabric.network.grantsAt(owner.endpoint).find((item) => item.caller === phone.endpoint)!
    // The pairing event publishes the replacement before its connection is served.
    fabric.network.grant(owner.endpoint, phone.endpoint, 9303, held.role)
    owner.fake!.emit({ ev: 'enrolled', identity: phone.endpoint, grant: 9303, name: 'Phone' })
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)).toMatchObject({ grant: '9303' }))
    expect(rowFor(owner, phone)!.localId).not.toBe(old.localId)
    // On the connection its restarted helper brought up, not a new dial.
    await eventually(() => expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true), 30_000)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('takes the new grant when the account list arrives, before the phone connects again', async () => {
    const { owner, phone } = await letInAgain('list', 9302)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9302'))
  }, 120_000)
})

describe('account-computer row stability across reconcileGrants', () => {
  const ENDPOINT = '04'.padEnd(130, 'ab')
  const BINDING_A = 'a'.repeat(64)
  const BINDING_B = 'b'.repeat(64)

  // Inputs: reconcile trigger (startup, account event, sign-out), account.status (absent, off, error,
  // signed_out, active), grants.list (empty, same binding with new grant id, new binding), account.devices
  // (includes endpoint, excludes endpoint).
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-acct-stable-'))
    const db = new NetDatabase({ profileDir: dir })
    const peers = new EnginePeerStore(db)
    const people = new SqlitePeople(db)
    peers.peopleWritten = () => people.written()
    const isMine = (node: NodeId) => people.personOf(node).id === ME
    const tornDown: NodeId[] = []
    const row = peers.add({
      endpoint: ENDPOINT,
      fingerprint: 'fp',
      grant: '10',
      name: 'Mac mini',
      state: 'connected',
      source: 'account',
      computerBinding: BINDING_A,
      pairedAt: 1
    })
    mine(people, row.localId)
    let currentHelper: EngineHelper | undefined
    const pairing = new EnginePairing({
      peers,
      helper: () => currentHelper,
      sessions: {} as never,
      teardown: (node) => tornDown.push(node),
      changed: () => {},
      automaticComputers: () => true
    } as never)
    const makeHelper = (replies: {
      grants: Array<Record<string, unknown>>
      status?: Record<string, unknown> | (() => Record<string, unknown>)
      members?: Array<Record<string, unknown>>
    }): EngineHelper =>
      ({
        has: (feature: string) => feature === 'account-computers',
        claim: () => {},
        reattach: () => {},
        request: async (op: string) => {
          if (op === 'grants.list') return { grants: replies.grants }
          if (op === 'account.status')
            return (typeof replies.status === 'function' ? replies.status() : replies.status) ?? {}
          if (op === 'account.devices') return replies.members ? { members: replies.members } : {}
          return {}
        }
      }) as unknown as EngineHelper
    const use = (h: EngineHelper) => {
      currentHelper = h
      return h
    }
    const close = () => {
      pairing.stop()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
    return { row, peers, isMine, tornDown, pairing, makeHelper, use, close }
  }

  it('keeps the row and whose it is when grants are empty before Plus answers', async ({ onTestFinished }) => {
    const s = setup()
    onTestFinished(s.close)
    const helper = s.use(s.makeHelper({ grants: [] }))
    await s.pairing.reconcileGrants(helper, false, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected',
      computerBinding: BINDING_A,
      grant: '10'
    })
    expect(s.isMine(s.row.localId)).toBe(true)
    expect(s.tornDown).toEqual([])
    // Transient off / error states on account event also keep the row.
    for (const state of ['off', 'error']) {
      const h = s.use(s.makeHelper({ grants: [], status: { state } }))
      await s.pairing.reconcileGrants(h, true, false)
      expect(s.peers.get(s.row.localId)).toMatchObject({ localId: s.row.localId, state: 'connected' })
      expect(s.isMine(s.row.localId)).toBe(true)
    }
  })

  it('reuses the same node id when the grant returns with a new grant id and the same binding', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    await s.pairing.reconcileGrants(s.use(s.makeHelper({ grants: [] })), false, false)
    const returned = s.use(
      s.makeHelper({
        grants: [
          {
            grant: 99,
            identity: ENDPOINT,
            source: 'account',
            computer_binding: BINDING_A,
            role: 'work',
            expires_at: null
          }
        ],
        status: { state: 'active' },
        members: [{ identity: ENDPOINT, kind: 'computer' }]
      })
    )
    await s.pairing.reconcileGrants(returned, true, false)
    expect(s.peers.byEndpoint(ENDPOINT)).toMatchObject({
      localId: s.row.localId,
      grant: '99',
      computerBinding: BINDING_A
    })
    expect(s.isMine(s.row.localId)).toBe(true)
  })

  it.each([
    ['signedOut flag', true, true, undefined, undefined],
    ['account.status signed_out', true, false, { state: 'signed_out' }, undefined],
    ['startup recovery with account.status signed_out', false, false, { state: 'signed_out' }, undefined]
  ])('prunes the account-only row on authoritative removal (%s)', async (_, accountsOnly, signedOut, status, members) => {
    const s = setup()
    try {
      const helper = s.use(s.makeHelper({ grants: [], status, members }))
      await s.pairing.reconcileGrants(helper, accountsOnly, signedOut)
      expect(s.peers.byEndpoint(ENDPOINT)).toBeUndefined()
      expect(s.isMine(s.row.localId)).toBe(false)
      expect(s.tornDown).toEqual([s.row.localId])
    } finally {
      s.close()
    }
  })

  it('ends the row of a computer the account lists no more, and keeps whose it is for its return', async ({ onTestFinished }) => {
    const s = setup()
    onTestFinished(s.close)
    const members = [{ identity: 'other', kind: 'computer' }]
    await s.pairing.reconcileGrants(s.use(s.makeHelper({ grants: [], status: { state: 'active' }, members })), true, false)
    await eventually(() => expect(s.peers.get(s.row.localId)?.state).toBe('ended'))
    expect(s.peers.get(s.row.localId)?.ended?.why).toBe('signed_out_there')
    expect(s.peers.byEndpoint(ENDPOINT)).toBeUndefined()
    // Nobody's while it is gone.
    expect([s.isMine(s.row.localId), s.isMine(s.peers.placedBefore(ENDPOINT)!)]).toEqual([false, true])
    expect(s.tornDown).toEqual([s.row.localId])
  })

  it('replaces the row with a fresh node id that is still the same person\'s when the binding changes', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    const helper = s.use(
      s.makeHelper({
        grants: [
          {
            grant: 42,
            identity: ENDPOINT,
            source: 'account',
            computer_binding: BINDING_B,
            role: 'work',
            expires_at: null
          }
        ],
        status: { state: 'active' },
        members: [{ identity: ENDPOINT, kind: 'computer' }]
      })
    )
    await s.pairing.reconcileGrants(helper, true, false)
    const next = s.peers.byEndpoint(ENDPOINT)!
    expect(next).toMatchObject({
      grant: '42',
      computerBinding: BINDING_B
    })
    expect(next.localId).not.toBe(s.row.localId)
    expect(s.isMine(s.row.localId)).toBe(false)
    expect(s.isMine(next.localId)).toBe(true)
    expect(s.tornDown).toEqual([s.row.localId])
  })

  it('keeps the row when the device list expires between status read and list replies', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    let statusCalls = 0
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () =>
          ++statusCalls === 1
            ? { state: 'active', account: 'ab', epoch: 1, sequence: 5 }
            : { state: 'error', why: 'expired' },
        members: []
      })
    )
    await s.pairing.reconcileGrants(helper, true, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected',
      computerBinding: BINDING_A
    })
    expect(s.isMine(s.row.localId)).toBe(true)
    expect(s.tornDown).toEqual([])
    expect(statusCalls).toBe(2)
  })

  it('keeps the row when a renewal restores the same sequence with a later notAfter after empty reads', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    let statusCalls = 0
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () =>
          ++statusCalls === 1
            ? { state: 'active', account: 'ab', epoch: 1, sequence: 5, notAfter: 1000 }
            : { state: 'active', account: 'ab', epoch: 1, sequence: 5, notAfter: 2000 },
        members: []
      })
    )
    await s.pairing.reconcileGrants(helper, true, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected',
      computerBinding: BINDING_A
    })
    expect(s.isMine(s.row.localId)).toBe(true)
    expect(s.tornDown).toEqual([])
    expect(statusCalls).toBe(2)
  })

  it('retries startup recovery when account status starts off and settles signed_out with no event', async ({
    onTestFinished
  }) => {
    vi.useFakeTimers()
    const s = setup()
    onTestFinished(() => {
      s.close()
      vi.useRealTimers()
    })
    let state = 'off'
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () => ({ state })
      })
    )
    await s.pairing.reconcileGrants(helper, false, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected'
    })
    // Helper task settles signed_out without publishing an event.
    state = 'signed_out'
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.peers.byEndpoint(ENDPOINT)).toBeUndefined()
    expect(s.isMine(s.row.localId)).toBe(false)
    expect(s.tornDown).toEqual([s.row.localId])
  })

  it('stops startup off retries after 15 attempts when status never settles', async ({
    onTestFinished
  }) => {
    vi.useFakeTimers()
    const s = setup()
    onTestFinished(() => {
      s.close()
      vi.useRealTimers()
    })
    let statusCalls = 0
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () => {
          statusCalls += 1
          return { state: 'off' }
        }
      })
    )
    await s.pairing.reconcileGrants(helper, false, false)
    await vi.advanceTimersByTimeAsync(20_000)
    // Initial startup check + 15 bounded retries.
    expect(statusCalls).toBe(16)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected'
    })
  })
})
