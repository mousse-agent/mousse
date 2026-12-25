import type { NodeId } from '../../src/shared/net'
import type { BotLevel } from '../../src/shared/net/local'
import { PersonAccess } from '../../src/mms/access/PersonAccess'

/** The gate as a bot call of `node` meets it, for tests that hand calls to the bot methods with no daemon between. */
export function botGate(level: (node: string) => BotLevel): (node: string, name: string) => void {
  const access = new PersonAccess({
    policy: { get: (node: NodeId) => ({ blocked: false, bots: level(node) }) as never },
    audit: { refused: () => undefined },
    workOnThreads: () => true
  })
  return (node, name) => access.gate(node as NodeId, name, 'engine')
}
