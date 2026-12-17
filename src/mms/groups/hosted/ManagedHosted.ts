import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import type { GroupService, ManagedOp, PassNeeded } from '../GroupService'
import { MANAGED_OPS } from '../GroupService'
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
  return `https://${url.host}`
}

/** A pass for the child: never logged, never returned to a window. */
type Pass = { origin: string; serverKey: string; pass: string; expires: number }

/**
 * Hosted Groups through the chat Group client over WSS (issue #3287 D3, Rule 1). Plus only finds a Space's node and
 * signs a short-lived pass (`/v1/spaces/resolve`, through the helper); the child holds the device key, checks the
 * pass and talks to the node. This class answers the child's `pass.needed` events and runs a hosted create:
 * child `groups.create` → Plus `reserve` with the child's device key → `initialize` pass → child `groups.create`.
 * A lost reply is settled through `groups.create.status` and Plus `status`, never a blind resend (Rule 4).
 */
export class ManagedHosted {
  private journal?: Journal

  constructor(
    private readonly path: string,
    private readonly transport: SpacesTransport,
    private readonly child: ManagedChild
  ) {
    child.setPassBroker((events) => this.supplyAll(events))
  }

  /** On only when the helper can resolve passes and serve issuer keys, and the child has the managed operations. */
  async on(): Promise<boolean> {
    const features = this.transport.features?.() ?? []
    if (!MANAGED_FEATURES.every((feature) => features.includes(feature))) return false
    if (!(await this.transport.available().catch(() => false))) return false
    const capabilities = await this.child.listed()
    return MANAGED_OPS.every((op) => capabilities.includes(op))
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
}
