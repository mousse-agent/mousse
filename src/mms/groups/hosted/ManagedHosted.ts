import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import type { CreationResult, GroupCreateRequest } from '../../../shared/groups'
import type { GroupService, ManagedOp, PassNeeded } from '../GroupService'
import { MANAGED_OPS } from '../GroupService'
import { groupProfileHasIssuers } from '../pipe'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from './cbor'
import { SpacesTransportError, type SpacesReply, type SpacesTransport } from './HostedGroups'

/** Helper features both needed before hosted Groups go through the chat Group client (issue #3287 D3). */
export const MANAGED_FEATURES = ['plus-spaces-resolve', 'plus-spaces-issuers'] as const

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
  state: 'reserving' | 'created' | 'failed'
  errorCode?: string
  groupId?: string
  channelId?: string
}
type Journal = { v: 1; creations: Record<string, Creation> }

const HEX = /^[0-9a-f]+$/u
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
    /** The profile home, to read whether its chat profile pins Plus's issuer keys. */
    private readonly home?: string
  ) {
    child.setPassBroker((events) => this.supplyAll(events))
  }

  /** On only when the helper can resolve passes and serve issuer keys, and the child has the managed operations. */
  async on(): Promise<boolean> {
    const features = this.transport.features?.() ?? []
    if (!MANAGED_FEATURES.every((feature) => features.includes(feature))) return false
    if (!(await this.transport.available().catch(() => false))) return false
    const capabilities = await this.child.listed()
    if (!MANAGED_OPS.every((op) => capabilities.includes(op))) return false
    // The client lists the managed operations even without issuer pins, then refuses them: stay on HTTPS until
    // it has pins, before any opId is claimed here.
    return this.issuersReady()
  }

  /** Whether the client can check Plus's passes: its profile pins issuer keys. */
  private issuersReady(): boolean {
    return !!this.home && groupProfileHasIssuers(this.home)
  }

  owns(opId: string): boolean {
    return !!this.load().creations[opId]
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
    const { spaceId, devicePublicKey, opId } = this.deviceFor(event)
    let purpose = event.purpose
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
    await this.call('groups.pass.supply', {
      spaceId,
      purpose,
      origin: pass.origin,
      serverKey: pass.serverKey,
      pass: pass.pass,
      expires: pass.expires,
      ...(purpose === 'initialize' ? { creationOpId: opId } : {})
    })
  }

  /** `POST /v1/spaces/resolve` through the helper. Binds the pass to this Space, purpose and device. */
  private async resolve(
    spaceId: string,
    devicePublicKey: string,
    purpose: 'open' | 'initialize',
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
          creation = { ...creation, spaceId: found.spaceId }
          active = found.active
          this.save(opId, creation)
        } else if (found.result.state !== 'retry') return found.result
      }
      if (!creation.spaceId) {
        creation = { ...creation, reserveSent: true }
        this.save(opId, creation)
        const reserved = await this.reserve(opId, creation.devicePublicKey!)
        if ('result' in reserved) return reserved.result
        creation = { ...creation, spaceId: reserved.spaceId }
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
    }
    // 3. The pass, supplied here in the same flow, then the same create again. The child answers `reserving`
    //    until it has the pass; one more round covers a pass it refused.
    for (let round = 0; round < 2; round++) {
      await this.supply({ purpose: active ? 'open' : 'initialize', creationOpId: opId, spaceId: creation.spaceId })
      const second = await this.call('groups.create', input)
      const done = this.childCreated(opId, creation, second)
      if (done) return done
      if (second.state !== 'reserving') break
    }
    return { state: 'pending' }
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
