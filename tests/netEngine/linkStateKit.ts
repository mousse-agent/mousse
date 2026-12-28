/** What the tests of a device link's state share: computers on one fake network, and what each keeps of the other. */
import { vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { Fabric, type Computer } from './checks/harness'

const FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0

/**
 * A new computer each time, a test's second try included: nothing the network holds for one of that name is its own.
 * `before` runs with its identity before it starts.
 */
export function computer(fabric: Fabric, name: string, before?: (identity: string) => void): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}-${++made}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.64.${made}:47100`])
  fabric.network.ports.set(identity, 47100)
  before?.(identity)
  return fabric.computer(name, undefined, identity)
}

export function fabricOf(): Fabric {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...FEATURES]
  fabric.network.bothWays = true
  return fabric
}

export const device = (on: Computer, node: NodeId) => on.mms.netEngine.status().devices.find((row) => row.node === node)
export const stored = (on: Computer, node: NodeId) => on.mms.netEngine.peerRows().find((row) => row.localId === node)
export const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
/** `on` lets `node` in no more and goes on using it, as when the account that let it in no longer does. */
export const stopsLettingIn = (on: Computer, node: NodeId) => on.mms.netEngine.pairing().stopLettingIn(node)
/** `on` lets `node` in and doesn't use it, and stays so: as a version that waited for its owner to ask for that. */
export function leavesUnused(on: Computer, node: NodeId): void {
  const access = on.mms.netEngine.access()
  vi.spyOn(access as unknown as { mayStart(): boolean }, 'mayStart').mockReturnValue(false)
  peersOf(on).update(node, { ways: 'in' })
  access.refresh()
}
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Adds `to` over SSH from `from`, as its window does. */
export async function sshAdd(fabric: Fabric, from: Computer, to: Computer, host: string): Promise<{ node: NodeId }> {
  if (!fabric.network.sshServers.has(host)) await fabric.sshServer(host, to)
  const { routeId } = await from.dispatch('netEngine.ssh.resolve', { target: `me@${host}` }, true)
  const { sha256 } = await from.dispatch('netEngine.ssh.probe', { routeId, host }, true)
  await from.dispatch('netEngine.ssh.trust', { routeId, sha256, host }, true)
  await from.dispatch('netEngine.ssh.profiles', { routeId, host, user: 'me' }, true)
  const selector = to.mms.sshRemote()!.selectorOf(to.mms.netEngine.profileDir)
  return from.dispatch('netEngine.ssh.connect', { routeId, target: `me@${host}`, host, user: 'me', selector }, true)
}

export function crashOnce(on: Computer, step: string): () => boolean {
  let hit = false
  on.mms.netEngine.pairingCrash = (at) => at === step && !hit && (hit = true)
  return () => hit
}

let grants = 12_000

/** The Mousse ID's list, as each computer's helper applies it (`sync_account_with_computers`, mousse-net `grants.rs`). */
export class Account {
  private readonly signedIn = new Set<Computer>()
  /** Allows given on a computer: they end when the other one leaves the list. */
  private readonly allowed = new Set<string>()
  /** The list a computer holds is not known to be the account's, as after its key changed. */
  readonly doubted = new Set<Computer>()
  private readonly timer = setInterval(() => this.apply(), 100)

  constructor(private readonly network: Fabric['network'], readonly pair: readonly [Computer, Computer]) {
    this.signIn(...pair)
  }

  end = (): void => clearInterval(this.timer)
  private recordOf = (on: Computer, other: Computer) => this.network.peersOf(on.endpoint).includes(other.endpoint)
  private grantOf = (on: Computer, other: Computer) =>
    this.network.grantsAt(on.endpoint).find((grant) => grant.caller === other.endpoint)?.grant
  private other = (on: Computer): Computer => this.pair[on === this.pair[0] ? 1 : 0]
  private listed = (on: Computer): boolean => this.pair.every((each) => this.signedIn.has(each) && !this.network.takenOff.has(each.endpoint)) && !!on.fake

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
    for (const each of computers) {
      this.signedIn.add(each)
      this.network.takenOff.delete(each.endpoint)
    }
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
      const held = this.grantOf(on, other)
      const byAccount = this.network.accountGrants.has(String(held))
      const allowed = this.allowed.has(on.endpoint)
      const automatic = !allowed && !this.recordOf(on, other)
      const wanted = this.listed(on) && (allowed || automatic)
      if (byAccount && (!wanted || this.network.computerBindings.has(String(held)) !== automatic)) {
        this.network.revoke(on.endpoint, held!)
        this.network.accountGrants.delete(String(held))
      } else if (held !== undefined || !wanted) continue
      if (wanted) {
        const grant = ++grants
        const knew = this.recordOf(other, on)
        this.network.accountGrants.add(String(grant))
        if (automatic) this.network.computerBindings.set(String(grant), 'a'.repeat(64))
        this.network.grant(on.endpoint, other.endpoint, grant, 'work')
        // The account's grant tells the other computer's helper nothing.
        if (!knew) this.network.forget(other.endpoint, on.endpoint)
      }
      on.fake.emit({ ev: 'account' })
    }
    for (const from of this.pair) if (from.fake?.alive && this.listed(from)) this.dial(from, this.other(from))
  }

  /** Each helper keeps one connection to a computer it links by itself or holds a record of. */
  private dial(from: Computer, to: Computer): void {
    if (!this.recordOf(from, to) && !this.network.computerBindings.has(String(this.grantOf(from, to)))) return
    if ([...this.network.conns].some((conn) => conn.a === from.fake && conn.b === to.fake)) return
    try {
      this.network.dial(from.fake!, to.endpoint)
    } catch {
      // Not let in there: its owner is asked for an Allow, and nobody answers in these tests.
    }
  }
}
