import { commonStarter, devicesOf, lowestAccess, NO_ACCESS, REFUSAL_WORDS, startersOf, type Access, type RefusalReason, type Starter } from '../../shared/access'
import { NetError, type NodeId } from '../../shared/net'
import type { SqliteBridgeAudit } from '../net/store/audit'
import type { AccessMoved, SqliteDeviceAccess } from '../net/store/deviceAccess'
import { COMPUTER_GROUP_UNSET_ALLOWED, HANDSHAKE, READS, REACHABLE, type AccessNetwork } from './reachable'

/** `not_offered`: only the other network carries it. */
type Why = RefusalReason | 'not_offered' | 'unknown'

/** The gate's no. `why` is its fixed word, the same on both networks. */
export class AccessRefused extends NetError {
  constructor(readonly why: Why) {
    super('forbidden', Object.hasOwn(REFUSAL_WORDS, why) ? REFUSAL_WORDS[why as RefusalReason] : undefined, { details: { reason: why } })
  }
}

/** Who asks for something here: the calling device, and the other devices the work behind the call came from. */
export interface AccessCaller {
  readonly node: NodeId
  /** `undefined` in it: one this computer doesn't know, which may do nothing. */
  readonly startedFrom?: readonly (NodeId | undefined)[]
}

/** The devices behind what `caller` asks for: the calling one first, then those it named. */
export const starterOfCall = ({ node, startedFrom = [] }: AccessCaller): Starter => commonStarter([node, ...startedFrom.map((each) => each ?? 'unknown')])

/** What the engine and the orchestrator ask about the devices a piece of work came from. */
export type StarterAccess = Pick<AccessGate, 'mayStart' | 'sameStarter' | 'covers' | 'mayLeave' | 'namedFrom'>

type Parts = ReadonlyArray<'local' | NodeId>
const within = (parts: Parts, all: Parts): boolean => parts.every((part) => all.includes(part))

/**
 * While networking has never been on, or is closed: no other device can ask for anything here, and nothing can leave. What
 * was accepted before goes on, as no device's mode changes while it is closed.
 */
export const ONLY_HERE: StarterAccess = {
  mayStart: () => true,
  sameStarter: (a, b) => a === b,
  covers: (run, starter) => run === starter || (starter !== 'unknown' && within(startersOf(starter), startersOf(run))),
  mayLeave: (starter) => starter === 'local',
  namedFrom: devicesOf
}

/**
 * The one gate: whether another device may open something here, by its name (`reachable.ts`). Everything that opens passes
 * it first, on both networks; what it opened is checked again while it lasts. What the device may do is looked up each
 * time, so a change applies at once.
 */
export class AccessGate {
  /** Whether `access` lets the thread be read. Nothing does until a profile's threads are here (`BridgeProfileService`). */
  sees: (access: Access, threadId: string) => boolean = () => false
  /** Ends what a device has going here that a change leaves it no right to (`revokeDevice.ts`), once a profile's work is here. */
  revokeDevice: (moved: AccessMoved) => Promise<void> = async () => {}
  /** Whether `node` is a phone. */
  isPhone: (node: NodeId) => boolean = () => false
  /** Whether `node` is a verified same-account computer (`NetEngineService.accountComputerPairing`). */
  isAccountComputer: (node: NodeId) => boolean = () => false
  /**
   * Whether `node` is being removed here: it may open and read nothing meanwhile, and is told to ask again, since it may
   * stay. It keeps its mode, and what it started here goes on until the removal goes ahead.
   */
  held: (node: NodeId) => boolean = () => false

  constructor(
    private readonly options: {
      devices: Pick<SqliteDeviceAccess, 'of'> & Partial<Pick<SqliteDeviceAccess, 'has'>>
      audit: Pick<SqliteBridgeAudit, 'refused'>
    }
  ) {}

  /** What a call may do: what each device it came from may, at most. */
  of({ node, startedFrom }: AccessCaller): Access {
    const { devices } = this.options
    return startedFrom?.length ? lowestAccess([node, ...startedFrom].map((each) => (each ? devices.of(each) : NO_ACCESS))) : devices.of(node)
  }

  /** What the caller may do, if it may open `name` over `network` now; else it throws, and the refusal is logged. */
  gate(caller: AccessCaller, name: string, network: AccessNetwork): Access {
    try {
      return this.check(caller, name, network)
    } catch (error) {
      // The other computer chose a name that isn't one of ours: it is no log's to keep.
      const listed = REACHABLE.net.has(name) || REACHABLE.engine.has(name)
      this.options.audit.refused(caller.node, listed ? name.replace(/^routed\./, '') : 'unknown', error instanceof AccessRefused ? error.why : 'internal')
      throw error
    }
  }

  /** The same question, of something already open, or asked by this computer itself: nothing is logged. */
  check(caller: AccessCaller, name: string, network: AccessNetwork): Access {
    const own = refusal(this.of({ node: caller.node }), name, network)
    if (own && !(own === 'off' && this.allowsUnsetAccountComputer(caller, name, network))) throw new AccessRefused(own)
    const access = this.of(caller)
    if (caller.startedFrom?.length && refusal(access, name, network)) throw new AccessRefused('started_from')
    if (!HANDSHAKE.has(name) && [caller.node, ...(caller.startedFrom ?? [])].some((node) => node && this.held(node))) throw new NetError('rate_limited')
    return access
  }

  /**
   * For `groups.computer.personal.{list,add}` alone: a verified same-account computer with no access row chosen yet
   * may pass. An explicit `off` row (`devices.has(node) === true`) is still refused, and every other method is unchanged.
   */
  private allowsUnsetAccountComputer(caller: AccessCaller, name: string, network: AccessNetwork): boolean {
    try {
      return (
        network === 'engine' &&
        !caller.startedFrom?.length &&
        COMPUTER_GROUP_UNSET_ALLOWED.has(name) &&
        this.options.devices.has?.(caller.node) === false &&
        this.isAccountComputer(caller.node) === true
      )
    } catch {
      return false
    }
  }

  /** Whether work of `starter`, a bot's turn too, may begin here now. What this computer has a part in always may. */
  mayStart(starter: Starter): boolean {
    return startersOf(starter).includes('local') || this.namedFrom(starter).every((node) => this.isFull(node))
  }

  /** Whether two starters are the same devices. `unknown` matches only `unknown`. */
  sameStarter(a: Starter, b: Starter): boolean {
    return this.covers(a, b) && this.covers(b, a)
  }

  /** Whether every device in `starter` has a part in `run` already, so that a turn of `run` may take that work in as it is. */
  covers(run: Starter, starter: Starter): boolean {
    return run === starter || (starter !== 'unknown' && within(this.partsOf(starter), this.partsOf(run)))
  }

  /** Whether work of `starter` may reach another computer: only while each device it came from has Full here. */
  mayLeave(starter: Starter): boolean {
    return starter !== 'unknown' && devicesOf(starter).every((node) => this.isFull(node))
  }

  /** The devices another computer is to be told of. */
  namedFrom(starter: Starter): NodeId[] {
    return this.partsOf(starter).filter((part): part is NodeId => part !== 'local')
  }

  private isFull(node: NodeId): boolean {
    return this.options.devices.of(node).level === 'full'
  }

  /** The devices in `starter`: a phone with Full is a remote control of this computer, so it is this computer. */
  private partsOf(starter: Starter): Parts {
    return startersOf(starter).map((part) => (part !== 'local' && this.isPhone(part) && this.isFull(part) ? 'local' : part))
  }
}

function refusal({ level }: Access, name: string, network: AccessNetwork): Why | undefined {
  if (!REACHABLE[network].has(name)) return REACHABLE[network === 'net' ? 'engine' : 'net'].has(name) ? 'not_offered' : 'unknown'
  if (HANDSHAKE.has(name) || level === 'full') return undefined
  if (level === 'off') return 'off'
  return READS.has(name) ? undefined : 'read_only'
}
