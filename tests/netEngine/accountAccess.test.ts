/**
 * Two computers the Mousse ID links: each sees the other at once and may do nothing there. One asks for a level, only the
 * other one's owner gives it, and the one that has it may lower it itself, never raise it. Two engines.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import { accessPreset, type AccessPresetId } from '../../src/shared/net/accessPresets'
import type { AccessLevel } from '../../src/shared/netEngine/deviceAccess'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { Account, computer, device, fabricOf, leavesUnused, peersOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ACCESS_ASK_MS: '3000',
    MOUSSE_NET_ENGINE_ACCESS_PROMPT_GAP_MS: '300'
  })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const fabric = fabricOf()
fabric.network.features.push('account-computers', 'account-access')
const accounts: Account[] = []
afterAll(async () => {
  for (const account of accounts) account.end()
  await fabric.close()
}, 60_000)

const nodeOf = (on: Computer, other: Computer) => rowFor(on, other)!.localId
const there = (on: Computer, other: Computer) => device(on, nodeOf(on, other))?.access.there
const here = (on: Computer, other: Computer) => device(on, nodeOf(on, other))?.access.here
const opens = (from: Computer, on: Computer) => from.dispatch('projects.open', { node: nodeOf(from, on), path: fabric.folder() })
const asks = (on: Computer) => on.mms.netEngine.status().accessAsks ?? []
const ask = (from: Computer, on: Computer, level: AccessPresetId) => from.dispatch('netEngine.access.ask', { node: nodeOf(from, on), level }, true)
const lower = (from: Computer, on: Computer, level: AccessLevel) => from.dispatch('netEngine.access.lower', { node: nodeOf(from, on), level }, true)
const has = (on: Computer, other: Computer, level: AccessLevel) => eventually(() => expect(there(on, other)).toMatchObject({ kind: 'level', level }))

/** The owner of `on` answers the one question `other` has there. */
async function answers(on: Computer, other: Computer, yes: boolean) {
  await eventually(() => expect(asks(on)).toHaveLength(1))
  const { request, level } = asks(on)[0]!
  await on.dispatch('netEngine.access.answer', { node: nodeOf(on, other), request, yes, ...(yes ? { access: accessPreset(level).fields } : {}) }, true)
}

async function signedIn(name: string): Promise<{ desk: Computer; attic: Computer; account: Account }> {
  const desk = await computer(fabric, `${name}-desk`), attic = await computer(fabric, `${name}-attic`)
  const account = new Account(fabric.network, [desk, attic])
  accounts.push(account)
  return { desk, attic, account }
}

async function linked(name: string): Promise<{ desk: Computer; attic: Computer; account: Account }> {
  const { desk, attic, account } = await signedIn(name)
  await eventually(() => {
    for (const [on, other] of [[desk, attic], [attic, desk]] as const) {
      expect(rowFor(on, other)).toMatchObject({ state: 'connected', source: 'account' })
      expect(there(on, other)).toMatchObject({ kind: 'level', level: 'none', raise: ['view', 'work', 'full'] })
      expect(here(on, other)).toMatchObject({ level: 'none', change: 'now' })
    }
  })
  return { desk, attic, account }
}

/** `desk` may work on `attic`, which may do nothing on `desk`. */
async function working(name: string) {
  const pair = await linked(name)
  await ask(pair.desk, pair.attic, 'work')
  await answers(pair.attic, pair.desk, true)
  await has(pair.desk, pair.attic, 'work')
  return pair
}

describe('two computers of one Mousse ID', { timeout: 60_000 }, () => {
  it('see each other, and neither does anything on the other until its owner allows it: one way is enough', async () => {
    const { desk, attic } = await linked('first')
    await expect(opens(desk, attic)).rejects.toBeDefined()
    await expect(opens(attic, desk)).rejects.toBeDefined()
    expect([...asks(desk), ...asks(attic)]).toEqual([])
    await ask(desk, attic, 'work')
    await eventually(() => expect(there(desk, attic)).toMatchObject({ level: 'none', ask: { state: 'waiting', level: 'work' } }))
    await expect(opens(desk, attic)).rejects.toBeDefined()
    await answers(attic, desk, true)
    await has(desk, attic, 'work')
    expect(there(desk, attic)?.ask).toEqual({ state: 'none' })
    expect(asks(attic)).toEqual([])
    expect(await opens(desk, attic)).toBeTruthy()
    // The other way was not asked for, and is not needed.
    await eventually(() => expect(there(attic, desk)).toMatchObject({ level: 'none' }))
    await expect(opens(attic, desk)).rejects.toBeDefined()
  })

  it('lowers its own level by itself, and gets back up only through the other owner', async () => {
    const { desk, attic } = await working('lower')
    await lower(desk, attic, 'view')
    await has(desk, attic, 'view')
    expect(here(attic, desk)).toMatchObject({ level: 'view' })
    expect(asks(attic)).toEqual([])
    await expect(opens(desk, attic)).rejects.toBeDefined()
    await expect(lower(desk, attic, 'work')).rejects.toBeDefined()
    expect(here(attic, desk)).toMatchObject({ level: 'view' })
    await ask(desk, attic, 'work')
    await answers(attic, desk, true)
    await has(desk, attic, 'work')
    expect(await opens(desk, attic)).toBeTruthy()
  })

  it('that gave up all of its access is still listed, can ask again, and has it back with a yes', async () => {
    const { desk, attic } = await working('none')
    const node = nodeOf(desk, attic)
    await lower(desk, attic, 'none')
    await has(desk, attic, 'none')
    await expect(opens(desk, attic)).rejects.toBeDefined()
    await sleep(500)
    expect(device(desk, node)).toMatchObject({ state: 'connected' })
    await eventually(() => expect(there(desk, attic)).toEqual({ kind: 'level', level: 'none', lower: [], raise: ['view', 'work', 'full'], ask: { state: 'none' } }))
    expect(here(attic, desk)).toMatchObject({ level: 'none', change: 'now' })
    await ask(desk, attic, 'view')
    await answers(attic, desk, true)
    await has(desk, attic, 'view')
  })

  it('hears Not now, and no answer, and can ask again after either', async () => {
    const { desk, attic } = await linked('no')
    await ask(desk, attic, 'full')
    await answers(attic, desk, false)
    await eventually(() => expect(there(desk, attic)?.ask).toEqual({ state: 'declined', level: 'full' }))
    await ask(desk, attic, 'view')
    await eventually(() => expect(asks(attic)).toEqual([expect.objectContaining({ level: 'view' })]))
    await eventually(() => expect(there(desk, attic)?.ask).toEqual({ state: 'expired', level: 'view' }))
    await eventually(() => expect(asks(attic)).toEqual([]))
    await eventually(() => expect(there(desk, attic)).toMatchObject({ level: 'none', raise: ['view', 'work', 'full'] }))
    await ask(desk, attic, 'view')
    await answers(attic, desk, true)
    await has(desk, attic, 'view')
  })

  it('is raised, lowered or turned off by the other owner at any time, and says so at once', async () => {
    const { desk, attic } = await working('owner')
    const set = (change: Record<string, unknown>) => attic.dispatch('bridge.policy', { node: nodeOf(attic, desk), ...change }, true)
    await set({ blocked: true })
    await has(desk, attic, 'none')
    expect(here(attic, desk)).toMatchObject({ level: 'none', kept: 'work' })
    await set({ blocked: false })
    await has(desk, attic, 'work')
    // A request for what its owner gives without being asked is over.
    await ask(desk, attic, 'full')
    await eventually(() => expect(asks(attic)).toHaveLength(1))
    await attic.dispatch('netEngine.access.let', { node: nodeOf(attic, desk), access: accessPreset('full').fields }, true)
    await has(desk, attic, 'full')
    await eventually(() => expect(there(desk, attic)?.ask).toEqual({ state: 'none' }))
    expect(asks(attic)).toEqual([])
  })

  it('keeps its level through a restart of either computer; a request that waits ends with the one that asked', async () => {
    const { desk, attic, account } = await working('restart')
    await ask(attic, desk, 'view')
    await eventually(() => expect(asks(desk)).toHaveLength(1))
    await fabric.restartEngine(attic)
    account.answers()
    await has(desk, attic, 'work')
    await has(attic, desk, 'none')
    expect(there(attic, desk)?.ask).toEqual({ state: 'none' })
    await eventually(() => expect(asks(desk)).toEqual([]))
    await fabric.restartEngine(desk)
    account.answers()
    await has(desk, attic, 'work')
    expect(await opens(desk, attic)).toBeTruthy()
  })

  it('is no computer to remove while the Mousse ID links it', async () => {
    const { desk, attic } = await working('managed')
    const node = nodeOf(desk, attic)
    await expect(desk.dispatch('netEngine.remove', { node }, true)).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
    expect(await opens(desk, attic)).toBeTruthy()
  })

  it.each(['here', 'there'] as const)('is gone once it signs out %s, and nothing calls it any more', async (where) => {
    const { desk, attic, account } = await working(`out-${where}`)
    const node = nodeOf(desk, attic)
    account.signOut(where === 'here' ? desk : attic)
    await eventually(() => {
      expect(device(desk, node)).toBeUndefined()
      // Its place says why, when that was not this owner's doing.
      expect((desk.mms.netEngine.status().ended ?? []).map(({ why }) => why)).toEqual(where === 'here' ? [] : ['signed_out_there'])
      expect(desk.mms.netEngine.online(node)).toBe(false)
      expect(fabric.network.peersOf(desk.endpoint)).not.toContain(attic.endpoint)
    })
  })

  it.each([
    ['Full control', 'full'],
    ['the default', 'work']
  ] as const)('paired by hand before with %s and ended by the other one, comes back with nothing until its owner lets it', async (_, level) => {
    const desk = await computer(fabric, `hand-${level}-desk`), attic = await computer(fabric, `hand-${level}-attic`)
    await fabric.pair(attic, desk)
    const set = (change: Record<string, unknown>) => desk.dispatch('bridge.policy', { node: nodeOf(desk, attic), ...change }, true)
    if (level === 'full') await set(accessPreset('full').fields)
    expect(await opens(attic, desk)).toBeTruthy()
    await attic.dispatch('netEngine.remove', { node: nodeOf(attic, desk) }, true)
    await eventually(() => expect(desk.mms.netEngine.status().ended).toHaveLength(1))
    accounts.push(new Account(fabric.network, [desk, attic]))
    await eventually(() => expect(rowFor(desk, attic)).toMatchObject({ source: 'account', state: 'connected' }))
    await has(attic, desk, 'none')
    expect(here(desk, attic)).toEqual({ level: 'none', kept: level, change: 'now' })
    await expect(opens(attic, desk)).rejects.toBeDefined()
    await set({ blocked: false })
    await has(attic, desk, level)
    expect(await opens(attic, desk)).toBeTruthy()
  })

  /** `attic` signs out and in again, and is linked at `desk` as before. */
  async function signsInAgain(desk: Computer, attic: Computer, account: Account) {
    const row = () => peersOf(desk).all().find(({ endpoint }) => endpoint === attic.endpoint)
    account.signOut(attic)
    await eventually(() => expect(row()).toMatchObject({ state: 'ended' }))
    account.signIn(attic)
    await eventually(() => expect(row()).toMatchObject({ source: 'account', state: 'connected' }))
  }

  it('that an earlier version let work with nothing saved, still works after the update and another sign-in', async () => {
    const { desk, attic, account } = await linked('unsaved')
    const { db } = desk.mms.net.runtime()
    const workWithNothingSaved = async () => {
      await desk.dispatch('bridge.policy', { node: nodeOf(desk, attic), blocked: false }, true)
      db.database.prepare('DELETE FROM net_node_policy WHERE node=?').run(nodeOf(desk, attic))
      await has(attic, desk, 'work')
    }
    await workWithNothingSaved()
    db.database.exec('ALTER TABLE net_engine_peers ADD COLUMN kept_out TEXT')
    // The updated app opens the list of that version.
    new EnginePeerStore(db)
    await signsInAgain(desk, attic, account)
    await has(attic, desk, 'work')
    expect(await opens(attic, desk)).toBeTruthy()
    // Only once: no later start gives a level to one that has none.
    await workWithNothingSaved()
    new EnginePeerStore(db)
    await signsInAgain(desk, attic, account)
    await has(attic, desk, 'none')
    await expect(opens(attic, desk)).rejects.toBeDefined()
  })

  it('let in by a yes of its owner before computers were linked by themselves, is used from here too', async () => {
    const { desk, attic, account } = await signedIn('before')
    account.allow(desk)
    await eventually(() => {
      expect(stored(desk, nodeOf(desk, attic))).toMatchObject({ source: 'account', state: 'connected' })
      expect(stored(desk, nodeOf(desk, attic))?.computerBinding).toBeUndefined()
      expect(stored(desk, nodeOf(desk, attic))?.ways).toBeUndefined()
    })
    await has(desk, attic, 'none')
  })

  it.each(['the next try', 'the next start'])('refused while the helper can’t forget it yet, is gone after %s', async (when) => {
    const { desk, attic, account } = await signedIn(when === 'the next start' ? 'refused-start' : 'refused-try')
    account.allow(desk)
    await eventually(() => {
      expect(stored(desk, nodeOf(desk, attic))).toMatchObject({ source: 'account', state: 'connected' })
      expect(stored(desk, nodeOf(desk, attic))?.computerBinding).toBeUndefined()
      expect(fabric.network.peersOf(desk.endpoint)).toContain(attic.endpoint)
    })
    const node = nodeOf(desk, attic)
    account.end()
    const refuse = () => desk.fake?.refuse('peer.forget', 'store_failed')
    refuse()
    const refusing = when === 'the next start' ? setInterval(refuse, 10) : undefined
    fabric.network.revoke(desk.endpoint, Number(stored(desk, node)!.grant))
    desk.fake!.emit({ ev: 'approval.ended', kind: 'account', request: `account-${attic.endpoint}-e1`, reason: 'denied' })
    if (when === 'the next start') {
      await eventually(() => expect(desk.fake!.requests.some(({ op }) => op === 'peer.forget')).toBe(true))
      const { fake } = desk
      const stopped = eventually(() => expect(desk.fake).not.toBe(fake)).then(() => clearInterval(refusing))
      await Promise.all([stopped, fabric.restartEngine(desk)])
    }
    await eventually(() => {
      expect(device(desk, node)).toBeUndefined()
      expect(fabric.network.peersOf(desk.endpoint)).not.toContain(attic.endpoint)
    })
  })

  /**
   * Versions up to 387: `mac` had said yes to `pc` on its Mousse ID and was never told to use it back. `pc` let `mac`
   * work, and its page said that was on.
   */
  async function onlyLetIn(name: string) {
    const { desk: mac, attic: pc, account } = await signedIn(name)
    account.allow(mac)
    await has(mac, pc, 'none')
    await pc.dispatch('bridge.policy', { node: nodeOf(pc, mac), blocked: false }, true)
    await has(mac, pc, 'work')
    leavesUnused(mac, nodeOf(mac, pc))
    peersOf(pc).update(nodeOf(pc, mac), { inUnused: true })
    fabric.network.forget(mac.endpoint, pc.endpoint)
    return { mac, pc, account }
  }

  it.each([['the one let in', false], ['both', true]] as const)(
    'where one was let in by the other and never used it, work once the update restarts %s',
    async (_, both) => {
      const { mac, pc, account } = await onlyLetIn(both ? 'update-both' : 'update-one')
      const node = nodeOf(mac, pc)
      expect(stored(mac, node)).toMatchObject({ source: 'account', ways: 'in' })
      expect(stored(mac, node)?.computerBinding).toBeUndefined()
      if (both) await fabric.restartEngine(pc)
      await fabric.restartEngine(mac)
      account.answers()
      await has(mac, pc, 'work')
      expect(nodeOf(mac, pc)).toBe(node)
      expect(await opens(mac, pc)).toBeTruthy()
      expect(mac.mms.bridge!.peers.has(node)).toBe(true)
      expect([...asks(mac), ...asks(pc)]).toEqual([])
      await eventually(() => expect(stored(pc, nodeOf(pc, mac))?.inUnused).toBeUndefined())
    }
  )

  it('where each was only let in by the other, so that neither called, use each other once the update restarts them', async () => {
    const { desk: mac, attic: pc, account } = await signedIn('update-neither')
    const pair = [[mac, pc], [pc, mac]] as const
    for (const [on] of pair) account.allow(on)
    await eventually(() => {
      for (const [on, other] of pair) expect(stored(on, nodeOf(on, other))).not.toHaveProperty('computerBinding')
    })
    await eventually(() => {
      for (const [on, other] of pair) expect(stored(on, nodeOf(on, other))?.ways).toBeUndefined()
    })
    for (const [on, other] of pair) await on.dispatch('bridge.policy', { node: nodeOf(on, other), blocked: false }, true)
    for (const [on, other] of pair) {
      leavesUnused(on, nodeOf(on, other))
      fabric.network.forget(on.endpoint, other.endpoint)
      // What a helper finds by itself on one network.
      fabric.network.knownFor(on.endpoint, other.endpoint).hints.push(...fabric.network.routes.get(other.endpoint)!)
    }
    for (const [on] of pair) await fabric.restartEngine(on)
    // Each helper has the account's list again.
    account.signIn(mac, pc)
    for (const [on, other] of pair) {
      await has(on, other, 'work')
      expect(await opens(on, other)).toBeTruthy()
    }
  })
})
