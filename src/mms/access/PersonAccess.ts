import { ME, type Person, type Starter } from '../../shared/accessByPerson'
import { NetError, type NodeId } from '../../shared/net'
import { REFUSAL_WORDS, type RefusalReason } from '../../shared/people'
import type { SqliteBridgeAudit } from '../net/store/audit'
import type { AccessChange, SqlitePeople } from '../net/store/people'
import { HANDSHAKE, OWNER_ONLY, READS, REACHABLE, type AccessNetwork } from './reachable'

/** `not_offered`: only the other network carries it. */
type Why = RefusalReason | 'not_offered' | 'unknown'

/** The gate's no. `why` is its fixed word, the same on both networks. */
export class AccessRefused extends NetError {
  constructor(readonly why: Why) {
    super('forbidden', Object.hasOwn(REFUSAL_WORDS, why) ? REFUSAL_WORDS[why as RefusalReason] : undefined, { details: { reason: why } })
  }
}

/** What the engine and the orchestrator ask about the starters of work. */
export type StarterAccess = Pick<PersonAccess, 'mayStart' | 'waits' | 'sameStarter' | 'mayLeave'>

/**
 * While networking has never been on, or is closed: nobody else can ask for anything here, and nothing can leave. What
 * was accepted before goes on, as nobody's rights change while it is closed.
 */
export const ONLY_ME: StarterAccess = {
  mayStart: () => true,
  waits: () => false,
  sameStarter: (a, b) => a === b,
  mayLeave: (starter) => starter === 'local'
}

/**
 * The one gate: whether whoever has another computer may open something here, by its name (`reachable.ts`). Everything
 * that opens passes it first, on both networks; what it opened is checked again while it lasts. Whose the computer is
 * gets looked up each time, so a change applies at once.
 */
export class PersonAccess {
  /** Whether `person` may read the thread. Nobody may until a profile's threads are here (`BridgeProfileService`). */
  sees: (person: Person, threadId: string) => boolean = () => false
  /** Ends what somebody has going here that a change leaves them no right to (`revokePerson.ts`), once a profile's work is here. */
  revokePerson: (change: AccessChange) => Promise<void> = async () => {}

  constructor(
    private readonly options: {
      people: Pick<SqlitePeople, 'personOf'> & Partial<Pick<SqlitePeople, 'cutShort'>>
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

  /** Whether work of `starter`, a bot's turn too, may begin here now. */
  mayStart(starter: Starter): boolean {
    if (starter === 'local' || starter === 'unknown') return true
    return this.personOf(starter).level === 'full' && !this.waits(starter)
  }

  /** Whether `starter`'s work waits until what the person before left going from the device has ended (`SqlitePeople.cutShort`). */
  waits(starter: Starter): boolean {
    return starter !== 'local' && starter !== 'unknown' && this.options.people.cutShort?.(starter) === true
  }

  /** Compares the people behind two starters, not their computers. `unknown` matches only `unknown`. */
  sameStarter(a: Starter, b: Starter): boolean {
    if (a === b) return true
    if (a === 'unknown' || b === 'unknown') return false
    return this.personIdOf(a) === this.personIdOf(b)
  }

  /** Whether work of `starter` may reach another computer: only this one's owner's own. */
  mayLeave(starter: Starter): boolean {
    return starter !== 'unknown' && this.personIdOf(starter) === ME
  }

  private personIdOf(starter: Exclude<Starter, 'unknown'>): string {
    return starter === 'local' ? ME : this.personOf(starter).id
  }

  /** The same question, of something already open, or asked by this computer itself: nothing is logged. */
  check(node: NodeId, name: string, network: AccessNetwork): Person {
    const person = this.personOf(node)
    const why = refusal(person, name, network, this.waits(node))
    if (why) throw new AccessRefused(why)
    return person
  }
}

function refusal(person: Person, name: string, network: AccessNetwork, waits: boolean): Why | undefined {
  if (!REACHABLE[network].has(name)) return REACHABLE[network === 'net' ? 'engine' : 'net'].has(name) ? 'not_offered' : 'unknown'
  if (HANDSHAKE.has(name)) return undefined
  if (person.level === 'off') return 'off'
  if (waits && !READS.has(name)) return 'read_only'
  if (OWNER_ONLY.has(name)) return person.id === ME ? undefined : 'owner_only'
  return person.level === 'full' || READS.has(name) ? undefined : 'read_only'
}
