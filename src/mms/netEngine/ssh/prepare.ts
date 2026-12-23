import { NetError } from '../../../shared/net/errors'
import { isServingState, type EnginePeerState } from '../store'
import type { SshRequest, SshRequestStore } from './requests'

/** What A sends in session 2 (1b §3.4 step 4). */
export interface PrepareRequest {
  requestId: string
  issuedAt: number
  selector?: string
  newLabel?: string
  joiner: string
  joinerName: string
}

/** B's reply (step 6). */
export interface PrepareReply {
  identity: string
  name: string
  selector: string
  grant_id: string
  existing: boolean
  already: boolean
  starts_at_login: boolean
}

/** B's row for A in the chosen profile, as step 4 reads it. */
export interface PrepareRow {
  key: string
  state: string
  /** The request that wrote it (an SSH row of this or another request). */
  requestId?: string
  grant?: string
  /** Linked by the Mousse ID, which made its grant. */
  account?: boolean
}

/** One profile's engine as the steps use it. */
export interface PrepareEngine {
  identity: string
  name: string
  rowFor(joiner: string): PrepareRow | undefined
  /** Step 4: `{state: ssh_granting, source: ssh, request_id}`; answers its key. */
  writeOwnRow(request: PrepareRequest): string
  /** Step 5: `grant.add {identity, name, receipt: request_id}` (idempotent by identity). */
  grantAdd(request: PrepareRequest): Promise<string>
  setRowGrant(key: string, grant: string): void
  /** The grant of a row kept as it is serves A over SSH too, unless this computer's owner turned that way off. */
  allowSsh?(key: string): Promise<void>
  /** Step 6: an own row moves to `ssh_granted`. */
  granted(key: string): void
  /** Whether the helper still holds the grant `grantId` live. */
  grantLive(grantId: string): Promise<boolean>
  /** The grant id on a serving row, if the row still serves. */
  rowGrant(key: string): string | undefined
  /** A row's state now (`removing` while a removal waits for this request), undefined once it is gone. */
  rowState(key: string): string | undefined
}

export interface PreparePort {
  requests: SshRequestStore
  /** Seconds since 1970, B's clock. */
  now(): number
  maxAgeSecs: number
  /** The profile with this selector, if any. */
  hasProfile(selector: string): boolean
  /** The profile a crash may have left made for this request (its tag), if any. */
  profileTagged(requestId: string): string | undefined
  /** Step 2: a new profile with `label`, tagged with the request; answers its selector. */
  createProfile(label: string, requestId: string): Promise<string>
  /** Step 3: the profile's networking, on with nothing advertised, its helper running. */
  engine(selector: string): Promise<PrepareEngine>
  /**
   * Runs `work` under the lock of the remote computer `joiner`: every prepare of it, on any profile, and every
   * removal of it take the same one (§3.6).
   */
  locked<T>(joiner: string, work: () => Promise<T>): Promise<T>
  /** Whether Mousse starts at login on this computer (its startup entry is installed). */
  startsAtLogin(): Promise<boolean> | boolean
  /** A check stops B after a step, as a crash would (the step is recorded; nothing after it). */
  crashAt?(step: PrepareStep): boolean
}

/** Where a check may stop B in prepare (§3.4's crash table). */
export type PrepareStep = 'journaled' | 'profile' | 'networking' | 'row' | 'grant-saved' | 'grant-stored'

function crash(port: PreparePort, step: PrepareStep): void {
  if (port.crashAt?.(step))
    throw new NetError('internal', 'Stopped for a check.', { details: { reason: 'remote_failed' } })
}

const removed = () =>
  new NetError('forbidden', 'This computer removed that access.', { details: { reason: 'removed' } })

const same = (a: SshRequest, b: PrepareRequest): boolean =>
  a.issuedAt === b.issuedAt &&
  a.joiner === b.joiner &&
  a.joinerName === b.joinerName &&
  (a.selector ?? '') === (b.selector ?? '') &&
  (a.newLabel ?? '') === (b.newLabel ?? '')

/**
 * B's side of `prepare` (1b §3.4 step 4): each step records its result before the next, so a repeat with the same
 * `request_id` resumes at the first unrecorded step, and a request already done answers its stored reply only while
 * its grant still serves. The whole of it runs under the lock of A that A's removal takes too, and it checks the
 * request and A's row again before each thing it records: a removal is never undone.
 */
export async function prepare(port: PreparePort, request: PrepareRequest): Promise<PrepareReply> {
  if (!/^[0-9a-f]{32}$/.test(request.requestId))
    throw new NetError('bad_request', 'Bad request id.', { details: { reason: 'bad_request' } })
  if (!request.selector === !request.newLabel)
    throw new NetError('bad_request', 'Name one profile.', { details: { reason: 'bad_request' } })
  return port.locked(request.joiner, () => prepareLocked(port, request))
}

async function prepareLocked(port: PreparePort, request: PrepareRequest): Promise<PrepareReply> {
  // 1. Journal the request.
  let record = port.requests.get(request.requestId)
  if (!record) {
    if (request.issuedAt < port.now() - port.maxAgeSecs)
      throw new NetError('clock_skew', 'That request expired.', { details: { reason: 'expired' } })
    record = port.requests.add(request, port.now())
    crash(port, 'journaled')
  } else if (!same(record, request))
    throw new NetError('bad_request', 'That request id was used for something else.', {
      details: { reason: 'bad_request' }
    })
  /** The request as recorded now; a removed one ends here. */
  const current = (): SshRequest => {
    const now = port.requests.get(request.requestId)
    if (!now || now.state === 'removed') throw removed()
    return now
  }
  record = current()

  // 2. Profile.
  let profile = record.profile
  if (!profile) {
    if (request.selector) {
      if (!port.hasProfile(request.selector))
        throw new NetError('bad_request', 'That profile is gone.', {
          details: { reason: 'remote_no_endpoint' }
        })
      profile = request.selector
    } else
      profile =
        port.profileTagged(request.requestId) ??
        (await port.createProfile(request.newLabel!, request.requestId))
    current()
    record = port.requests.update(request.requestId, { profile })
    crash(port, 'profile')
  }
  const selector = profile

  {
    // 3. Networking.
    const engine = await port.engine(selector)
    record = current()
    crash(port, 'networking')
    /** A's row is still the one this request writes to, not one a removal has taken. */
    const ours = (key: string) => {
      const state = engine.rowState(key)
      if (state === undefined || !isServingState(state as EnginePeerState)) throw removed()
    }

    if (record.state === 'done') {
      const stored = record.reply as PrepareReply | undefined
      const key = record.rowKey
      const live =
        !!record.grantId &&
        !!key &&
        (await engine.grantLive(record.grantId)) &&
        engine.rowGrant(key) === record.grantId
      if (!stored || !live) {
        port.requests.update(request.requestId, { state: 'removed' })
        throw removed()
      }
      return { ...stored, already: true }
    }

    // 4. Row.
    let key = record.rowKey
    if (!record.row) {
      const row = engine.rowFor(request.joiner)
      if (row?.state === 'removing') {
        // Turned away with nothing done: the removal, which ends every request it finds, is not of this one. A repeat of
        // the request the pairing being removed was made with ends with it.
        if (row.requestId !== request.requestId) port.requests.drop(request.requestId)
        throw new NetError('conflict', 'Busy; try again.', { details: { reason: 'busy' } })
      }
      if (row && row.requestId !== request.requestId && row.grant && (await engine.grantLive(row.grant))) {
        // Any other live row is never overwritten: it is kept, with its grant. The helper hears of this add too: A may
        // have ended the pairing before it, and says so only now.
        const grant = row.account ? row.grant : await engine.grantAdd(request)
        current()
        if (grant === row.grant) {
          await engine.allowSsh?.(row.key)
          record = port.requests.update(request.requestId, { row: 'existing', rowKey: row.key, grantId: grant })
          return done(port, engine, record, selector, true)
        }
        // The pairing ended just before that, so this grant is a new one: the row takes it below.
        record = port.requests.update(request.requestId, { grantId: grant })
      }
      // One row per computer: a row of A without a grant that serves (this computer only used it) takes this one's.
      if (row) key = row.key
      else {
        key = engine.writeOwnRow(request)
        // A crash here leaves the row unrecorded on the request: the repeat finds it by its request id.
        crash(port, 'row')
      }
      record = port.requests.update(request.requestId, { row: 'own', rowKey: key })
    }
    if (record.row === 'existing') return done(port, engine, record, selector, true)

    // 5. Grant: stored on the request, then on the row. A removal that came in meanwhile waits for this lock and
    // then removes the grant by identity and receipt: nothing is recorded over it.
    let grant = record.grantId
    if (!grant) {
      grant = await engine.grantAdd(request)
      crash(port, 'grant-saved')
      current()
      ours(key!)
      record = port.requests.update(request.requestId, { grantId: grant })
      crash(port, 'grant-stored')
    }
    current()
    ours(key!)
    if (engine.rowGrant(key!) !== grant) engine.setRowGrant(key!, grant)

    // 6. Done.
    engine.granted(key!)
    return done(port, engine, current(), selector, false)
  }
}

async function done(
  port: PreparePort,
  engine: PrepareEngine,
  record: SshRequest,
  selector: string,
  existing: boolean
): Promise<PrepareReply> {
  const reply: PrepareReply = {
    identity: engine.identity,
    name: engine.name,
    selector,
    grant_id: record.grantId ?? '',
    existing,
    already: false,
    starts_at_login: await port.startsAtLogin()
  }
  port.requests.update(record.requestId, { state: 'done', reply: { ...reply } })
  return reply
}

/**
 * A removal of A on B (under the removal lock): every open or done request of A for that profile is `removed`, and
 * a grant a request saved before its id was stored is found by identity and receipt and removed first (§3.6).
 */
export async function removeRequestsOf(
  requests: SshRequestStore,
  joiner: string,
  selector: string,
  grants: {
    list(): Promise<Array<{ grant: string; identity: string; receipt?: string }>>
    remove(grant: string): Promise<void>
  }
): Promise<void> {
  const open = requests.live(joiner, selector)
  if (!open.length) return
  if (open.some((request) => !request.grantId)) {
    const ids = new Set(open.map((request) => request.requestId))
    for (const grant of await grants.list())
      if (grant.identity === joiner && grant.receipt && ids.has(grant.receipt))
        await grants.remove(grant.grant)
  }
  for (const request of open) requests.update(request.requestId, { state: 'removed' })
}
