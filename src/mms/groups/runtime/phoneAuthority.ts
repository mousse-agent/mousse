import { createHash } from 'node:crypto'
import type { PhoneBotState } from '../../../shared/groupPermissions'
import { DomainRpcError, type BridgeCaller } from '../../protocol/domainRegistry'

/** From the current paired connection and verified owner session, never the request body. */
export interface PhoneEvidence {
  node: string
  user: string
  kind: string
  device: string
  pairing: string
  period: string
  computer: string
  profileId: string
  login: string
  groupId: string
  memberId: string
  stay: string
  signer: string
}

function unavailable(): never {
  throw new DomainRpcError('not_available', 'This request is unavailable.')
}

function digest(...fields: string[]) {
  if (fields.some(field => typeof field !== 'string' || !field)) unavailable()
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** Only for direct device calls. Re-read authority on both sides of every asynchronous step. */
export function phoneAuthority(caller: BridgeCaller, read: () => PhoneEvidence | undefined, routedAgent: boolean) {
  if (routedAgent !== false || caller.fullControl !== true || caller.starter !== caller.node) unavailable()
  function current() {
    let e: PhoneEvidence | undefined
    try { e = read() } catch { unavailable() }
    if (!e || e.kind !== 'phone' || e.node !== caller.node || e.user !== caller.user ||
        !/^[a-f0-9]{32}$/.test(e.period)) unavailable()
    // The stable identity lets native reject an old ID after reauthorization without
    // disclosing the earlier result or confusing it with a different phone's ID.
    const deviceId = digest('groups-phone-device-v1', e.computer, e.device)
    const binding = digest('groups-phone-request-v1', deviceId, e.profileId, e.node, e.user,
      e.pairing, e.period, e.login, e.groupId, e.memberId, e.stay, e.signer)
    return { deviceId, binding, groupId: e.groupId, memberId: e.memberId, stay: e.stay }
  }
  const initial = current()
  function check() {
    if (current().binding !== initial.binding) unavailable()
  }
  return {
    ...initial, check,
    async run<T>(step: () => Promise<T>): Promise<T> {
      check()
      try {
        return await step()
      } finally {
        check()
      }
    }
  }
}

type Authority = ReturnType<typeof phoneAuthority>
type JournalCall = (method: string, input: Record<string, string>) => Promise<unknown>
type Reservation = PhoneBotState & { expires?: number }
const token = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(value)

/** The routed caller has no confirm operation. Only local system consent may authorize that step. */
export function phoneJournal(auth: Authority, call: JournalCall) {
  const scope = { phoneIdentity: auth.deviceId, binding: auth.binding, groupId: auth.groupId }
  async function request(verb: 'reserve' | 'end', fields: Record<string, string>): Promise<Reservation> {
    try {
      const raw = await auth.run(() => call('groups.personal.phone.' + verb, { ...scope, ...fields }))
      auth.check()
      const result = phoneOutcome(raw)
      if (result.state !== 'confirm_on_computer') return result
      const expires = raw && typeof raw === 'object' && 'expires' in raw ? raw.expires : undefined
      if (verb !== 'reserve' || typeof expires !== 'number' || !Number.isSafeInteger(expires) ||
          expires <= Date.now() || expires > Date.now() + 600000) return { state: 'unknown' }
      return { state: 'confirm_on_computer', expires }
    } catch (error) {
      auth.check()
      if (error instanceof DomainRpcError && error.code === 'not_available') unavailable()
      if (error instanceof DomainRpcError && error.code === 'earlier_access')
        throw new DomainRpcError('earlier_access', 'This request belongs to an earlier period of access.')
      if (verb === 'reserve' && error instanceof DomainRpcError && ['limit', 'id_conflict'].includes(error.code))
        throw new DomainRpcError(error.code, 'Could not queue that request.')
      return { state: 'unknown' }
    }
  }
  return {
    async pending() {
      const reply = await auth.run(() => call('groups.personal.phone.pending', { ...scope }))
      auth.check()
      if (!reply || typeof reply !== 'object' || !('pending' in reply) ||
          Object.keys(reply).some(key => key !== 'pending') ||
          !Array.isArray(reply.pending) || reply.pending.length > 3) unavailable()
      const ids = new Set<string>()
      const bots = new Set<string>()
      return reply.pending.map(row => {
        if (!row || !token(row.opId) || !token(row.mousseBotId) || ids.has(row.opId) || bots.has(row.mousseBotId))
          unavailable()
        ids.add(row.opId)
        bots.add(row.mousseBotId)
        return { opId: row.opId as string, mousseBotId: row.mousseBotId as string }
      })
    },
    reserve: (opId: string, mousseBotId: string, digest: string) => request('reserve', { opId, mousseBotId, digest }),
    end: (opId: string, reason: 'declined' | 'unconfirmed' | 'stale' | 'lost' | 'expired') => request('end', { opId, reason }),
    status: (opId: string) => phoneStatus(auth, opId, call)
  }
}

/** Only the native transaction can decide whether a delayed add or the exclusion won. */
export async function phoneStatus(
  auth: Authority,
  opId: string,
  call: JournalCall
): Promise<PhoneBotState> {
  const key = { phoneIdentity: auth.deviceId, binding: auth.binding, groupId: auth.groupId, opId }
  try {
    const reply = await auth.run(() => call('groups.personal.phone.status', { ...key }))
    auth.check()
    if (reply && typeof reply === 'object' && 'state' in reply && reply.state === 'absent') {
      const result = await auth.run(() => call('groups.personal.phone.expire', { ...key }))
      auth.check()
      return phoneOutcome(result)
    }
    return phoneOutcome(reply)
  } catch (error) {
    auth.check()
    if (error instanceof DomainRpcError && error.code === 'earlier_access')
      throw new DomainRpcError('earlier_access', 'This request belongs to an earlier period of access.')
    if (error instanceof DomainRpcError && error.code === 'not_available') unavailable()
    return { state: 'unknown' }
  }
}

/** Status may also contain a private queue. Return only the requested operation's result. */
export function phoneOutcome(raw: unknown): PhoneBotState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'unknown' }
  const { state, botId, reason } = raw as Record<string, unknown>
  if (state === 'confirm_on_computer' || state === 'adding') return { state }
  if (state === 'added' && typeof botId === 'string' && /^[a-f0-9]{32}$/.test(botId)) return { state, botId }
  if (state === 'refused') {
    if (reason === 'expired') return { state, code: 'expired' }
    if (reason === 'declined' || reason === 'unconfirmed' || reason === 'lost') return { state, code: 'not_confirmed' }
    if (reason === 'stale') return { state, code: 'stale_revision' }
    if (reason === 'revoked' || reason === 'abandoned') return { state, code: 'not_available' }
  }
  return { state: 'unknown' }
}
