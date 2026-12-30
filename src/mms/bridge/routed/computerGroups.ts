import { COMPUTER_GROUP_CHANGES, COMPUTER_GROUP_METHODS, COMPUTER_GROUP_VERSIONS, COMPUTER_RESPONDER_METHODS, COMPUTER_RESPONDER_VERSIONS, type ComputerGroupMethod, type ComputerResponderMethod } from '../../../shared/bridge/computerGroups'
import { routedNetMethod, type RoutedReply } from '../../../shared/bridge/routed'
import { NetError, type NodeCapability, type NodeId } from '../../../shared/net'
import type { AccessGate } from '../../access/AccessGate'
import type { RpcContext, RpcDispatcher, RpcMethod } from '../../net/contracts'
import type { SqliteDeviceAccess } from '../../net/store/deviceAccess'
import { DomainRpcError, type BridgeCaller } from '../../protocol/domainRegistry'
import { mmsJson } from '../remote/jsonOutput'

/** What this computer itself knows of the calling computer. Never anything the request says. */
export interface ComputerGroupEvidence {
  /** The proven computer ID, stable across pairings with it. */
  device: string
  /** This one pairing and account grant binding: pairing again or rebinding makes another. */
  pairing: string
  computer: string
}
export interface ComputerGroupPeer {
  caller: BridgeCaller
  agent: boolean
  /** Its name on this computer. */
  computerName: string
  /** Ends for good when the pairing, account grant or non-Off access ends. */
  lifetime: AbortSignal
  /** Read anew each time. Undefined once the computer may not ask any more. */
  evidence(): ComputerGroupEvidence | undefined
  /** True when the bot is private (`bots.private.set`), unreadable, or the caller binding ended. */
  isBotPrivate(botId: string): boolean
}
/** What `GroupService` has for it. Without it nothing is offered. */
export interface ComputerGroupService {
  computerAvailable(): Promise<boolean>
  computerRequest(method: string, raw: unknown, peer: ComputerGroupPeer): Promise<unknown>
}

/** Sets up Group bots that this computer runs. Without it nothing of that is offered. */
export interface ComputerResponderService {
  available(): boolean
  request(method: ComputerResponderMethod, raw: unknown, peer: ComputerGroupPeer): Promise<unknown>
}

type Codes = { code: string; message: string }
const UNAVAILABLE: Codes = { code: 'not_available', message: 'This request is unavailable.' }
/** What the asking computer is told of a refusal. Every other one says only that it is not available. */
const TOLD: Readonly<Record<string, string>> = {
  invalid_params: 'The request is not valid.',
  earlier_access: 'This request belongs to an earlier period of access.',
  id_conflict: 'Another request has this ID.',
  limit: 'Too many requests wait on this computer.',
  stale_revision: 'The Group changed. Choose again.',
  not_in_group: 'This computer is not in this Group yet.'
}
/** What it is told besides of a bot that was not made or changed. */
const TOLD_OF_BOT: Readonly<Record<string, string>> = {
  access_denied: 'You can’t have a bot in this channel.',
  not_found: 'This computer doesn’t run that bot.',
  name_unavailable: 'Choose another name.',
  unsupported: 'That model can’t answer in a Group now.',
  unprotected: 'That computer has no secure storage.',
  storage_unavailable: 'Secure storage on that computer can’t be used now.'
}
const UNCERTAIN: Codes = { code: 'outcome_uncertain', message: 'It may have happened. Try the same request again.' }
type Method = ComputerGroupMethod | ComputerResponderMethod
const SETS_UP: ReadonlySet<Method> = new Set(COMPUTER_RESPONDER_METHODS)
const isSetup = (method: Method): method is ComputerResponderMethod => SETS_UP.has(method)
/** It makes or changes a bot here. */
const setsBot = (method: Method) => isSetup(method) && COMPUTER_GROUP_CHANGES.has(method)
const same = (a: ComputerGroupEvidence, b: ComputerGroupEvidence | undefined) =>
  !!b && a.device === b.device && a.pairing === b.pairing && a.computer === b.computer

export interface ComputerGroupRoutesOptions {
  groups(): Partial<ComputerGroupService> | undefined
  responders?(): ComputerResponderService | undefined
  rpc: Pick<RpcDispatcher, 'register'>
  access: Pick<AccessGate, 'of' | 'held'>
  devices: Pick<SqliteDeviceAccess, 'has' | 'onChange'>
  /** The pairing `node`, if it is a verified same-account computer (not a phone, with account grant and hello proof). */
  computerPeer(node: NodeId): { device: string; pairing: string } | undefined
  /** Whether the bot is explicitly private (`BotPrivacyStore.private`). Never requires per-device sharing. */
  isBotPrivate(botId: string): boolean
  computer(): string | undefined
  name(node: NodeId): string
  /** Tells when a pairing, account state or account device list changed. */
  onPairings(listener: () => void): () => void
  track<T>(work: Promise<T>): Promise<T>
}

export class ComputerGroupRoutes {
  /** One lifetime for each computer's pairing, account grant and Full access period, shared by all calls in it. */
  private readonly lives = new Map<NodeId, { evidence: ComputerGroupEvidence; controller: AbortController }>()
  private readonly stops: (() => void)[]
  private closed = false

  constructor(private readonly options: ComputerGroupRoutesOptions) {
    this.stops = [options.devices.onChange(() => this.recheck()), options.onPairings(() => this.recheck())]
  }

  register(): void {
    for (const method of [...COMPUTER_GROUP_METHODS, ...COMPUTER_RESPONDER_METHODS]) this.options.rpc.register(this.methodFor(method))
  }

  /** What `net.info` offers this caller besides the ordinary rows: each set of methods at version 1, or not at all. */
  async versions(caller: RpcContext['caller']): Promise<Readonly<Record<string, number>>> {
    const before = this.evidence(caller)
    if (!before) return {}
    const offered = await this.offered()
    if (!same(before, this.evidence(caller))) return {}
    const setup = this.full(caller) && this.options.responders?.()?.available() === true
    return { ...(offered ? COMPUTER_GROUP_VERSIONS : {}), ...(setup ? COMPUTER_RESPONDER_VERSIONS : {}) }
  }

  /** Ends what every computer asked for here: the profile closes, or networking goes off. */
  close(): void {
    this.closed = true
    for (const stop of this.stops) stop()
    for (const { controller } of this.lives.values()) controller.abort()
    this.lives.clear()
  }

  private async offered(): Promise<boolean> {
    const groups = this.options.groups()
    if (typeof groups?.computerRequest !== 'function' || typeof groups.computerAvailable !== 'function') return false
    return (await groups.computerAvailable().catch(() => false)) === true
  }

  /** Only of a verified same-account computer whose bot access is not Off, asking for itself alone. */
  private evidence({ node, startedFrom }: RpcContext['caller']): ComputerGroupEvidence | undefined {
    if (this.closed || startedFrom?.length || this.options.access.held(node)) return undefined
    return this.binding(node)
  }

  private full({ node }: RpcContext['caller']): boolean {
    try {
      return this.options.access.of({ node }).level === 'full'
    } catch {
      return false
    }
  }

  private binding(node: NodeId): ComputerGroupEvidence | undefined {
    try {
      const peer = this.options.computerPeer(node)
      if (!peer) return undefined
      // Explicit Off is refused; no access row (never chosen) is allowed for a verified same-account computer.
      if (this.options.access.of({ node }).level === 'off' && this.options.devices.has(node)) return undefined
      const computer = this.options.computer()
      return computer && peer.device && peer.pairing ? { ...peer, computer } : undefined
    } catch {
      return undefined
    }
  }

  private recheck(): void {
    for (const [node, { evidence, controller }] of [...this.lives]) {
      // A pending unlink pauses use. Only a change to the underlying
      // pairing, account binding, or access dropping to Off revokes this binding.
      if (!this.closed && same(evidence, this.binding(node))) continue
      this.lives.delete(node)
      controller.abort()
    }
  }

  private lifetime(node: NodeId, evidence: ComputerGroupEvidence): AbortSignal {
    const now = this.lives.get(node)
    if (now && same(now.evidence, evidence)) return now.controller.signal
    now?.controller.abort()
    const controller = new AbortController()
    this.lives.set(node, { evidence, controller })
    return controller.signal
  }

  private methodFor(method: Method): RpcMethod {
    const adds = COMPUTER_GROUP_CHANGES.has(method)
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

  private async run(method: Method, params: unknown, context: RpcContext): Promise<RoutedReply> {
    const { caller } = context
    const { node, user } = caller
    // A bot set up here runs on this computer's models, so that also ends with Full.
    const evidence = () => (isSetup(method) && !this.full(caller) ? undefined : this.evidence(caller))
    const offered = async () => (isSetup(method) ? this.options.responders?.()?.available() === true : this.offered())
    const before = evidence()
    let begun = false
    try {
      if (!before || context.signal.aborted || !(await offered()) || !same(before, evidence())) throw refused(UNAVAILABLE)
      const lifetime = this.lifetime(node, before)
      begun = true
      const peer: ComputerGroupPeer = {
        // By itself: no other device, and no agent, had a part in this call (`evidence`).
        caller: { node, user, starter: node, fullControl: this.options.access.of({ node }).level === 'full' },
        agent: false,
        computerName: this.options.name(node),
        lifetime,
        // Of this pairing and account grant only. What was asked for in it is never carried over to another.
        evidence: () => {
          const now = lifetime.aborted ? undefined : evidence()
          return same(before, now) ? now : undefined
        },
        isBotPrivate: (botId) => {
          if (lifetime.aborted || !same(before, evidence())) return true
          try {
            return this.options.isBotPrivate(botId) !== false
          } catch {
            return true
          }
        }
      }
      const result = isSetup(method)
        ? await this.options.responders!()!.request(method, params, peer)
        : await this.options.groups()!.computerRequest!(method, params, peer)
      // An answer that comes after the access ended is not theirs any more.
      if (lifetime.aborted || !same(before, evidence())) throw refused(setsBot(method) ? UNCERTAIN : UNAVAILABLE)
      return { ok: true, result: mmsJson(result) }
    } catch (error) {
      const standing = same(before ?? NOBODY, evidence())
      const code = error instanceof DomainRpcError && standing ? error.code : ''
      if (setsBot(method) && begun && code !== 'not_available') {
        const told = Object.hasOwn(TOLD_OF_BOT, code) ? TOLD_OF_BOT[code]! : code !== 'earlier_access' && Object.hasOwn(TOLD, code) ? TOLD[code]! : undefined
        // It may be done all the same. Said as such, also when the access ended meanwhile: it tells nothing else.
        if (code !== 'not_in_group') return { ok: false, error: told ? { code, message: told } : UNCERTAIN }
      }
      const allowed = code !== 'earlier_access' || method === 'groups.computer.personal.add'
      const joining =
        code === 'not_in_group' &&
        error instanceof DomainRpcError &&
        (error.details as { joining?: unknown } | undefined)?.joining === true
      return {
        ok: false,
        error: allowed && Object.hasOwn(TOLD, code)
          ? {
              code,
              message: joining ? 'This computer is still joining this Group.' : TOLD[code]!,
              ...(code === 'not_in_group' ? { details: { joining } } : {})
            }
          : UNAVAILABLE
      }
    }
  }
}
const NOBODY: ComputerGroupEvidence = { device: '', pairing: '', computer: '' }
const refused = ({ code, message }: Codes) => new DomainRpcError(code, message)
