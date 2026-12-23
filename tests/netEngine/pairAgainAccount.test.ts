/**
 * Pairing with a computer that is a device here already, by typing its address and code or with a code read without
 * "Also let": that only adds using it. What it may do here stays as it was, for a computer the Mousse ID links or let in
 * as for one paired by hand, and what only the Mousse ID gave it still ends with the Mousse ID. Two engines.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { accessPreset, type AccessPresetFields } from '../../src/shared/net/accessPresets'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, sleep } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, { MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150' })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const fabric = fabricOf()
fabric.network.features.push('account-computers', 'account-access', 'pair-with-ip')
afterAll(() => fabric.close(), 60_000)

const VIEW = accessPreset('view').fields
const WORK = accessPreset('work').fields
let grants = 9900
const signedInHere = new Set<Computer>()

/** Both computers are on the owner's Mousse ID, and each lists the other. */
function signIn(a: Computer, b: Computer): void {
  for (const [on, other] of [[a, b], [b, a]] as const) {
    signedInHere.add(on)
    on.fake!.answer('account.status', () => ({
      state: signedInHere.has(on) ? 'active' : 'signed_out', account: 'me', membership: on.endpoint, list_revision: 1, fetched_at: 1
    }))
    on.fake!.answer('account.devices', () => ({
      members: [{ kind: 'computer', endpoint: other.endpoint, identity: other.endpoint, platform: 'linux', device: 'abcd' }]
    }))
    on.fake!.answer('account.pending', () => ({ pending: [] }))
  }
}

/** The account's list lets `peer` in at `host`: linked by itself (`automatic`), or by its owner's Allow. */
function lets(host: Computer, peer: Computer, automatic: boolean): void {
  const grant = ++grants
  const known = fabric.network.peersOf(peer.endpoint).includes(host.endpoint)
  fabric.network.accountGrants.add(String(grant))
  if (automatic) fabric.network.computerBindings.set(String(grant), 'a'.repeat(64))
  fabric.network.grant(host.endpoint, peer.endpoint, grant, 'work')
  if (!known) fabric.network.forget(peer.endpoint, host.endpoint)
  host.fake!.emit({ ev: 'account' })
}

const grantOf = (on: Computer, other: Computer) => fabric.network.grantsAt(on.endpoint).find((grant) => grant.caller === other.endpoint)?.grant

/** The helper reads the account's list again: a computer it holds a record of is not linked by itself any more. */
function listAgain(on: Computer, other: Computer): void {
  const held = grantOf(on, other)
  if (fabric.network.peersOf(on.endpoint).includes(other.endpoint) && fabric.network.computerBindings.has(String(held)))
    fabric.network.revoke(on.endpoint, held!)
  on.fake!.emit({ ev: 'account' })
}

function signOut(on: Computer, other: Computer): void {
  signedInHere.delete(on)
  const held = grantOf(on, other)
  if (fabric.network.accountGrants.has(String(held))) fabric.network.revoke(on.endpoint, held!)
  on.fake!.emit({ ev: 'account' })
}

/** `joiner` types `host`'s address and code, and `host`'s owner allows it at `access`. */
async function pairByAddress(host: Computer, joiner: Computer, access: AccessPresetFields = WORK): Promise<NodeId> {
  const shown = await host.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true) as { address: string; code: string }
  const { join } = await joiner.dispatch('netEngine.join.direct', { address: shown.address, code: shown.code }, true) as { join: string }
  let request = ''
  await eventually(() => {
    request = host.mms.netEngine.status().approvals.find((item) => item.identity === joiner.endpoint)?.request ?? ''
    expect(request).not.toBe('')
  })
  await host.dispatch('netEngine.approve', { request, yes: true, access }, true)
  let node: NodeId | undefined
  await eventually(() => {
    node = joiner.mms.netEngine.status().directJoins?.find((item) => item.join === join)?.done?.node
    expect(node).toBeDefined()
  })
  return node!
}

const nodeOf = (on: Computer, other: Computer) => rowFor(on, other)!.localId
const opens = (from: Computer, on: Computer) => from.dispatch('projects.open', { node: nodeOf(from, on), path: fabric.folder() })
const levelOf = (on: Computer, other: Computer) => on.mms.net.runtime().policy.get(nodeOf(on, other))

/** Each uses the other: one entry on each side, both ways, and real calls work in both directions. */
async function bothWork(a: Computer, b: Computer): Promise<void> {
  await eventually(() => {
    for (const [on, other] of [[a, b], [b, a]] as const) {
      expect(rowFor(on, other)).toMatchObject({ state: 'connected' })
      expect(rowFor(on, other)?.ways).toBeUndefined()
      expect(on.mms.netEngine.online(nodeOf(on, other))).toBe(true)
      expect(on.mms.netEngine.status().devices).toHaveLength(1)
    }
  })
  expect(await opens(a, b)).toBeTruthy()
  expect(await opens(b, a)).toBeTruthy()
}

/** `on` uses `other`, and lets it in no more. */
async function onlyUses(on: Computer, other: Computer): Promise<void> {
  await eventually(() => {
    expect(rowFor(on, other)).toMatchObject({ state: 'connected', ways: 'out', grant: '' })
    expect(rowFor(on, other)?.revoking).toBeUndefined()
    expect(grantOf(on, other)).toBeUndefined()
  })
  await fabric.connect(on, nodeOf(on, other))
  expect(await opens(on, other)).toBeTruthy()
}

async function signOutEnds(on: Computer, other: Computer): Promise<void> {
  signOut(on, other)
  await onlyUses(on, other)
}

async function two(name: string): Promise<{ desk: Computer; attic: Computer }> {
  const desk = await computer(fabric, `${name}-desk`), attic = await computer(fabric, `${name}-attic`)
  signIn(desk, attic)
  return { desk, attic }
}

/** Both link the account's computers by themselves, and use each other. */
async function linked(name: string): Promise<{ desk: Computer; attic: Computer }> {
  const pair = await two(name)
  const { desk, attic } = pair
  lets(desk, attic, true)
  lets(attic, desk, true)
  await eventually(() => {
    expect(rowFor(desk, attic)?.computerBinding).toBeDefined()
    expect(rowFor(attic, desk)?.computerBinding).toBeDefined()
  })
  fabric.network.dial(desk.fake!, attic.endpoint)
  fabric.network.dial(attic.fake!, desk.endpoint)
  await bothWork(desk, attic)
  return pair
}

describe('typing the address and code of a computer the Mousse ID links', { timeout: 60_000 }, () => {
  it('leaves both using each other, at the same access, also once the account’s list is read again and after a restart', async () => {
    const { desk, attic } = await linked('linked')
    await desk.dispatch('bridge.policy', { node: nodeOf(desk, attic), ...VIEW, terminal: true }, true)
    const before = levelOf(desk, attic)
    await pairByAddress(attic, desk)
    await eventually(() => expect(rowFor(attic, desk)?.computerBinding).toBeUndefined())
    await sleep(300)
    listAgain(desk, attic)
    listAgain(attic, desk)
    await eventually(() => {
      for (const [on, other] of [[desk, attic], [attic, desk]] as const) {
        expect(rowFor(on, other)).toMatchObject({ state: 'connected' })
        expect(rowFor(on, other)?.ways).toBeUndefined()
        expect(rowFor(on, other)?.grant).toBe(String(grantOf(on, other)))
      }
    })
    // What the attic may do on the desk is what its owner set, and it is held to that.
    expect(levelOf(desk, attic)).toMatchObject({ maxPermissionMode: before!.maxPermissionMode, terminal: true })
    await desk.dispatch('bridge.policy', { node: nodeOf(desk, attic), ...WORK }, true)
    await fabric.restartEngine(desk)
    signIn(desk, attic)
    await fabric.connect(desk, nodeOf(desk, attic))
    await bothWork(desk, attic)
  })

  it('typed again, here or there, it is the same', async () => {
    const { desk, attic } = await linked('twice')
    for (const [host, joiner] of [[attic, desk], [attic, desk], [desk, attic]] as const) {
      await pairByAddress(host, joiner)
      await bothWork(desk, attic)
    }
  })

  it('signing out here still ends what only the Mousse ID let in, and the computer paired by hand stays', async () => {
    const { desk, attic } = await linked('sign-out')
    await pairByAddress(attic, desk)
    await bothWork(desk, attic)
    await signOutEnds(desk, attic)
    // Networking off and on: nothing lets it in again.
    await fabric.restartEngine(desk)
    signIn(desk, attic)
    signedInHere.delete(desk)
    await fabric.connect(desk, nodeOf(desk, attic))
    await sleep(300)
    expect(grantOf(desk, attic)).toBeUndefined()
    expect(rowFor(desk, attic)).toMatchObject({ ways: 'out', grant: '' })
  })

  it('“My computers connect by themselves” turned off here ends it as well', async () => {
    const { desk, attic } = await linked('auto-off')
    await pairByAddress(attic, desk)
    await bothWork(desk, attic)
    await desk.mms.netEngine.setAutomaticComputers(false)
    signIn(desk, attic)
    await onlyUses(desk, attic)
  })

  it('an owner who stopped it keeps it out, whatever the account does later', async () => {
    const { desk, attic } = await linked('stopped')
    await pairByAddress(attic, desk)
    await bothWork(desk, attic)
    await desk.dispatch('netEngine.remove', { node: nodeOf(desk, attic), direction: 'in' }, true)
    await onlyUses(desk, attic)
    signOut(desk, attic)
    await sleep(500)
    await onlyUses(desk, attic)
  })

  it('a computer that was not using this one does not start to', async () => {
    const { desk, attic } = await linked('unused')
    await attic.dispatch('netEngine.remove', { node: nodeOf(attic, desk), direction: 'out' }, true)
    await eventually(() => expect(device(desk, nodeOf(desk, attic))?.inUnused).toBe(true))
    await pairByAddress(attic, desk)
    await sleep(700)
    expect(await opens(desk, attic)).toBeTruthy()
    expect(rowFor(attic, desk)).toMatchObject({ state: 'connected', ways: 'in' })
    // It may still, once its owner turns that on.
    expect(rowFor(desk, attic)?.ways).toBeUndefined()
    await attic.dispatch('netEngine.access.ask', { node: nodeOf(attic, desk) }, true)
    await bothWork(desk, attic)
  })
})

describe('typing the address and code of a computer this one only lets in', { timeout: 60_000 }, () => {
  it('uses it from then on, and goes on letting it in until this computer signs out', async () => {
    const { desk, attic } = await two('allowed')
    await desk.mms.netEngine.setAutomaticComputers(false)
    signIn(desk, attic)
    lets(desk, attic, false)
    lets(attic, desk, true)
    await eventually(() => expect(rowFor(desk, attic)).toMatchObject({ source: 'account', ways: 'in' }))
    await eventually(() => expect(rowFor(attic, desk)?.computerBinding).toBeDefined())
    fabric.network.dial(attic.fake!, desk.endpoint)
    await eventually(() => expect(attic.mms.netEngine.online(nodeOf(attic, desk))).toBe(true))
    await pairByAddress(attic, desk)
    await bothWork(desk, attic)
    await signOutEnds(desk, attic)
  })
})

describe('reading the code of a computer this one only lets in, without “Also let”', { timeout: 60_000 }, () => {
  it('takes nothing away either', async () => {
    const { desk, attic } = await two('read')
    for (const on of [desk, attic]) await on.mms.netEngine.setAutomaticComputers(false)
    signIn(desk, attic)
    lets(desk, attic, false)
    await eventually(() => expect(rowFor(desk, attic)).toMatchObject({ source: 'account', ways: 'in' }))
    await fabric.pair(attic, desk, { back: false })
    await bothWork(desk, attic)
    await signOutEnds(desk, attic)
  })
})

describe('typing the address and code of a computer paired by hand both ways', { timeout: 60_000 }, () => {
  it('leaves both using each other, and a block set here holds', async () => {
    const desk = await computer(fabric, 'hand-desk'), attic = await computer(fabric, 'hand-attic')
    await fabric.pair(attic, desk)
    await pairByAddress(attic, desk)
    await bothWork(desk, attic)
    await desk.dispatch('bridge.policy', { node: nodeOf(desk, attic), blocked: true }, true)
    await pairByAddress(attic, desk)
    await sleep(500)
    expect(levelOf(desk, attic)?.blocked).toBe(true)
    await expect(opens(attic, desk)).rejects.toBeDefined()
    expect(await opens(desk, attic)).toBeTruthy()
  })
})
