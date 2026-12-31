import { createHash } from 'node:crypto'
import {
  NetError,
  isId,
  newId
} from '../../../shared/net'
import { busyError } from '../../../shared/net/busy'
import { logBusy } from '../../log/busy'
import type {
  NetErrorCode,
  NodeDelegation,
  NodeId,
  Roster,
  RpcId,
  Signed
} from '../../../shared/net'
import { ROUTED_METHODS } from '../../../shared/bridge/routed'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type {
  BridgeEntityRef,
  BridgeMethod,
  BridgeRemoteParams,
  BridgeHubCreateOptions,
  BridgeChatInput,
  BridgeHubRequestOptions,
  BridgeHubRequestStatus,
  BridgeDispatchInput
} from '../../../shared/bridge'
import type {
  Clock,
  IdentityService,
  KeyStore,
  SyncSession
} from '../../net/contracts'
import { NetDatabase, json } from '../../net/store/database'
import { canonicalJson, MAX_DISPLAY_JSON_NODES } from '../../net/sync/codec'
import { systemClock } from '../../net/clock'
import { HUB_METHODS, validateHubParams } from './validation'
import { verifyDispatchResult, verifyEngineDispatchResult } from '../dispatch/result'
import type { NetIdentityService } from '../../net/identity/NetIdentityService'
import { decodeBase64 } from '../../net/identity/crypto'
import { DispatchInputJournal } from './inputs'
import type { BridgeClient } from '../peers'
import { engineTwin, isWordedRefusal, phoneResult, routedResult } from './engine'

/** How long a usage history read on another computer may take: its first read of many logs runs for minutes. */
const USAGE_HISTORY_DEADLINE_MS = 10 * 60_000

interface Request extends BridgeHubRequestStatus {
  caller: NodeId
  user: string
  params: unknown
  hash: string
  idem: string | null
  deadlineMs: number
  wireResult?: unknown
}
export interface BridgeHubOptions {
  db: NetDatabase
  identity: IdentityService
  keys: KeyStore
  clock?: Clock
  session(target: NodeId): SyncSession
  /** The client of an engine pairing (`directory.client(node)`), for a Hub built without `engine.reach`. */
  client?(target: NodeId): BridgeClient
  /**
   * Engine pairings (Phase 1a). Requests to them go through `client` as the routed twins of the Hub's methods
   * (`./engine`), and never through `session`.
   */
  engine?: {
    isEngine(node: NodeId): boolean
    /**
     * The client a request to `node` goes through, given only when the computer's status lets a call through
     * (`RoutedClient.reach`): it waits while the connection is coming up and refuses an offline, outdated or refusing
     * computer with that kind (`computer_*`), so the Hub has no online check of its own. Without it the directory's
     * client is taken as it is (`client`).
     */
    reach?(node: NodeId, signal?: AbortSignal): Promise<BridgeClient>
    /**
     * What an error from a call to `node` means for the person (`RoutedClient.explain`): the same `computer_*` kind
     * a routed call gets. Without it the Net error is thrown as it is.
     */
    explain?(error: unknown, node: NodeId, method: string): unknown
    /**
     * The routed rows `node` serves, by version (`RoutedClient.versionsOrRefusal`): read before a call sends a key its
     * row gained after version 1.
     */
    versions?(node: NodeId): Promise<Record<string, number> | undefined>
    /**
     * Reads a result an engine pairing sent as an artifact (`artifacts.resolveRouted`); `method` is the name the
     * request was sent as. Without it such a result is refused.
     */
    resolveResult?(
      value: unknown,
      client: BridgeClient,
      target: NodeId,
      rpc: RpcId,
      method: string,
      signal?: AbortSignal
    ): Promise<unknown>
  }
  resolveResult?(
    value: unknown,
    session: SyncSession,
    rpc: RpcId,
    method: BridgeMethod,
    signal?: AbortSignal
  ): Promise<unknown>
  maxActiveRequests?: number
  maxJournalRecords?: number
  maxJournalBytes?: number
}
const fail = (code: NetErrorCode): never => {
  throw new NetError(code)
}
const same = (a: unknown, b: unknown): boolean => json(a) === json(b)
const hash = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex')
/** How long a finished or stale request stays in the journal; a request can wait at most a day. */
const JOURNAL_RETENTION_MS = 7 * 24 * 60 * 60_000
/** The age sweep scans the whole journal, so it runs at most this often. */
const JOURNAL_SWEEP_MS = 10 * 60_000
/** Journaled for the dispatch flow, which verifies a signed result later: never pruned here. */
const UNPRUNED_METHODS = ['bridge.dispatch', 'bridge.artifacts.open'] as const
/**
 * Methods whose retry needs no journal row. A read can simply be asked again. An image slice is
 * stored once per (upload, index) on the target and a repeat is accepted once, so a retried slice
 * is safe too, and staging one image would otherwise cost a row per slice.
 */
const UNJOURNALED_WRITES: ReadonlySet<string> = new Set(['attachments.stage'])
/**
 * An image slice is up to 48 KiB of base64, so a finished journaled `attachments.stage` keeps only
 * its hash (retries are matched on `hash`, not on params).
 */
function dropStagedData(request: { method: string; params: unknown }): void {
  if (request.method === 'attachments.stage' && request.params && typeof request.params === 'object')
    request.params = { ...(request.params as object), data: '' } as typeof request.params
}
/** One deadline and abort signal spanning `link()`, `rpc()`/`rpcResult()`, and `resolve()`. */
function createCallDeadline(
  clock: Pick<Clock, 'now'>,
  deadlineMs: number,
  parentSignal?: AbortSignal
) {
  const deadlineAt = clock.now() + deadlineMs
  const controller = new AbortController()
  let timedOut = false
  const onAbort = (): void => controller.abort(parentSignal?.reason)
  parentSignal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new NetError('deadline_exceeded'))
  }, deadlineMs)
  const remainingMs = (): number => Math.max(0, deadlineAt - clock.now())
  return {
    signal: controller.signal,
    remainingMs,
    remainingOrThrow(): number {
      const left = remainingMs()
      if (left <= 0 || timedOut) throw new NetError('deadline_exceeded')
      return left
    },
    mapError(error: unknown): unknown {
      return timedOut ? new NetError('deadline_exceeded') : error
    },
    dispose(): void {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onAbort)
    }
  }
}

/** Trusted local caller journal. A sent mutation is never resubmitted by recovery. */
export class BridgeHub {
  private readonly clock: Clock
  private readonly active = new Map<
    RpcId,
    {
      controller: AbortController
      promise: Promise<unknown>
    }
  >()
  private readonly inputs: DispatchInputJournal
  private readonly listeners = new Set<(status: BridgeHubRequestStatus) => void>()
  private stopped = false
  private lastSweepAt = Number.NEGATIVE_INFINITY
  constructor(readonly options: BridgeHubOptions) {
    this.clock = options.clock ?? systemClock
    for (const [key, maximum] of [
      ['maxActiveRequests', 32],
      ['maxJournalRecords', 16384],
      ['maxJournalBytes', 16 * 1024 * 1024]
    ] as const) {
      const value = options[key]
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > maximum))
        throw new NetError('bad_request')
    }
    options.db.transaction(() =>
      options.db.database.exec(
        `CREATE TABLE IF NOT EXISTS net_bridge_hub_requests(id TEXT PRIMARY KEY,target TEXT NOT NULL,method TEXT NOT NULL,idem TEXT,hash TEXT NOT NULL,record TEXT NOT NULL,UNIQUE(target,method,idem));CREATE TABLE IF NOT EXISTS net_bridge_hub_aliases(id TEXT PRIMARY KEY,original TEXT NOT NULL);`
      )
    )
    this.inputs = new DispatchInputJournal(this, (target) =>
      this.session(target, 'bridge.dispatch')
    )
  }
  onChanged(listener: (status: BridgeHubRequestStatus) => void): () => void {
    if (this.listeners.size >= 64) return fail('rate_limited')
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  /** The refusal of a request past `maxActiveRequests`, named and logged (`logBusy`). */
  private tooManyActive(): NetError {
    const value = this.options.maxActiveRequests ?? 32
    logBusy('hub:active', `refused a request to another computer: ${this.active.size} already running (hubActiveRequests ${value})`)
    return busyError({ limit: 'hubActiveRequests', value, side: 'this_computer' })
  }
  activeCount(): number {
    return this.active.size + this.inputs.activeCount()
  }
  private guard(): void {
    if (this.stopped) return fail('cancelled')
  }
  private self(capability?: string) {
    const self = this.options.identity.self()
    if (!self) return fail('not_enrolled')
    const delegation = this.current(self.node)
    if (
      !same(delegation.keys, this.options.keys.nodeKeys()) ||
      (capability && !delegation.caps.includes(capability as any))
    )
      return fail('forbidden')
    return { ...self, delegation }
  }
  private current(node: NodeId): NodeDelegation {
    const self = this.options.identity.self()
    if (!self) return fail('not_enrolled')
    const identity = this.options.identity,
      root = identity.pinnedRootKey(self.user),
      signed = identity.roster(self.user)
    if (!root || !signed || identity.rosterState(self.user) !== 'ok') return fail('roster_conflict')
    const roster = identity.verifySigned<Roster>(signed, root),
      latest = roster.nodes
        .map((s) => identity.verifySigned<NodeDelegation>(s, root))
        .filter((d) => d.subject === node)
        .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)[0]
    // The live roster drops revoked delegations but keeps their revocation evidence.
    if (!latest && roster.revoked.some((r) => r.subject === node)) return fail('revoked')
    // Another computer neither paired by the engine nor on the roster: an id this computer has never heard of (engine
    // pairing ids are each computer's own, so one copied from another computer's `bridge nodes` is unknown here). That
    // is not a delegation problem; this computer missing from its own roster still is.
    if (!latest) return fail(node === self.node ? 'bad_delegation' : 'unknown_computer')
    if (
      latest.owner !== self.user ||
      latest.issuedAt > this.clock.now() ||
      this.clock.now() >= latest.expiresAt
    )
      return fail('bad_delegation')
    if (roster.revoked.some((r) => r.subject === node && r.throughKeyEpoch >= latest.keyEpoch))
      return fail('revoked')
    return latest
  }
  private session(target: NodeId, method: BridgeMethod): SyncSession {
    this.guard()
    if (this.isEngine(target))
      throw new NetError('profile_unsupported', 'Not supported for this device.', {
        details: { reason: 'not_supported' }
      })
    const self = this.self(HUB_METHODS[method].capability),
      session = this.options.session(target)
    if (session.state() !== 'open') return fail('peer_offline')
    if (
      session.peer.node !== target ||
      session.peer.user !== self.user ||
      !same(this.current(target), session.peer.delegation)
    )
      return fail('bad_delegation')
    return session
  }
  private isEngine(node: NodeId): boolean {
    return this.options.engine?.isEngine(node) === true
  }
  /**
   * The client a request to an engine pairing is sent through, held to the same capability of this profile as a
   * v1 request; v1's session and delegation checks do not apply to an engine id.
   */
  private async engineClient(target: NodeId, method: BridgeMethod, signal?: AbortSignal): Promise<BridgeClient> {
    this.guard()
    this.self(HUB_METHODS[method].capability)
    const reach = this.options.engine?.reach
    if (reach) {
      const client = await reach(target, signal)
      this.guard()
      return client
    }
    const client = this.options.client?.(target)
    if (!client || client.state() !== 'open') return fail('peer_offline')
    return client
  }
  /**
   * Whether a reply that came back may still be taken: this profile still holds the method's capability and, for a
   * v1 device, its session and delegation still check out. An engine pairing's link is not asked again: the reply
   * came on it.
   */
  private held(target: NodeId, method: BridgeMethod): void {
    if (!this.isEngine(target)) {
      this.session(target, method)
      return
    }
    this.guard()
    this.self(HUB_METHODS[method].capability)
  }
  /**
   * An error a request to an engine pairing failed with on its way (its link lost, no answer in time, an outcome
   * nobody knows), as the person is told it (`engine.explain`). Any other, and this computer's own checks, as it is.
   */
  private explained(error: unknown, target: NodeId, method: BridgeMethod): unknown {
    const explain = this.options.engine?.explain
    return explain && this.isEngine(target) ? explain(error, target, method) : error
  }
  /** Where a request goes: an engine pairing's client and the routed twin, or the checked v1 session. */
  private async link(
    target: NodeId,
    method: BridgeMethod,
    signal?: AbortSignal
  ): Promise<{ client: BridgeClient; method: string; params(params: unknown): unknown }> {
    if (!this.isEngine(target))
      return { client: this.session(target, method), method, params: (params) => params }
    const twin = engineTwin(method)
    return { client: await this.engineClient(target, method, signal), ...twin }
  }
  /** The target of a new request: an engine pairing that answers `method`, or a v1 device of the roster. */
  private checkTarget(target: NodeId, method: BridgeMethod): void {
    if (this.isEngine(target)) engineTwin(method)
    else this.current(target)
  }
  private original(id: RpcId): RpcId {
    return (this.options.db.database
      .prepare('SELECT original FROM net_bridge_hub_aliases WHERE id=?')
      .get(id)?.original ??
      this.options.db.database
        .prepare('SELECT original FROM net_bridge_hub_input_aliases WHERE id=?')
        .get(id)?.original ??
      id) as RpcId
  }
  private load(id: RpcId): Request {
    if (!isId('rpc', id)) return fail('bad_request')
    const row = this.options.db.database
      .prepare('SELECT record FROM net_bridge_hub_requests WHERE id=?')
      .get(this.original(id))
    if (!row) return fail('bad_request')
    const request = JSON.parse(row.record as string) as Request,
      self = this.options.identity.self()
    if (!self || request.caller !== self.node || request.user !== self.user)
      return fail('forbidden')
    return request
  }
  private save(request: Request): void {
    const value = json(request)
    const usage = this.options.db.database
      .prepare(
        'SELECT coalesce(sum(length(record)),0) AS bytes FROM net_bridge_hub_requests WHERE id<>?'
      )
      .get(request.id)!
    if (
      Number(usage.bytes) + Buffer.byteLength(value) >
      (this.options.maxJournalBytes ?? 16 * 1024 * 1024)
    )
      return fail('too_large')
    this.options.db.charge(1, Buffer.byteLength(value))
    this.options.db.database
      .prepare(
        'INSERT INTO net_bridge_hub_requests VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record'
      )
      .run(request.id, request.target, request.method, request.idem, request.hash, value)
    this.options.db.afterCommit(() => {
      for (const listener of this.listeners) {
        try {
          listener(this.status(request.id))
        } catch {
          /* Independent trusted local subscribers. */
        }
      }
    })
  }
  private alias(id: RpcId, request: Request): void {
    if (id === request.id) return
    const prior = this.options.db.database
      .prepare('SELECT original FROM net_bridge_hub_aliases WHERE id=?')
      .get(id)
    if (
      (prior && prior.original !== request.id) ||
      this.options.db.database.prepare('SELECT 1 FROM net_bridge_hub_requests WHERE id=?').get(id)
    )
      return fail('conflict')
    if (
      !prior &&
      Number(
        this.options.db.database.prepare('SELECT count(*) AS n FROM net_bridge_hub_aliases').get()!
          .n
      ) >= (this.options.maxJournalRecords ?? 16384)
    )
      return fail('too_large')
    this.options.db.charge(1)
    this.options.db.database
      .prepare('INSERT OR IGNORE INTO net_bridge_hub_aliases VALUES(?,?)')
      .run(id, request.id)
  }
  /**
   * Keeps the journal far below its caps. Requests untouched for a week go (a request waits at most
   * a day, so such a row is finished or abandoned). Past three quarters of either cap, the oldest
   * finished requests go until the journal is back under half. A request that may still be running
   * is never dropped for space.
   */
  private prune(): void {
    const database = this.options.db.database,
      now = this.clock.now(),
      maxRows = this.options.maxJournalRecords ?? 16384,
      maxBytes = this.options.maxJournalBytes ?? 16 * 1024 * 1024,
      [keepA, keepB] = UNPRUNED_METHODS
    let removed = 0
    if (now - this.lastSweepAt >= JOURNAL_SWEEP_MS) {
      this.lastSweepAt = now
      removed += Number(
        database
          .prepare(
            `DELETE FROM net_bridge_hub_requests WHERE method NOT IN (?,?) AND json_extract(record,'$.updatedAt') < ?`
          )
          .run(keepA, keepB, now - JOURNAL_RETENTION_MS).changes
      )
    }
    const usage = database
      .prepare(
        'SELECT count(*) AS rows,coalesce(sum(length(record)),0) AS bytes FROM net_bridge_hub_requests'
      )
      .get()!
    let rows = Number(usage.rows),
      bytes = Number(usage.bytes)
    if (rows * 4 > maxRows * 3 || bytes * 4 > maxBytes * 3) {
      const finished = database
        .prepare(
          `SELECT id,length(record) AS size FROM net_bridge_hub_requests WHERE method NOT IN (?,?) AND json_extract(record,'$.state') IN ('completed','failed') ORDER BY json_extract(record,'$.updatedAt') ASC,rowid ASC`
        )
        .all(keepA, keepB)
      const drop = database.prepare('DELETE FROM net_bridge_hub_requests WHERE id=?')
      for (const row of finished) {
        if (rows * 2 <= maxRows && bytes * 2 <= maxBytes) break
        if (this.active.has(row.id as RpcId)) continue
        drop.run(row.id as string)
        rows -= 1
        bytes -= Number(row.size)
        removed += 1
      }
    }
    if (removed)
      database
        .prepare(
          'DELETE FROM net_bridge_hub_aliases WHERE original NOT IN (SELECT id FROM net_bridge_hub_requests)'
        )
        .run()
  }
  prepare<M extends BridgeMethod>(
    target: NodeId,
    method: M,
    params: BridgeRemoteParams[M],
    options: BridgeHubRequestOptions = {}
  ): RpcId {
    this.guard()
    if (!isId('node', target) || !Object.hasOwn(HUB_METHODS, method)) return fail('bad_request')
    const self = this.self(HUB_METHODS[method].capability)
    this.checkTarget(target, method)
    if (target === self.node) return fail('bad_request')
    const validated = validateHubParams(method, params)
    // What an engine pairing cannot take (a send naming v1's staged images) is refused before it is journaled.
    if (this.isEngine(target)) engineTwin(method).params(validated)
    const digest = hash({ method, params: validated }),
      id = options.id ?? newId('rpc'),
      idem = options.idem ?? (HUB_METHODS[method].mutating ? id : null),
      deadlineMs = options.deadlineMs ?? 10000
    if (
      !isId('rpc', id) ||
      (idem !== null && (typeof idem !== 'string' || !idem.length || idem.length > 256)) ||
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs < 1 ||
      deadlineMs > 86400000
    )
      return fail('bad_request')
    this.inputs.assertBoundRequest(id, target, method, validated, idem)
    return this.options.db.transaction(() => {
      const byId = this.options.db.database
          .prepare('SELECT record FROM net_bridge_hub_requests WHERE id=?')
          .get(this.original(id)),
        byKey =
          idem === null
            ? undefined
            : this.options.db.database
                .prepare(
                  'SELECT record FROM net_bridge_hub_requests WHERE target=? AND method=? AND idem=?'
                )
                .get(target, method, idem),
        found = byId ?? byKey
      if (found) {
        const request = JSON.parse(found.record as string) as Request
        if (
          request.target !== target ||
          request.method !== method ||
          request.hash !== digest ||
          request.idem !== idem ||
          request.caller !== self.node ||
          request.user !== self.user ||
          (byId && byKey && byId.record !== byKey.record)
        )
          return fail('conflict')
        this.alias(id, request)
        return id
      }
      this.prune()
      const usage = this.options.db.database
        .prepare(
          'SELECT count(*) AS rows,coalesce(sum(length(record)),0) AS bytes FROM net_bridge_hub_requests'
        )
        .get()!
      if (
        Number(usage.rows) >= (this.options.maxJournalRecords ?? 16384) ||
        Number(usage.bytes) + Buffer.byteLength(json(validated)) + 1024 >
          (this.options.maxJournalBytes ?? 16 * 1024 * 1024)
      )
        return fail('too_large')
      const now = this.clock.now(),
        request: Request = {
          id,
          original: id,
          target,
          method,
          params: validated,
          hash: digest,
          idem,
          deadlineMs,
          caller: self.node,
          user: self.user,
          state: 'prepared',
          createdAt: now,
          updatedAt: now
        }
      this.save(request)
      this.options.db.checkpoint('bridge.hub.prepare.beforeCommit')
      return id
    })
  }
  status(id: RpcId): BridgeHubRequestStatus {
    let request: Request
    try {
      request = this.load(id)
    } catch (error) {
      if (error instanceof NetError && error.code === 'bad_request') return this.inputs.status(id)
      throw error
    }
    const threadId = (request.params as { threadId?: unknown } | null)?.threadId
    return {
      id,
      original: request.id,
      target: request.target,
      method: request.method,
      state: request.state,
      ...(typeof threadId === 'string' ? { threadId } : {}),
      ...(this.active.has(request.id) ? { running: true } : {}),
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
      ...(request.error ? { error: request.error } : {})
    }
  }
  requests(target?: NodeId): BridgeHubRequestStatus[] {
    if (target !== undefined && !isId('node', target)) return fail('bad_request')
    const rows = this.options.db.database
      .prepare(
        `SELECT id, json_extract(record,'$.createdAt') AS created FROM net_bridge_hub_requests WHERE (? IS NULL OR target=?) UNION ALL SELECT id,json_extract(record,'$.createdAt') AS created FROM net_bridge_hub_inputs WHERE (? IS NULL OR target=?) AND NOT EXISTS(SELECT 1 FROM net_bridge_hub_requests r WHERE r.id=net_bridge_hub_inputs.id) ORDER BY created DESC LIMIT 256`
      )
      .all(target ?? null, target ?? null, target ?? null, target ?? null)
    return rows.map((row) => this.status(row.id as RpcId))
  }
  ownsRequest(id: RpcId, method: string, target: NodeId): boolean {
    try {
      const request = this.load(id)
      return request.method === method && request.target === target
    } catch {
      return this.inputs.ownsRequest(id, method, target)
    }
  }
  canonicalRequest(id: RpcId, method: string, target: NodeId): RpcId | undefined {
    try {
      const request = this.load(id)
      return request.method === method && request.target === target ? request.id : undefined
    } catch {
      return this.inputs.canonicalRequest(id, method, target)
    }
  }
  submit(id: RpcId, signal?: AbortSignal): Promise<unknown> {
    const request = this.load(id)
    return this.perform(request, signal, false)
  }
  query(id: RpcId, signal?: AbortSignal): Promise<unknown> {
    try {
      return this.perform(this.load(id), signal, true)
    } catch (error) {
      if (error instanceof NetError && error.code === 'bad_request') return this.inputs.query(id)
      throw error
    }
  }
  private perform(
    request: Request,
    signal: AbortSignal | undefined,
    queryOnly: boolean
  ): Promise<unknown> {
    this.guard()
    if (signal?.aborted) return Promise.reject(new NetError('cancelled'))
    const held = this.active.get(request.id)
    if (held) return held.promise
    if (this.active.size >= (this.options.maxActiveRequests ?? 32)) return Promise.reject(this.tooManyActive())
    const controller = new AbortController(),
      abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const promise = this.performNow(request, queryOnly, controller.signal).finally(() => {
      signal?.removeEventListener('abort', abort)
      this.active.delete(request.id)
    })
    this.active.set(request.id, { controller, promise })
    return promise
  }
  private async performNow(
    request: Request,
    queryOnly: boolean,
    signal: AbortSignal
  ): Promise<unknown> {
    // Nothing keeps a read's answer, or its refusal: asked for again, it is sent again.
    const read = !HUB_METHODS[request.method].mutating
    if (request.state === 'failed' && !read) return fail(request.error ?? 'internal')
    const deadline = createCallDeadline(this.clock, request.deadlineMs, signal)
    try {
      const link = await this.link(request.target, request.method, deadline.signal).catch(
        (error: unknown) => {
          throw this.explained(deadline.mapError(error), request.target, request.method)
        }
      )
      if (request.state === 'completed' && !read)
        return await this.resolve(
          request.wireResult,
          link.client,
          request,
          deadline.signal,
          deadline.remainingMs
        )
      const first = request.state === 'prepared' && !queryOnly
      // Under an id of its own: the first try may still be running there, and a session takes an id once at a time.
      const sent = read && !first ? { ...request, id: newId('rpc'), idem: null } : request
      if (first || read)
        this.options.db.transaction(() => {
          request.state = 'unknown'
          delete request.error
          request.updatedAt = this.clock.now()
          this.save(request)
          this.options.db.checkpoint('bridge.hub.attempt.beforeCommit')
        })
      let terminalCommitted = false,
        onLink = true
      try {
        const value = first || read
          ? await link.client.rpc(link.method, link.params(request.params), {
              id: sent.id,
              ...(sent.idem ? { idem: sent.idem } : {}),
              deadlineMs: deadline.remainingOrThrow(),
              signal: deadline.signal
            })
          : await link.client.rpcResult(request.id, {
              deadlineMs: Math.min(deadline.remainingOrThrow(), 30000),
              signal: deadline.signal
            })
        onLink = false
        if (canonicalJson(value).length > 64 * 1024) return fail('too_large')
        this.held(request.target, request.method)
        this.options.db.transaction(() => {
          request.state = 'completed'
          if (!read) request.wireResult = value
          dropStagedData(request)
          request.updatedAt = this.clock.now()
          this.save(request)
          this.options.db.checkpoint('bridge.hub.result.beforeCommit')
        })
        terminalCommitted = true
        return await this.resolve(
          value,
          link.client,
          sent,
          deadline.signal,
          deadline.remainingMs
        )
      } catch (error) {
        const mapped = deadline.mapError(error)
        if (
          mapped instanceof NetError &&
          mapped.code !== 'outcome_uncertain' &&
          !mapped.retryable &&
          !['cancelled', 'internal', 'storage_full', 'storage_corrupt'].includes(mapped.code) &&
          !terminalCommitted
        )
          this.options.db.transaction(() => {
            request.state = 'failed'
            request.error = mapped.code
            dropStagedData(request)
            request.updatedAt = this.clock.now()
            this.save(request)
          })
        throw onLink ? this.explained(mapped, request.target, request.method) : mapped
      }
    } catch (error) {
      throw deadline.mapError(error)
    } finally {
      deadline.dispose()
    }
  }
  private async resolve(
    value: unknown,
    client: BridgeClient,
    request: Request,
    signal?: AbortSignal,
    remainingMs?: () => number
  ): Promise<unknown> {
    if (signal?.aborted) return fail('cancelled')
    if (this.isEngine(request.target))
      return this.resolveEngine(value, client, request, signal, remainingMs)
    const session = client as SyncSession
    const kind =
      value && typeof value === 'object'
        ? (
            value as {
              kind?: unknown
            }
          ).kind
        : undefined
    if (kind === 'bridge.artifact.result.v1' && !this.options.resolveResult)
      return fail('forbidden')
    const answer = this.options.resolveResult
      ? await this.options.resolveResult(value, session, request.id, request.method, signal)
      : value
    const result = await phoneResult(answer, client, {
      ...(signal ? { signal } : {}),
      ...(remainingMs ? { remainingMs } : {})
    })
    this.session(request.target, request.method)
    if (signal?.aborted) return fail('cancelled')
    if (canonicalJson(result, MAX_DISPLAY_JSON_NODES).length > 25 * 1024 * 1024) return fail('too_large')
    if (request.method === 'bridge.dispatch') {
      const signed = result as Signed
      if (!signed || typeof signed.payload !== 'string') return fail('bad_request')
      const body = JSON.parse(Buffer.from(decodeBase64(signed.payload)).toString('utf8')) as {
        execution: string
      }
      const params = request.params as BridgeDispatchInput
      return verifyDispatchResult(this.options.identity as NetIdentityService, signed, {
        node: request.target,
        user: this.self().user,
        rpc: request.id,
        execution: body.execution,
        repoId: params.repoId,
        baseCommit: params.baseCommit,
        requestHash: hash(params)
      })
    }
    return result
  }
  /**
   * A result from an engine pairing. An artifact is read through the engine's resolver; a dispatch result is
   * checked against the request it answers, its proof being the pinned channel it came on
   * (`verifyEngineDispatchResult`); any other is a routed reply, followed through its pages, a refusal thrown.
   */
  private async resolveEngine(
    value: unknown,
    client: BridgeClient,
    request: Request,
    signal?: AbortSignal,
    remainingMs?: () => number
  ): Promise<unknown> {
    const link = { method: engineTwin(request.method).method }
    let result = value
    if ((value as { kind?: unknown } | null)?.kind === 'bridge.artifact.result.v1') {
      const resolve = this.options.engine?.resolveResult
      if (!resolve) return fail('forbidden')
      result = await resolve(value, client, request.target, request.id, link.method, signal)
    }
    if (request.method !== 'bridge.dispatch')
      result = await routedResult(result, client, {
        ...(signal ? { signal } : {}),
        ...(remainingMs ? { remainingMs } : {})
      })
    this.held(request.target, request.method)
    if (signal?.aborted) return fail('cancelled')
    if (canonicalJson(result, MAX_DISPLAY_JSON_NODES).length > 25 * 1024 * 1024) return fail('too_large')
    if (request.method !== 'bridge.dispatch') return result
    const signed = result as Signed
    if (!signed || typeof signed.payload !== 'string') return fail('bad_request')
    const body = JSON.parse(Buffer.from(decodeBase64(signed.payload)).toString('utf8')) as {
      execution: string
    }
    const params = request.params as BridgeDispatchInput
    return verifyEngineDispatchResult(signed, {
      rpc: request.id,
      execution: body.execution,
      repoId: params.repoId,
      baseCommit: params.baseCommit,
      requestHash: hash(params)
    })
  }
  async cancel(id: RpcId): Promise<void> {
    let request: Request
    try {
      request = this.load(id)
    } catch (error) {
      if (error instanceof NetError && error.code === 'bad_request') {
        this.inputs.cancel(id)
        return
      }
      throw error
    }
    this.guard()
    this.self(HUB_METHODS[request.method].capability)
    if (request.state === 'completed' || request.state === 'failed') return
    this.options.db.transaction(() => {
      request.state = 'cancelRequested'
      request.updatedAt = this.clock.now()
      this.save(request)
    })
    this.active.get(request.id)?.controller.abort()
    const link = await this.link(request.target, request.method)
    await link.client.rpcCancel(request.id).catch((error: unknown) => {
      throw this.explained(error, request.target, request.method)
    })
  }
  async call<M extends BridgeMethod>(
    target: NodeId,
    method: M,
    params: BridgeRemoteParams[M],
    options: BridgeHubRequestOptions = {},
    signal?: AbortSignal
  ): Promise<unknown> {
    // A caller that names an id or idempotency key wants to find the request again, so it is journaled.
    if (
      Object.hasOwn(HUB_METHODS, method) &&
      (!HUB_METHODS[method].mutating || UNJOURNALED_WRITES.has(method)) &&
      options.id === undefined &&
      options.idem === undefined
    )
      return this.callUnjournaled(target, method, params, options, signal)
    return this.submit(this.prepare(target, method, params, options), signal)
  }
  /**
   * Sends one request that nobody needs to recover: no journal row, so polling cannot fill the
   * journal. It has the same checks as a journaled call and fails if the outcome is unknown.
   */
  private callUnjournaled<M extends BridgeMethod>(
    target: NodeId,
    method: M,
    params: BridgeRemoteParams[M],
    options: BridgeHubRequestOptions,
    signal?: AbortSignal
  ): Promise<unknown> {
    this.guard()
    if (!isId('node', target)) return Promise.reject(new NetError('bad_request'))
    const self = this.self(HUB_METHODS[method].capability)
    this.checkTarget(target, method)
    if (target === self.node) return Promise.reject(new NetError('bad_request'))
    const validated = validateHubParams(method, params),
      deadlineMs = options.deadlineMs ?? 10000
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 86400000)
      return Promise.reject(new NetError('bad_request'))
    if (signal?.aborted) return Promise.reject(new NetError('cancelled'))
    if (this.active.size >= (this.options.maxActiveRequests ?? 32)) return Promise.reject(this.tooManyActive())
    const id = newId('rpc'),
      now = this.clock.now(),
      request: Request = {
        id,
        original: id,
        target,
        method,
        params: validated,
        hash: '',
        idem: HUB_METHODS[method].mutating ? id : null,
        deadlineMs,
        caller: self.node,
        user: self.user,
        state: 'unknown',
        createdAt: now,
        updatedAt: now
      }
    const controller = new AbortController(),
      abort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const deadline = createCallDeadline(this.clock, deadlineMs, controller.signal)
    const promise = (async () => {
      try {
        const link = await this.link(target, method, deadline.signal).catch((error: unknown) => {
          throw this.explained(deadline.mapError(error), target, method)
        })
        const value = await link.client
          .rpc(link.method, link.params(validated), {
            id,
            ...(request.idem ? { idem: request.idem } : {}),
            deadlineMs: deadline.remainingOrThrow(),
            signal: deadline.signal
          })
          .catch((error: unknown) => {
            throw this.explained(deadline.mapError(error), target, method)
          })
        if (canonicalJson(value).length > 64 * 1024) return fail('too_large')
        this.held(target, method)
        return await this.resolve(
          value,
          link.client,
          request,
          deadline.signal,
          deadline.remainingMs
        )
      } catch (error) {
        throw deadline.mapError(error)
      }
    })().finally(() => {
      deadline.dispose()
      signal?.removeEventListener('abort', abort)
      this.active.delete(id)
    })
    this.active.set(id, { controller, promise })
    return promise
  }
  projects(target: NodeId): Promise<unknown> {
    return this.call(target, 'projects.list', {})
  }
  threads(target: NodeId, projectId?: string): Promise<unknown> {
    return this.call(target, 'threads.list', projectId ? { projectId } : {})
  }
  /** The other computer's cached disk usage: totals by project, thread and kind. */
  storage(target: NodeId): Promise<unknown> {
    return this.call(target, 'storage.usage', {})
  }
  /** The other computer's usage history, read from its own agents' logs; a first read there can take minutes. */
  usageHistory(target: NodeId, request: BridgeRemoteParams['usage.history']): Promise<unknown> {
    return this.call(target, 'usage.history', request, { deadlineMs: USAGE_HISTORY_DEADLINE_MS })
  }
  /** The other computer's current provider limits, by account, from the readings it keeps for its own Usage page. */
  usageLimits(target: NodeId): Promise<unknown> {
    return this.call(target, 'usage.limits', {})
  }
  get(ref: BridgeEntityRef): Promise<unknown> {
    return this.call(ref.nodeId, 'threads.get', { threadId: ref.entityId })
  }
  search(target: NodeId, query: string, limit?: number): Promise<unknown> {
    return this.call(target, 'threads.search', { query, ...(limit ? { limit } : {}) })
  }
  create(
    target: NodeId,
    name: string,
    options: BridgeHubCreateOptions = {},
    projectId?: string
  ): Promise<unknown> {
    const { worktreeEnabled, startedFromProjectId, ...request } = options
    return this.call(
      target,
      'threads.create',
      {
        name,
        ...(projectId ? { projectId } : {}),
        ...(worktreeEnabled === undefined ? {} : { worktreeEnabled }),
        ...(startedFromProjectId ? { startedFromProjectId } : {})
      },
      request
    )
  }
  /**
   * Registers an existing directory on the target as a project; the target validates the path. The answer is
   * `{ ok: true, project }` or `{ ok: false, error }` from any target: a v1 computer answers that itself, while an
   * engine pairing answers the routed row's `{ project }` or refuses the folder (`project_refused`) in its own words.
   */
  async openProject(
    target: NodeId,
    path: string,
    options: BridgeHubRequestOptions = {}
  ): Promise<unknown> {
    let value: unknown
    try {
      value = await this.call(target, 'projects.open', { path }, options)
    } catch (error) {
      if (
        isWordedRefusal(error) &&
        (error.details as { reason?: unknown } | undefined)?.reason === 'project_refused'
      )
        return { ok: false, error: error.message }
      throw error
    }
    if (value && typeof value === 'object' && !Object.hasOwn(value, 'ok') && Object.hasOwn(value, 'project'))
      return { ok: true, project: (value as { project: unknown }).project }
    return value
  }
  /** Asks the target which of its projects is the same repository; read-only, and sends no path. */
  matchProject(
    target: NodeId,
    identity: BridgeRemoteParams['projects.match'],
    options: BridgeHubRequestOptions = {}
  ): Promise<unknown> {
    return this.call(target, 'projects.match', identity, options)
  }
  /** What the target’s composer offers for an existing thread or a draft in a project. */
  async composerOptions(
    target: NodeId,
    scope: { threadId?: string; projectId?: string } = {},
    options: BridgeHubRequestOptions = {}
  ): Promise<unknown> {
    const { threadId, projectId } = scope
    if (threadId) return this.call(target, 'composer.options', { threadId }, options)
    if (projectId && this.isEngine(target)) {
      const versions = await this.options.engine?.versions?.(target)
      if ((versions?.['composer.options'] ?? 0) < (ROUTED_METHODS['composer.options']?.since?.projectId ?? 1))
        throw new DomainRpcError('computer_outdated', 'Update Mousse on that computer to load project skills.', { node: target, method: 'composer.options', key: 'projectId' })
    }
    return this.call(target, 'composer.options', projectId ? { projectId } : {}, options)
  }

  setModel(
    ref: BridgeEntityRef,
    model: BridgeRemoteParams['threads.setModel']['model'],
    options: BridgeHubRequestOptions = {}
  ): Promise<unknown> {
    return this.call(ref.nodeId, 'threads.setModel', { threadId: ref.entityId, model }, options)
  }
  stageAttachment(
    target: NodeId,
    chunk: BridgeRemoteParams['attachments.stage'],
    options: BridgeHubRequestOptions = {}
  ): Promise<unknown> {
    return this.call(target, 'attachments.stage', chunk, options)
  }
  send(
    ref: BridgeEntityRef,
    content: string,
    options: BridgeHubRequestOptions = {},
    signal?: AbortSignal,
    extra: Pick<BridgeChatInput, 'mode' | 'attachments'> = {}
  ): Promise<unknown> {
    return this.call(
      ref.nodeId,
      'orchestrator.send',
      { threadId: ref.entityId, content, ...extra },
      options,
      signal
    )
  }
  steer(
    ref: BridgeEntityRef,
    run: RpcId,
    text: string,
    options: BridgeHubRequestOptions = {}
  ): Promise<unknown> {
    return this.call(
      ref.nodeId,
      'orchestrator.steer',
      { threadId: ref.entityId, run, text },
      options
    )
  }
  /** What the thread is waiting on someone to answer; a read, so it is not journaled. */
  questions(ref: BridgeEntityRef): Promise<unknown> {
    return this.call(ref.nodeId, 'orchestrator.pendingQuestions', { threadId: ref.entityId })
  }
  abort(ref: BridgeEntityRef, run: RpcId, options: BridgeHubRequestOptions = {}): Promise<unknown> {
    return this.call(ref.nodeId, 'orchestrator.abort', { threadId: ref.entityId, run }, options)
  }
  prepareDispatchWithBundle(
    target: NodeId,
    input: Omit<BridgeDispatchInput, 'inputBundle'>,
    bytes: Uint8Array,
    options: BridgeHubRequestOptions = {}
  ): RpcId {
    return this.inputs.prepare(target, input, bytes, options)
  }
  resumeDispatchWithBundle(id: RpcId, signal?: AbortSignal): Promise<unknown> {
    return this.inputs.resume(id, signal)
  }
  dispatch(
    target: NodeId,
    input: BridgeDispatchInput,
    options: BridgeHubRequestOptions = {},
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.call(target, 'bridge.dispatch', input, options, signal)
  }
  close(): void {
    if (this.stopped) return
    this.stopped = true
    this.inputs.close()
    for (const active of this.active.values()) active.controller.abort()
  }
  async drain(): Promise<void> {
    await this.inputs.drain()
    await Promise.allSettled([...this.active.values()].map((value) => value.promise))
  }
}
