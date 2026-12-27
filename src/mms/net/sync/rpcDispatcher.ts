import { createHash } from 'node:crypto'
import type { NodeCapability, NodeDelegation, NodeId, Roster, RpcId } from '../../../shared/net'
import { NetError, isNetErrorCode, type NetErrorCode } from '../../../shared/net/errors'
import {
  isEngineCaller,
  type Clock,
  type EngineCaller,
  type ExecutionLedger,
  type RpcCaller,
  type ExecutionRecord,
  type RpcContext,
  type RpcDispatcher,
  type RpcMethod,
  type SyncSession
} from '../contracts'
import type { AccessCaller } from '../../access/AccessGate'
import type { NetDatabase } from '../store/database'
import { canonicalJson, MAX_DISPLAY_JSON_NODES, withoutUndefined } from './codec'
import type { SessionRpcPort } from './session'

/** Settled request rows and their aliases are kept this long; no retry window comes close. */
export const LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** Pruning runs at start and then at most this often while requests arrive. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000
const PRUNE_BATCH = 100
/** One pass stops after this long, so a first backlog never blocks the daemon. */
const PRUNE_BUDGET_MS = 200
/** A pass that left a backlog runs again after this long. */
const PRUNE_RETRY_MS = 60 * 1000

interface OmittedResult {
  $ledger: 'omitted'
  sha256: string
  bytes: number
}
const isOmittedResult = (value: unknown): value is OmittedResult =>
  typeof value === 'object' &&
  value !== null &&
  (value as { $ledger?: unknown }).$ledger === 'omitted'

/** A handler's explicit refusal before any effects, with a fixed reason safe to keep for retries. */
export class RpcRefusal extends NetError {
  constructor(code: NetErrorCode, readonly reason: string) {
    super(code, undefined, { details: { reason } })
  }
}

/** Durable request aliases share the execution ledger's database/transaction manager. */
export class DurableRpcDispatcher implements RpcDispatcher, SessionRpcPort {
  private registry = new Map<string, RpcMethod>()
  private running = new Map<
    string,
    { controller: AbortController; caller: NodeId; done: Promise<void> }
  >()
  /** Every call being answered, reads too. */
  private readonly underWay = new Set<{ name: string; caller: RpcCaller; capability: NodeCapability; stop: AbortController }>()
  private lastPruneAt = Number.NEGATIVE_INFINITY
  private resultPublisher?: (
    result: unknown,
    context: RpcContext,
    method: RpcMethod
  ) => { result: unknown; commit(): void }
  constructor(
    private readonly options: {
      db: NetDatabase
      executions: ExecutionLedger
      identity: import('../contracts').IdentityService
      clock: Clock
      /** How long settled requests are kept (default 7 days). */
      ledgerRetentionMs?: number
      /**
       * The gate, by the method's name: asked first for every call, saved result and cancel, whatever becomes of it, and
       * it logs what it refuses. What `authorizeMethod` and `authorizeEngine` ask again while a call runs, they don't.
       */
      gate?(name: string, caller: RpcCaller): void
      /** Parameter-independent current policy, including retained aliases and artifact bindings. */
      authorizeMethod?(
        method: RpcMethod,
        peer: SyncSession['peer'],
        capability: NodeCapability
      ): void
      /**
       * The whole policy for an engine caller (a pairing over the engine session): its grant and the gate. Without it
       * engine callers are refused.
       */
      authorizeEngine?(name: string, caller: EngineCaller & RpcCaller): void
      /** The device another computer named by its network identity: `self`, or none this computer knows. */
      nodeNamed?(identity: string): NodeId | 'self' | undefined
    }
  ) {
    options.db.database.exec(
      'CREATE TABLE IF NOT EXISTS net_rpc_aliases(caller TEXT NOT NULL,id TEXT NOT NULL,method TEXT NOT NULL,payload_hash TEXT NOT NULL,execution TEXT NOT NULL,PRIMARY KEY(caller,id)) STRICT'
    )
    if (
      !options.db.database
        .prepare('PRAGMA table_info(net_rpc_aliases)')
        .all()
        .some((row) => row.name === 'capability')
    )
      options.db.database.exec('ALTER TABLE net_rpc_aliases ADD COLUMN capability TEXT')
    // Pruning deletes aliases by execution, and retries look them up by it; both need the index
    // before the first pass, or each deleted request scans the whole table.
    options.db.database.exec(
      'CREATE INDEX IF NOT EXISTS net_rpc_aliases_execution ON net_rpc_aliases(execution)'
    )
    this.pruneLedger()
  }
  /**
   * Drops settled requests and their aliases after the retention window. Best effort and bounded:
   * a failure or a long backlog is picked up by the next run.
   */
  pruneLedger(): number {
    const now = this.options.clock.now(),
      started = this.options.clock.monotonic()
    this.lastPruneAt = now
    let removed = 0
    try {
      for (;;) {
        const count = this.options.executions.prune(
          now - (this.options.ledgerRetentionMs ?? LEDGER_RETENTION_MS),
          PRUNE_BATCH,
          (ids) => {
            const drop = this.options.db.database.prepare(
              'DELETE FROM net_rpc_aliases WHERE execution=?'
            )
            for (const id of ids) drop.run(id)
          }
        )
        removed += count
        if (count < PRUNE_BATCH) break
        if (this.options.clock.monotonic() - started >= PRUNE_BUDGET_MS) {
          // More is waiting: come back soon instead of in an hour.
          this.lastPruneAt = now - PRUNE_INTERVAL_MS + PRUNE_RETRY_MS
          break
        }
      }
    } catch {
      // The ledger stays correct without pruning; try again at the next interval.
    }
    return removed
  }
  private pruneIfDue(): void {
    if (this.options.clock.now() - this.lastPruneAt >= PRUNE_INTERVAL_MS) this.pruneLedger()
  }
  register(method: RpcMethod): void {
    if (this.registry.has(method.method)) throw new NetError('conflict')
    if (method.uploadEnabled && !method.mutating)
      throw new NetError('bad_request', 'A read takes no uploads.')
    // A numbered change stays out of the ledger as a read does. It has to change something, and stay small.
    if (method.sequenced && (!method.mutating || method.uploadEnabled))
      throw new NetError('bad_request', 'Only a change without uploads can be sequenced instead of recorded in the ledger.')
    this.registry.set(method.method, method)
  }
  methods(): string[] {
    return [...this.registry.keys()].sort()
  }
  methodInfo(name: string): RpcMethod | undefined {
    return this.registry.get(name)
  }
  setResultPublisher(publish: NonNullable<DurableRpcDispatcher['resultPublisher']>): void {
    if (this.resultPublisher) throw new NetError('conflict')
    this.resultPublisher = publish
  }
  authorizedMethod(name: string, peer: RpcCaller): RpcMethod {
    return this.authorize(name, peer)
  }
  originalRequest(id: RpcId, peer: RpcCaller, method: string): RpcId | undefined {
    const alias = this.alias(id, peer)
    if (!alias) return undefined
    if (alias.method !== method) throw new NetError('conflict')
    this.authorize(method, peer)
    return this.options.db.database
      .prepare(
        'SELECT id FROM net_rpc_aliases WHERE caller=? AND execution=? ORDER BY rowid LIMIT 1'
      )
      .get(peer.node, alias.execution)?.id as RpcId | undefined
  }
  request(
    message: Parameters<SessionRpcPort['request']>[0],
    peer: SyncSession['peer'],
    signal: AbortSignal,
    progress: (data: unknown) => void | Promise<void>,
    session?: { carrier?: string; connection?: AbortSignal }
  ): Promise<unknown> {
    return this.dispatch(message.method, message.params, message.idem, {
      id: message.id,
      caller: peer,
      connection: session?.connection,
      ...(session?.carrier ? { carrier: session.carrier } : {}),
      signal,
      deadlineAt: this.options.clock.now() + message.deadlineMs,
      progress
    })
  }
  async dispatch(
    name: string,
    params: unknown,
    idem: string | undefined,
    context: RpcContext
  ): Promise<unknown> {
    ;({ params, context } = this.named(name, params, context))
    this.options.gate?.(name, context.caller)
    const method = this.registry.get(name)
    if (!method) throw new NetError('forbidden')
    params = method.validate ? method.validate(params) : params
    const capability = method.capabilityFor?.(params) ?? method.capability
    this.authorize(name, context.caller, capability)
    method.authorize?.(params, context)
    if (method.mutating && !method.sequenced && (idem === undefined ? !method.keyOptional : !idem || idem.length > 256))
      throw new NetError('bad_request', 'Mutations need durable idempotency.')
    // A sequenced call carries its own number: sending it with a key would suggest a ledger that is not there.
    if (method.sequenced && idem !== undefined)
      throw new NetError('bad_request', 'A sequenced call takes no idempotency key.')
    if (context.signal.aborted) throw new NetError('cancelled')
    const stop = new AbortController()
    const call = { name, caller: context.caller, capability, stop }
    this.underWay.add(call)
    try {
      return await this.answer(method, params, idem, capability, {
        ...context,
        signal: AbortSignal.any([context.signal, stop.signal]),
        // A handler that notices the stop late says nothing more until it does.
        progress: (data) => (stop.signal.aborted ? undefined : context.progress(data))
      })
    } finally {
      this.underWay.delete(call)
    }
  }
  /**
   * `startedFrom` in a call's parameters names the other devices its work came from, by what every computer knows each by
   * (its engine key, or its id on the older network). It is taken out here, before any method sees it, and goes with the
   * caller, so the gate and each later check count what all of them may do. Only the calls work makes take it: the others
   * would run as the caller's alone.
   */
  private named(method: string, params: unknown, context: RpcContext): { params: unknown; context: RpcContext } {
    if (!params || typeof params !== 'object' || !Object.hasOwn(params, 'startedFrom')) return { params, context }
    const { startedFrom, ...rest } = params as Record<string, unknown>
    if (!/^(routed\.|bots\.(botMessage|threadMessage)\.)/.test(method) || !Array.isArray(startedFrom) || startedFrom.length > 64 || !startedFrom.every((name) => typeof name === 'string' && name.length <= 256))
      throw new NetError('bad_request')
    return { params: rest, context: { ...context, caller: { ...context.caller, ...this.callerFrom(context.caller.node, startedFrom) } } }
  }
  /** Device `node` with the others its work came from, named as in `startedFrom`; this computer is left out. */
  callerFrom(node: NodeId, startedFrom: readonly string[]): Required<AccessCaller> {
    return { node, startedFrom: startedFrom.map((name) => this.options.nodeNamed?.(name)).filter((each) => each !== 'self') }
  }
  /** Runs one call that was let in, or answers it from what the ledger has of it. */
  private async answer(
    method: RpcMethod,
    params: unknown,
    idem: string | undefined,
    capability: NodeCapability,
    context: RpcContext
  ): Promise<unknown> {
    const name = method.method
    if (!method.mutating || method.sequenced) {
      const result = withoutUndefined(await method.handle(params, context))
      this.authorize(name, context.caller, capability)
      if (canonicalJson(result).byteLength > 63 * 1024) throw new NetError('too_large')
      return result
    }
    this.pruneIfDue()
    const payloadHash = createHash('sha256')
      .update(canonicalJson({ method: name, params: method.ledgerMatch ? method.ledgerMatch(params) : params }))
      .digest('hex')
    const outcome = this.options.db.transaction(() => {
      const prior = this.alias(context.id, context.caller)
      if (prior && (prior.method !== name || prior.payload_hash !== payloadHash))
        throw new NetError('conflict')
      const outcome = this.options.executions.admit(
        { scope: context.caller.node, target: name, trigger: idem ?? context.id },
        payloadHash,
        this.options.clock.now()
      )
      if (prior && prior.execution !== outcome.record.id) throw new NetError('conflict')
      this.options.db.database
        .prepare(
          'INSERT OR IGNORE INTO net_rpc_aliases(caller,id,method,payload_hash,execution,capability) VALUES(?,?,?,?,?,?)'
        )
        .run(context.caller.node, context.id, name, payloadHash, outcome.record.id, capability)
      this.options.db.charge(1)
      return outcome
    })
    const recovering = outcome.kind === 'duplicate' && outcome.record.state === 'uncertain' &&
      method.recover !== undefined && !this.running.has(outcome.record.id)
    if (outcome.kind === 'duplicate' && !recovering) {
      if (method.recover && outcome.record.state === 'completed')
        method.authorizeResult?.(outcome.record.id, context.caller, outcome.record.result)
      return this.terminal(outcome.record)
    }
    const id = outcome.record.id,
      controller = new AbortController()
    const terminalEffects: Array<() => void> = []
    const abort = (): void => controller.abort()
    context.signal.addEventListener('abort', abort, { once: true })
    let settle!: () => void
    const done = new Promise<void>((resolve) => (settle = resolve))
    this.running.set(id, { controller, caller: context.caller.node, done })
    try {
      this.authorize(name, context.caller, capability)
      method.authorize?.(params, context)
      let returned = recovering ? await method.recover!(params, { ...context, signal: controller.signal }) : undefined
      if (controller.signal.aborted || context.signal.aborted) throw new NetError('cancelled')
      if (returned === undefined) {
        await method.authorizeNew?.(params, context)
        if (controller.signal.aborted || context.signal.aborted) throw new NetError('cancelled')
        this.authorize(name, context.caller, capability)
        this.options.executions.transition(id, 'running', this.options.clock.now())
        returned = await method.handle(params, {
          ...context,
          execution: id,
          signal: controller.signal,
          onTerminalCommit: (work) => terminalEffects.push(work)
        })
      }
      // The change is made: a field left undefined must not turn its answer into a failure.
      let result = withoutUndefined(returned)
      // A result for the owner's own devices (a long thread, a big list) may have more nodes than a wire message
      // carries; it then goes out as an artifact, like one with too many bytes.
      const bytes = canonicalJson(result, MAX_DISPLAY_JSON_NODES)
      const finishesOnCancel = method.finishesOnCancel
      if (controller.signal.aborted && !(typeof finishesOnCancel === 'function' ? finishesOnCancel(result) : finishesOnCancel)) {
        this.options.executions.transition(id, 'uncertain', this.options.clock.now(), {
          error: { code: 'outcome_uncertain', message: 'Cancellation did not prove rollback.' }
        })
        throw new NetError('outcome_uncertain')
      }
      // A change that ended the caller's own access answers the call that made it (`answersOwnCut`).
      if (!method.answersOwnCut?.(result)) this.authorize(name, context.caller, capability)
      let publication: { result: unknown; commit(): void } | undefined
      if (bytes.byteLength > 63 * 1024 || !fitsWire(result)) {
        if (!this.resultPublisher)
          throw new NetError(
            'too_large',
            'Large RPC results require an authorized artifact publisher.'
          )
        publication = this.resultPublisher(result, context, method)
        result = publication.result
        if (canonicalJson(result).byteLength > 63 * 1024) throw new NetError('too_large')
      }
      const settled = canonicalJson(result)
      const commit = (): void => {
        for (const work of terminalEffects) {
          const returned: unknown = work()
          if (returned && typeof (returned as { then?: unknown }).then === 'function')
            throw new NetError('bad_request', 'Terminal effects must be synchronous.')
        }
        publication?.commit()
      }
      this.options.executions.transition(
        id,
        'completed',
        this.options.clock.now(),
        {
          result:
            method.ledgerResultMaxBytes !== undefined &&
            settled.byteLength > method.ledgerResultMaxBytes
              ? ({
                  $ledger: 'omitted',
                  sha256: createHash('sha256').update(settled).digest('hex'),
                  bytes: settled.byteLength
                } satisfies OmittedResult)
              : result
        },
        commit
      )
      return result
    } catch (error) {
      const record = this.options.executions.get(id)!
      if (record.state === 'accepted')
        this.options.executions.transition(id, 'failed', this.options.clock.now(), {
          error: {
            code: error instanceof NetError ? error.code : 'cancelled',
            message: 'Handler did not start.'
          }
        })
      else if ((record.state === 'running' || (recovering && record.state === 'uncertain')) && error instanceof RpcRefusal) {
        this.options.executions.transition(id, 'failed', this.options.clock.now(), {
          error: { code: error.code, message: error.message, reason: error.reason }
        })
        throw error
      } else if (record.state === 'running') {
        // A thrown handler can have made an external effect; never claim rollback.
        this.options.executions.transition(id, 'uncertain', this.options.clock.now(), {
          error: { code: 'outcome_uncertain', message: 'Handler outcome is not durably proven.' }
        })
      }
      throw record.state === 'accepted' || (recovering && record.state === 'uncertain' && error instanceof NetError)
        ? error
        : new NetError('outcome_uncertain', undefined, { cause: error })
    } finally {
      context.signal.removeEventListener('abort', abort)
      this.running.delete(id)
      settle()
    }
  }
  /**
   * The settled result of an earlier request. An engine caller that lost its connection asks again with
   * `wait`: a request still running in this process is waited on up to `wait.deadlineAt`, then the caller
   * is authorized again. A request with no live execution here (the daemon restarted) answers
   * `outcome_uncertain` at once. v1 callers never wait.
   */
  async result(
    id: RpcId,
    peer: RpcCaller,
    wait?: { deadlineAt: number; signal?: AbortSignal }
  ): Promise<unknown> {
    const alias = this.alias(id, peer)
    if (!alias) throw new NetError('outcome_uncertain')
    this.options.gate?.(alias.method, peer)
    // A read keeps no result; one of an older build stays where it is until it expires.
    if (!this.authorize(alias.method, peer, alias.capability).mutating) throw new NetError('outcome_uncertain')
    // The method's own test of who may still have the result: the parameters it checked at the call are not kept.
    const execution = alias.execution as ExecutionRecord['id']
    const method = this.registry.get(alias.method)
    let record = this.options.executions.get(execution)
    method?.authorizeResult?.(execution, peer, record?.result)
    const live = this.running.get(alias.execution)
    if (live && wait && isEngineCaller(peer)) {
      await waitFor(live.done, wait.deadlineAt - this.options.clock.now(), wait.signal)
      this.authorize(alias.method, peer, alias.capability)
      record = this.options.executions.get(execution)
      method?.authorizeResult?.(execution, peer, record?.result)
    }
    if (!record) throw new NetError('outcome_uncertain')
    return this.terminal(record)
  }
  /** The method an earlier request of `peer`'s named, by its id; undefined for one never admitted here. */
  methodOf(id: RpcId, peer: RpcCaller): string | undefined {
    return this.alias(id, peer)?.method
  }
  async cancel(id: RpcId, peer: RpcCaller): Promise<void> {
    const alias = this.alias(id, peer)
    // A cancelled unsent request may never have been admitted. Cancel is idempotent.
    if (!alias) return
    this.options.gate?.(alias.method, peer)
    this.authorize(alias.method, peer, alias.capability)
    this.running.get(alias.execution)?.controller.abort()
    // Missing live handler is not evidence that a persisted effect was rolled back.
  }
  /**
   * Asks every handler that is running for `node` to stop, as a block does. A handler that has
   * already made its effect still ends `outcome_uncertain`: stopping is a request, not a rollback.
   */
  abortCaller(node: NodeId): number {
    let aborted = 0
    for (const entry of this.running.values())
      if (entry.caller === node) {
        entry.controller.abort()
        aborted++
      }
    return aborted
  }
  /** Stops each call under way that `node` made, or that names it, and that may not be made any more. */
  abortRefused(node: NodeId): void {
    for (const { name, caller, capability, stop } of this.underWay) {
      if (caller.node !== node && !caller.startedFrom?.includes(node)) continue
      try {
        this.authorize(name, caller, capability)
      } catch {
        stop.abort()
      }
    }
  }
  private alias(
    id: RpcId,
    peer: RpcCaller
  ):
    | { method: string; payload_hash: string; execution: string; capability?: NodeCapability }
    | undefined {
    return this.options.db.database
      .prepare(
        'SELECT method,payload_hash,execution,capability FROM net_rpc_aliases WHERE caller=? AND id=?'
      )
      .get(peer.node, id) as
      | { method: string; payload_hash: string; execution: string; capability?: NodeCapability }
      | undefined
  }
  private authorize(name: string, peer: RpcCaller, capability?: NodeCapability): RpcMethod {
    if (isEngineCaller(peer)) {
      const method = this.registry.get(name)
      if (!method || !this.options.authorizeEngine) throw new NetError('forbidden')
      this.options.authorizeEngine(name, peer)
      return method
    }
    const method = this.registry.get(name),
      identity = this.options.identity,
      self = identity.self()
    if (!method || !self || peer.user !== self.user) throw new NetError('forbidden')
    const root = identity.pinnedRootKey(peer.user),
      signed = identity.roster(peer.user)
    if (!root || !signed || identity.rosterState(peer.user) !== 'ok')
      throw new NetError('roster_conflict')
    const roster = identity.verifySigned<Roster>(signed, root)
    const current = roster.nodes
      .map((row) => identity.verifySigned<NodeDelegation>(row, root))
      .filter((row) => row.subject === peer.node)
      .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)[0]
    // The live roster drops revoked delegations but keeps their revocation evidence.
    if (!current && roster.revoked.some((row) => row.subject === peer.node))
      throw new NetError('revoked')
    if (
      !current ||
      current.keyEpoch !== peer.delegation.keyEpoch ||
      current.expiresAt <= this.options.clock.now() ||
      current.issuedAt > this.options.clock.now()
    )
      throw new NetError('bad_delegation')
    if (
      roster.revoked.some(
        (row) => row.subject === peer.node && row.throughKeyEpoch >= current.keyEpoch
      )
    )
      throw new NetError('revoked')
    const required = capability ?? method.capability
    if (!current.caps.includes(required)) throw new NetError('forbidden')
    // The grant that marks a computer (a phone never holds it), also checked when a result is asked for later.
    if (method.requires?.some((extra) => !current.caps.includes(extra)))
      throw new NetError('forbidden', undefined, { details: { reason: 'capability' } })
    this.options.authorizeMethod?.(method, peer, required)
    return method
  }
  private terminal(record: ExecutionRecord): unknown {
    if (record.state === 'completed') {
      // A large result was not kept; the request did complete, but its answer cannot be replayed.
      if (isOmittedResult(record.result))
        throw new NetError(
          'outcome_uncertain',
          'The request completed; its large result was not kept.'
        )
      return record.result
    }
    if (record.state === 'failed' || record.state === 'cancelled' || record.state === 'expired')
      throw new NetError(
        isNetErrorCode(record.error?.code) ? record.error.code : 'outcome_uncertain',
        undefined,
        record.error?.reason ? { details: { reason: record.error.reason } } : undefined
      )
    throw new NetError('outcome_uncertain')
  }
}

/** Resolves when `done` settles, after `ms`, or when `signal` aborts, whichever comes first. */
function waitFor(done: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
    void done.then(finish)
  })
}

/** Whether a value fits one wire message's node bound (`MAX_JSON_NODES`), so it can be sent inline. */
function fitsWire(value: unknown): boolean {
  try {
    canonicalJson(value)
    return true
  } catch (error) {
    if (error instanceof NetError && error.code === 'too_large') return false
    throw error
  }
}
