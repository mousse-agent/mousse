import { DomainRpcError } from '../../protocol/domainRegistry'
import type { PersonalCatalogue, PersonalOwnerStream } from '../abilities/personal'

type Catalogue = Awaited<ReturnType<PersonalOwnerStream['list']>>
type Choices = Pick<PersonalCatalogue, 'skills' | 'calendars' | 'enabled'>
type Key = Parameters<PersonalOwnerStream['admit']>[0]
type Lookup =
  | { state: 'absent' | 'pending' | 'conflict' }
  | { state: 'committed'; botId: string; placed?: boolean; placement?: 'pending' | 'refused' }

/** One authenticated profile and live Group membership. Revoke on changes to
 * the binding or permissions. Native rechecks these at commit and delivery. */
export interface NativePersonalSession {
  profileId: string
  groupId: string
  memberId: string
  stay: string
  lifetime: AbortSignal
  methods: readonly string[]
  current(): boolean
  call(method: string, input: unknown, signal: AbortSignal): Promise<unknown>
  /** Current owner-only skills and isolated Group tools, never personal installations. */
  choices(signal: AbortSignal): Promise<Choices>
  /** Authoritative owner journal, including after restart. Absent proves no intent
   * was submitted or remains unresolved. A different digest is a conflict. */
  lookup(key: Pick<Key, 'groupId' | 'opId' | 'digest'>, signal: AbortSignal): Promise<Lookup>
}

function check(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'Personal bot admission could not be confirmed.')
}

const unsentAdds = new WeakSet<object>()
/** True only when `groups.personal.add` failed with `withdrawn` before writing to the client. */
export function isUnsentAdd(error: unknown): boolean {
  return typeof error === 'object' && error !== null && unsentAdds.has(error)
}

function shape(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  const proto = Object.getPrototypeOf(value)
  check(proto === null || proto === Object.prototype)
  for (const key of Reflect.ownKeys(value)) {
    check(typeof key === 'string' && (required.includes(key) || optional.includes(key)))
    const field = Object.getOwnPropertyDescriptor(value, key)
    check(field?.enumerable && 'value' in field)
  }
  check(required.every(key => Object.hasOwn(value, key)))
}

const id = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(v)

/** Validate optional channel-placement fields on add/committed-status replies.
 * `placement` is required when `placed` is false and refused otherwise. */
export function readPlacement(value: Record<string, unknown>): { placed?: boolean; placement?: 'pending' | 'refused' } {
  if (!Object.hasOwn(value, 'placed')) {
    check(!Object.hasOwn(value, 'placement'))
    return {}
  }
  check(typeof value.placed === 'boolean')
  if (value.placed) {
    check(!Object.hasOwn(value, 'placement'))
    return { placed: true }
  }
  check(value.placement === 'pending' || value.placement === 'refused')
  return { placed: false, placement: value.placement }
}

function roster(value: unknown, groupId: string, memberId: string, stay: string) {
  shape(value, ['current', 'groupId', 'rolesVersion', 'snapshotId', 'owner', 'groupOwner', 'members', 'roles', 'joined'])
  const { rolesVersion, snapshotId, groupOwner } = value
  check(value.current === true && value.groupId === groupId && value.owner === stay && id(groupOwner))
  check(typeof rolesVersion === 'number' && Number.isSafeInteger(rolesVersion) && rolesVersion >= 0 && hash(snapshotId))
  check(Array.isArray(value.members) && Array.isArray(value.roles) && Array.isArray(value.joined))
  const members = Array.from(value.members, (member: unknown) => {
    shape(member, ['memberId', 'stay'], ['guest', 'admin'])
    check(id(member.memberId) && id(member.stay))
    check(!('guest' in member) || typeof member.guest === 'boolean')
    check(!('admin' in member) || typeof member.admin === 'boolean')
    return { memberId: member.memberId, stay: member.stay,
      ...(typeof member.guest === 'boolean' && { guest: member.guest }),
      ...(typeof member.admin === 'boolean' && { admin: member.admin }) }
  })
  const stays = new Map(members.map(m => [m.stay, m.memberId]))
  check(stays.size === members.length && new Set(stays.values()).size === members.length &&
    stays.get(stay) === memberId && stays.has(groupOwner))
  const roles = Array.from(value.roles, (role: unknown) => {
    shape(role, ['id', 'joins'])
    check(id(role.id) && Array.isArray(role.joins))
    const roleId = role.id
    const joins = Array.from(role.joins, (join: unknown) => {
      shape(join, ['role', 'stay', 'joinId'])
      check(join.role === roleId && id(join.stay) && stays.has(join.stay) && hash(join.joinId))
      return { role: roleId, stay: join.stay, joinId: join.joinId }
    })
    check(new Set(joins.map(j => j.stay)).size === joins.length && new Set(joins.map(j => j.joinId)).size === joins.length)
    return { id: roleId, joins }
  })
  check(new Set(roles.map(r => r.id)).size === roles.length)
  const joined = Array.from(value.joined, (bot: unknown) => { check(token(bot)); return bot })
  check(new Set(joined).size === joined.length)
  return { snapshotId, catalogue: {
    current: true, groupId, rolesVersion, nativeSnapshotId: snapshotId, owner: stay, groupOwner, members, roles, joined
  } }
}

export function nativePersonal(session: NativePersonalSession): PersonalOwnerStream {
  const { profileId, groupId, memberId, stay, lifetime } = session
  const listing = 'groups.personal.list'
  const adding = 'groups.personal.add'
  const methods = new Set(session.methods)
  function live(write: boolean) {
    check(profileId && id(groupId) && id(memberId) && id(stay) && !lifetime.aborted &&
      session.lifetime === lifetime && session.profileId === profileId && session.groupId === groupId &&
      session.memberId === memberId && session.stay === stay && session.current() === true)
    check(methods.has(listing) && session.methods.includes(listing) &&
      (!write || (methods.has(adding) && session.methods.includes(adding))), 'not_available')
  }

  async function snapshot(write: boolean) {
    live(write)
    const raw = await session.call(listing, { groupId }, lifetime)
    live(write)
    const { snapshotId, catalogue } = roster(raw, groupId, memberId, stay)
    const { skills, calendars, enabled } = await session.choices(lifetime)
    live(write)
    check(Array.isArray(skills) && Array.isArray(calendars) && Array.isArray(enabled))
    return { snapshotId, catalogue: { ...catalogue, ...structuredClone({ skills, calendars, enabled }) } satisfies Catalogue }
  }

  async function admit(key: Key, build: Parameters<PersonalOwnerStream['admit']>[1]) {
    const { channelId, mousseBotId, opId, digest } = key
    const prior = await session.lookup({ groupId, opId, digest }, lifetime)
    live(true)
    if (prior?.state === 'committed') {
      shape(prior, ['state', 'botId'], ['placed', 'placement'])
      check(id(prior.botId))
      return { botId: prior.botId, ...readPlacement(prior) }
    }
    shape(prior, ['state'])
    check(prior.state !== 'conflict', 'id_conflict')
    check(prior.state === 'absent')
    const { snapshotId, catalogue } = await snapshot(true)
    live(true)
    // build checks the desktop digest over this catalogue plus the local bots.
    // The native digest binds the underlying signed roster and is never substituted for it.
    const { rolesVersion } = catalogue
    const admission = build(catalogue)
    check(admission.owner === stay)
    live(true)
    let reply: unknown
    try {
      reply = await session.call(adding, {
        groupId, channelId, mousseBotId, opId, snapshotId, rolesVersion, digest, admission
      }, lifetime)
    } catch (error) {
      if (error instanceof DomainRpcError && error.code === 'withdrawn') {
        const wrapped = new DomainRpcError('cannot_check', 'Personal bot admission could not be confirmed.')
        unsentAdds.add(wrapped)
        throw wrapped
      }
      throw error
    }
    live(true)
    shape(reply, ['botId'], ['placed', 'placement'])
    check(id(reply.botId))
    return { botId: reply.botId, ...readPlacement(reply) }
  }

  async function guarded<T>(write: boolean, run: () => Promise<T>): Promise<T> {
    try {
      live(write)
      const result = await run()
      live(write)
      return result
    } catch (error) {
      if (error instanceof DomainRpcError && isUnsentAdd(error)) throw error
      let code = 'cannot_check'
      try {
        live(write)
        if (error instanceof DomainRpcError && ['stale_revision', 'access_denied', 'not_available',
          'invalid_params', 'id_conflict', 'uncertain'].includes(error.code)) code = error.code
      } catch { /* Never relay a late native error into a different session. */ }
      throw new DomainRpcError(code, 'Personal bot admission could not be confirmed.')
    }
  }

  const pending = new Map<string, { digest: string; result: Promise<Awaited<ReturnType<PersonalOwnerStream['admit']>>> }>()
  return {
    list: group => guarded(false, async () => {
      check(group === groupId, 'access_denied')
      return (await snapshot(false)).catalogue
    }),
    admit: (key, build) => guarded(true, async () => {
      check(key.groupId === groupId && id(key.channelId) && token(key.mousseBotId) &&
        token(key.opId) && hash(key.snapshotId) && hash(key.digest), 'invalid_params')
      const { opId, digest } = key
      const active = pending.get(opId)
      if (active) {
        check(active.digest === digest, 'id_conflict')
        return active.result
      }
      const result = admit(key, build)
      pending.set(opId, { digest, result })
      try { return await result } finally { pending.delete(opId) }
    })
  }
}
