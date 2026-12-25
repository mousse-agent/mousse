import type { NodeId } from '../../src/shared/net'
import type { BotLevel } from '../../src/shared/net/local'
import { PersonAccess } from '../../src/mms/access/PersonAccess'

/** The gate as a bot call of `node` meets it, for tests that hand calls to the bot methods with no daemon between. */
export function botGate(level: (node: string) => BotLevel): (node: string, name: string) => void {
  const access = new PersonAccess({
    people: { personOf: (node: NodeId) => ({ id: node, name: '', level: level(node) === 'off' ? 'off' : 'full', projects: null }) },
    audit: { refused: () => undefined }
  })
  return (node, name) => access.gate(node as NodeId, name, 'engine')
}
