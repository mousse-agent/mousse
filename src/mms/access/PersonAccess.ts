import { ME, type Person, type Starter } from '../../shared/accessByPerson'
import { NetError, type NodeId } from '../../shared/net'
import { REACHABLE, type AccessNetwork } from '../../shared/net/accessClasses'
import { accessPresetOf } from '../../shared/net/accessPresets'
import type { SqliteBridgeAudit } from '../net/store/audit'
import type { NodePolicy, SqliteNodePolicy } from '../net/store/nodePolicy'

/** The gate's no. `why` is its fixed word, the same on both networks. */
export class AccessRefused extends NetError {
  constructor(code: 'forbidden' | 'policy_denied', readonly why: string) {
    super(code, undefined, { details: { reason: why } })
  }
}

/** A change of what somebody may do here. */
export interface AccessChange {
  before: Person
  /** null: the pairing is gone. */
  after: Person | null
  nodes: readonly NodeId[]
  /** The person at this computer chose to let their running turns finish (`Running`). */
  keepTurns?: true
}

/** What only the place that puts the bridge together knows: the devices of both networks, and what each has going here. */
export interface PersonParts {
  /** Whether it is a phone paired with this computer, which is its owner's. */
  phone(node: NodeId): boolean
  /** The device a pairing is with: the same for every pairing with it. */
  device(node: NodeId): string
  /** Surely paired no more; false while that can't be read. */
  gone(node: NodeId): boolean
  name(node: NodeId): string
  revoke(change: AccessChange): Promise<void>
}

/** What the engine and the orchestrator ask about the starters of work. */
export type StarterAccess = Pick<PersonAccess, 'mayStart' | 'sameStarter' | 'mayLeave'>

/**
 * While networking has never been on, or is closed: nobody else can ask for anything here, and nothing can leave. What
 * was accepted before goes on, as nobody's rights change while it is closed.
 */
export const ONLY_ME: StarterAccess = {
  mayStart: () => true,
  sameStarter: (a, b) => a === b,
  mayLeave: (starter) => starter === 'local'
}

/**
 * The one gate: whether another device may open something here, by its name (`shared/net/accessClasses.ts`). Everything
 * that opens passes it first, on both networks; what it opened is checked again while it lasts. Read from this
 * computer's settings each time, so a change applies at once.
 */
export class PersonAccess {
  constructor(
    private readonly options: {
      policy: Pick<SqliteNodePolicy, 'get'>
      audit: Pick<SqliteBridgeAudit, 'refused'>
      /** "Let my other devices work here". */
      workOnThreads(): boolean
    }
  ) {}

  /** Throws unless `node` may open `name` over `network` now. A refusal is logged. */
  gate(node: NodeId, name: string, network: AccessNetwork): void {
    try {
      this.check(node, name, network)
    } catch (error) {
      // The other computer chose a name that isn't one of ours: it is no log's to keep.
      const known = Object.hasOwn(REACHABLE.net, name) || Object.hasOwn(REACHABLE.engine, name)
      this.options.audit.refused(node, known ? name.replace(/^routed\./, '') : 'unknown', error instanceof AccessRefused ? error.why : 'internal')
      throw error
    }
  }

  private parts?: PersonParts

  /** The bridge's half, once it is put together. Without it no other device is this computer's owner. */
  compose(parts: PersonParts): void {
    this.parts = parts
  }

  /** Whose `node` is and what they may do here, as this computer's switches say (`policy`: as they were). A phone is its owner's own. */
  personOf(node: NodeId, policy: Pick<NodePolicy, 'blocked' | 'work'> = this.options.policy.get(node)): Person {
    const parts = this.parts
    const gone = policy.blocked || parts?.gone(node) === true
    return {
      id: !gone && parts?.phone(node) ? ME : (parts?.device(node) ?? node),
      name: parts?.name(node) ?? node,
      level: gone || !this.options.workOnThreads() ? 'off' : policy.work ? 'full' : 'read',
      projects: null
    }
  }

  /**
   * Whether work of `starter` may begin here now. A bot answers whoever reaches it, so its turn asks only that
   * (`by: 'bot'`).
   */
  mayStart(starter: Starter, by: 'thread' | 'bot' = 'thread'): boolean {
    if (starter === 'local' || starter === 'unknown') return true
    if (by === 'bot') return this.options.policy.get(starter).bots !== 'off' && !this.parts?.gone(starter)
    return this.personOf(starter).level === 'full'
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

  /** Ends what somebody has going here that `change` leaves them no right to (`access/revokePerson.ts`). */
  async revokePerson(change: AccessChange): Promise<void> {
    const keepTurns = change.keepTurns || (change.after?.level !== 'off' && change.nodes.some((node) => this.finishing.has(node)))
    await this.parts?.revoke(keepTurns ? { ...change, keepTurns } : change)
  }

  private readonly finishing = new Set<NodeId>()

  /** Saves a lower level for `nodes` whose running turns the person at this computer chose to let finish. */
  async lettingFinish<T>(nodes: readonly NodeId[], save: () => Promise<T>): Promise<T> {
    for (const node of nodes) this.finishing.add(node)
    try {
      return await save()
    } finally {
      for (const node of nodes) this.finishing.delete(node)
    }
  }

  /** The same question, of something already open, or asked by this computer itself: nothing is logged. */
  check(node: NodeId, name: string, network: AccessNetwork): void {
    const why = this.refusal(node, name, network)
    if (!why) return
    // The engine says `policy_denied`, but for a name nobody knows and for the bot level, which say `forbidden`.
    const denied = network === 'engine' && !why.startsWith('bots_') && why !== 'unknown'
    throw new AccessRefused(denied ? 'policy_denied' : 'forbidden', why)
  }

  private refusal(node: NodeId, name: string, network: AccessNetwork): string | undefined {
    if (!Object.hasOwn(REACHABLE[network], name))
      return Object.hasOwn(REACHABLE[network === 'net' ? 'engine' : 'net'], name) ? 'not_offered' : 'unknown'
    const access = REACHABLE[network][name]!
    if (access === 'handshake') return undefined
    const policy = this.options.policy.get(node)
    if (policy.blocked) return 'blocked'
    if (name.startsWith('routed.') && !this.options.workOnThreads()) return 'setting_off'
    switch (access) {
      case 'work':
        return policy.work ? undefined : 'work_off'
      case 'terminal':
        return policy.terminal ? undefined : 'terminal_off'
      case 'ports':
        return policy.work && policy.terminal ? undefined : 'terminal_off'
      case 'editor':
        return policy.editor ? undefined : 'editor_off'
      case 'bots_use':
        return policy.bots === 'off' ? 'bots_off' : undefined
      case 'bots_full':
        return policy.bots === 'off' ? 'bots_off' : policy.bots === 'full' ? undefined : 'bots_full_needed'
      case 'update':
      case 'devices_full':
        return accessPresetOf(policy) === 'full' ? undefined : 'full_control_needed'
      case 'view':
      case 'speech':
      case 'devices_view':
        return undefined
    }
  }
}
