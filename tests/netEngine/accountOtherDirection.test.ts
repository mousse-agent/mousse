/**
 * "You can use it" for a computer of the owner's own Mousse ID that this one only lets in, with automatic computers off
 * here: the owner turning it on is all it takes when that computer lets this one in already, and otherwise the account's
 * one question shows there. Two engines, each with what its own account lets in.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ACCESS_ASK_MS: '2500',
    MOUSSE_NET_ENGINE_ACCESS_ASK_GAP_MS: '100'
  })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const online = (on: Computer, node: NodeId) => on.mms.netEngine.online(node)
/** Every question of any kind that waits for this computer's owner. */
const questions = (on: Computer) => {
  const status = on.mms.netEngine.status()
  return [...status.approvals, ...(status.accessAsks ?? [])]
}

const fabric = fabricOf()
fabric.network.features.push('account-computers', 'account-access')
afterAll(() => fabric.close(), 60_000)
afterEach(() => vi.restoreAllMocks())

let grants = 9600

/** What each computer's account says: the members it lists, and those that dialled here and wait for its owner. */
interface Account {
  state: 'active' | 'signed_out'
  members: string[]
  pending: Array<Record<string, unknown>>
}

const accounts = new Map<Computer, Account>()

function signedIn(on: Computer, members: Computer[]): Account {
  const account: Account = accounts.get(on) ?? { state: 'active', members: [], pending: [] }
  account.members = members.map((member) => member.endpoint)
  accounts.set(on, account)
  on.fake!.answer('account.status', () => ({ state: account.state, account: 'me', membership: on.endpoint, list_revision: 1, fetched_at: 1 }))
  on.fake!.answer('account.devices', () => ({
    members: account.members.map((identity) => ({ kind: 'computer', endpoint: identity, identity, platform: 'linux', device: identity.slice(0, 16) }))
  }))
  on.fake!.answer('account.pending', () => ({ pending: account.pending }))
  return account
}

/** `host`'s account lets `peer` in: by itself (`automatic`, a link both ways), or because its owner chose Allow. */
function lets(host: Computer, peer: Computer, automatic: boolean): number {
  const grant = ++grants
  fabric.network.accountGrants.add(String(grant))
  if (automatic) fabric.network.computerBindings.set(String(grant), 'a'.repeat(64))
  fabric.network.grant(host.endpoint, peer.endpoint, grant, 'work')
  // The account's grant is no pairing: `peer`'s helper keeps no record of `host` for it.
  fabric.network.forget(peer.endpoint, host.endpoint)
  host.fake!.emit({ ev: 'account' })
  return grant
}

/** As the helper: a computer of the account that dials with no grant waits for this owner, once however often it dials. */
function asksHere(host: Computer, peer: Computer): { dials: () => number; allow: () => void } {
  const account = accounts.get(host)!
  const request = `account-${peer.endpoint}-${peer.endpoint}`
  const card = { kind: 'account', request, identity: peer.endpoint, device: 'abcd', name: 'Attic', platform: 'linux', endpoint: peer.endpoint, since: 1 }
  let dials = 0
  const dial = fabric.network.dial.bind(fabric.network)
  vi.spyOn(fabric.network, 'dial').mockImplementation((from, identity, candidates) => {
    if (from === peer.fake && identity === host.endpoint && !fabric.network.holds(host.endpoint, peer.endpoint)) {
      dials++
      if (!account.pending.length) {
        account.pending.push(card)
        host.fake!.emit({ ev: 'approval', ...card })
      } else host.fake!.emit({ ev: 'approval.asked_again', kind: 'account', request, asked_at: 2 })
    }
    return dial(from, identity, candidates)
  })
  return {
    dials: () => dials,
    allow: () => {
      account.pending = []
      host.fake!.emit({ ev: 'approval.ended', kind: 'account', request, reason: 'allowed' })
      lets(host, peer, false)
    }
  }
}

/**
 * `attic` lets `studio` in by its owner's Allow and links nothing by itself; `studio` works on it. With `already`,
 * `studio` links the account's computers by itself, so it lets `attic` in.
 */
async function pair(name: string, already: boolean) {
  const attic = await computer(fabric, `${name}-attic`),
    studio = await computer(fabric, `${name}-studio`)
  for (const { endpoint } of [attic, studio]) fabric.network.nearby.add(endpoint)
  await attic.mms.netEngine.setAutomaticComputers(false)
  await eventually(() => expect(attic.mms.netEngine.status().automaticComputers).toBe(false))
  signedIn(attic, [studio])
  signedIn(studio, [attic])
  const inAttic = lets(attic, studio, false)
  await eventually(() => expect(rowFor(attic, studio)).toMatchObject({ source: 'account', ways: 'in', grant: String(inAttic) }))
  const node = rowFor(attic, studio)!.localId
  let inStudio: number | undefined
  if (already) {
    inStudio = lets(studio, attic, true)
    await eventually(() => expect(rowFor(studio, attic)).toMatchObject({ source: 'account', grant: String(inStudio) }))
    fabric.network.dial(studio.fake!, attic.endpoint)
    await eventually(() => expect(online(studio, rowFor(studio, attic)!.localId)).toBe(true))
    await eventually(() => expect(device(attic, node)?.state).toBe('connected'))
  }
  expect(stored(attic, node)?.computerBinding).toBeUndefined()
  return { attic, studio, node, inAttic, inStudio }
}

const turnOn = (on: Computer, node: NodeId) => on.dispatch('netEngine.access.ask', { node }, true)
const turnOff = (on: Computer, node: NodeId) => on.dispatch('netEngine.remove', { node, direction: 'out' }, true)

async function used(on: Computer, node: NodeId) {
  await eventually(() => {
    expect(stored(on, node)).toMatchObject({ source: 'account', state: 'connected' })
    expect(stored(on, node)?.ways).toBeUndefined()
    expect(online(on, node)).toBe(true)
  })
  expect(await on.dispatch('projects.open', { node, path: fabric.folder() })).toBeTruthy()
}

const notUsed = (on: Computer, node: NodeId) =>
  eventually(() => {
    expect(stored(on, node)).toMatchObject({ ways: 'in', state: 'connected' })
    expect(stored(on, node)?.forgetting).toBeUndefined()
    expect(online(on, node)).toBe(false)
  })

describe('a computer of the same Mousse ID that lets this one in already', () => {
  it('is not used until its owner turns that on, and then works with no question anywhere', async () => {
    const { attic, studio, node } = await pair('already', true)
    await sleep(500)
    expect(stored(attic, node)?.ways).toBe('in')
    expect(device(attic, node)?.other).toEqual({ offer: 'ask' })
    const asked: unknown[] = []
    const watch = setInterval(() => asked.push(...questions(attic), ...questions(studio)), 5)
    try {
      await turnOn(attic, node)
      await used(attic, node)
    } finally {
      clearInterval(watch)
    }
    expect(asked).toEqual([])
    // The other way still works, and neither grant was touched.
    expect(online(studio, rowFor(studio, attic)!.localId)).toBe(true)
  }, 60_000)

  it('works after a restart of this computer, and over its own connection', async () => {
    const { attic, studio, node } = await pair('restart', true)
    await turnOn(attic, node)
    await used(attic, node)
    expect(fabric.network.peersOf(attic.endpoint)).toContain(studio.endpoint)
    fabric.network.cut(attic.endpoint, studio.endpoint)
    await eventually(() => expect(online(attic, node)).toBe(false))
    await fabric.restartEngine(attic)
    signedIn(attic, [studio])
    await fabric.connect(attic, node)
    await used(attic, node)
  }, 60_000)

  it('can be turned on while it is not connected here: this computer calls it', async () => {
    const { attic, studio, node } = await pair('calls', true)
    fabric.network.cut(attic.endpoint, studio.endpoint)
    await eventually(() => expect(device(attic, node)?.state).not.toBe('connected'))
    expect(device(attic, node)?.other).toEqual({ offer: 'ask' })
    await turnOn(attic, node)
    await used(attic, node)
    expect([...questions(attic), ...questions(studio)]).toEqual([])
  }, 60_000)

  it('says so when it can’t be reached, and leaves nothing that calls it later', async () => {
    const { attic, studio, node } = await pair('away', true)
    fabric.network.outboundOnly.add(studio.endpoint)
    fabric.network.cut(attic.endpoint, studio.endpoint)
    await eventually(() => expect(device(attic, node)?.state).not.toBe('connected'))
    await turnOn(attic, node)
    await eventually(() => expect(device(attic, node)?.other).toEqual({ offer: 'ask', asked: 'away' }))
    await notUsed(attic, node)
    expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint)
  }, 60_000)

  it('turned off again it keeps its access here and is called no more, until it is turned on again', async () => {
    const { attic, studio, node, inAttic } = await pair('off', true)
    await turnOn(attic, node)
    await used(attic, node)
    await turnOff(attic, node)
    await notUsed(attic, node)
    expect(device(attic, node)).toMatchObject({ outEnded: 'here', other: { offer: 'ask' } })
    expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint)
    expect(stored(attic, node)?.grant).toBe(String(inAttic))
    // It says again and again that it lets this computer in: that turns nothing on.
    fabric.network.cut(studio.endpoint, attic.endpoint)
    fabric.network.dial(studio.fake!, attic.endpoint)
    await sleep(700)
    await notUsed(attic, node)
    await turnOn(attic, node)
    await used(attic, node)
  }, 60_000)

  it('is a computer like any other once automatic is turned on here, and is off again with it', async () => {
    const { attic, studio, node } = await pair('toggle', true)
    await turnOn(attic, node)
    await used(attic, node)
    await attic.mms.netEngine.setAutomaticComputers(true)
    await eventually(() => expect(attic.mms.netEngine.status().automaticComputers).toBe(true))
    signedIn(attic, [studio])
    await fabric.connect(attic, node)
    await used(attic, node)
    await attic.mms.netEngine.setAutomaticComputers(false)
    signedIn(attic, [studio])
    // The owner turned this one on by hand: it stays on.
    await fabric.connect(attic, node)
    await used(attic, node)
  }, 60_000)
})

describe('a computer the account links both ways by itself', () => {
  it('is used no more once turned off here, still uses this one, and is used again once turned on', async () => {
    const attic = await computer(fabric, 'linked-attic'),
      studio = await computer(fabric, 'linked-studio')
    signedIn(attic, [studio])
    signedIn(studio, [attic])
    const grant = lets(attic, studio, true)
    lets(studio, attic, true)
    await eventually(() => expect(rowFor(attic, studio)?.computerBinding).toBeDefined())
    await eventually(() => expect(rowFor(studio, attic)?.computerBinding).toBeDefined())
    const node = rowFor(attic, studio)!.localId
    fabric.network.dial(studio.fake!, attic.endpoint)
    fabric.network.dial(attic.fake!, studio.endpoint)
    await used(attic, node)
    await turnOff(attic, node)
    await notUsed(attic, node)
    expect(stored(attic, node)?.grant).toBe(String(grant))
    await eventually(() => expect(device(studio, rowFor(studio, attic)!.localId)?.inUnused).toBe(true))
    // The helper keeps its link to that computer: nothing here is called over it, now or after a restart.
    fabric.network.cut(attic.endpoint, studio.endpoint)
    fabric.network.dial(studio.fake!, attic.endpoint)
    fabric.network.dial(attic.fake!, studio.endpoint)
    await sleep(500)
    await notUsed(attic, node)
    await used(studio, rowFor(studio, attic)!.localId)
    await turnOn(attic, node)
    await used(attic, node)
    // No record of its own: that would outlive the account's link.
    expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint)
    // Off again, a pairing by hand is another way to turn it on.
    await turnOff(attic, node)
    await notUsed(attic, node)
    const paired = await fabric.pair(studio, attic)
    await eventually(() => expect(online(attic, paired.ownerOnCaller)).toBe(true))
  }, 60_000)
})

describe('its account', () => {
  it('signed out here, the row goes and nothing calls that computer any more', async () => {
    const { attic, studio, node, inAttic } = await pair('out-here', true)
    await turnOn(attic, node)
    await used(attic, node)
    accounts.get(attic)!.state = 'signed_out'
    fabric.network.revoke(attic.endpoint, inAttic)
    attic.fake!.emit({ ev: 'account' })
    await eventually(() => {
      expect(rowFor(attic, studio)).toBeUndefined()
      expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint)
      expect(online(attic, node)).toBe(false)
    })
  }, 60_000)

  it('signed out there, the row goes as well', async () => {
    const { attic, studio, node, inAttic, inStudio } = await pair('out-there', true)
    await turnOn(attic, node)
    await used(attic, node)
    fabric.network.revoke(studio.endpoint, inStudio)
    fabric.network.revoke(attic.endpoint, inAttic)
    accounts.get(attic)!.members = []
    attic.fake!.emit({ ev: 'account' })
    await eventually(() => {
      expect(rowFor(attic, studio)).toBeUndefined()
      expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint)
      expect(online(attic, node)).toBe(false)
    })
  }, 60_000)

  it('when that computer lets this one in no more, its use ends here, its access stays, and it is not asked by itself', async () => {
    const { attic, studio, node, inAttic, inStudio } = await pair('ended', true)
    await turnOn(attic, node)
    await used(attic, node)
    const there = asksHere(studio, attic)
    fabric.network.revoke(studio.endpoint, inStudio)
    fabric.network.cut(attic.endpoint, studio.endpoint)
    attic.fake!.emit({ ev: 'dial.failed', identity: studio.endpoint, why: 'not_authorized', reason: 'closed by the peer', retry_ms: null })
    await notUsed(attic, node)
    expect(device(attic, node)).toMatchObject({ outEnded: 'there', other: { offer: 'ask' } })
    expect(device(attic, node)?.notAccepted).toBeUndefined()
    expect(stored(attic, node)?.grant).toBe(String(inAttic))
    expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint)
    const dials = there.dials()
    await sleep(700)
    expect(there.dials()).toBe(dials)
  }, 60_000)
})

describe('a computer of the same Mousse ID that does not let this one in', () => {
  it('shows the account’s one question there, and works once its owner allows', async () => {
    const { attic, studio, node } = await pair('asks', false)
    const there = asksHere(studio, attic)
    await turnOn(attic, node)
    expect(device(attic, node)?.other).toEqual({ offer: 'ask', asked: 'waiting' })
    await eventually(() => expect(questions(studio)).toEqual([expect.objectContaining({ kind: 'account', identity: attic.endpoint })]))
    const shown = questions(studio)
    await eventually(() => expect(there.dials()).toBeGreaterThan(3))
    // Called again and again it is still that one question, never shown anew.
    expect(questions(studio)).toEqual(shown)
    expect(questions(attic)).toEqual([])
    expect(stored(attic, node)?.ways).toBe('in')
    there.allow()
    await used(attic, node)
    expect(questions(studio)).toEqual([])
  }, 60_000)

  it('Not now there is one answer: the question stays away, and the request ends here', async () => {
    const { attic, studio, node } = await pair('not-now', false)
    const there = asksHere(studio, attic)
    studio.fake!.answer('approval.answer', () => ({}))
    await turnOn(attic, node)
    await eventually(() => expect(questions(studio)).toHaveLength(1))
    await studio.dispatch('netEngine.account.answer', { request: `account-${attic.endpoint}-${attic.endpoint}`, choice: 'not_now' }, true)
    const dials = there.dials()
    await eventually(() => expect(there.dials()).toBeGreaterThan(dials + 2))
    expect(questions(studio)).toEqual([])
    await eventually(() => expect(device(attic, node)?.other).toEqual({ offer: 'ask', asked: 'expired' }))
    await eventually(() => expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint))
    await notUsed(attic, node)
  }, 60_000)

  it('cancelled, it is called no more, and an Allow after that turns nothing on', async () => {
    const { attic, studio, node } = await pair('cancel', false)
    const there = asksHere(studio, attic)
    await turnOn(attic, node)
    await eventually(() => expect(questions(studio)).toHaveLength(1))
    await attic.dispatch('netEngine.access.cancel', { node }, true)
    await eventually(() => expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint))
    there.allow()
    await sleep(700)
    await notUsed(attic, node)
  }, 60_000)

  it('Mousse closed while it waits calls that computer no more once it is back', async () => {
    const { attic, studio, node } = await pair('closed', false)
    const there = asksHere(studio, attic)
    await turnOn(attic, node)
    await eventually(() => expect(questions(studio)).toHaveLength(1))
    await fabric.restartEngine(attic)
    signedIn(attic, [studio])
    await eventually(() => expect(fabric.network.peersOf(attic.endpoint)).not.toContain(studio.endpoint))
    await notUsed(attic, node)
    const dials = there.dials()
    await sleep(500)
    expect(there.dials()).toBe(dials)
  }, 60_000)

  it('is let in at the level its owner picks there, and no message of this computer lets it in', async () => {
    const { attic, studio, node } = await pair('level', false)
    const there = asksHere(studio, attic)
    await turnOn(attic, node)
    await eventually(() => expect(questions(studio)).toHaveLength(1))
    expect(rowFor(studio, attic)).toBeUndefined()
    there.allow()
    await used(attic, node)
    const row = rowFor(studio, attic)!
    await studio.dispatch('bridge.policy', { node: row.localId, ...accessPreset('view').fields }, true)
    await expect(attic.dispatch('projects.open', { node, path: fabric.folder() })).rejects.toBeDefined()
    await studio.dispatch('bridge.policy', { node: row.localId, blocked: true }, true)
    await turnOff(attic, node)
    await notUsed(attic, node)
    // A block there holds: asking again gets nothing past it.
    await turnOn(attic, node)
    await sleep(700)
    await expect(attic.dispatch('projects.open', { node, path: fabric.folder() })).rejects.toBeDefined()
  }, 60_000)
})
