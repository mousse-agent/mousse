import { PHONE_GROUP_METHODS, PHONE_GROUP_VERSIONS, type PhoneGroupMethod } from '../../../shared/bridge/phoneGroups'
import { routedNetMethod, type RoutedReply } from '../../../shared/bridge/routed'
import { NetError, type NodeCapability, type NodeId } from '../../../shared/net'
import type { AccessGate } from '../../access/AccessGate'
import type { RpcContext, RpcDispatcher, RpcMethod } from '../../net/contracts'
import type { SqliteDeviceAccess } from '../../net/store/deviceAccess'
import { DomainRpcError, type BridgeCaller } from '../../protocol/domainRegistry'
import { mmsJson } from '../remote/jsonOutput'

/** What this computer itself knows of the phone that asks. Never anything the request says. */
export interface PhoneGroupEvidence {
  /** The phone, the same over every pairing with it. */
  device: string
  /** This one pairing: pairing again makes another. */
  pairing: string
  /** This uninterrupted time with Full access: taken away and given back is another. */
  period: string
  computer: string
}
export interface PhoneGroupPeer {
  caller: BridgeCaller
  agent: boolean
  /** Its name on this computer. */
  phone: string
  /** Ends for good with this pairing or this time of Full access. It outlives the call: what was asked for waits in a window. */
  lifetime: AbortSignal
  /** Read anew each time. Undefined once the phone may not ask any more. */
  evidence(): PhoneGroupEvidence | undefined
}
/** What `GroupService` has for it. Without it nothing is offered. */
export interface PhoneGroupService {
  phoneAvailable(): Promise<boolean>
  phoneRequest(method: string, raw: unknown, peer: PhoneGroupPeer): Promise<unknown>
}

type Codes = { code: string; message: string }
const UNAVAILABLE: Codes = { code: 'not_available', message: 'This request is unavailable.' }
/** What the phone is told of a refusal. Every other one says only that it is not available. */
const TOLD: Readonly<Record<string, string>> = {
  invalid_params: 'The request is not valid.',
  not_in_group: 'This computer is not in this Group.',
  earlier_access: 'This request belongs to an earlier period of access.',
  id_conflict: 'Another request has this ID.',
  limit: 'Too many requests wait on this computer.',
  stale_revision: 'The Group changed. Choose again.'
}
const same = (a: PhoneGroupEvidence, b: PhoneGroupEvidence | undefined) =>
  !!b && a.device === b.device && a.pairing === b.pairing && a.period === b.period && a.computer === b.computer

export interface PhoneGroupRoutesOptions {
  groups(): Partial<PhoneGroupService> | undefined
  rpc: Pick<RpcDispatcher, 'register'>
  access: Pick<AccessGate, 'of' | 'held'>
  devices: Pick<SqliteDeviceAccess, 'fullAccessPeriod' | 'onChange'>
  /** The pairing `node`, if it is one of this computer's and a phone; it reads the stored pairings, not what a call says. */
  phone(node: NodeId): { device: string; pairing: string } | undefined
  computer(): string | undefined
  name(node: NodeId): string
  /** Tells when a pairing came or went. */
  onPairings(listener: () => void): () => void
  track<T>(work: Promise<T>): Promise<T>
}

export class PhoneGroupRoutes {
  /** One lifetime for each phone's pairing and time of Full access, shared by all that it asks in it. */
  private readonly lives = new Map<NodeId, { evidence: PhoneGroupEvidence; controller: AbortController }>()
  private readonly stops: (() => void)[]
  private closed = false

  constructor(private readonly options: PhoneGroupRoutesOptions) {
    this.stops = [options.devices.onChange(() => this.recheck()), options.onPairings(() => this.recheck())]
  }

  register(): void {
    for (const method of PHONE_GROUP_METHODS) this.options.rpc.register(this.methodFor(method))
  }

  /** What `net.info` offers this caller besides the ordinary rows: all three, or nothing. */
  async versions(caller: RpcContext['caller']): Promise<Readonly<Record<string, number>>> {
    const before = this.evidence(caller)
    if (!before || !(await this.offered())) return {}
    return same(before, this.evidence(caller)) ? PHONE_GROUP_VERSIONS : {}
  }

  /** Ends what every phone asked for here: the profile closes, or networking goes off. */
  close(): void {
    this.closed = true
    for (const stop of this.stops) stop()
    for (const { controller } of this.lives.values()) controller.abort()
    this.lives.clear()
  }

  private async offered(): Promise<boolean> {
    const groups = this.options.groups()
    if (typeof groups?.phoneRequest !== 'function' || typeof groups.phoneAvailable !== 'function') return false
    return (await groups.phoneAvailable().catch(() => false)) === true
  }

  /** Only of a phone that is paired with this computer itself, has Full here, and asks for itself alone. */
  private evidence({ node, startedFrom }: RpcContext['caller']): PhoneGroupEvidence | undefined {
    if (this.closed || startedFrom?.length || this.options.access.held(node)) return undefined
    return this.binding(node)
  }

  private binding(node: NodeId): PhoneGroupEvidence | undefined {
    try {
      const phone = this.options.phone(node)
      if (!phone || this.options.access.of({ node }).level !== 'full') return undefined
      const period = this.options.devices.fullAccessPeriod(node)
      const computer = this.options.computer()
      return period && computer && phone.device && phone.pairing ? { ...phone, period, computer } : undefined
    } catch {
      return undefined
    }
  }

  private recheck(): void {
    for (const [node, { evidence, controller }] of [...this.lives]) {
      // A pending unlink pauses use. Only a change to the underlying
      // pairing or Full access period permanently revokes this binding.
      if (!this.closed && same(evidence, this.binding(node))) continue
      this.lives.delete(node)
      controller.abort()
    }
  }

  private lifetime(node: NodeId, evidence: PhoneGroupEvidence): AbortSignal {
    const now = this.lives.get(node)
    if (now && same(now.evidence, evidence)) return now.controller.signal
    now?.controller.abort()
    const controller = new AbortController()
    this.lives.set(node, { evidence, controller })
    return controller.signal
  }

  private methodFor(method: PhoneGroupMethod): RpcMethod {
    const adds = method === 'groups.phone.personal.add'
    return {
      method: routedNetMethod(method),
      capability: (adds ? 'write' : 'read') as NodeCapability,
      requires: ['settings'],
      // A change that the general ledger keeps nothing of: its answer would be given again to whoever asks under the same
      // key, also after access was taken away. The Group's journal knows each request by its own ID.
      mutating: adds,
      ...(adds ? { sequenced: true } : {}),
      validate: (params) => {
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw new NetError('bad_request')
        return params
      },
      handle: (params, context) => this.options.track(this.run(method, params, context))
    }
  }

  private async run(method: PhoneGroupMethod, params: unknown, context: RpcContext): Promise<RoutedReply> {
    const { caller } = context
    const { node, user } = caller
    const before = this.evidence(caller)
    try {
      if (!before || context.signal.aborted || !(await this.offered()) || !same(before, this.evidence(caller))) throw refused(UNAVAILABLE)
      const lifetime = this.lifetime(node, before)
      const result = await this.options.groups()!.phoneRequest!(method, params, {
        // By itself: no other device, and no agent, had a part in this call (`evidence`).
        caller: { node, user, starter: node, fullControl: true },
        agent: false,
        phone: this.options.name(node),
        lifetime,
        // Of this pairing and time only. What was asked for in it is never carried over to another.
        evidence: () => {
          const now = lifetime.aborted ? undefined : this.evidence(caller)
          return same(before, now) ? now : undefined
        }
      })
      // An answer that comes after the access ended is not theirs any more.
      if (lifetime.aborted || !same(before, this.evidence(caller))) throw refused(UNAVAILABLE)
      return { ok: true, result: mmsJson(result) }
    } catch (error) {
      const code = error instanceof DomainRpcError && same(before ?? NOBODY, this.evidence(caller)) ? error.code : ''
      const allowed = code !== 'earlier_access' || method === 'groups.phone.personal.status'
      return { ok: false, error: allowed && Object.hasOwn(TOLD, code) ? { code, message: TOLD[code]! } : UNAVAILABLE }
    }
  }
}
const NOBODY: PhoneGroupEvidence = { device: '', pairing: '', period: '', computer: '' }
const refused = ({ code, message }: Codes) => new DomainRpcError(code, message)
