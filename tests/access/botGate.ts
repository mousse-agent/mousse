import type { NodeId } from '../../src/shared/net'
import type { Level } from '../../src/shared/access'
import { AccessGate } from '../../src/mms/access/AccessGate'

/** The gate as a bot call of `node` meets it, for tests that hand calls to the bot methods with no daemon between. */
export function botGate(level: (node: string) => Level): (node: string, name: string) => void {
  const access = new AccessGate({ devices: { of: (node: NodeId) => ({ level: level(node), projects: null }) }, audit: { refused: () => undefined } })
  return (node, name) => access.gate({ node: node as NodeId }, name, 'engine')
}
