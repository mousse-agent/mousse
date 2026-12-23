/**
 * Two computers of one Mousse ID, where one signs out and in again: both use each other again with nobody asked. The
 * other computer may still hold a helper record of it that no pairing uses, as versions up to 23 December 2026 left
 * one; the helper links no computer by itself while it holds one. What an owner removed or blocked stays so. Two engines.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { accountReservation, type EnginePeerStore } from '../../src/mms/netEngine/store'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, sleep } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, { MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150' })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const fabric = fabricOf()
fabric.network.features.push('account-computers', 'account-access')
const { network } = fabric
const accounts: Account[] = []
afterAll(async () => {
  for (const account of accounts) account.end()
  await fabric.close()
}, 60_000)

const VIEW = accessPreset('view').fields
const WORK = accessPreset('work').fields
const FULL = accessPreset('full').fields
const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
const automaticOn = (on: Computer) => (on.mms.netEngine as unknown as { automaticComputers(): boolean }).automaticComputers()
const nodeOf = (on: Computer, other: Computer) => rowFor(on, other)!.localId
const recordOf = (on: Computer, other: Computer) => network.peersOf(on.endpoint).includes(other.endpoint)
const grantOf = (on: Computer, other: Computer) => network.grantsAt(on.endpoint).find((grant) => grant.caller === other.endpoint)?.grant
const opens = (from: Computer, on: Computer) => from.dispatch('projects.open', { node: nodeOf(from, on), path: fabric.folder() })
const saved = (on: Computer, node: NodeId) => on.mms.net.runtime().policy.saved(node)

let grants = 12_000

/** The Mousse ID's list, as each computer's helper applies it (`sync_account_with_computers`, mousse-net `grants.rs`). */
class Account {
  private readonly signedIn = new Set<Computer>()
  /** Allows given on a computer: they end when the other one leaves the list. */
  private readonly allowed = new Set<string>()
  /** The list a computer holds is not known to be the account's, as after its key changed. */
  readonly doubted = new Set<Computer>()
  private readonly timer = setInterval(() => this.apply(), 100)

  constructor(readonly pair: readonly [Computer, Computer]) {
    accounts.push(this)
    this.signIn(...pair)
  }

  end = (): void => clearInterval(this.timer)
  private other = (on: Computer): Computer => this.pair[on === this.pair[0] ? 1 : 0]
  private listed = (on: Computer): boolean => this.pair.every((each) => this.signedIn.has(each)) && !!on.fake

  answers(): void {
    for (const on of this.pair) {
      on.fake!.answer('account.status', () => ({
        state: this.doubted.has(on) ? 'key_changed' : this.signedIn.has(on) ? 'active' : 'signed_out', account: 'me', membership: on.endpoint, list_revision: 1, fetched_at: 1
      }))
      on.fake!.answer('account.devices', () => {
        const { endpoint } = this.other(on)
        return { members: this.listed(on) ? [{ kind: 'computer', endpoint, identity: endpoint, platform: 'linux', device: 'abcd' }] : [] }
      })
      on.fake!.answer('account.pending', () => ({ pending: [] }))
    }
  }

  signIn(...computers: Computer[]): void {
    for (const each of computers) this.signedIn.add(each)
    this.answers()
    this.changed()
  }

  signOut(on: Computer): void {
    this.signedIn.delete(on)
    this.allowed.clear()
    this.changed()
  }

  /** The helper of each computer still on the list takes the new one, and tells its app. */
  private changed(): void {
    this.apply()
    for (const on of this.pair) if (on.fake?.alive && this.signedIn.has(on)) on.fake.emit({ ev: 'account' })
  }

  /** Its owner answers Allow on `host`. */
  allow(host: Computer): void {
    this.allowed.add(host.endpoint)
    this.apply()
  }

  apply(): void {
    for (const on of this.pair) {
      if (!on.fake?.alive) continue
      const other = this.other(on)
      const held = grantOf(on, other)
      const byAccount = network.accountGrants.has(String(held))
      const allowed = this.allowed.has(on.endpoint)
      const automatic = !allowed && automaticOn(on) && !recordOf(on, other)
      const wanted = this.listed(on) && (allowed || automatic)
      if (byAccount && (!wanted || network.computerBindings.has(String(held)) !== automatic)) {
        network.revoke(on.endpoint, held!)
        network.accountGrants.delete(String(held))
      } else if (held !== undefined || !wanted) continue
      if (wanted) {
        const grant = ++grants
        const knew = recordOf(other, on)
        network.accountGrants.add(String(grant))
        if (automatic) network.computerBindings.set(String(grant), 'a'.repeat(64))
        network.grant(on.endpoint, other.endpoint, grant, 'work')
        // The account's grant tells the other computer's helper nothing.
        if (!knew) network.forget(other.endpoint, on.endpoint)
      }
      on.fake.emit({ ev: 'account' })
    }
    for (const from of this.pair) if (from.fake?.alive && this.listed(from)) this.dial(from, this.other(from))
  }

  /** Each helper keeps one connection to a computer it links by itself or holds a record of. */
  private dial(from: Computer, to: Computer): void {
    if (!recordOf(from, to) && !network.computerBindings.has(String(grantOf(from, to)))) return
    if ([...network.conns].some((conn) => conn.a === from.fake && conn.b === to.fake)) return
    try {
      network.dial(from.fake!, to.endpoint)
    } catch {
      // Not let in there: its owner is asked for an Allow, and nobody answers in these tests.
    }
  }
}

async function two(name: string): Promise<{ desk: Computer; attic: Computer; account: Account }> {
  const desk = await computer(fabric, `${name}-desk`), attic = await computer(fabric, `${name}-attic`)
  return { desk, attic, account: new Account([desk, attic]) }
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

/** `desk` let `attic` in by an Allow and uses it too: the row such a pairing has, and the helper's record for it. */
async function allowedAndUsed(name: string) {
  const pair = await two(name)
  const { desk, attic, account } = pair
  network.peer(desk.endpoint, attic.endpoint)
  account.allow(desk)
  await eventually(() => expect(rowFor(desk, attic)).toMatchObject({ source: 'account', state: 'connected' }))
  expect(rowFor(desk, attic)?.computerBinding).toBeUndefined()
  peersOf(desk).update(nodeOf(desk, attic), { ways: null })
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
      await bothWork(desk, attic)
      expect(rowFor(desk, attic)?.computerBinding).toBeDefined()
    }
  )

  it('is linked again though the other one still shows that it signed out', async () => {
    const { desk, attic, account } = await two('ended')
    await bothWork(desk, attic)
    account.signOut(attic)
    await eventually(() => expect(peersOf(desk).all().find((row) => row.endpoint === attic.endpoint)).toMatchObject({ state: 'ended' }))
    network.peer(desk.endpoint, attic.endpoint)
    account.signIn(attic)
    await bothWork(desk, attic)
  })

  it('blocked here before, it comes back blocked, and is let in once its owner unblocks it', async () => {
    const { desk, attic, account } = await signedOutTheOldWay('blocked', (on, node) =>
      on.dispatch('bridge.policy', { node, ...FULL, blocked: true }, true))
    await fabric.restartEngine(desk)
    account.answers()
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    const node = nodeOf(desk, attic)
    await sleep(500)
    expect(saved(desk, node).blocked).toBe(true)
    await expect(opens(attic, desk)).rejects.toBeDefined()
    await desk.dispatch('bridge.policy', { node, blocked: false }, true)
    await bothWork(desk, attic)
  })

  it.each([
    ['less than the default', VIEW, VIEW],
    ['settings of its own', { ...WORK, maxPermissionMode: 'ask', agentReach: 'none' }, { ...WORK, maxPermissionMode: 'ask', agentReach: 'none' }],
    ['more than the default', FULL, WORK]
  ] as const)('let in by an Allow with %s, it comes back with no more than that, or the default', async (name, given, back) => {
    const { desk, attic, account } = await allowedAndUsed(`level-${name.split(' ')[0]}`)
    await desk.dispatch('bridge.policy', { node: nodeOf(desk, attic), ...given }, true)
    account.signOut(attic)
    await eventually(() => expect(rowFor(desk, attic)).toBeUndefined())
    await fabric.restartEngine(desk)
    account.answers()
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    expect(saved(desk, nodeOf(desk, attic))).toMatchObject(back)
  })

  it.each([
    ['blocked as well', { ...VIEW, blocked: true }, VIEW],
    ['that was picked and not used yet', VIEW, VIEW],
    ['above the default', FULL, WORK]
  ] as const)('a level still saved for its Allow holds: %s', async (name, given, back) => {
    const { desk, attic, account } = await signedOutTheOldWay(`saved-${name.split(' ')[0]}`)
    const kept = peersOf(desk).pendingAccess(accountReservation(attic.endpoint))
    desk.mms.net.runtime().policy.set(kept, given)
    account.signIn(attic)
    await eventually(() => expect(rowFor(desk, attic)?.computerBinding).toBeDefined())
    expect(saved(desk, nodeOf(desk, attic))).toMatchObject({ ...back, blocked: 'blocked' in given })
    expect(peersOf(desk).reserved(accountReservation(attic.endpoint))).toBeUndefined()
  })

  it('removed here by its owner, it stays removed, also after a restart', async () => {
    const { desk, attic, account } = await two('removed')
    await bothWork(desk, attic)
    await desk.dispatch('netEngine.remove', { node: nodeOf(desk, attic) }, true)
    await eventually(() => expect(rowFor(desk, attic)).toBeUndefined())
    // Left behind by whatever means: the row still says who removed it.
    network.peer(desk.endpoint, attic.endpoint)
    account.signOut(attic)
    await fabric.restartEngine(desk)
    account.answers()
    account.signIn(attic)
    await sleep(1_500)
    expect(rowFor(desk, attic)).toBeUndefined()
    expect(recordOf(desk, attic)).toBe(true)
    await expect(opens(attic, desk)).rejects.toBeDefined()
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
    const account = new Account([desk, attic])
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
    ['while the account’s key is in doubt', async (desk: Computer, account: Account) => void account.doubted.add(desk)],
    ['with automatic computers off', async (desk: Computer, account: Account) => {
      await desk.dispatch('netEngine.account.automaticComputers', { on: false }, true)
      account.answers()
    }]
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
    await bothWork(desk, attic)
  })
})
