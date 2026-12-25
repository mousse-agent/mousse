import { ME, type Person } from '../../shared/accessByPerson'
import { NetError, type NodeId } from '../../shared/net'
import { REFUSAL_WORDS, type RefusalReason } from '../../shared/people'
import type { SqliteBridgeAudit } from '../net/store/audit'
import type { SqlitePeople } from '../net/store/people'
import { HANDSHAKE, OWNER_ONLY, READS, REACHABLE, type AccessNetwork } from './reachable'

/** `not_offered`: only the other network carries it. */
type Why = RefusalReason | 'not_offered' | 'unknown'

/** The gate's no. `why` is its fixed word, the same on both networks. */
export class AccessRefused extends NetError {
  constructor(readonly why: Why) {
    super('forbidden', Object.hasOwn(REFUSAL_WORDS, why) ? REFUSAL_WORDS[why as RefusalReason] : undefined, { details: { reason: why } })
  }
}

/**
 * The one gate: whether whoever has another computer may open something here, by its name (`reachable.ts`). Everything
 * that opens passes it first, on both networks; what it opened is checked again while it lasts. Whose the computer is
 * gets looked up each time, so a change applies at once.
 */
export class PersonAccess {
  /** Whether `person` may read the thread. Nobody may until a profile's threads are here (`BridgeProfileService`). */
  sees: (person: Person, threadId: string) => boolean = () => false

  constructor(
    private readonly options: {
      people: Pick<SqlitePeople, 'personOf'>
      audit: Pick<SqliteBridgeAudit, 'refused'>
    }
  ) {}

  personOf(node: NodeId): Person {
    return this.options.people.personOf(node)
  }

  /** Whose `node` is, if they may open `name` over `network` now; else it throws, and the refusal is logged. */
  gate(node: NodeId, name: string, network: AccessNetwork): Person {
    try {
      return this.check(node, name, network)
    } catch (error) {
      // The other computer chose a name that isn't one of ours: it is no log's to keep.
      const known = REACHABLE.net.has(name) || REACHABLE.engine.has(name)
      this.options.audit.refused(node, known ? name.replace(/^routed\./, '') : 'unknown', error instanceof AccessRefused ? error.why : 'internal')
      throw error
    }
  }

  /** The same question, of something already open, or asked by this computer itself: nothing is logged. */
  check(node: NodeId, name: string, network: AccessNetwork): Person {
    const person = this.personOf(node)
    const why = refusal(person, name, network)
    if (why) throw new AccessRefused(why)
    return person
  }
}

function refusal(person: Person, name: string, network: AccessNetwork): Why | undefined {
  if (!REACHABLE[network].has(name)) return REACHABLE[network === 'net' ? 'engine' : 'net'].has(name) ? 'not_offered' : 'unknown'
  if (HANDSHAKE.has(name)) return undefined
  if (person.level === 'off') return 'off'
  if (OWNER_ONLY.has(name)) return person.id === ME ? undefined : 'owner_only'
  return person.level === 'full' || READS.has(name) ? undefined : 'read_only'
}
