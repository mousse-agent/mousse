/** What the tests of a device link's state share: computers on one fake network, and what each keeps of the other. */
import type { NodeId } from '../../src/shared/net'
import { Fabric, type Computer } from './checks/harness'

const FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0

export function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.64.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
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

export function crashOnce(on: Computer, step: string): () => boolean {
  let hit = false
  on.mms.netEngine.pairingCrash = (at) => at === step && !hit && (hit = true)
  return () => hit
}
