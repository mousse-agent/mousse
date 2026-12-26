/**
 * A device stays its person's when that same device is paired, added or signed in again, and what it was never reaches
 * another one. Which device it is comes only from the key it connects with, or the computer id it proves. What a Mousse
 * ID does by itself never gives anybody back what they could do.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, onTestFinished } from 'vitest'
import { ME } from '../../src/shared/accessByPerson'
import type { Whose } from '../../src/shared/people'
import { computerIdOf } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { SqlitePeople } from '../../src/mms/net/store/people'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { accountReservation, computerReservation, EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { give, own, personHere } from '../access/people'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, peersOf, sshAdd } from './linkStateKit'

const KIM = { name: 'Kim', level: 'read' } as const
const NOBODY = { name: '', level: 'off' }

describe('a computer paired again', () => {
  const fabric = fabricOf()
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  const two = async (name: string) => {
    const [owner, caller] = await Promise.all([computer(fabric, `${name}-owner`), computer(fabric, `${name}-caller`)])
    return { owner: owner!, caller: caller!, ...(await fabric.pair(owner!, caller!)) }
  }
  /** `caller` joins `owner` by an invitation; its Allow says `whose` it is, or nothing. */
  async function joins(owner: Computer, caller: Computer, whose?: Whose) {
    const before = rowFor(owner, caller)?.localId
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joined = caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
    await eventually(() => expect(owner.mms.netEngine.status().approvals).toHaveLength(1))
    const [{ request }] = owner.mms.netEngine.status().approvals as [{ request: string }]
    await owner.dispatch('netEngine.approve', { request, yes: true, ...(whose ? { whose } : {}) }, true)
    await joined
    await eventually(() => expect(rowFor(owner, caller)?.localId).not.toBe(before))
    return rowFor(owner, caller)!.localId
  }
  const leaves = async (owner: Computer, caller: Computer) => {
    await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
    await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
  }

  it.each(['off', 'read', 'full'] as const)('is still the same person\'s on both computers, at %s', async (level) => {
    const { owner, caller, callerOnOwner, ownerOnCaller } = await two(`again-${level}`)
    give(owner, callerOnOwner, level)
    give(caller, ownerOnCaller, level)
    const kim = personHere(owner, callerOnOwner), theirs = personHere(caller, ownerOnCaller)
    const back = await joins(owner, caller)
    expect(personHere(owner, back)).toEqual(kim)
    await eventually(() => expect(personHere(caller, rowFor(caller, owner)!.localId)).toEqual(theirs))
  }, 60_000)

  it('is whose the Allow says, whatever it was before', async () => {
    const { owner, caller, callerOnOwner } = await two('picked')
    expect(personHere(owner, callerOnOwner).id).toBe(ME)
    expect(personHere(owner, await joins(owner, caller, KIM))).toMatchObject(KIM)
  }, 60_000)

  it('is still that person\'s when it left by itself and adds this computer over SSH', async () => {
    const { owner, caller, callerOnOwner } = await two('ssh-back')
    give(owner, callerOnOwner, 'read')
    const kim = personHere(owner, callerOnOwner)
    await leaves(owner, caller)
    await sshAdd(fabric, caller, owner, 'ssh-back-owner.test')
    expect(personHere(owner, rowFor(owner, caller)!.localId)).toEqual(kim)
  }, 60_000)

  it('belongs to nobody after a Remove here, and neither does one of the same name', async () => {
    const { owner, caller, callerOnOwner } = await two('removed')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    const other = await computer(fabric, 'removed-other')
    other.mms.netEngine.selfName = () => caller.mms.netEngine.selfName()
    expect(personHere(owner, await joins(owner, other))).toMatchObject(NOBODY)
    expect(personHere(owner, await joins(owner, caller))).toMatchObject(NOBODY)
  }, 60_000)
})

describe('a computer of the Mousse ID', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers', 'account-access')
  afterAll(() => fabric.close(), 60_000)
  let grants = 9_900

  const two = async (name: string) => {
    const [owner, caller] = await Promise.all([computer(fabric, `${name}-owner`), computer(fabric, `${name}-caller`)])
    return { owner: owner!, caller: caller! }
  }
  /** The account links `caller` at `owner` by itself, under `binding`. Answers its row there. */
  async function linked(owner: Computer, caller: Computer, binding: string) {
    const grant = String((grants += 1))
    fabric.network.accountGrants.add(grant)
    fabric.network.computerBindings.set(grant, binding.repeat(64))
    fabric.network.grant(owner.endpoint, caller.endpoint, Number(grant), 'work')
    fabric.network.forget(caller.endpoint, owner.endpoint)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBe(grant))
    return rowFor(owner, caller)!.localId
  }
  /** This computer signs out of the account, which lets nothing in here from then on. */
  async function signedOut(owner: Computer, caller: Computer) {
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    owner.fake!.answer('account.status', () => ({ state: 'active', account: 'me' }))
  }

  it.each(['off', 'read', 'full'] as const)('is still the same person\'s after another sign-in there, and signing out and in here: %s', async (level) => {
    const { owner, caller } = await two(`id-${level}`)
    const first = await linked(owner, caller, 'a')
    expect(personHere(owner, first)).toMatchObject(NOBODY)
    give(owner, first, level)
    const kim = personHere(owner, first)
    const second = await linked(owner, caller, 'b')
    expect(second).not.toBe(first)
    expect(personHere(owner, second)).toEqual(kim)
    await signedOut(owner, caller)
    expect(personHere(owner, await linked(owner, caller, 'b'))).toEqual(kim)
  }, 60_000)

  it('gets back nothing of a pairing made by hand before the Mousse ID linked it', async () => {
    const { owner, caller } = await two('by-hand')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    expect(personHere(owner, callerOnOwner).id).toBe(ME)
    await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
    await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
    expect(personHere(owner, await linked(owner, caller, 'c'))).toMatchObject(NOBODY)
  }, 60_000)

  it.each(['it joins this one', 'this one joins it'] as const)('belongs to nobody once its request to the account was refused, paired by hand after it too: %s', async (way) => {
    const { owner, caller } = await two(way.replaceAll(' ', '-'))
    own(owner, await linked(owner, caller, 'd'))
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    owner.fake!.emit({ ev: 'approval.ended', kind: 'account', request: `account-${caller.endpoint}-${caller.endpoint}`, reason: 'denied' })
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    expect(peersOf(owner).placedBefore(caller.endpoint)).toBeUndefined()
    // `pair` says whose each is, so what it was before that is asked at the moment its row is written.
    const peers = peersOf(owner)
    const add = peers.add.bind(peers)
    let had: string | undefined = 'no row'
    peers.add = (...args) => ((had = peers.placedBefore(args[0].endpoint)), add(...args))
    await (way === 'it joins this one' ? fabric.pair(owner, caller) : fabric.pair(caller, owner))
    expect(had).toBeUndefined()
  }, 60_000)
})

describe('which device it is', () => {
  const KEY = '11'.repeat(32)
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'whose-'))
    const db = new NetDatabase({ profileDir: dir })
    onTestFinished(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const people = new SqlitePeople(db)
    const peers = new EnginePeerStore(db)
    peers.peopleWritten = () => people.written()
    const add = (change: Partial<EnginePeerRow> = {}, reservedFor?: string) =>
      peers.add({ endpoint: KEY, fingerprint: 'f', grant: String(Math.random()), name: 'Mac', state: 'connected', pairedAt: 1, ...change }, reservedFor).localId
    const whose = (node: string | undefined) => people.personOf(node as never).name
    return { db, people, peers, add, whose }
  }
  const AUTOMATIC = { source: 'account', computerBinding: 'a'.repeat(64) } as const

  it('is the one with its key, never another of the same name and address', () => {
    const { people, add, whose } = setup()
    people.place([add({ addresses: ['tcp://192.168.1.4:47100'] })], KIM)
    expect(whose(add({ endpoint: '22'.repeat(32), addresses: ['tcp://192.168.1.4:47100'] }))).toBe('')
    expect(whose(add({ name: 'Renamed', addresses: ['tcp://10.0.0.9:47100'] }))).toBe('Kim')
  })

  it('is the one that proved its computer id with a new key: never one that proved another, or none yet', () => {
    const { people, peers, add, whose } = setup()
    const proof = helloProofPort({
      identity: {} as never,
      peers,
      endpoint: () => undefined,
      holder: { mayRetire: () => true, carry: (from, to, byHand) => void (byHand && peers.placeLike(from, to)), retired: () => undefined }
    })
    const proven = computerIdOf(Buffer.alloc(32, 7))
    const first = add()
    expect(proof.proven(first, proven)).toBeUndefined()
    people.place([first], KIM)
    const stranger = add({ endpoint: '33'.repeat(32) })
    expect(proof.proven(stranger, computerIdOf(Buffer.alloc(32, 8)))).toBeUndefined()
    const rekeyed = add({ endpoint: '44'.repeat(32) })
    expect([whose(stranger), whose(rekeyed)]).toEqual(['', ''])
    expect(proof.proven(rekeyed, proven)).toBeUndefined()
    expect(whose(rekeyed)).toBe('Kim')
  })

  it('is never one that was removed, also while its removal still runs; one the other side ended is', () => {
    for (const [ended, name] of [[undefined, ''], [{ at: 1, why: 'removed_there' }, 'Kim']] as const) {
      const { people, peers, add, whose } = setup()
      const node = add()
      people.place([node], KIM)
      peers.markRemoving([node], ended ? { ended } : {})
      expect(whose(add())).toBe(name)
    }
    const { people, peers, add, whose } = setup()
    const first = add()
    people.place([first], KIM)
    const second = peers.replaceWith(first, { endpoint: KEY, fingerprint: 'f', grant: '7', name: 'Mac', state: 'connected', pairedAt: 2 }).localId
    expect(whose(second)).toBe('Kim')
    // The first is `replaced` still, and is still Kim's; the second is removed.
    peers.prune(second)
    expect(whose(add())).toBe('')
  })

  it('is kept for one that left the Mousse ID, also when a join of it is cancelled, and goes with a Remove of any pairing', () => {
    const { people, peers, add, whose } = setup()
    const first = add(AUTOMATIC)
    people.place([first], KIM)
    peers.prune(first, true)
    const key = computerReservation(KEY)
    const joining = add({ state: 'consented', grant: '', source: 'account' })
    expect(whose(joining)).toBe('Kim')
    peers.forgetUnpaired(joining)
    expect(people.nodesOf(people.personOf(peers.reserved(key)!).id)).toEqual([peers.reserved(key)])
    const byHand = add()
    expect(whose(byHand)).toBe('Kim')
    peers.prune(byHand)
    expect(whose(add(AUTOMATIC, peers.reserved(key) ? key : undefined))).toBe('')
  })

  describe('one that left the Mousse ID and is back', () => {
    const key = computerReservation(KEY)
    type World = ReturnType<typeof setup>
    /** `gone`: its row ended and still shows that it signed out, or went at once. */
    const away = (world: World, gone: 'ended' | 'dropped', first?: Whose) => {
      const node = world.add(AUTOMATIC)
      if (first) world.people.place([node], first)
      world.peers.setAside(node)
      // Asked again before the row is gone, it is kept all the same.
      world.peers.setAside(node)
      expect(world.whose(node)).toBe('')
      if (gone === 'dropped') world.peers.prune(node, true)
      else {
        world.peers.markRemoving([node], { ended: { at: 1, why: 'signed_out_there' } })
        world.peers.endRow(node)
      }
      return node
    }
    const back = (world: World) => world.people.personOf(world.add({ ...AUTOMATIC, computerBinding: 'b'.repeat(64) }, world.peers.reserved(key) && key))
    const kim = ({ people, peers }: World) => people.personOf(peers.reserved(key)!).id

    it.each<['ended' | 'dropped', string, Whose | undefined, (world: World, node: ReturnType<World['add']>, tablet: ReturnType<World['add']>) => void, Record<string, unknown>]>(
      (['ended', 'dropped'] as const).flatMap((gone) => [
        [gone, 'is whose it was', KIM, () => undefined, KIM],
        [gone, 'has the level that person has now', KIM, (world) => world.people.change(kim(world), { level: 'off' }), { name: 'Kim', level: 'off' }],
        [gone, 'is nobody\'s once that person was removed', KIM, (world, _node, tablet) => { world.people.place([tablet], kim(world)); world.peers.prune(tablet) }, NOBODY],
        [gone, 'is nobody\'s once that person\'s last device was given to another', KIM, (world, _node, tablet) => { world.people.place([tablet], kim(world)); world.people.place([tablet], ME) }, NOBODY],
        [gone, 'is whose it was, though somebody else\'s device was removed', KIM, (world, _node, tablet) => { world.people.place([tablet], { name: 'Asha', level: 'full' }); world.peers.prune(tablet) }, KIM],
        [gone, 'is still nobody\'s', undefined, () => undefined, NOBODY],
        [gone, 'is whose an Allow said since', KIM, (world) => { world.people.place([world.peers.pendingAccess(accountReservation(KEY))], ME); world.peers.keepAllowed(KEY) }, { id: ME }]
      ])
    )('%s: %s', (gone, _what, first, meanwhile, expected) => {
      const world = setup()
      const tablet = world.add({ endpoint: '55'.repeat(32) })
      meanwhile(world, away(world, gone, first), tablet)
      expect(back(world)).toMatchObject(expected)
      expect([world.peers.reserved(key), world.peers.reserved(accountReservation(KEY))]).toEqual([undefined, undefined])
    })

    it('is whose its owner said, or nobody\'s once it was removed, while its row still showed that it signed out', () => {
      const placed = setup()
      placed.people.place([away(placed, 'ended', KIM)], { name: 'Asha', level: 'read' })
      expect(back(placed)).toMatchObject({ name: 'Asha' })
      expect(placed.people.list().map(({ name }) => name)).not.toContain('Kim')
      const removed = setup()
      removed.peers.prune(away(removed, 'ended', KIM))
      expect(back(removed)).toMatchObject(NOBODY)
    })

    it('leaves whose it is where it was when a stop comes between, or a pairing made by hand lets it in', () => {
      const world = setup()
      const node = world.add(AUTOMATIC)
      world.people.place([node], KIM)
      world.db.database.exec("CREATE TRIGGER stopped BEFORE DELETE ON net_node_person BEGIN SELECT RAISE(ABORT,'stopped'); END")
      expect(() => world.peers.setAside(node)).toThrow()
      world.db.database.exec('DROP TRIGGER stopped')
      expect([world.whose(node), world.peers.reserved(key)]).toEqual(['Kim', undefined])
      const byHand = setup()
      const row = byHand.add()
      byHand.people.place([row], KIM)
      byHand.peers.setAside(row)
      expect(byHand.whose(row)).toBe('Kim')
    })
  })

  it('goes to the row an add over SSH waits with only together with the computer it is', () => {
    const { db, people, peers, add, whose } = setup()
    const first = add(AUTOMATIC)
    people.place([first], KIM)
    peers.prune(first, true)
    const waiting = add({ endpoint: '', grant: '', state: 'ssh_requested', source: 'ssh' })
    const answered = (endpoint: string) => peers.addedOverSsh(waiting, { endpoint, state: 'ssh_granted' })
    db.database.exec("CREATE TRIGGER stopped BEFORE UPDATE OF state ON net_engine_peers BEGIN SELECT RAISE(ABORT,'stopped'); END")
    expect(() => answered(KEY)).toThrow()
    db.database.exec('DROP TRIGGER stopped')
    // Another computer answers at that address when the add is tried again.
    expect(answered('77'.repeat(32))).toMatchObject({ state: 'ssh_granted' })
    expect(whose(waiting)).toBe('')
  })

  it.each([
    ['one the account lets in', { source: 'account' }, ''],
    ['one an Allow of the account took over', { accountGrant: 'a'.repeat(64), accountOnly: true }, ''],
    ['one this computer only uses', { grant: '', ways: 'out' }, ''],
    ['one paired by hand', {}, 'Kim'],
    ['one added over SSH that this computer lets in', { source: 'ssh', ways: 'in' }, 'Kim']
  ] as const)('is said no more once the account refused it: %s', (_name, change, name) => {
    const { people, peers, add, whose } = setup()
    const node = add()
    peers.update(node, change as never)
    people.place([node], KIM)
    peers.forgetWhose(KEY)
    expect(whose(node)).toBe(name)
  })

  it('is one person\'s for pairings that become one only when all of them were', () => {
    const { people, peers, add, whose } = setup()
    let key = 50
    const merged = (one: Whose | undefined, other: Whose | undefined) => {
      const [a, b] = [add({ endpoint: String(key++).repeat(32) }), add({ endpoint: String(key++).repeat(32) })]
      if (one) people.place([a], one)
      if (other) people.place([b], other)
      peers.placeTogether([a, b], a)
      return people.personOf(a).id === ME ? 'me' : whose(a)
    }
    expect(merged('me', 'me')).toBe('me')
    expect(merged('me', undefined)).toBe('me')
    expect(merged(undefined, KIM)).toBe('Kim')
    expect(merged('me', KIM)).toBe('')
  })

  it('of an Allow of the account holds for the pairing it makes, and for no other device', () => {
    const { people, peers, add, whose } = setup()
    const key = accountReservation(KEY)
    people.place([peers.pendingAccess(key)], KIM)
    expect(whose(add({ endpoint: '88'.repeat(32), source: 'account' }))).toBe('')
    expect(whose(add({ source: 'account' }, key))).toBe('Kim')
    expect(peers.reserved(key)).toBeUndefined()
  })
})
