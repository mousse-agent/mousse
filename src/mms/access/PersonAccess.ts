import { NetError, type NodeId } from '../../shared/net'
import { REACHABLE, type AccessNetwork } from '../../shared/net/accessClasses'
import { accessPresetOf } from '../../shared/net/accessPresets'
import type { SqliteBridgeAudit } from '../net/store/audit'
import type { SqliteNodePolicy } from '../net/store/nodePolicy'

/** The gate's no. `why` is its fixed word, the same on both networks. */
export class AccessRefused extends NetError {
  constructor(code: 'forbidden' | 'policy_denied', readonly why: string) {
    super(code, undefined, { details: { reason: why } })
  }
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
