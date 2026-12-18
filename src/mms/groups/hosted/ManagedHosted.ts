import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import type { CreationResult, GroupCreateRequest } from '../../../shared/groups'
import type { GroupService, ManagedOp, PassNeeded } from '../GroupService'
import { MANAGED_OPS } from '../GroupService'
import { groupProfileHasIssuers, provisionHostedProfile } from '../pipe'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from './cbor'
import { SpacesTransportError, type HostedAvailability, type SpacesReply, type SpacesTransport } from './HostedGroups'

/** Helper features both needed before hosted Groups go through the chat Group client (issue #3287 D3). */
export const MANAGED_FEATURES = ['plus-spaces-resolve', 'plus-spaces-issuers'] as const

/** Plus's current pass issuer keys: `{1: generation, 2: [{1: keyId, 2: SEC1 key}], 3: expiresMs?}` (mousse-plus P6). */
export type PlusIssuers = { generation: number; issuers: string[]; expires?: number }

/** `plus.spaces` route `issuers` through the helper (mousse-net N3). Public keys only. */
const safeCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1
const onlyKeys = (value: CborMap, keys: number[]) => [...value.keys()].every((key) => keys.includes(key))

/** A 65-byte SEC1 uncompressed key that is a real P-256 point. */
function p256(key: Uint8Array): boolean {
  if (key.length !== 65 || key[0] !== 4) return false
  try {
    createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: Buffer.from(key.subarray(1, 33)).toString('base64url'),
        y: Buffer.from(key.subarray(33)).toString('base64url')
      },
      format: 'jwk'
    })
    return true
  } catch {
    return false
  }
}

/** `plus.spaces` route `issuers` through the helper (mousse-net N3). Public keys only, checked strictly. */
export async function readIssuers(transport: Pick<SpacesTransport, 'post'>): Promise<PlusIssuers> {
  const bad = () => new SpacesTransportError('unavailable')
  const reply = await transport.post('issuers', encodeCbor(new Map()))
  const body = map(reply)
  if (reply.status !== 200 || !body || !onlyKeys(body, [1, 2, 3])) throw bad()
  const generation = body.get(1)
  const list = body.get(2)
  const expires = body.get(3)
  if (!safeCount(generation) || !Array.isArray(list) || !list.length || list.length > 8) throw bad()
  if (expires !== undefined && !safeCount(expires)) throw bad()
  const issuers = list.map((entry) => {
    if (!(entry instanceof Map) || entry.size !== 2 || !onlyKeys(entry, [1, 2])) throw bad()
    const keyId = entry.get(1)
    const key = entry.get(2)
    if (!(keyId instanceof Uint8Array) || keyId.length !== 8 || !(key instanceof Uint8Array) || !p256(key)) throw bad()
    return Buffer.from(key).toString('hex')
  })
  if (new Set(issuers).size !== issuers.length) throw bad()
  return { generation, issuers, ...(expires !== undefined ? { expires } : {}) }
}

/** What the broker needs from the chat Group client. */
export type ManagedChild = Pick<GroupService, 'managed' | 'listed' | 'setPassBroker'>

/** One hosted creation. Only public values: the device key stays in the child. */
type Creation = {
  name: string
  displayName: string
  devicePublicKey?: string
  spaceId?: string
  /** A `reserve` may have reached Plus: ask `status` before any resend. */
  reserveSent?: boolean
  /** When this computer first knew the Space ID (Unix ms): Plus reserved it before then. */
  reservedAt?: number
  state: 'reserving' | 'created' | 'failed'
  errorCode?: string
  groupId?: string
  channelId?: string
}
/** `issuerGeneration`: the newest the child acknowledged. `reportedGeneration`: the newest Plus reported. */
type Journal = { v: 1; creations: Record<string, Creation>; issuerGeneration?: number; reportedGeneration?: number }

const HEX = /^[0-9a-f]+$/u
/**
 * When a Space still reserved can no longer become a Group. Plus refuses `initialize` after the provisioning deadline,
 * 15 minutes after the reservation (mousse-plus `space_jobs.deadline_ms`). But a host that initialized it before the
 * deadline is still promoted to active for up to an hour after it (migration 0039 `local_pending_activations`,
 * `activate_local_space` with `initialized_ms < deadline_ms`), even when the child lost its receipt. So 15 + 60
 * minutes, and two more for the clocks.
 */
const PROVISION_EXPIRED_MS = 77 * 60_000
/**
 * Plus stages a new Space on its host a moment after `reserve` and refuses `initialize` with `conflict` until then.
 * The waits before asking again, kept well inside the window's 10-second bound on the whole create.
 */
const STAGING_WAITS_MS = [1000, 2000, 2000]
const bytes = (hex: string) => Buffer.from(hex, 'hex')
const hex = (value: CborValue | undefined, length: number) =>
  value instanceof Uint8Array && value.length === length ? Buffer.from(value).toString('hex') : undefined
const map = (reply: SpacesReply): CborMap | undefined => {
  try {
    const value = decodeCbor(reply.body)
    return value instanceof Map ? value : undefined
  } catch {
    return undefined
  }
}

/** Plus's error body `{1: "not_found", 2: retryAfter?}` and nothing else. */
function notFound(answer: CborMap | undefined): boolean {
  if (!answer || answer.get(1) !== 'not_found') return false
  return [...answer.keys()].every((key) => key === 1 || (key === 2 && typeof answer.get(2) === 'number'))
}

/** Plus answers `wss://host[:port]`; the child takes the same node as `https://host[:port]`. */
export function childOrigin(origin: string): string | undefined {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return undefined
  }
  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    return undefined
  // The child trusts hosted nodes by name (WebPKI); it refuses an IP literal, so MMS does too.
  if (url.hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(url.hostname)) return undefined
  return `https://${url.host}`
}

/** A pass for the child: never logged, never returned to a window. */
type Pass = { origin: string; serverKey: string; pass: string; expires: number }

const PLUS_CREATE_CODES: Record<string, string> = {
  quota: 'limit',
  not_plus: 'not_plus',
  no_capacity: 'no_capacity',
  rate_limited: 'rate_limited',
  unauthorized: 'unauthorized',
  conflict: 'id_conflict'
}

/**
 * Hosted Groups through the chat Group client over WSS (issue #3287 D3, Rule 1). Plus only finds a Space's node and
 * signs a short-lived pass (`/v1/spaces/resolve`, through the helper); the child holds the device key, checks the
 * pass and talks to the node. This class answers the child's `pass.needed` events and runs a hosted create:
 * child `groups.create` → Plus `reserve` with the child's device key → `initialize` pass → child `groups.create`.
 * A lost reply is settled through `groups.create.status` and Plus `status`, never a blind resend (Rule 4).
 */
export class ManagedHosted {
  private journal?: Journal
  private readonly inflight = new Map<string, Promise<CreationResult>>()

  constructor(
    private readonly path: string,
    private readonly transport: SpacesTransport,
    private readonly child: ManagedChild,
    /** The profile home, for a hosted-only `groups/profile.json`. */
    private readonly home?: string,
    /** Plus's current issuer public keys (SEC1 hex), through the helper. */
    private readonly issuers?: () => Promise<PlusIssuers>,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))
  ) {
    child.setPassBroker((events) => this.supplyAll(events))
  }

  /** On only when the helper can resolve passes and serve issuer keys, and the child has the managed operations. */
  async on(): Promise<boolean> {
    return (await this.availability()) === 'ready'
  }

  /**
   * Whether a new hosted create can run now. `hosted_unsupported`: the helper or the client lacks the operations.
   * `hosted_not_ready`: the client has not acknowledged Plus's current issuer keys yet.
   */
  async availability(): Promise<HostedAvailability> {
    const features = this.transport.features?.() ?? []
    if (!MANAGED_FEATURES.every((feature) => features.includes(feature))) return 'hosted_unsupported'
    if (!(await this.transport.available().catch(() => false))) return 'hosted_unsupported'
    let current: PlusIssuers | undefined
    if (this.issuers) {
      try {
        current = await this.issuers()
        this.noteReported(current)
        // A profile with no chat profile yet gets a hosted-only one; an existing one is never changed.
        if (this.home) provisionHostedProfile(this.home, current.issuers)
      } catch {
        /* stays as it is until a later try */
      }
    }
    const capabilities = await this.child.listed()
    if (!MANAGED_OPS.every((op) => capabilities.includes(op))) return 'hosted_unsupported'
    if (current && capabilities.includes('groups.issuers.set')) await this.pushIssuers(current)
    // The client lists the managed operations even without issuer pins, then refuses them: say so before any opId
    // is claimed here.
    return this.issuersReady() ? 'ready' : 'hosted_not_ready'
  }

  /**
   * Whether the client can check Plus's passes: its profile pins issuer keys, or it acknowledged a generation from
   * `groups.issuers.set` (kept in its database across restarts). A failed fetch or push leaves it not ready.
   */
  private issuersReady(): boolean {
    const { issuerGeneration: acked, reportedGeneration: reported } = this.load()
    // Once Plus has reported a generation, only the child's acknowledgement of that one (or a newer one) counts:
    // during a rotation Plus may already sign with a key the child does not pin yet. Both are saved, so this holds
    // across a restart even when Plus cannot be reached.
    if (reported !== undefined) return acked !== undefined && acked >= reported
    return (!!this.home && groupProfileHasIssuers(this.home)) || acked !== undefined
  }

  /** Saves the newest issuer generation Plus has reported, before any push of it. */
  private noteReported(current: PlusIssuers) {
    const journal = this.load()
    if ((journal.reportedGeneration ?? 0) >= current.generation) return
    const next: Journal = { ...journal, reportedGeneration: current.generation }
    mkdirSync(dirname(this.path), { recursive: true })
    atomicWriteFileSync(this.path, JSON.stringify(next))
    this.journal = next
  }

  private timer?: NodeJS.Timeout
  private disposed = false
  /** The wait before the next try after a failed scheduled fetch: 30 s, doubling, at most 10 minutes. */
  private backoff = 0
  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /**
   * `groups.issuers.set` under Plus's generation, once per generation. `stale_generation` means the child already
   * has newer keys. Then a refresh is scheduled a minute before Plus's expiry.
   */
  private async pushIssuers(current: PlusIssuers): Promise<boolean> {
    let pushed = false
    if (current.generation > (this.load().issuerGeneration ?? 0)) {
      try {
        const ack = await this.call('groups.issuers.set', { issuers: current.issuers, generation: current.generation })
        // Only the exact acknowledgement of this generation records it.
        if (Object.keys(ack).length !== 1 || ack.generation !== current.generation) return this.retryLater()
        pushed = true
      } catch (error) {
        const code = (error as { code?: unknown })?.code
        if (code === 'id_conflict')
          console.warn(`hosted Groups: the chat Group client refused issuer keys for generation ${current.generation}`)
        if (code !== 'stale_generation') return this.retryLater()
      }
      const next: Journal = { ...this.load(), issuerGeneration: current.generation }
      mkdirSync(dirname(this.path), { recursive: true })
      atomicWriteFileSync(this.path, JSON.stringify(next))
      this.journal = next
    }
    this.schedule(current.expires)
    return pushed
  }

  private schedule(expires: number | undefined) {
    if (expires === undefined) return this.arm(undefined)
    this.backoff = 0
    this.arm(Math.max(expires - Date.now() - 60_000, 30_000))
  }

  private arm(wait: number | undefined) {
    clearTimeout(this.timer)
    this.timer = undefined
    if (wait === undefined || this.disposed || !this.issuers) return
    this.timer = setTimeout(() => void this.scheduledRefresh(), Math.min(wait, 2 ** 31 - 1))
    this.timer.unref?.()
  }

  private retryLater(): false {
    this.backoff = Math.min(this.backoff ? this.backoff * 2 : 30_000, 600_000)
    this.arm(this.backoff)
    return false
  }

  /** A failed fetch tries again with backoff; nothing re-arms after dispose, even when it ends mid-fetch. */
  private async scheduledRefresh() {
    this.timer = undefined
    let current: PlusIssuers
    try {
      current = await this.issuers!()
    } catch {
      if (this.disposed) return
      this.retryLater()
      return
    }
    if (this.disposed) return
    this.noteReported(current)
    await this.pushIssuers(current).catch(() => false)
  }

  owns(opId: string): boolean {
    return !!this.load().creations[opId]
  }

  /** Whether the chat Group client hosts this Group for a creation of this journal. Throws when it can't be read. */
  hostsGroup(groupId: string): boolean {
    return Object.values(this.load().creations).some((creation) => creation.groupId === groupId)
  }

  private load(): Journal {
    if (this.journal) return this.journal
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Journal
      if (parsed?.v === 1 && parsed.creations && typeof parsed.creations === 'object') return (this.journal = parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SpacesTransportError('storage_unavailable')
    }
    return (this.journal = { v: 1, creations: {} })
  }

  private save(opId: string, creation: Creation) {
    const journal = this.load()
    const next: Journal = { ...journal, creations: { ...journal.creations, [opId]: creation } }
    mkdirSync(dirname(this.path), { recursive: true })
    atomicWriteFileSync(this.path, JSON.stringify(next))
    this.journal = next
  }

  private call(op: ManagedOp, input: Record<string, unknown>) {
    return this.child.managed(op, input)
  }

  // ---- passes ----

  /** Answers each event in order. A failure leaves the child's request to fail with `pass_required`. */
  private async supplyAll(events: PassNeeded[]): Promise<void> {
    for (const event of events) await this.supply(event)
  }

  private deviceFor(event: PassNeeded): { spaceId: string; devicePublicKey: string; opId?: string } {
    const creations = Object.entries(this.load().creations)
    const found =
      event.creationOpId
        ? creations.find(([opId]) => opId === event.creationOpId)
        : creations.find(([, c]) => c.spaceId === event.spaceId)
    const [opId, creation] = found ?? []
    if (!creation?.spaceId || !creation.devicePublicKey) throw new SpacesTransportError('not_found')
    // An `open` event for a creation names the same Space the reservation returned.
    if (event.spaceId && event.spaceId !== creation.spaceId) throw new SpacesTransportError('not_found')
    return { spaceId: creation.spaceId, devicePublicKey: creation.devicePublicKey, opId }
  }

  private async supply(event: PassNeeded): Promise<void> {
    if (event.purpose === 'bot') {
      const { spaceId, botKeyHash, botPublicKey } = event
      if (!spaceId || !botKeyHash || !botPublicKey) throw new SpacesTransportError('invalid')
      const actualHash = createHash('sha256').update(bytes(botPublicKey)).digest('hex')
      if (actualHash !== botKeyHash) throw new SpacesTransportError('invalid')
      const pass = await this.resolve(spaceId, botPublicKey, 'bot')
      const supply = () =>
        this.call('groups.pass.supply', {
          spaceId,
          purpose: 'bot',
          botKeyHash,
          origin: pass.origin,
          serverKey: pass.serverKey,
          pass: pass.pass,
          expires: pass.expires
        })
      try {
        await supply()
      } catch (error) {
        if ((error as { code?: unknown })?.code !== 'pass_invalid' || !(await this.refreshIssuers())) throw error
        await supply()
      }
      return
    }
    const { spaceId, devicePublicKey, opId } = this.deviceFor(event)
    let purpose: 'open' | 'initialize' = event.purpose
    let pass: Pass
    try {
      pass = await this.resolve(spaceId, devicePublicKey, purpose, purpose === 'initialize' ? opId : undefined)
    } catch (error) {
      // An `open` for a creation whose initialize may not have committed: while the Space is still reserved Plus
      // refuses `open` (conflict), and the child takes an `initialize` pass instead (child README, hosted Groups).
      if (purpose !== 'open' || !event.creationOpId || !opId || (error as { code?: unknown })?.code !== 'conflict')
        throw error
      purpose = 'initialize'
      pass = await this.resolve(spaceId, devicePublicKey, purpose, opId)
    }
    const supply = () => this.call('groups.pass.supply', {
      spaceId,
      purpose,
      origin: pass.origin,
      serverKey: pass.serverKey,
      pass: pass.pass,
      expires: pass.expires,
      ...(purpose === 'initialize' ? { creationOpId: opId } : {})
    })
    try {
      await supply()
    } catch (error) {
      // The child may pin older issuer keys: refresh them once, then supply again.
      if ((error as { code?: unknown })?.code !== 'pass_invalid' || !(await this.refreshIssuers())) throw error
      await supply()
    }
  }

  /** Fetches Plus's keys and pushes them when their generation is new. True when the child got new keys. */
  private async refreshIssuers(): Promise<boolean> {
    if (!this.issuers) return false
    try {
      const current = await this.issuers()
      this.noteReported(current)
      return await this.pushIssuers(current)
    } catch {
      return false
    }
  }

  /** `POST /v1/spaces/resolve` through the helper. Binds the pass to this Space, purpose and device (or bot) key. */
  private async resolve(
    spaceId: string,
    devicePublicKey: string,
    purpose: 'open' | 'initialize' | 'bot',
    creationOpId?: string
  ): Promise<Pass> {
    const request = new Map<number, CborValue>([
      [1, randomBytes(16)],
      [2, bytes(spaceId)],
      [3, bytes(devicePublicKey)],
      [4, purpose]
    ])
    if (creationOpId) request.set(5, bytes(creationOpId))
    const reply = await this.transport.post('resolve', encodeCbor(request))
    const body = map(reply)
    if (reply.status !== 200 || !body) throw new SpacesTransportError(String(body?.get(1) ?? 'unavailable'))
    const origin = typeof body.get(1) === 'string' ? childOrigin(body.get(1) as string) : undefined
    const serverKey = hex(body.get(2), 65)
    const passBytes = body.get(4)
    const expires = body.get(5)
    if (
      !origin ||
      !serverKey ||
      !(passBytes instanceof Uint8Array) ||
      !passBytes.length ||
      passBytes.length > 8192 ||
      (typeof expires !== 'number' && typeof expires !== 'bigint')
    )
      throw new SpacesTransportError('unavailable')
    return { origin, serverKey, pass: Buffer.from(passBytes).toString('hex'), expires: Number(expires) }
  }

  // ---- creation ----

  create(request: GroupCreateRequest): Promise<CreationResult> {
    if (request.target !== 'hosted' || !/^[0-9a-f]{32}$/u.test(request.opId))
      return Promise.resolve({ state: 'failed', errorCode: 'unsupported' })
    const running = this.inflight.get(request.opId)
    if (running) return running
    const done = this.createOnce(request)
      .catch((error: unknown): CreationResult => this.failed(error))
      .finally(() => this.inflight.delete(request.opId))
    this.inflight.set(request.opId, done)
    return done
  }

  private failed(error: unknown): CreationResult {
    const code = (error as { code?: unknown })?.code
    if (code === 'id_conflict' || code === 'storage_unavailable' || code === 'unsupported')
      return { state: 'failed', errorCode: code }
    // Anything else may have reached Plus or the node: only status can tell.
    return { state: 'pending' }
  }

  private settled(creation: Creation): CreationResult | undefined {
    if (creation.state === 'created' && creation.groupId && creation.channelId)
      return { state: 'created', groupId: creation.groupId, channelId: creation.channelId }
    if (creation.state === 'failed') return { state: 'failed', errorCode: creation.errorCode ?? 'failed' }
    return undefined
  }

  private async createOnce(request: GroupCreateRequest): Promise<CreationResult> {
    if (!this.transport.linked()) return { state: 'failed', errorCode: 'unauthorized' }
    const { opId } = request
    let creation = this.load().creations[opId]
    if (creation) {
      if (creation.name !== request.name) return { state: 'failed', errorCode: 'id_conflict' }
      const settled = this.settled(creation)
      if (settled) return settled
    } else {
      // Rule 4: journaled before anything leaves this process.
      creation = { name: request.name, displayName: request.displayName, state: 'reserving' }
      this.save(opId, creation)
    }
    const input = { target: 'hosted', opId, name: creation.name, displayName: creation.displayName }
    // 1. The child journals a device key and returns its public half.
    if (!creation.devicePublicKey) {
      const first = await this.call('groups.create', input)
      const done = this.childCreated(opId, creation, first)
      if (done) return done
      const key = first.devicePublicKey
      if (first.state !== 'reserving' || typeof key !== 'string' || key.length !== 130 || !HEX.test(key))
        return { state: 'pending' }
      creation = { ...creation, devicePublicKey: key }
      this.save(opId, creation)
    }
    // 2. Plus reserves a Space for that key, under the opId as its request ID. A reserve that may have been sent
    //    before is looked up with `status` first and resent (the same bytes) only when Plus never saw it (Rule 4).
    // Plus's own view of the Space decides the pass: reserved → `initialize`, active → `open`.
    let active: boolean | undefined
    if (!creation.spaceId) {
      if (creation.reserveSent) {
        const found = await this.plusStatus(opId)
        if ('spaceId' in found) {
          creation = { ...creation, spaceId: found.spaceId, reservedAt: Date.now() }
          active = found.active
          this.save(opId, creation)
        } else if (found.result.state !== 'retry') return found.result
      }
      if (!creation.spaceId) {
        creation = { ...creation, reserveSent: true }
        this.save(opId, creation)
        const reserved = await this.reserve(opId, creation.devicePublicKey!)
        if ('result' in reserved) return reserved.result
        creation = { ...creation, spaceId: reserved.spaceId, reservedAt: Date.now() }
        active = false
        this.save(opId, creation)
      }
    }
    if (active === undefined) {
      // A Space from an earlier attempt: its initialize may have committed even when the child lost the receipt.
      const found = await this.plusStatus(opId)
      if (!('spaceId' in found)) return found.result.state === 'retry' ? { state: 'pending' } : found.result
      if (found.spaceId !== creation.spaceId) return { state: 'pending' }
      active = found.active
      // Still reserved after the last time Plus could initialize or promote it: this create ends.
      if (!active && Date.now() - this.reservedAt(opId, creation) > PROVISION_EXPIRED_MS) return this.expired(opId, creation)
    }
    // 3. The pass, supplied here in the same flow, then the same create again. The child answers `reserving`
    //    until it has the pass; one more round covers a pass it refused.
    for (let round = 0; round < 2; round++) {
      // Only the first round waits for staging, so the whole create stays inside the window's bound.
      const refused = await this.supplyCreation(opId, creation, active, round === 0)
      if (refused) return refused
      const second = await this.call('groups.create', input)
      const done = this.childCreated(opId, creation, second)
      if (done) return done
      if (second.state !== 'reserving') break
    }
    return { state: 'pending' }
  }

  /**
   * The creation's pass. Right after `reserve` Plus may not have staged the Space yet and refuses `initialize` with
   * `conflict`: asked again after a short wait, a few times. A plan without hosted Groups ends the create.
   */
  private async supplyCreation(
    opId: string,
    creation: Creation,
    active: boolean,
    waitForStaging: boolean
  ): Promise<CreationResult | undefined> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.supply({ purpose: active ? 'open' : 'initialize', creationOpId: opId, spaceId: creation.spaceId })
        return undefined
      } catch (error) {
        const code = (error as { code?: unknown })?.code
        if (code === 'not_plus') {
          this.save(opId, { ...creation, state: 'failed', errorCode: 'not_plus' })
          return { state: 'failed', errorCode: 'not_plus' }
        }
        if (active || !waitForStaging || code !== 'conflict' || attempt >= STAGING_WAITS_MS.length) throw error
        await this.wait(STAGING_WAITS_MS[attempt])
      }
    }
  }

  /**
   * When Plus reserved the Space at the latest. A creation journaled before `reservedAt` existed takes the journal's
   * last write, kept from then on so later writes (issuer keys) do not move it.
   */
  private reservedAt(opId: string, creation: Creation): number {
    if (creation.reservedAt !== undefined) return creation.reservedAt
    let written = Date.now()
    try {
      written = Math.min(written, statSync(this.path).mtimeMs)
    } catch {
      /* the time now: later than the reservation, so never an early ending */
    }
    this.save(opId, { ...creation, reservedAt: written })
    return written
  }

  /** Past the deadline: unless the child initialized it after all, the creation fails as `expired`. */
  private async expired(opId: string, creation: Creation): Promise<CreationResult> {
    const reply = await this.call('groups.create.status', { opId })
    const done = this.childCreated(opId, creation, reply)
    if (done) return done
    this.save(opId, { ...creation, state: 'failed', errorCode: 'expired' })
    return { state: 'failed', errorCode: 'expired' }
  }

  private childCreated(opId: string, creation: Creation, reply: Record<string, unknown>): CreationResult | undefined {
    const { state, groupId, channelId, spaceId } = reply
    if (state !== 'created' || typeof groupId !== 'string' || typeof channelId !== 'string') return undefined
    if (creation.spaceId && spaceId !== creation.spaceId) return { state: 'pending' }
    this.save(opId, { ...creation, state: 'created', groupId, channelId })
    return { state: 'created', groupId, channelId }
  }

  /** `reserve` with exactly the same canonical bytes on every retry; a lost reply goes through `status`. */
  private async reserve(opId: string, devicePublicKey: string): Promise<{ spaceId: string } | { result: CreationResult }> {
    const body = encodeCbor(
      new Map<number, CborValue>([
        [1, bytes(opId)],
        [2, bytes(devicePublicKey)]
      ])
    )
    let reply: SpacesReply
    try {
      reply = await this.transport.post('reserve', body)
    } catch {
      return this.plusStatus(opId)
    }
    const answer = map(reply)
    const spaceId = hex(answer?.get(1), 16)
    if (reply.status === 200 && spaceId) return { spaceId }
    if (reply.status === 200 || reply.status >= 500 && answer?.get(1) !== 'no_capacity') return this.plusStatus(opId)
    const code = PLUS_CREATE_CODES[String(answer?.get(1))] ?? 'failed'
    if (code === 'rate_limited') return { result: { state: 'retry' } }
    if (code === 'limit' || code === 'not_plus' || code === 'id_conflict')
      this.save(opId, { ...this.load().creations[opId], state: 'failed', errorCode: code })
    return { result: { state: 'failed', errorCode: code } }
  }

  private async plusStatus(opId: string): Promise<{ spaceId: string; active: boolean } | { result: CreationResult }> {
    try {
      const reply = await this.transport.post('status', encodeCbor(new Map([[1, bytes(opId)]])))
      const answer = map(reply)
      const spaceId = hex(answer?.get(1), 16)
      const state = answer?.get(2)
      if (reply.status === 200 && spaceId && (state === 'reserved' || state === 'active'))
        return { spaceId, active: state === 'active' }
      // Plus never saw it: the same reserve may go again. Only Plus's own canonical answer counts; any other 404
      // (a proxy, a gateway) leaves it uncertain.
      if (reply.status === 404 && notFound(answer)) return { result: { state: 'retry' } }
    } catch {
      /* still unknown */
    }
    return { result: { state: 'pending' } }
  }

  /** Reconciles a creation whose answer was lost: child status first, then Plus. Never creates anything. */
  async status(opId: string): Promise<CreationResult> {
    const creation = this.load().creations[opId]
    if (!creation) return { state: 'failed', errorCode: 'not_found' }
    const settled = this.settled(creation)
    if (settled) return settled
    if (!creation.devicePublicKey) {
      // The child may have journaled its key before the reply was lost.
      try {
        const reply = await this.call('groups.create.status', { opId })
        const done = this.childCreated(opId, creation, reply)
        if (done) return done
        if (reply.state === 'reserving' && typeof reply.devicePublicKey === 'string' && HEX.test(reply.devicePublicKey))
          this.save(opId, { ...creation, devicePublicKey: reply.devicePublicKey })
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'unknown_operation') return { state: 'retry' }
        return { state: 'pending' }
      }
      return { state: 'retry' }
    }
    try {
      const reply = await this.call('groups.create.status', { opId })
      const done = this.childCreated(opId, creation, reply)
      if (done) return done
    } catch {
      return { state: 'pending' }
    }
    if (!creation.spaceId) {
      const found = await this.plusStatus(opId)
      if ('result' in found) return found.result
      this.save(opId, { ...creation, spaceId: found.spaceId })
    }
    // Reserved but not initialized: the same create finishes it.
    return { state: 'retry' }
  }
}
