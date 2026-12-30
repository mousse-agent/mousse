import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import type {
  CancelCreation,
  CreationResult,
  GroupCreateRequest,
  GroupSummary,
  HostedSyncResult
} from '../../../shared/groups'
import { groupRetry, type GroupRetry } from '../../../shared/groupRetry'
import type { DevicePassNeeded, GroupSendGuard, GroupService, ManagedOp, PassNeeded } from '../GroupService'
import { MANAGED_OPS } from '../GroupService'
import { groupProfileHasIssuers, groupProfileProvisioned, groupServerLocalOnly, provisionHostedProfile } from '../pipe'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from './cbor'
import {
  SpacesTransportError,
  type HostedAvailability,
  type SpacesReply,
  type SpacesTransport
} from './HostedGroups'

/** Plus's current pass issuer keys: `{1: generation, 2: [{1: keyId, 2: SEC1 key}], 3: expiresMs?}` (mousse-plus P6). */
export type PlusIssuers = { generation: number; issuers: string[]; expires?: number }

/** `plus.spaces` route `issuers` through the helper (mousse-net N3). Public keys only. */
const safeCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1
const onlyKeys = (value: CborMap, keys: number[]) =>
  [...value.keys()].every((key) => keys.includes(key))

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
    if (
      !(keyId instanceof Uint8Array) ||
      keyId.length !== 8 ||
      !(key instanceof Uint8Array) ||
      !p256(key)
    )
      throw bad()
    return Buffer.from(key).toString('hex')
  })
  if (new Set(issuers).size !== issuers.length) throw bad()
  return { generation, issuers, ...(expires !== undefined ? { expires } : {}) }
}

/** What the broker needs from the chat Group client. */
export type ManagedChild = Pick<GroupService, 'managed' | 'listed' | 'setPassBroker' | 'setListFilter' | 'setGate' | 'retire' | 'stale' | 'relist' | 'call'> &
  Partial<Pick<GroupService, 'setJoinedGroupLookup'>> &
  Partial<Pick<GroupService, 'mayWorkNow'>>

/** One hosted creation. Only public values: the device key stays in the child. */
type Reservation = { devicePublicKey: string; spaceId: string }
type Creation = { name: string; displayName: string } & (
  | { state: 'draft' }
  | { state: 'reserving' | 'cancelling'; devicePublicKey: string }
  | ({ state: 'reserved' } & Reservation)
  | ({ state: 'created'; groupId: string; channelId: string } & Reservation)
  | { state: 'failed'; errorCode: string }
)
/**
 * `issuerGeneration`: the newest the child acknowledged. `reportedGeneration`: the newest Plus reported.
 * `enrollment`: Plus has let new devices join this account's Groups, now or before. `joined`: Spaces the client listed
 * as this device's own. `applied`: Spaces this device asked to join by an invitation. `owner`: a hash of the account
 * they belong to. `clearing`: that account left, and the client still has to drop its Groups.
 */
type Journal = {
  v: 1
  creations: Record<string, Creation>
  issuerGeneration?: number
  reportedGeneration?: number
  enrollment?: boolean
  joined?: string[]
  applied?: string[]
  owner?: string
  clearing?: true
}

const HEX = /^[0-9a-f]+$/u
const bytes = (hex: string) => Buffer.from(hex, 'hex')
const hex = (value: CborValue | undefined, length: number) =>
  value instanceof Uint8Array && value.length === length
    ? Buffer.from(value).toString('hex')
    : undefined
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
  return [...answer.keys()].every(
    (key) => key === 1 || (key === 2 && typeof answer.get(2) === 'number')
  )
}

/** Plus answers `wss://host[:port]`; the child takes the same node as `https://host[:port]`. */
export function childOrigin(origin: string): string | undefined {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'wss:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    return undefined
  // The child trusts hosted nodes by name (WebPKI); it refuses an IP literal, so MMS does too.
  if (url.hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(url.hostname))
    return undefined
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
  unlinked: 'unauthorized',
  conflict: 'id_conflict'
}
/** What a Group is called while this device never read its name. The client makes one up from the Space's id. */
export const UNREAD_GROUP_NAME = 'Group from another device'
/** Without a word from Plus, a Group that could not be joined is tried again when a window asks, this long after. */
const JOIN_AGAIN_MS = 60_000
/** Groups asked for in one page of discovery. Pages go on until Plus gives no cursor, or one it gave before. */
const DISCOVERY_PAGE_LIMIT = 64
/**
 * The fixed answers to a list that the same request gets again, of Plus (docs/spaces-api.md in mousse-plus) and of the
 * helper (`plus.spaces`, which renews a refused sign-in once by itself). Only a word from Plus, a window or another
 * sign-in can change them. Everything else (busy, no answer, a page of something in front of Plus) is tried again.
 */
const LIST_REFUSED = new Set(['version', 'invalid', 'too_large', 'not_found', 'unauthorized', 'unlinked', 'not_plus', 'not_linked', 'unknown_op'])
/** How long one create waits for Plus to prepare the Group before it answers `pending`. */
const SETUP_WAIT_MS = 10_000
const FIXED_LOG_CODE = /^[a-z0-9_]{1,40}$/u
const logCode = (value: unknown) =>
  typeof value === 'string' && FIXED_LOG_CODE.test(value) ? value : 'unknown'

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
    /** This device made, joined, left or deleted a hosted Group. */
    private readonly moved?: () => void
  ) {
    child.setPassBroker((events) => this.supplyAll(events), () => {
      try {
        return this.load().issuerGeneration !== undefined && this.issuersReady()
      } catch {
        return false
      }
    }, () => this.currentGen())
    child.setListFilter((groups) => this.offered(groups))
    child.setJoinedGroupLookup?.((spaceId, discoveredIds) => this.joinedGroupFor(spaceId, discoveredIds))
    child.setGate(() => this.settle())
  }

  /** On only when the helper serves `plus.spaces`, and the child has the managed operations. */
  async on(): Promise<boolean> {
    return (await this.availability()) === 'ready'
  }

  /**
   * Whether a new hosted create can run now. `hosted_unsupported`: the helper or the client lacks the operations.
   * `hosted_not_ready`: the client has not acknowledged Plus's current issuer keys yet.
   */
  async availability(): Promise<HostedAvailability> {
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

  /** The Space of each Group the client asked an open pass for, by the Group id it lists. */
  private readonly spaces = new Map<string, string>()
  /** The Spaces left out of a list, until one shows them. */
  private readonly hidden = new Set<string>()
  /** The Spaces the last discovery listed, and those made here since: the windows know of them. */
  private told?: Set<string>

  /**
   * What the window lists. The client lists a Group as discovered when this device has not joined it, and also while
   * the node refuses a joined one for a moment. Until Plus has let devices enroll, an unjoined one can only be refused
   * (its key was saved by a build that listed Groups without asking), so it is hidden, never erased: that key joins
   * once enrollment is on. One this device is known to have joined stays. A build before this one kept no such note,
   * so a hidden Group is looked at again whenever Plus says that something changed.
   */
  private offered(groups: GroupSummary[]): GroupSummary[] {
    let journal: Journal | undefined
    try {
      journal = this.load()
      const own = groups.flatMap((group) => (group.discovered || group.unreachable ? [] : (this.spaces.get(group.groupId) ?? [])))
      const joined = [...new Set([...(journal.joined ?? []), ...own])]
      if (joined.length > (journal.joined?.length ?? 0)) {
        this.write((journal = { ...journal, joined }))
        this.moved?.()
      }
    } catch {
      /* what is not saved is noted at a later list */
    }
    const shown = groups.filter((group) => {
      const space = (group.discovered ? group.spaceId : this.spaces.get(group.groupId)) ?? ''
      if (!group.discovered || journal?.enrollment || journal?.joined?.includes(space)) {
        this.hidden.delete(space)
        if (group.discovered && journal && !journal.joined?.includes(space)) this.unjoined.set(space, group.groupId)
        else if (!group.unreachable) this.unjoined.delete(space)
        return true
      }
      this.hidden.add(space)
      return false
    })
    // After the caller has noted which of these are only discovered.
    if (this.unjoined.size) queueMicrotask(() => void this.joinListed())
    // The windows tell by this that a joined Group and the discovered row it is refused under are the same.
    const joined = new Map([...this.spaces].map(([groupId, space]) => [space, groupId]))
    return shown.map((group) => {
      const spaceId = group.spaceId ?? this.spaces.get(group.groupId)
      const joinedId = group.discovered && spaceId ? joined.get(spaceId) : undefined
      return {
        ...group,
        ...(this.unnamed(group) ? { name: UNREAD_GROUP_NAME } : {}),
        ...(spaceId ? { spaceId } : {}),
        ...(joinedId ? { joinedId } : {})
      }
    })
  }

  /** The cross-device ID of a Group of this device, from what is held in memory. None for a self-hosted Group. */
  spaceOf(groupId: string): string | undefined {
    return this.spaces.get(groupId)
  }

  /**
   * Resolves a cross-device Space ID to this device's joined Group handle from state already held in memory,
   * with no client call. When the map has not been populated yet (fresh start) or the Space is only discovered,
   * reports `joining: true` so the asking computer shows "still joining".
   */
  joinedGroupFor(spaceId: string, discoveredIds?: ReadonlySet<string>): { groupId?: string; joining: boolean } {
    let sawDiscovered = false
    for (const [groupId, space] of this.spaces) {
      if (space !== spaceId) continue
      if (discoveredIds?.has(groupId)) {
        sawDiscovered = true
        continue
      }
      return { groupId, joining: false }
    }
    if (this.departed.has(spaceId)) return { joining: false }
    if (sawDiscovered || this.unjoined.has(spaceId) || this.hidden.has(spaceId) || this.active.has(spaceId)) {
      return { joining: true }
    }
    try {
      if (!this.told && this.load().joined?.includes(spaceId)) return { joining: true }
    } catch {
      return { joining: true }
    }
    // Fresh start before any open/list populated the map: report still joining instead of falsely denying.
    if (this.spaces.size === 0 && !this.told) return { joining: true }
    return { joining: false }
  }

  /** Whether the client made this name up from the id of the Space. */
  private unnamed({ groupId, name, discovered, unreachable, spaceId }: GroupSummary): boolean {
    if (!discovered && !unreachable) return false
    const space = spaceId ?? this.spaces.get(groupId)
    return space ? name === `Group ${space.slice(0, 6)}` : /^Group [0-9a-f]{6}$/u.test(name)
  }

  /** The listed Groups this device has not joined, by Space, with the id the client lists each under. */
  private readonly unjoined = new Map<string, string>()
  /** The Spaces Plus listed for this sign-in. Only these are joined: a list can still hold those of an earlier one. */
  private active = new Set<string>()
  /** The Spaces left here that Plus may still list for a moment. */
  private readonly departed = new Set<string>()
  /** The Spaces tried in this pass. Once a server did not answer (`stalled`), the others wait for the next one. */
  private readonly tried = new Set<string>()
  private stalled = false
  /** When the last pass that tried a Group began or ended. */
  private passAt = 0
  /** Plus said something since the last pass. */
  private passDue = false
  private joins = false
  private joinWords = 0

  /** The Spaces this device has, or asked for, with a key of its own. Another key could take the place of that one. */
  private keyed(): Set<string> | undefined {
    try {
      const { creations, applied = [] } = this.load()
      return new Set([...applied, ...Object.values(creations).flatMap((c) => ('spaceId' in c ? c.spaceId : []))])
    } catch {
      return undefined
    }
  }

  /**
   * Joins the listed Groups of this account's other devices, so that they show their names and channels unopened. Plus
   * does not know the names: only the Group's server tells them, to a device it let in. This is the read that opening
   * the Group does, and marks nothing as read. The client answers one request after another, so they go one by one, and
   * a server that does not answer ends the pass. Each is tried once in a pass.
   */
  private async joinListed(): Promise<void> {
    if (this.joins) return
    this.joins = true
    const gen = this.currentGen()
    const current = () => !this.disposed && this.currentGen() === gen && this.transport.linked()
    let joined = false
    let asked = false
    try {
      while (current() && !this.stalled) {
        const keyed = this.keyed()
        const next = [...this.unjoined].find(
          ([space]) => keyed && !keyed.has(space) && this.active.has(space) && !this.departed.has(space) && !this.tried.has(space)
        )
        if (!next) break
        const [space, groupId] = next
        const words = this.joinWords
        this.tried.add(space)
        asked = true
        try {
          await this.child.call('groups.info', { groupId })
          this.unjoined.delete(space)
          joined = true
        } catch (error) {
          if (!current()) break
          if ((error as { code?: unknown })?.code === 'access_denied') continue
          // The others go first the next time.
          if (this.unjoined.delete(space)) this.unjoined.set(space, groupId)
          this.tried.add(space)
          if (words === this.joinWords) this.stalled = true
        }
      }
    } finally {
      this.joins = false
      if (asked && this.currentGen() === gen) this.passAt = Date.now()
    }
    if (this.disposed) return
    // Another account signed in meanwhile: what was listed for it waited for this.
    if (this.currentGen() !== gen) return void this.joinListed()
    if (joined) this.child.relist()
  }

  /**
   * A new pass, when Plus said something or the last one is a while ago. Not at every sync: without the stream each
   * list of a window has one, and a failed join has the windows list again.
   */
  private joinAgain() {
    if (this.passDue || (!this.joins && Date.now() - this.passAt >= JOIN_AGAIN_MS)) {
      this.joinWords++
      this.stalled = this.passDue = false
      this.passAt = Date.now()
      this.tried.clear()
    }
    void this.joinListed()
  }

  /** What was listed belongs to the sign-in that ended. */
  private forgetListed() {
    this.active.clear()
    this.unjoined.clear()
    this.tried.clear()
    this.departed.clear()
    this.stalled = false
    this.passAt = 0
  }

  /**
   * A discovery ended. Its Groups are only in the client's list, so the windows read theirs again when one is new to
   * them or one is gone. Each is told once: a Group the client leaves out must not make them read again and again.
   */
  private tell(active: string[], pruned: number, complete: boolean, listed = false) {
    // The first one after a start: the windows list this device's own Groups without it.
    const known = this.told ?? new Set([...this.spaces.values(), ...(this.load().joined ?? [])])
    const fresh = active.filter((space) => !known.has(space) || this.hidden.has(space))
    this.told = new Set(complete ? active : [...known, ...active])
    for (const space of active) this.made.delete(space)
    for (const space of fresh) this.hidden.delete(space)
    this.active = new Set(complete ? active : [...this.active, ...active])
    if (complete) {
      for (const space of this.departed) if (!this.active.has(space)) this.departed.delete(space)
      // With Group sync off Plus lists nothing, and this computer's Groups stay joined: keep their mapping then.
      if (listed) for (const [groupId, space] of [...this.spaces]) {
        if (!this.active.has(space) && !this.made.has(space)) this.spaces.delete(groupId)
      }
    }
    if (fresh.length || pruned) this.child.relist()
    this.joinAgain()
  }

  /** Reads the list without a window; the windows read theirs again only when it shows a Group that was hidden. */
  private async recheck() {
    const before = [...this.hidden]
    if (!before.length) return
    try {
      let cursor: string | undefined
      do {
        const page = await this.child.call('groups.list', cursor ? { cursor } : {})
        cursor = page.next
      } while (cursor && !this.disposed)
    } catch {
      /* looked at again at the next change */
    }
    // A Group missing from this list says nothing: the client also leaves one out when access changes as it reads.
    if (before.some((space) => !this.hidden.has(space))) this.child.stale()
  }

  private write(next: Journal) {
    mkdirSync(dirname(this.path), { recursive: true })
    atomicWriteFileSync(this.path, JSON.stringify(next))
    this.journal = next
  }

  /** The account signed in now (a hash), when Mousse ID named it. */
  private account?: string
  /** The last account's Groups are still in the client. Also in memory, for a journal that cannot be written. */
  private clearing?: boolean
  /** The client has cleared; only the journal does not say so yet. */
  private cleared = false
  private clearRun?: Promise<void>
  private clears = 0

  /** Nothing of the account that left is read again: every Group request waits for the clear, and fails with it. */
  private leaveAccount(): Promise<void> {
    // Without a chat profile the client holds no Groups.
    if (this.home && !groupProfileProvisioned(this.home)) return Promise.resolve()
    // While a clear is not settled nothing reaches the client, so one it already did still stands.
    this.cleared &&= !!this.clearing
    this.clearing = true
    this.spaces.clear()
    this.hidden.clear()
    this.told = undefined
    this.forgetListed()
    try {
      const { enrollment: _enrollment, joined: _joined, applied: _applied, ...kept } = this.load()
      this.write({ ...kept, clearing: true })
    } catch {
      /* `clearing` holds in this process, and `owner` tells the next one */
    }
    return this.runClear(this.child.retire())
  }

  /** What to wait for until no earlier account's Groups are left: a clear that failed is tried again. */
  private settle(): Promise<void> | undefined {
    if (this.clearRun) return this.clearRun
    try {
      this.clearing ??= this.load().clearing === true
    } catch {
      return undefined
    }
    if (this.clearing) return this.runClear()
    this.noteOwner()
    return undefined
  }

  /** Saves whose Groups these are. Tried before every request until it is saved: a restart relies on it. */
  private noteOwner() {
    try {
      if (this.account && !this.load().owner) this.write({ ...this.load(), owner: this.account })
    } catch {
      /* tried again */
    }
  }

  private runClear(retired?: Promise<void>): Promise<void> {
    const turn = ++this.clears
    const run = (async () => {
      await retired
      if (!this.cleared) await this.clear()
      // Another account left meanwhile: its own clear says when it is done.
      if (turn !== this.clears) return
      this.cleared = true
      const { clearing: _clearing, owner: _owner, ...rest } = this.load()
      // Not done until it is saved: a restart would clear again, and take the next account's Groups.
      this.write({ ...rest, ...(this.account ? { owner: this.account } : {}) })
      this.clearing = false
    })()
    this.clearRun = run
    const ended = () => {
      if (this.clearRun === run) this.clearRun = undefined
    }
    run.then(() => {
      ended()
      // Whose Groups these are is known again: whoever could not be told asks now.
      if (turn === this.clears && !this.disposed) this.child.relist()
    }, ended)
    return run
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
  private syncInFlight?: Promise<HostedSyncResult>
  private syncInFlightGen?: number
  private syncLast?: Promise<HostedSyncResult>
  private syncLastGen?: number
  private disposed = false
  dispose() {
    this.disposed = true
    this.endRetry()
    for (const wake of [...this.waiting]) wake()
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
        const ack = await this.call('groups.issuers.set', {
          issuers: current.issuers,
          generation: current.generation
        })
        // Only the exact acknowledgement of this generation records it.
        if (Object.keys(ack).length !== 1 || ack.generation !== current.generation)
          return this.retryLater()
        pushed = true
      } catch (error) {
        const code = (error as { code?: unknown })?.code
        if (code === 'id_conflict')
          console.warn(
            `hosted Groups: the chat Group client refused issuer keys for generation ${current.generation}`
          )
        if (code !== 'stale_generation') return this.retryLater()
      }
      const journal = this.load()
      this.write({ ...journal, issuerGeneration: current.generation })
      // A window that connected before Plus signed in saw only local servers and no invitation method.
      if (this.home && groupServerLocalOnly(this.home) && this.issuersReady()) this.child.relist()
    }
    this.schedule(current.expires)
    return pushed
  }

  private schedule(expires: number | undefined) {
    if (expires === undefined) return this.arm(undefined)
    this.arm(Math.max(expires - Date.now() - 60_000, 30_000))
  }

  private arm(wait: number | undefined) {
    clearTimeout(this.timer)
    this.timer = undefined
    if (wait === undefined || this.disposed || !this.issuers) return
    this.timer = setTimeout(() => void this.scheduledRefresh(), Math.min(wait, 2 ** 31 - 1))
    this.timer.unref?.()
  }

  /** The keys could not be fetched or handed over: that is done when Plus is next heard of, never by time. */
  private keysOwed = false
  private retryLater(): false {
    this.keysOwed = true
    this.arm(undefined)
    return false
  }

  /** Before the keys expire, or owed. Nothing re-arms after dispose, even when it ends mid-fetch. */
  private async scheduledRefresh() {
    this.timer = undefined
    this.keysOwed = false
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
    return Object.values(this.load().creations).some(
      (creation) => creation.state === 'created' && creation.groupId === groupId
    )
  }

  private load(): Journal {
    if (this.journal) return this.journal
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Journal
      if (parsed?.v === 1 && parsed.creations && typeof parsed.creations === 'object')
        return (this.journal = parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new SpacesTransportError('storage_unavailable')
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

  private currentGen(): number {
    return this.transport.linkGeneration?.() ?? 0
  }

  private assertLinkGen(gen: number, guard?: GroupSendGuard): void {
    if (this.disposed || this.currentGen() !== gen || (guard && !guard.still()))
      throw new SpacesTransportError('stale_generation')
  }

  /** Plus tells every change of this account's Groups while this is true. */
  private live = false
  /** The number Plus last gave the account's Groups, and the one that was current when the last whole list began. */
  private heardSeq?: number
  private listedSeq?: number
  /** No list succeeded for this account yet, or a later one failed. */
  private owed = true
  /** The sign-in whose missing list is being read. */
  private catchingUp?: number
  /** The pauses between lists that failed. Only there from a failure until a list worked or was refused. */
  private retry?: GroupRetry
  /** The last list was refused for good: nothing asks again until something new is heard. */
  private refused = false
  /** Counts what is worth asking at once for: a word from Plus, also with the same number, or a window. */
  private nudges = 0
  /** A word from Plus that nothing went on with yet, and whether a creation waited for it. */
  private word?: { making: boolean }

  /**
   * What the stream from Plus says. Groups are listed once for each new number, also for one that moved while this
   * computer was away: it is the first thing said after connecting. A list that failed is read again by `catchUp`.
   */
  heardFromPlus({ live, seq }: { live: boolean; seq?: number }): void {
    if (this.disposed) return
    this.live = live
    if (seq !== undefined) this.heardSeq = seq
    for (const wake of [...this.waiting]) wake()
    if (!live) return
    this.passDue = true
    this.word = { making: this.word?.making || this.unfinished() }
    this.nudge()
    void this.catchUp().then(() => this.goOn())
  }

  /**
   * What waited for a word goes on: Groups to join, and one that is being made here, which may be able to go on now, or
   * to open, also when no Group is new. Once for each word, however often the list is tried.
   */
  private goOn(made = false) {
    const making = made || this.word?.making
    this.word = undefined
    if (this.disposed) return
    if (this.passDue) this.joinAgain()
    if (making) this.child.relist()
  }

  private nudge() {
    this.nudges++
    this.refused = false
    this.retry?.wake()
  }

  private endRetry() {
    this.retry?.wake()
    this.retry = undefined
  }

  private readonly waiting = new Set<() => void>()

  /** Whether Plus gave the account's Groups another number than `seq`, waiting for it until then at most. */
  private async wordAfter(seq: number | undefined, until: number): Promise<boolean> {
    const left = until - Date.now()
    if (this.live && !this.disposed && this.heardSeq === seq && left > 0) {
      let wake = () => undefined as void
      const word = new Promise<void>((resolve) => (wake = resolve))
      const limit = setTimeout(wake, left)
      this.waiting.add(wake)
      await word
      clearTimeout(limit)
      this.waiting.delete(wake)
    }
    // One can also have come while the last look was still on its way, for longer than there was time.
    return this.live && !this.disposed && this.heardSeq !== seq && Date.now() < until
  }

  /** The Spaces made here that Plus did not list yet: they can't be opened before. */
  private readonly made = new Set<string>()

  /** A creation of this computer that is not known to be done or over, or whose Group Plus does not list yet. */
  private unfinished(): boolean {
    if (this.made.size) return true
    try {
      return Object.values(this.load().creations).some(({ state }) => state !== 'created' && state !== 'failed')
    } catch {
      return false
    }
  }

  private behind(): boolean {
    return this.owed || (this.heardSeq !== undefined && this.heardSeq !== this.listedSeq)
  }

  /** Reads the list until nothing is missing: at once for what is new, and after growing pauses when it failed. */
  private async catchUp(): Promise<void> {
    const gen = this.currentGen()
    if (this.catchingUp === gen) return
    this.catchingUp = gen
    let paused = false
    try {
      while (!this.disposed && this.currentGen() === gen && this.transport.linked() && this.behind() && !this.refused) {
        // One that began before this word may have missed what it is about.
        if (this.syncInFlight && this.syncInFlightGen === gen) {
          await this.syncInFlight.catch(() => undefined)
          paused = false
          continue
        }
        // A window can have settled it meanwhile, so what is missing is looked at again after the pause.
        if (this.retry && !paused) {
          await this.retry.wait()
          paused = true
          continue
        }
        paused = false
        const making = this.unfinished()
        const { synced } = await this.sync()
        // Not after each try that failed: that would only ask the client, and through the windows Plus, again and again.
        if (!synced && !this.word) continue
        await this.recheck()
        this.goOn(synced && making)
      }
    } finally {
      if (this.catchingUp === gen) this.catchingUp = undefined
    }
  }

  /**
   * A window opened or came back. Plus is asked only when there is something it could not tell: while its stream is
   * live and nothing is owed, what is listed is all there is.
   */
  requestSync(): void {
    if (this.disposed || !this.transport.linked()) return
    this.joinAgain()
    this.nudge()
    if (this.live) return void this.catchUp()
    void this.sync().then(() => this.recheck())
  }

  /**
   * This device left or deleted a Group. Joined again, it is told as a new one. One on a server of the person's own is
   * not for the other devices to look for.
   */
  left(groupId: string): void {
    // Invalidate in-memory mapping first, even if reading the journal fails.
    const knownSpace = this.spaces.get(groupId)
    this.spaces.delete(groupId)
    if (knownSpace) this.departed.add(knownSpace)
    let journal: Journal
    try {
      journal = this.load()
    } catch {
      // Whether it was hosted can't be read: the other devices find it gone at their next look.
      return
    }
    const made = Object.values(journal.creations).find((c) => c.state === 'created' && c.groupId === groupId)
    const space = knownSpace ?? (made && 'spaceId' in made ? made.spaceId : undefined)
    if (!space) return
    this.departed.add(space)
    try {
      const without = (spaces?: string[]) => spaces?.filter((each) => each !== space)
      if (journal.joined?.includes(space) || journal.applied?.includes(space))
        this.write({ ...journal, joined: without(journal.joined), applied: without(journal.applied) })
    } catch {
      /* it still left */
    }
    this.moved?.()
  }

  /**
   * Another device of this Mousse ID made, joined, left or deleted a Group, or one of its Group bots changed: it does not
   * say which. Plus says the first too, to each device by itself; without its stream this is the only word of it, and
   * Plus is asked once. After a list that failed this ends no pause, and nothing asks after a refusal: a bot there can
   * change again and again, and the next list has every Group anyway.
   */
  heard(): void {
    if (this.live || this.retry || this.refused) return
    this.requestSync()
  }

  /** What a window that opened or came back asks for: the last list while Plus tells every change, else a new one. */
  syncShared(): Promise<HostedSyncResult> {
    this.joinAgain()
    this.nudge()
    // A new helper is known by its generation before it says anything: what the last one listed is not its answer.
    if (this.live && !this.behind() && this.syncLast && this.syncLastGen === this.currentGen()) return this.syncLast
    return this.sync()
  }

  /** Called by `EnginePlus.onLinkChange`: clears on unlink/account switch and syncs discovery when linked. */
  async onLinkChanged(gen: number, linked: boolean, account?: string): Promise<void> {
    if (this.disposed || this.currentGen() !== gen) return
    // The numbers belong to one account, and a new helper starts its stream anew.
    this.live = false
    this.heardSeq = this.listedSeq = this.syncLast = undefined
    this.owed = true
    this.refused = false
    this.word = undefined
    this.endRetry()
    this.made.clear()
    this.forgetListed()
    for (const wake of [...this.waiting]) wake()
    if (!linked) {
      this.account = undefined
      await this.leaveAccount().catch(() => undefined)
      return
    }
    // Mousse ID can name no account for a moment: whose Groups these are stays as it was.
    if (account && this.arrived(createHash('sha256').update(account).digest('hex'))) {
      await this.leaveAccount().catch(() => undefined)
      if (this.disposed || this.currentGen() !== gen) return
    }
    await this.sync().catch(() => undefined)
  }

  /**
   * Whose Groups the client holds: a short hash of the account, the same after a restart and while Mousse ID names none
   * for a moment; `local` on a computer that never signed in. Undefined while an account's Groups are being cleared, or
   * when it can't be told.
   */
  groupsOwner(): string | undefined {
    try {
      const { owner = this.account, clearing } = this.load()
      if (this.clearing || clearing) return undefined
      return owner ? owner.slice(0, 32) : this.transport.linked() ? undefined : 'local'
    } catch {
      return undefined
    }
  }

  /** Notes who is signed in. Whether the client holds the Groups of another account, also from before a restart. */
  private arrived(account: string): boolean {
    let owner = this.account
    try {
      owner = this.load().owner ?? owner
    } catch {
      /* compared with the account this process saw last */
    }
    this.account = account
    if (owner && owner !== account) return true
    this.noteOwner()
    return false
  }

  /**
   * Read-only discovery from paged `POST /v1/spaces/list` (bounded page limit + cursor cycle guard + `linkGeneration`
   * fence). Syncs only `state === 'active'` entries to `groups.hosted.sync` without generating keys or logging in.
   * Concurrent calls for the same generation share one. One that failed is owed: `catchUp` tries it again after growing
   * pauses, or at once at the next word from Plus or when a window opens or comes back, unless it was refused for good.
   */
  sync(): Promise<HostedSyncResult> {
    if (this.disposed) return Promise.resolve({ synced: false, active: 0, pruned: 0, stale: true })
    if (!this.transport.linked()) return Promise.resolve({ synced: false, active: 0, pruned: 0 })
    const gen = this.currentGen()
    if (this.syncInFlight && this.syncInFlightGen === gen) return this.syncInFlight
    const seq = this.heardSeq
    const nudges = this.nudges
    const run = this.runSync(gen)
      .then(({ refused, ...result }): HostedSyncResult => {
        if (this.disposed || this.currentGen() !== gen) return result
        this.owed = !result.synced
        if (result.synced) {
          this.listedSeq = seq
          this.refused = false
          this.endRetry()
          // Plus answers, for this account: a pass that could not be had before may be had now.
          if (this.keysOwed) void this.scheduledRefresh()
          this.child.mayWorkNow?.()
        } else if (refused && nudges === this.nudges) {
          this.refused = true
          this.endRetry()
        } else {
          this.retry ??= groupRetry()
          // Something was heard while it ran: that is asked for at once.
          if (nudges !== this.nudges) this.retry.wake()
          void this.catchUp()
        }
        return result
      })
      .finally(() => {
        if (this.syncInFlight === run) {
          this.syncInFlight = undefined
          this.syncInFlightGen = undefined
        }
      })
    this.syncInFlight = run
    this.syncLast = run
    this.syncInFlightGen = this.syncLastGen = gen
    return run
  }

  /** `refused`: asking again changes nothing. It never leaves this class. */
  private async runSync(gen: number): Promise<HostedSyncResult & { refused?: boolean }> {
    const stale = (): HostedSyncResult => ({ synced: false, active: 0, pruned: 0, stale: true })
    const failed = (refused = false) => ({ synced: false, active: 0, pruned: 0, refused })
    const code = (error: unknown) => String((error as { code?: unknown })?.code)
    if (this.disposed || this.currentGen() !== gen) return stale()
    if (!this.transport.linked()) return failed()
    try {
      await this.settle()
    } catch {
      if (this.disposed || this.currentGen() !== gen) return stale()
      return failed()
    }
    const available = await this.availability().catch((): HostedAvailability => 'hosted_unsupported')
    if (this.disposed || this.currentGen() !== gen) return stale()
    if (available !== 'ready') {
      // Also said while the helper or the client can't answer, which passes. A running client that lacks the operations
      // stays without them.
      const running = available === 'hosted_unsupported' && (await this.transport.available().catch(() => false))
      const known = running ? await this.child.listed().catch((): string[] => []) : []
      if (this.disposed || this.currentGen() !== gen) return stale()
      return failed(known.length > 0 && !MANAGED_OPS.every((op) => known.includes(op)))
    }
    let capabilities: string[]
    try {
      capabilities = await this.child.listed()
    } catch {
      if (this.disposed || this.currentGen() !== gen) return stale()
      return failed()
    }
    if (this.disposed || this.currentGen() !== gen) return stale()
    if (!capabilities.includes('groups.hosted.sync')) return failed(capabilities.length > 0)

    type DiscoveredSpace = {
      spaceId: string
      state: 'active'
      epoch: number
      owned: boolean
      name?: string
    }
    const active = new Map<string, DiscoveredSpace>()
    const seenCursors = new Set<string>()
    /** Every Space a page named, active or not: a page that names none new is not getting anywhere. */
    const seenSpaces = new Set<string>()
    let cursor: string | undefined
    let complete = false
    /** Plus listed the account's Groups (key 3): only then does a complete scan say a Group is gone. */
    let listed = false

    for (let page = 0; ; page++) {
      const request = new Map<number, CborValue>()
      if (cursor) {
        seenCursors.add(cursor)
        request.set(1, bytes(cursor))
      }
      request.set(2, DISCOVERY_PAGE_LIMIT)
      let reply: SpacesReply
      try {
        reply = await this.transport.post('list', encodeCbor(request))
      } catch (error) {
        if (this.disposed || this.currentGen() !== gen) return stale()
        return failed(LIST_REFUSED.has(code(error)))
      }
      if (this.disposed || this.currentGen() !== gen) return stale()
      const body = map(reply)
      const items = body?.get(1)
      if (reply.status !== 200) return failed(reply.status < 500 && LIST_REFUSED.has(String(items)))
      if (!body || !Array.isArray(items)) return failed()
      // Plus sends top-level key `3: 1` (unsigned int) only when new-device enrollment (auto-bind) is enabled.
      if (page === 0) {
        if (body.get(3) !== 1) {
          complete = true
          break
        }
        listed = true
        try {
          if (!this.load().enrollment) this.write({ ...this.load(), enrollment: true })
        } catch {
          return failed()
        }
      }
      let fresh = 0
      for (const entry of items) {
        if (!(entry instanceof Map)) continue
        const spaceId = hex(entry.get(1), 16)
        if (spaceId && !seenSpaces.has(spaceId)) {
          seenSpaces.add(spaceId)
          fresh++
        }
        const state = entry.get(2)
        if (!spaceId || state !== 'active') continue
        const role = entry.get(3)
        const rawEpoch = entry.get(4)
        const rawName = entry.get(5)
        const epoch =
          typeof rawEpoch === 'number' && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0
            ? rawEpoch
            : typeof rawEpoch === 'bigint' && rawEpoch >= 0n && rawEpoch <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(rawEpoch)
              : 0
        active.set(spaceId, {
          spaceId,
          state: 'active',
          epoch,
          owned: role === 'owner',
          ...(typeof rawName === 'string' && rawName.trim() ? { name: rawName.trim().slice(0, 120) } : {})
        })
      }
      const nextRaw = body.get(2)
      if (nextRaw === undefined) {
        complete = true
        break
      }
      const nextCursor = hex(nextRaw, 16)
      // There is no cap on pages, so one that brought nothing new ends the scan, as a cursor seen before does.
      if (!nextCursor || seenCursors.has(nextCursor) || !fresh) {
        complete = false
        break
      }
      cursor = nextCursor
    }

    if (this.disposed || this.currentGen() !== gen) return stale()
    try {
      const result = await this.call('groups.hosted.sync', {
        spaces: [...active.values()],
        complete
      })
      const pruned = typeof result.pruned === 'number' ? result.pruned : 0
      if (!this.disposed && this.currentGen() === gen) this.tell([...active.keys()], pruned, complete, listed)
      return { synced: true, active: typeof result.active === 'number' ? result.active : active.size, pruned }
    } catch (error) {
      if (this.disposed || this.currentGen() !== gen) return stale()
      return failed(code(error) === 'unsupported')
    }
  }

  /** Clears hosted bindings, discovered Spaces, and hosted-scoped local rows. Fails unless the client did it. */
  private async clear(): Promise<void> {
    try {
      await this.call('groups.hosted.clear', {})
    } catch (error) {
      // An older client than the one Mousse ships cannot clear.
      if ((error as { code?: unknown })?.code !== 'unsupported') throw error
    }
  }

  // ---- passes ----

  /** A cold owner request can need both keys. Bind the entire batch to the bot's account,
   * including a member pass that waits in the child's queue before or after the bot pass. */
  private async supplyAll(events: PassNeeded[]): Promise<void> {
    const generation = this.currentGen()
    const bots = events.filter((event) => event.purpose === 'bot')
    const owner = bots.length ? this.groupsOwner() : undefined
    const guard = bots.length ? {
      still: () => !!owner && !this.disposed && this.currentGen() === generation &&
        this.transport.linked() && this.transport.account() === owner && this.groupsOwner() === owner
    } : undefined
    for (const bot of bots) {
      if (bot.generation !== generation) throw new SpacesTransportError('stale_generation')
      const key = bytes(bot.botPublicKey)
      if (!p256(key) || createHash('sha256').update(key).digest('hex') !== bot.botKeyHash)
        throw new SpacesTransportError('invalid')
    }
    for (const event of events) {
      this.assertLinkGen(generation, guard)
      if (event.purpose === 'bot') {
        const { spaceId, botPublicKey, botKeyHash } = event
        const pass = await this.resolve(spaceId, botPublicKey, 'bot')
        await this.supplyPass(generation, { spaceId, purpose: 'bot', botKeyHash, ...pass }, guard)
      } else {
        await this.supply(event, guard)
      }
    }
  }

  private deviceFor(event: DevicePassNeeded): {
    spaceId: string
    devicePublicKey: string
    opId?: string
  } {
    const creations = Object.entries(this.load().creations)
    const found = event.creationOpId
      ? creations.find(([opId]) => opId === event.creationOpId)
      : creations.find(([, c]) => 'spaceId' in c && c.spaceId === event.spaceId)
    const [opId, creation] = found ?? []
    if (!creation || !('spaceId' in creation)) throw new SpacesTransportError('not_found')
    // An `open` event for a creation names the same Space the reservation returned.
    if (event.spaceId && event.spaceId !== creation.spaceId)
      throw new SpacesTransportError('not_found')
    return { spaceId: creation.spaceId, devicePublicKey: creation.devicePublicKey, opId }
  }

  private async supply(event: DevicePassNeeded, guard?: GroupSendGuard): Promise<void> {
    const gen = this.currentGen()
    if (event.purpose === 'open' && event.groupId && event.spaceId) this.spaces.set(event.groupId, event.spaceId)
    if (event.devicePublicKey) return this.supplyMember(event, gen, guard)
    if (event.purpose === 'join') throw new SpacesTransportError('invalid')
    const { spaceId, devicePublicKey, opId } = this.deviceFor(event)
    let purpose = event.purpose
    if (event.creationOpId && opId && purpose === 'open') {
      const answer = await this.lookup(opId)
      this.assertLinkGen(gen, guard)
      const body = map(answer)
      if (answer.status !== 200 || hex(body?.get(1), 16) !== spaceId)
        throw new SpacesTransportError('unavailable')
      const state = body?.get(2)
      if (state !== 'reserved' && state !== 'active') throw new SpacesTransportError('unavailable')
      purpose = state === 'reserved' ? 'initialize' : 'open'
    }
    const pass = await this.resolve(
      spaceId,
      devicePublicKey,
      purpose,
      purpose === 'initialize' ? opId : undefined
    )
    return this.supplyPass(gen, { spaceId, purpose, ...pass, ...(purpose === 'initialize' ? { creationOpId: opId } : {}) }, guard)
  }

  /**
   * A pass for a joined or joining device: the child names its own key, which this journal does not hold. A join pass
   * binds the invitation; an open pass for a joining operation proves an approval whose reply was lost. Plus and the
   * node decide whether that key may join or open; the child checks the pass against its journaled operation.
   */
  private async supplyMember(event: DevicePassNeeded, gen: number, guard?: GroupSendGuard): Promise<void> {
    const { spaceId, devicePublicKey, joinOpId, inviteId } = event
    let purpose = event.purpose
    if (!spaceId || !devicePublicKey || (purpose !== 'open' && purpose !== 'join'))
      throw new SpacesTransportError('invalid')
    if (purpose === 'join' && (!joinOpId || !inviteId)) throw new SpacesTransportError('invalid')
    if (purpose === 'join') this.noteApplied(spaceId)
    let pass: Pass
    try {
      pass = await this.resolve(spaceId, devicePublicKey, purpose, undefined, purpose === 'join' ? inviteId : undefined)
    } catch (error) {
      // Plus answers `conflict` when the applicant already belongs (approval committed before a lost reply):
      // an `open` pass proves that approval under the same join operation (mousse-spaces `managed.rs`).
      if (purpose !== 'join' || (error as { code?: unknown })?.code !== 'conflict') throw error
      this.assertLinkGen(gen, guard)
      purpose = 'open'
      pass = await this.resolve(spaceId, devicePublicKey, 'open')
    }
    return this.supplyPass(gen, { spaceId, purpose, ...pass, ...(joinOpId ? { joinOpId } : {}) }, guard)
  }

  private async supplyPass(gen: number, input: Record<string, unknown>, guard?: GroupSendGuard): Promise<void> {
    const check = () => this.assertLinkGen(gen, guard)
    check()
    try {
      await this.child.managed('groups.pass.supply', input, guard)
    } catch (error) {
      // The child may pin older issuer keys. Refresh them once, then supply again.
      check()
      if ((error as { code?: unknown })?.code !== 'pass_invalid' || !(await this.refreshIssuers())) throw error
      check()
      await this.child.managed('groups.pass.supply', input, guard)
    }
    // A successful supply lets GroupService retry the original request.
    check()
  }

  /** Saved before the request goes out: it can be approved after a restart, and Plus then lists the Group. */
  private noteApplied(space: string) {
    const journal = this.load()
    if (!journal.applied?.includes(space)) this.write({ ...journal, applied: [...(journal.applied ?? []), space] })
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

  /** `POST /v1/spaces/resolve` through the helper. Binds the pass to this Space, purpose and device or bot key. */
  private async resolve(
    spaceId: string,
    devicePublicKey: string,
    purpose: PassNeeded['purpose'],
    creationOpId?: string,
    /** `join` only: the invitation the pass binds. */
    inviteId?: string
  ): Promise<Pass> {
    const request = new Map<number, CborValue>([
      [1, randomBytes(16)],
      [2, bytes(spaceId)],
      [3, bytes(devicePublicKey)],
      [4, purpose]
    ])
    if (creationOpId) request.set(5, bytes(creationOpId))
    if (inviteId) request.set(7, bytes(inviteId))
    const reply = await this.transport.post('resolve', encodeCbor(request)).catch((error: unknown) => {
      throw new SpacesTransportError(String((error as { code?: unknown })?.code ?? 'unavailable'), true)
    })
    const body = map(reply)
    if (reply.status !== 200 || !body) {
      const rawCode = body?.get(1)
      console.warn('hosted Groups: Space resolve failed', {
        purpose,
        status: reply.status,
        code: logCode(rawCode)
      })
      throw new SpacesTransportError(String(rawCode ?? 'unavailable'), reply.status === 401)
    }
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
    return {
      origin,
      serverKey,
      pass: Buffer.from(passBytes).toString('hex'),
      expires: Number(expires)
    }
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
    // Refused, not lost. Not noted as over: the Group can be there, so trying again stays the same operation.
    if (code === 'trust_failed' || code === 'access_denied' || code === 'not_plus' || code === 'update_required')
      return { state: 'failed', errorCode: code }
    console.warn('hosted Groups: creation stayed pending', { code: logCode(code) })
    // Anything else may have reached Plus or the node: only status can tell.
    return { state: 'pending' }
  }

  async usage() {
    const reply = await this.transport.post('list', encodeCbor(new Map([[2, 'usage']])))
    const answer = map(reply)
    const used = answer?.get(1),
      limit = answer?.get(2)
    if (reply.status === 200 && typeof used === 'number' && typeof limit === 'number')
      return { used, limit }
  }

  private finish(opId: string, errorCode: string): CreationResult {
    const { name, displayName } = this.load().creations[opId]
    this.save(opId, { name, displayName, state: 'failed', errorCode })
    return { state: 'failed', errorCode }
  }

  async cancel(opId: string): Promise<CancelCreation> {
    await this.inflight.get(opId)
    return this.cancelOnce(opId)
  }

  private async cancelOnce(opId: string): Promise<CancelCreation> {
    const creation = this.load().creations[opId]
    if (!creation) {
      // Noted, so a create that arrives after it makes nothing.
      this.save(opId, { name: '', displayName: '', state: 'failed', errorCode: 'cancelled' })
      return { state: 'cancelled' }
    }
    if (creation.state === 'created') return { state: 'active' }
    if ('devicePublicKey' in creation) {
      const { name, displayName, devicePublicKey } = creation
      this.save(opId, { name, displayName, devicePublicKey, state: 'cancelling' })
      const reply = await this.transport.post(
        'reserve',
        encodeCbor(
          new Map<number, CborValue>([
            [1, bytes(opId)],
            [2, 'cancel']
          ])
        )
      ).catch(() => undefined)
      if (!reply) return { state: 'cancelling' }
      const answer = map(reply)
      const state = answer?.get(2)
      if (reply.status === 404 && notFound(answer)) {
        this.finish(opId, 'cancelled')
        return { state: 'cancelled' }
      }
      const spaceId = hex(answer?.get(1), 16)
      if (reply.status === 200 && state === 'active' && spaceId) {
        this.save(opId, { name, displayName, devicePublicKey, state: 'reserved', spaceId })
        return { state: 'active' }
      }
      if (reply.status !== 200 || !['cancelled', 'expired', 'deleted'].includes(String(state)))
        return { state: 'cancelling' }
    }
    this.finish(opId, 'cancelled')
    return { state: 'cancelled' }
  }

  private async createOnce({
    opId,
    name,
    displayName
  }: GroupCreateRequest): Promise<CreationResult> {
    if (!this.transport.linked()) return { state: 'failed', errorCode: 'unauthorized' }
    const prior = this.load().creations[opId]
    if (prior?.state === 'failed' && prior.errorCode === 'cancelled') return this.status(opId)
    if (prior && prior.name !== name) return { state: 'failed', errorCode: 'id_conflict' }
    if (prior?.state === 'created' || prior?.state === 'failed') return this.status(opId)
    if (prior?.state === 'cancelling') {
      const result = await this.cancelOnce(opId)
      return result.state === 'cancelling' ? { state: 'pending' } : this.status(opId)
    }
    const draft = { name, displayName: prior?.displayName ?? displayName }
    const input = { target: 'hosted', opId, ...draft }
    if (!prior) this.save(opId, { ...draft, state: 'draft' })
    let devicePublicKey = prior && 'devicePublicKey' in prior ? prior.devicePublicKey : undefined
    if (!devicePublicKey) {
      const first = await this.call('groups.create', input)
      const key = first.devicePublicKey
      if (typeof key !== 'string' || key.length !== 130 || !HEX.test(key))
        return { state: 'pending' }
      devicePublicKey = key
      this.save(opId, { ...draft, state: 'reserving', devicePublicKey })
    }
    // Every retry uses the same operation and key. Only an authoritative
    // missing receipt permits resending a reservation.
    const reserveBody = encodeCbor(
      new Map<number, CborValue>([
        [1, bytes(opId)],
        [2, bytes(devicePublicKey)]
      ])
    )
    const sendReserve = async (): Promise<{ reply: SpacesReply; checkedStatus: boolean }> => {
      try {
        return { reply: await this.transport.post('reserve', reserveBody), checkedStatus: false }
      } catch (error) {
        console.warn('hosted Groups: reserve transport failed', {
          code: logCode((error as { code?: unknown })?.code)
        })
        return { reply: await this.lookup(opId), checkedStatus: true }
      }
    }
    const missing = (res: SpacesReply) => res.status === 404 && notFound(map(res))
    const lookup = prior && prior.state !== 'draft'
    let reply = lookup ? await this.lookup(opId) : undefined
    if (!reply || missing(reply)) {
      const first = await sendReserve()
      reply = first.reply
      // A lost reserve confirmed missing by Plus never created a receipt; resend once with identical bytes.
      if (first.checkedStatus && missing(reply)) reply = (await sendReserve()).reply
    }
    const answer = map(reply)
    const spaceId = hex(answer?.get(1), 16)
    const state = answer?.get(2)
    if (reply.status !== 200) {
      const rawCode = answer?.get(1)
      const code = PLUS_CREATE_CODES[String(rawCode)]
      console.warn('hosted Groups: reserve failed', {
        status: reply.status,
        code: logCode(rawCode)
      })
      if (code === 'rate_limited') return { state: 'retry' }
      return code && (reply.status < 500 || code === 'no_capacity')
        ? this.finish(opId, code)
        : { state: 'pending' }
    }
    if (!spaceId || (prior?.state === 'reserved' && spaceId !== prior.spaceId)) {
      console.warn('hosted Groups: reserve answer missing matching spaceId', { status: reply.status })
      return { state: 'pending' }
    }
    if (state === 'expired' || state === 'cancelled' || state === 'deleted')
      return this.finish(opId, state)
    if (state !== 'reserved' && state !== 'active') {
      console.warn('hosted Groups: reserve answer had unexpected state', {
        status: reply.status,
        state: logCode(state)
      })
      return { state: 'pending' }
    }
    this.save(opId, { ...draft, state: 'reserved', devicePublicKey, spaceId })
    // Plus can sign the pass once its host prepared the Group, and then says that something changed.
    const until = Date.now() + SETUP_WAIT_MS
    for (;;) {
      const heard = this.heardSeq
      try {
        await this.supply({
          purpose: state === 'active' ? 'open' : 'initialize',
          creationOpId: opId,
          spaceId
        })
        const result = this.created(opId, await this.call('groups.create', input))
        if (result) return result
      } catch (error) {
        const code = (error as { code?: string })?.code
        if (state !== 'reserved' || (code !== 'conflict' && code !== 'pass_required')) throw error
      }
      // Not said in time, or by a Plus that can't say: the window goes on with it at the next word.
      if (!(await this.wordAfter(heard, until))) return { state: 'pending' }
    }
  }

  private lookup(opId: string) {
    return this.transport.post('status', encodeCbor(new Map([[1, bytes(opId)]])))
  }

  private created(opId: string, reply: Record<string, unknown>): CreationResult | undefined {
    const creation = this.load().creations[opId]
    const { groupId, channelId, spaceId } = reply
    if (
      creation.state !== 'reserved' ||
      reply.state !== 'created' ||
      spaceId !== creation.spaceId ||
      typeof groupId !== 'string' ||
      typeof channelId !== 'string'
    )
      return
    this.save(opId, { ...creation, state: 'created', groupId, channelId })
    this.told?.add(creation.spaceId)
    this.made.add(creation.spaceId)
    this.moved?.()
    return { state: 'created', groupId, channelId }
  }

  async status(opId: string): Promise<CreationResult> {
    const creation = this.load().creations[opId]
    if (!creation) return { state: 'failed', errorCode: 'not_found' }
    if (creation.state === 'created')
      return { state: 'created', groupId: creation.groupId, channelId: creation.channelId }
    if (creation.state === 'failed') return { state: 'failed', errorCode: creation.errorCode }
    if (creation.state === 'reserved') {
      try {
        const done = this.created(opId, await this.call('groups.create.status', { opId }))
        if (done) return done
      } catch {
        /* Plus can still settle a failed reservation. */
      }
    }
    return { state: 'retry' }
  }
}
