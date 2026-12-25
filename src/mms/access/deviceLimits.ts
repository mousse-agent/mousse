import type { Person } from '../../shared/accessByPerson'
import type { NodeId } from '../../shared/net'
import type { AgentReach, BotLevel } from '../../shared/net/local'
import type { PermissionMode } from '../../shared/permissionMode'
import type { SqlitePeople } from '../net/store/people'

/** What the switches of a device were, for the code that still asks for a limit or a reach. */
export interface NodePolicy {
  node: NodeId
  blocked: boolean
  maxPermissionMode: PermissionMode
  terminal: boolean
  editor: boolean
  bots: BotLevel
  agentReach: AgentReach
  work: boolean
}

const FULL = { blocked: false, maxPermissionMode: 'full', terminal: true, editor: true, bots: 'full', agentReach: 'all', work: true } as const
const NOTHING = { blocked: true, maxPermissionMode: 'ask', terminal: false, editor: false, bots: 'off', agentReach: 'none', work: false } as const

export const limitsOf = (person: Person, node: NodeId): NodePolicy => ({ node, ...(person.level === 'full' ? FULL : NOTHING), blocked: person.level === 'off' })

/**
 * Round 2 of `docs/plans/access-by-person.md` takes this away, with every limit that comes from a device: the one answer
 * for whoever still asks for one. Somebody with Full has none, everybody else is refused.
 */
export class DeviceLimits {
  constructor(private readonly people: Pick<SqlitePeople, 'personOf' | 'onChange'>) {}
  get(node: NodeId): NodePolicy {
    return limitsOf(this.people.personOf(node), node)
  }
  isBlocked(node: NodeId): boolean {
    return this.people.personOf(node).level === 'off'
  }
  onChange(listener: (event: { node: NodeId; before: NodePolicy; after: NodePolicy }) => void): () => void {
    return this.people.onChange(({ before, after, nodes }) => {
      for (const node of nodes)
        listener({ node, before: limitsOf(before, node), after: after ? limitsOf(after, node) : { node, ...NOTHING } })
    })
  }
}
