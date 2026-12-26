/**
 * Two computers of one Mousse ID that let each other in, where one signs out and in again: both use each other again
 * with nobody asked. The other computer may still hold a helper record of it that no pairing uses, as versions up to 23
 * December 2026 left one; the helper links no computer by itself while it holds one. What an owner turned off stays so.
 * Two engines.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { give, own, personHere } from '../access/people'
import { accountReservation, type EnginePeerStore } from '../../src/mms/netEngine/store'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { Account, computer, fabricOf, sleep } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, { MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150' })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const fabric = fabricOf()
fabric.network.features.push('account-computers', 'account-access')
const { network } = fabric
const accounts: Account[] = []
const started = (pair: readonly [Computer, Computer]): Account => {
  const account = new Account(network, pair)
  accounts.push(account)
  return account
}
afterAll(async () => {
  for (const account of accounts) account.end()
  await fabric.close()
}, 60_000)

const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
const nodeOf = (on: Computer, other: Computer) => rowFor(on, other)!.localId
const recordOf = (on: Computer, other: Computer) => network.peersOf(on.endpoint).includes(other.endpoint)
const grantOf = (on: Computer, other: Computer) => network.grantsAt(on.endpoint).find((grant) => grant.caller === other.endpoint)?.grant
const opens = (from: Computer, on: Computer) => from.dispatch('projects.open', { node: nodeOf(from, on), path: fabric.folder() })

async function two(name: string): Promise<{ desk: Computer; attic: Computer; account: Account }> {
  const desk = await computer(fabric, `${name}-desk`), attic = await computer(fabric, `${name}-attic`)
  return { desk, attic, account: started([desk, attic]) }
}

async function bothWork(a: Computer, b: Computer): Promise<void> {
  await eventually(() => {
    for (const [on, other] of [[a, b], [b, a]] as const) {
      expect(rowFor(on, other)).toMatchObject({ state: 'connected' })
      expect(rowFor(on, other)?.ways).toBeUndefined()
      expect(on.mms.netEngine.online(nodeOf(on, other))).toBe(true)
    }
  })
  expect(await opens(a, b)).toBeTruthy()
  expect(await opens(b, a)).toBeTruthy()
}

/** The owner of `on` lets `other` in, which the Mousse ID only links. */
async function lets(on: Computer, other: Computer): Promise<void> {
  await eventually(() => expect(rowFor(on, other)).toMatchObject({ state: 'connected' }))
  own(on, nodeOf(on, other))
}

/** `desk` let `attic` in by an Allow and uses it too: the row such a pairing has, and the helper's record for it. */
async function allowedAndUsed(name: string) {
  const pair = await two(name)
  const { desk, attic, account } = pair
  network.peer(desk.endpoint, attic.endpoint)
  account.allow(desk)
  await eventually(() => expect(rowFor(desk, attic)).toMatchObject({ source: 'account', state: 'connected' }))
  expect(rowFor(desk, attic)?.computerBinding).toBeUndefined()
  peersOf(desk).update(nodeOf(desk, attic), { ways: null })
  // An Allow through the account says nothing of whose it is: its owner does.
  await lets(desk, attic)
  await lets(attic, desk)
  await bothWork(desk, attic)
  return pair
}

/** `attic` signs out, and `desk` saves that as versions up to 23 December 2026 did: the row goes, the helper's record stays. */
async function signedOutTheOldWay(name: string, before?: (desk: Computer, node: NodeId) => Promise<unknown>) {
  const pair = await allowedAndUsed(name)
  const { desk, attic, account } = pair
  const node = nodeOf(desk, attic)
  await before?.(desk, node)
  peersOf(desk).prune(node)
  account.signOut(attic)
  await eventually(() => expect(grantOf(desk, attic)).toBeUndefined())
  expect(peersOf(desk).get(node)).toMatchObject({ state: 'removed', source: 'account' })
  expect(recordOf(desk, attic)).toBe(true)
  return pair
}

describe('a computer of the Mousse ID that signs out and in again', { timeout: 60_000 }, () => {
  it('that an Allow had let in is linked again, with nobody asked', async () => {
    const { desk, attic, account } = await allowedAndUsed('now')
    account.signOut(attic)
    await eventually(() => expect(rowFor(desk, attic)).toBeUndefined())
    account.signIn(attic)
    await bothWork(desk, attic)
    expect(rowFor(desk, attic)?.computerBinding).toBeDefined()
  })

  it.each([['at once', false], ['after the update restarts it', true]] as const)(
    'is linked again when the other one still holds an unused record of it: %s',
    async (_, restart) => {
      const { desk, attic, account } = await signedOutTheOldWay(restart ? 'old-restart' : 'old')
      if (restart) {
        await fabric.restartEngine(desk)
        account.answers()
      }
      account.signIn(attic)
      // That version dropped whose it was.
      await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
      expect(personHere(desk, nodeOf(desk, attic))).toMatchObject({ name: '', level: 'off' })
      await lets(desk, attic)
      await bothWork(desk, attic)
    }
  )

  it('is linked again though the other one still shows that it signed out', async () => {
    const { desk, attic, account } = await two('ended')
    await lets(desk, attic)
    await lets(attic, desk)
    await bothWork(desk, attic)
    account.signOut(attic)
    await eventually(() => expect(peersOf(desk).all().find((row) => row.endpoint === attic.endpoint)).toMatchObject({ state: 'ended' }))
    network.peer(desk.endpoint, attic.endpoint)
    account.signIn(attic)
    await bothWork(desk, attic)
  })

  it('that was Off here before comes back Off, and is let in once its owner says so', async () => {
    const { desk, attic, account } = await signedOutTheOldWay('blocked', async (on, node) => give(on, node, 'off'))
    await fabric.restartEngine(desk)
    account.answers()
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    const node = nodeOf(desk, attic)
    await sleep(500)
    expect(personHere(desk, node).level).toBe('off')
    await expect(opens(attic, desk)).rejects.toBeDefined()
    own(desk, node)
    await bothWork(desk, attic)
  })

  it.each(['off', 'read', 'full'] as const)('let in by an Allow for somebody who has %s, it comes back as that person\'s', async (level) => {
    const { desk, attic, account } = await allowedAndUsed(`level-${level}`)
    give(desk, nodeOf(desk, attic), level)
    const kim = personHere(desk, nodeOf(desk, attic))
    account.signOut(attic)
    await eventually(() => expect(rowFor(desk, attic)).toBeUndefined())
    await fabric.restartEngine(desk)
    account.answers()
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    expect(personHere(desk, nodeOf(desk, attic))).toEqual(kim)
  })

  it('whose an Allow not used yet said it is still holds', async () => {
    const { desk, attic, account } = await signedOutTheOldWay('saved')
    const kept = peersOf(desk).pendingAccess(accountReservation(attic.endpoint))
    give(desk, kept, 'read')
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    expect(personHere(desk, nodeOf(desk, attic))).toMatchObject({ name: 'Kim', level: 'read' })
    expect(peersOf(desk).reserved(accountReservation(attic.endpoint))).toBeUndefined()
  })
})

describe('a helper record that is still used is never cleared', { timeout: 60_000 }, () => {
  const settle = () => sleep(800)

  it.each([
    ['both ways', (desk: Computer, attic: Computer) => fabric.pair(desk, attic)],
    ['that only uses the other computer', (desk: Computer, attic: Computer) => fabric.pair(attic, desk, { back: false })]
  ] as const)('by a pairing made by hand %s', async (name, pairUp) => {
    const desk = await computer(fabric, `hand-${name.length}-desk`), attic = await computer(fabric, `hand-${name.length}-attic`)
    await pairUp(desk, attic)
    const account = started([desk, attic])
    await fabric.restartEngine(desk)
    account.signIn(desk, attic)
    await settle()
    expect(recordOf(desk, attic)).toBe(true)
    expect(desk.fake!.requests.filter((message) => message.op === 'peer.forget')).toEqual([])
    expect(rowFor(desk, attic)?.computerBinding).toBeUndefined()
  })

  it.each([
    ['while a pairing is being typed in', async (desk: Computer) => {
      desk.fake!.hold('join.direct')
      await desk.dispatch('netEngine.join.direct', { address: '192.168.64.9:47100', code: 'K7QM-2XPA-9RTE' }, true)
    }],
    ['while the account’s key is in doubt', async (desk: Computer, account: Account) => void account.doubted.add(desk)]
  ] as const)('%s', async (name, meanwhile) => {
    const { desk, attic, account } = await signedOutTheOldWay(`held-${name.length}`)
    await meanwhile(desk, account)
    account.signIn(attic)
    await settle()
    expect(recordOf(desk, attic)).toBe(true)
  })

  it('while this computer’s own list cannot be read', async () => {
    const { desk, attic, account } = await signedOutTheOldWay('unread')
    const peers = peersOf(desk), read = peers.all.bind(peers)
    const all = vi.spyOn(peers, 'all').mockImplementation(() => {
      if (new Error().stack?.includes('netEngine/pairing.ts')) throw new Error('unreadable')
      return read()
    })
    account.signIn(attic)
    await settle()
    expect(recordOf(desk, attic)).toBe(true)
    all.mockRestore()
    // Its helper reads the list again within a minute.
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    await lets(desk, attic)
    await bothWork(desk, attic)
  })
})
