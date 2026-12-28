import type { BotRights, GroupPermissionCalls, GroupRoles, RightHolder } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'

/** Bound by the composition to one verified profile and Group. Native checks authority at commit.
 * current rechecks the binding and features and reads active Group bots at the returned revision. */
export interface RoleRuntime {
  groupId: string
  roles: boolean
  rights: boolean
  /** When native advertises individual operations, a read grant need not include edits. */
  methods?: readonly string[]
  /** The original binding may end even when a replacement has the same revision. */
  still(): boolean
  /** The same Group, authorized anew, on the same live watch. Undefined when that watch is gone: nothing goes on without it. */
  renew?(signal?: AbortSignal): Promise<RoleRuntime | undefined>
  call(method: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  current(signal?: AbortSignal): Promise<{
    revision: string
    botIds: readonly string[]
    role: 'owner' | 'admin' | 'member' | undefined
  }>
}

function fail(code: string): never {
  throw new DomainRpcError(code, 'Group permissions could not be confirmed.')
}

function fields<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (proto === null || proto === Object.prototype) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key)
      return field?.enumerable && 'value' in field
    })
}

function unique(to: RightHolder[]) {
  const ids = to.map(h => h.kind === 'everyone' ? h.kind : h.kind === 'role' ? 'role:' + h.roleId : 'person:' + h.memberId)
  return new Set(ids).size === ids.length
}

function readRoles(value: unknown, groupId: string): GroupRoles {
  if (!fields(value, 'groupId', 'version', 'roles', 'canEdit') || value.groupId !== groupId ||
      typeof value.canEdit !== 'boolean' || !Array.isArray(value.roles) ||
      typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 0) fail('cannot_check')
  const seen = new Set<string>()
  const roles = []
  for (const role of value.roles) {
    if (!fields(role, 'roleId', 'name', 'memberIds')) fail('cannot_check')
    // Reuse the exact native ID, name and member selection rules used for edits.
    const edit = { ...role, groupId, expectedVersion: value.version, opId: 'check' }
    if (!validPermissionInput('groups.roles.save', edit) || !edit.roleId || seen.has(edit.roleId)) fail('cannot_check')
    seen.add(edit.roleId)
    roles.push({ roleId: edit.roleId, name: edit.name, memberIds: edit.memberIds })
  }
  return { groupId, version: value.version, canEdit: value.canEdit, roles }
}

function readRights(value: unknown, groupId: string, botId: string): BotRights & { set: boolean } {
  if (!fields(value, 'groupId', 'botId', 'version', 'personal', 'groupOwner', 'canEdit', 'abilities', 'set') ||
      value.groupId !== groupId || value.botId !== botId || value.personal !== false ||
      typeof value.canEdit !== 'boolean' || typeof value.set !== 'boolean' ||
      typeof value.groupOwner !== 'string' || !/^[a-f0-9]{32}$/.test(value.groupOwner) ||
      !Array.isArray(value.abilities)) fail('cannot_check')
  if (!value.canEdit && value.abilities.length === 0) {
    if (typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 0) fail('cannot_check')
    return { groupId, botId, groupOwner: value.groupOwner, version: value.version, personal: false,
      canEdit: false, set: value.set, about: '', skills: [], agreements: [], abilities: [] }
  }
  if (!value.canEdit && !value.set) fail('cannot_check')
  if (value.abilities.length !== 1) fail('cannot_check')
  const a = value.abilities[0]
  if (!fields(a, 'abilityId', 'kind', 'version', 'to') || a.kind !== 'answer' || a.abilityId !== 'answer' ||
      a.version !== 1) fail('cannot_check')
  const edit = {
    groupId, botId, expectedVersion: value.version, opId: 'check', about: '', skills: [],
    abilities: [{ abilityId: a.abilityId, version: a.version, to: a.to }]
  }
  if (!validPermissionInput('groups.rights.save', edit)) fail('cannot_check')
  const to = edit.abilities[0].to
  if (!unique(to) || ((!value.set || !value.canEdit) && to.length)) fail('cannot_check')
  return {
    groupId, botId, version: edit.expectedVersion, personal: false, groupOwner: value.groupOwner,
    set: value.set, canEdit: value.canEdit, about: '', skills: [], agreements: [],
    abilities: [{
      abilityId: 'answer', version: 1, kind: 'answer', to,
      name: 'Answer questions', about: 'Answer a mention in the channel.'
    }]
  }
}

type Method = 'groups.roles.list' | 'groups.roles.save' | 'groups.roles.remove' | 'groups.rights.read' | 'groups.rights.save'

/** A change is told as a revision and as its kind, and somebody else's may come between. */
const RENEWALS = 4

export function createRoleHandlers(runtime: RoleRuntime): GroupPermissionHandlers {
  /**
   * The word that a change was made, also this person's own, ends the binding it was sent under, mostly before its answer
   * is here. The very same operation is then finished under a new one: the server answers it with its first receipt, and
   * everything that decides what may be shown is checked anew. A lost watch, or any other failure, is not taken further.
   */
  async function request(method: Method, input: GroupPermissionCalls[Method][0], signal?: AbortSignal): Promise<GroupRoles | BotRights> {
    let now = runtime
    for (let left = RENEWALS; ; left--) {
      try {
        return await requestOnce(now, method, input, signal)
      } catch (error) {
        if (!left || !('opId' in input) || signal?.aborted || now.still() ||
            !(error instanceof DomainRpcError) || !['cannot_check', 'unavailable'].includes(error.code)) throw error
        const next = await runtime.renew?.(signal).catch(() => undefined)
        if (!next || signal?.aborted || (next.methods && !next.methods.includes(method))) fail('cannot_check')
        now = next
      }
    }
  }
  async function requestOnce(runtime: RoleRuntime, method: Method, input: GroupPermissionCalls[Method][0], signal?: AbortSignal): Promise<GroupRoles | BotRights> {
    const { groupId } = runtime
    if (!validPermissionInput(method, input) || input.groupId !== groupId) fail('invalid_params')
    const copy = structuredClone(input)
    let params: Record<string, unknown> = copy
    if ('abilities' in copy) {
      const [a] = copy.abilities
      if (copy.about !== '' || copy.skills.length || copy.privateAnswers !== undefined ||
          copy.abilities.length !== 1 || a.abilityId !== 'answer' || a.version !== 1 ||
          a.scope !== undefined || a.alone !== undefined) fail('not_available')
      if (!unique(a.to)) fail('invalid_params')
      const { botId, expectedVersion, opId, abilities } = copy
      params = { groupId, botId, expectedVersion, opId, abilities }
    }
    function check() {
      if (signal?.aborted) fail('unavailable')
      if (!runtime.still()) fail('cannot_check')
    }
    check()
    let reply: unknown
    try {
      reply = await runtime.call(method, params, signal)
    } catch (error) {
      if (!('opId' in copy) || !(error instanceof DomainRpcError) ||
          !['unavailable', 'uncertain'].includes(error.code)) throw error
      check()
      const { opId } = copy
      const status = await runtime.call('groups.commands.status', { groupId, opId }, signal)
      check()
      if (!fields(status, 'opId', 'state', 'result') || status.opId !== opId || status.state !== 'committed')
        fail('uncertain')
      // Status proves a commit but not which input. Only native can match the request digest.
      reply = await runtime.call(method, params, signal)
    }
    check()
    const result = 'botId' in copy ? readRights(reply, groupId, copy.botId) : readRoles(reply, groupId)
    if ('expectedVersion' in copy && (result.version <= copy.expectedVersion || ('set' in result && !result.set)))
      fail('cannot_check')
    try {
      const current = await runtime.current(signal)
      check()
      if ('botId' in result && !current.botIds.includes(result.botId)) fail('stale_revision')
      if (current.revision === String(result.version)) {
        // Native receipts describe the writer at commit. The current Group role
        // controls disclosure, even when the caller owns or runs this bot.
        if (current.role === 'member') {
          if (!('botId' in result)) return { ...result, canEdit: false }
          if (result.canEdit) fail('cannot_check')
        } else if (current.role !== 'owner' && current.role !== 'admin') {
          fail('cannot_check')
        }
        return result
      }
      if (!('opId' in copy) || BigInt(current.revision) <= BigInt(result.version)) fail('stale_revision')

      // A later change overtook the receipt. Read once, without repeating the write.
      const read = 'botId' in copy ? 'groups.rights.read' : 'groups.roles.list'
      if (runtime.methods && !runtime.methods.includes(read)) fail('cannot_check')
      const fresh = await requestOnce(runtime, read, 'botId' in copy ? { groupId, botId: copy.botId } : { groupId }, signal)
      check()
      if (BigInt(fresh.version) < BigInt(current.revision)) fail('cannot_check')
      return fresh
    } catch (error) {
      // A failure after commit must keep the original operation ID available for retry.
      if ('opId' in copy) fail('cannot_check')
      throw error
    }
  }

  const handlers: GroupPermissionHandlers = {}
  if (runtime.roles) {
    for (const method of ['groups.roles.list', 'groups.roles.save', 'groups.roles.remove'] as const)
      handlers[method] = (input: GroupPermissionCalls[typeof method][0], signal?: AbortSignal) =>
        request(method, input, signal) as Promise<GroupRoles>
  }
  if (runtime.rights) {
    handlers['groups.rights.read'] = (input, signal) => request('groups.rights.read', input, signal) as Promise<BotRights>
    handlers['groups.rights.save'] = (input, signal) => request('groups.rights.save', input, signal) as Promise<BotRights>
  }
  if (runtime.methods) {
    for (const method of Object.keys(handlers) as Method[])
      if (!runtime.methods.includes(method)) delete handlers[method]
  }
  return handlers
}
