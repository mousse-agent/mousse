/**
 * A device keeps its mode when that same device is paired, added or signed in again, and its mode never reaches another
 * one. Which device it is comes only from the key it connects with, or the computer id it proves. What a Mousse
 * ID does by itself never gives anybody back what they could do.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, onTestFinished } from 'vitest'
import type { GivenAccess } from '../../src/shared/access'
import type { NodeId } from '../../src/shared/net'
import { computerIdOf } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { SqliteDeviceAccess } from '../../src/mms/net/store/deviceAccess'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { accountReservation, computerReservation, EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { give, modeHere } from '../access/modes'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, peersOf, sshAdd } from './linkStateKit'

const READ = { level: 'read' } as const
const FULL = { level: 'full' } as const
const OFF = { level: 'off' } as const

describe('a computer paired again', () => {
  const fabric = fabricOf()
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  const two = async (name: string) => {
    const [owner, caller] = await Promise.all([computer(fabric, `${name}-owner`), computer(fabric, `${name}-caller`)])
    return { owner: owner!, caller: caller!, ...(await fabric.pair(owner!, caller!)) }
  }
  /** `caller` joins `owner` by an invitation; its Allow picks `access`, or nothing. */
  async function joins(owner: Computer, caller: Computer, access?: GivenAccess) {
    const before = rowFor(owner, caller)?.localId
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joined = caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
    await eventually(() => expect(owner.mms.netEngine.status().approvals).toHaveLength(1))
    const [{ request }] = owner.mms.netEngine.status().approvals as [{ request: string }]
    await owner.dispatch('netEngine.approve', { request, yes: true, ...(access ? { access } : {}) }, true)
    await joined
    await eventually(() => expect(rowFor(owner, caller)?.localId).not.toBe(before))
    return rowFor(owner, caller)!.localId
  }
  const leaves = async (owner: Computer, caller: Computer) => {
    await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
    await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
  }

  it.each(['off', 'read', 'full'] as const)('has the same mode on both computers, at %s', async (level) => {
    const { owner, caller, callerOnOwner, ownerOnCaller } = await two(`again-${level}`)
    give(owner, callerOnOwner, level)
    give(caller, ownerOnCaller, level)
    const here = modeHere(owner, callerOnOwner), there = modeHere(caller, ownerOnCaller)
    const back = await joins(owner, caller)
    expect(modeHere(owner, back)).toEqual(here)
    await eventually(() => expect(modeHere(caller, rowFor(caller, owner)!.localId)).toEqual(there))
  }, 60_000)

  it('has the mode picked in the Allow, whatever it was before', async () => {
    const { owner, caller, callerOnOwner } = await two('picked')
    expect(modeHere(owner, callerOnOwner).level).toBe('full')
    expect(modeHere(owner, await joins(owner, caller, READ))).toMatchObject(READ)
  }, 60_000)

  it('keeps its mode when it left by itself and adds this computer over SSH', async () => {
    const { owner, caller, callerOnOwner } = await two('ssh-back')
    give(owner, callerOnOwner, 'read')
    const before = modeHere(owner, callerOnOwner)
    await leaves(owner, caller)
    await sshAdd(fabric, caller, owner, 'ssh-back-owner.test')
    expect(modeHere(owner, rowFor(owner, caller)!.localId)).toEqual(before)
  }, 60_000)

  it('is Off after a Remove here, and so is one of the same name', async () => {
    const { owner, caller, callerOnOwner } = await two('removed')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    const other = await computer(fabric, 'removed-other')
    other.mms.netEngine.selfName = () => caller.mms.netEngine.selfName()
    expect(modeHere(owner, await joins(owner, other))).toMatchObject(OFF)
    expect(modeHere(owner, await joins(owner, caller))).toMatchObject(OFF)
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

  it.each(['off', 'read', 'full'] as const)('keeps its mode after another sign-in there, and signing out and in here: %s', async (level) => {
    const { owner, caller } = await two(`id-${level}`)
    const first = await linked(owner, caller, 'a')
    expect(modeHere(owner, first)).toMatchObject(OFF)
    give(owner, first, level)
    const before = modeHere(owner, first)
    const second = await linked(owner, caller, 'b')
    expect(second).not.toBe(first)
    expect(modeHere(owner, second)).toEqual(before)
    await signedOut(owner, caller)
    expect(modeHere(owner, await linked(owner, caller, 'b'))).toEqual(before)
  }, 60_000)

  it('gets back nothing of a pairing made by hand before the Mousse ID linked it', async () => {
    const { owner, caller } = await two('by-hand')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    expect(modeHere(owner, callerOnOwner).level).toBe('full')
    await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
    await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
    expect(modeHere(owner, await linked(owner, caller, 'c'))).toMatchObject(OFF)
  }, 60_000)

  it.each(['it joins this one', 'this one joins it'] as const)('is Off once its request to the account was refused, paired by hand after it too: %s', async (way) => {
    const { owner, caller } = await two(way.replaceAll(' ', '-'))
    give(owner, await linked(owner, caller, 'd'), 'full')
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    owner.fake!.emit({ ev: 'approval.ended', kind: 'account', request: `account-${caller.endpoint}-${caller.endpoint}`, reason: 'denied' })
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    expect(peersOf(owner).knownBefore(caller.endpoint)).toBeUndefined()
    // `pair` gives each Full, so what is known before that is asked at the moment its row is written.
    const peers = peersOf(owner)
    const add = peers.add.bind(peers)
    let had: string | undefined = 'no row'
    peers.add = (...args) => ((had = peers.knownBefore(args[0].endpoint)), add(...args))
    await (way === 'it joins this one' ? fabric.pair(owner, caller) : fabric.pair(caller, owner))
    expect(had).toBeUndefined()
  }, 60_000)
})

describe('which device it is', () => {
  const KEY = '11'.repeat(32)
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'mode-'))
    const db = new NetDatabase({ profileDir: dir })
    onTestFinished(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const devices = new SqliteDeviceAccess(db)
    const peers = new EnginePeerStore(db)
    peers.accessWritten = () => devices.reread()
    const add = (change: Partial<EnginePeerRow> = {}, reservedFor?: string) =>
      peers.add({ endpoint: KEY, fingerprint: 'f', grant: String(Math.random()), name: 'Mac', state: 'connected', pairedAt: 1, ...change }, reservedFor).localId
    const sets = (node: NodeId, access: GivenAccess) => devices.set([node], access)
    /** Its mode; undefined when none was picked. */
    const mode = (node: NodeId) => (devices.has(node) ? devices.of(node).level : undefined)
    return { db, devices, peers, add, sets, mode }
  }
  const AUTOMATIC = { source: 'account', computerBinding: 'a'.repeat(64) } as const

  it('is the one with its key, never another of the same name and address', () => {
    const { add, sets, mode } = setup()
    sets(add({ addresses: ['tcp://192.168.1.4:47100'] }), READ)
    expect(mode(add({ endpoint: '22'.repeat(32), addresses: ['tcp://192.168.1.4:47100'] }))).toBeUndefined()
    expect(mode(add({ name: 'Renamed', addresses: ['tcp://10.0.0.9:47100'] }))).toBe('read')
  })

  it('keeps what was ticked for it when it pairs again, and nothing once it is removed', () => {
    const { devices, peers, add, sets } = setup()
    const first = add()
    sets(first, { level: 'read', projects: ['app'] })
    sets(first, { level: 'full' })
    const next = add()
    peers.sameAs(first, next)
    expect(devices.ticked(next)).toEqual(['app'])
    devices.forget([first])
    expect(devices.ticked(first)).toBeUndefined()
    const moved = add({ endpoint: '55'.repeat(32) })
    peers.takeAccess(next, moved)
    expect([devices.ticked(moved), devices.ticked(next)]).toEqual([['app'], undefined])
  })

  it('is the one that proved its computer id with a new key: never one that proved another, or none yet', () => {
    const { peers, add, sets, mode } = setup()
    const proof = helloProofPort({
      identity: {} as never,
      peers,
      endpoint: () => undefined,
      holder: { mayRetire: () => true, carry: (from, to, byHand) => void (byHand && peers.sameAs(from, to)), retired: () => undefined }
    })
    const proven = computerIdOf(Buffer.alloc(32, 7))
    const first = add()
    expect(proof.proven(first, proven)).toBeUndefined()
    sets(first, READ)
    const stranger = add({ endpoint: '33'.repeat(32) })
    expect(proof.proven(stranger, computerIdOf(Buffer.alloc(32, 8)))).toBeUndefined()
    const rekeyed = add({ endpoint: '44'.repeat(32) })
    expect([mode(stranger), mode(rekeyed)]).toEqual([undefined, undefined])
    expect(proof.proven(rekeyed, proven)).toBeUndefined()
    expect(mode(rekeyed)).toBe('read')
  })

  it('is never one that was removed, also while its removal still runs; one the other side ended is', () => {
    for (const [ended, level] of [[undefined, undefined], [{ at: 1, why: 'removed_there' }, 'read']] as const) {
      const { peers, add, sets, mode } = setup()
      const node = add()
      sets(node, READ)
      peers.markRemoving([node], ended ? { ended } : {})
      expect(mode(add())).toBe(level)
    }
    const { peers, add, sets, mode } = setup()
    const first = add()
    sets(first, READ)
    const second = peers.replaceWith(first, { endpoint: KEY, fingerprint: 'f', grant: '7', name: 'Mac', state: 'connected', pairedAt: 2 }).localId
    expect(mode(second)).toBe('read')
    // The first is `replaced` still, and still has its mode; the second is removed.
    peers.prune(second)
    expect(mode(add())).toBeUndefined()
  })

  it('is kept for one that left the Mousse ID, also when a join of it is cancelled, and goes with a Remove of any pairing', () => {
    const { devices, peers, add, sets, mode } = setup()
    const first = add(AUTOMATIC)
    sets(first, READ)
    peers.prune(first, true)
    const key = computerReservation(KEY)
    const joining = add({ state: 'consented', grant: '', source: 'account' })
    expect(mode(joining)).toBe('read')
    peers.forgetUnpaired(joining)
    expect(devices.nodes()).toEqual([peers.reserved(key)])
    const byHand = add()
    expect(mode(byHand)).toBe('read')
    peers.prune(byHand)
    expect(mode(add(AUTOMATIC, peers.reserved(key) ? key : undefined))).toBeUndefined()
  })

  describe('one that left the Mousse ID and is back', () => {
    const key = computerReservation(KEY)
    type World = ReturnType<typeof setup>
    /** `gone`: its row ended and still shows that it signed out, or went at once. */
    const away = (world: World, gone: 'ended' | 'dropped', first?: GivenAccess) => {
      const node = world.add(AUTOMATIC)
      if (first) world.sets(node, first)
      world.peers.setAside(node)
      // Asked again before the row is gone, it is kept all the same.
      world.peers.setAside(node)
      expect(world.mode(node)).toBeUndefined()
      if (gone === 'dropped') world.peers.prune(node, true)
      else {
        world.peers.markRemoving([node], { ended: { at: 1, why: 'signed_out_there' } })
        world.peers.endRow(node)
      }
      return node
    }
    const back = (world: World) => world.mode(world.add({ ...AUTOMATIC, computerBinding: 'b'.repeat(64) }, world.peers.reserved(key) && key))

    it.each<['ended' | 'dropped', string, GivenAccess | undefined, (world: World, tablet: NodeId) => void, string | undefined]>(
      (['ended', 'dropped'] as const).flatMap((gone) => [
        [gone, 'has the mode it had', READ, () => undefined, 'read'],
        [gone, 'has the mode it had, though another device was removed', READ, (world, tablet) => { world.sets(tablet, READ); world.peers.prune(tablet) }, 'read'],
        [gone, 'still has none', undefined, () => undefined, undefined],
        [gone, 'has the mode an Allow picked since', READ, (world) => { world.sets(world.peers.pendingAccess(accountReservation(KEY)), FULL); world.peers.keepAllowed(KEY) }, 'full']
      ])
        )('%s: %s', (gone, _what, first, meanwhile, expected) => {
      const world = setup()
      const tablet = world.add({ endpoint: '55'.repeat(32) })
      away(world, gone, first)
      meanwhile(world, tablet)
      expect(back(world)).toBe(expected)
      expect([world.peers.reserved(key), world.peers.reserved(accountReservation(KEY))]).toEqual([undefined, undefined])
    })

    it('has the mode picked, or none once it was removed, while its row still showed that it signed out', () => {
      const placed = setup()
      placed.sets(away(placed, 'ended', READ), FULL)
      expect(back(placed)).toBe('full')
      const removed = setup()
      removed.peers.prune(away(removed, 'ended', READ))
      expect(back(removed)).toBeUndefined()
    })

    it('leaves its mode where it was when a stop comes between, or a pairing made by hand lets it in', () => {
      const world = setup()
      const node = world.add(AUTOMATIC)
      world.sets(node, READ)
      world.db.database.exec("CREATE TRIGGER stopped BEFORE DELETE ON net_device_access BEGIN SELECT RAISE(ABORT,'stopped'); END")
      expect(() => world.peers.setAside(node)).toThrow()
      world.db.database.exec('DROP TRIGGER stopped')
      expect([world.mode(node), world.peers.reserved(key)]).toEqual(['read', undefined])
      const byHand = setup()
      const row = byHand.add()
      byHand.sets(row, READ)
      byHand.peers.setAside(row)
      expect(byHand.mode(row)).toBe('read')
    })
  })

  it('goes to the row an add over SSH waits with only together with the computer it is', () => {
    const { db, peers, add, sets, mode } = setup()
    const first = add(AUTOMATIC)
    sets(first, READ)
    peers.prune(first, true)
    const waiting = add({ endpoint: '', grant: '', state: 'ssh_requested', source: 'ssh' })
    const answered = (endpoint: string) => peers.addedOverSsh(waiting, { endpoint, state: 'ssh_granted' })
    db.database.exec("CREATE TRIGGER stopped BEFORE UPDATE OF state ON net_engine_peers BEGIN SELECT RAISE(ABORT,'stopped'); END")
    expect(() => answered(KEY)).toThrow()
    db.database.exec('DROP TRIGGER stopped')
    // Another computer answers at that address when the add is tried again.
    expect(answered('77'.repeat(32))).toMatchObject({ state: 'ssh_granted' })
    expect(mode(waiting)).toBeUndefined()
  })

  it.each([
    ['one the account lets in', { source: 'account' }, undefined],
    ['one an Allow of the account took over', { accountGrant: 'a'.repeat(64), accountOnly: true }, undefined],
    ['one this computer only uses', { grant: '', ways: 'out' }, undefined],
    ['one paired by hand', {}, 'read'],
    ['one added over SSH that this computer lets in', { source: 'ssh', ways: 'in' }, 'read']
  ] as const)('is over once the account refused it, but for a pairing made by hand: %s', (_name, change, level) => {
    const { peers, add, sets, mode } = setup()
    const node = add()
    peers.update(node, change as never)
    sets(node, READ)
    peers.forgetMode(KEY)
    expect(mode(node)).toBe(level)
  })

  it('holds for pairings that become one only when all of them had the same', () => {
    const { peers, add, sets, mode } = setup()
    let key = 50
    const merged = (one: GivenAccess | undefined, other: GivenAccess | undefined) => {
      const [a, b] = [add({ endpoint: String(key++).repeat(32) }), add({ endpoint: String(key++).repeat(32) })]
      if (one) sets(a, one)
      if (other) sets(b, other)
      peers.sameAsAll([a, b], a)
      return mode(a)
    }
    expect(merged(FULL, FULL)).toBe('full')
    expect(merged(FULL, undefined)).toBe('full')
    expect(merged(undefined, READ)).toBe('read')
    expect(merged(FULL, READ)).toBeUndefined()
  })

  it('of an Allow of the account holds for the pairing it makes, and for no other device', () => {
    const { peers, add, sets, mode } = setup()
    const key = accountReservation(KEY)
    sets(peers.pendingAccess(key), READ)
    expect(mode(add({ endpoint: '88'.repeat(32), source: 'account' }))).toBeUndefined()
    expect(mode(add({ source: 'account' }, key))).toBe('read')
    expect(peers.reserved(key)).toBeUndefined()
  })
})
