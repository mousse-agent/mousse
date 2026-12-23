/** What the tests of a device link's state share: computers on one fake network, and what each keeps of the other. */
import type { NodeId } from '../../src/shared/net'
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
