import { isDeepStrictEqual } from 'node:util'
import type { GroupPermissionCalls, GroupRequest } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { exactCall, fields } from '../abilities/inputs'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'

export const requestMethods = [
  'groups.requests.list',
  'groups.requests.cancel',
  'groups.requests.confirm',
  'groups.requests.mine'
] as const

type Method = (typeof requestMethods)[number]
type List = GroupPermissionCalls['groups.requests.list'][0]
type Session = {
  lifetime: AbortSignal
  methods: readonly string[]
  call(method: string, input: unknown, signal: AbortSignal): Promise<unknown>
}

function fail(code = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Group request unavailable')
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) fail()
}

// Accept only data fields of the public projection, including on nested objects.
function shape(value: unknown, required: string[], optional: string[] = []) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value))
  const proto = Object.getPrototypeOf(value)
  requireValid(proto === null || proto === Object.prototype)
  for (const key of Reflect.ownKeys(value)) {
    requireValid(typeof key === 'string' && (required.includes(key) || optional.includes(key)))
    const field = Object.getOwnPropertyDescriptor(value, key)
    requireValid(field?.enumerable && 'value' in field && field.value !== undefined)
  }
  requireValid(required.every(key => Object.hasOwn(value, key)))
}

function dense(value: unknown) {
  requireValid(Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1)
  for (let i = 0; i < value.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, i)
    requireValid(field?.enumerable && 'value' in field)
  }
}

function id(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

function visible(value: unknown) {
  return typeof value === 'string' && !!value.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
}

function prompt(p: NonNullable<GroupRequest['confirm']>, passing: boolean) {
  shape(p, ['digest', 'ability', 'input', 'receivers', 'expires', 'as', ...(passing ? ['toBotId'] : [])])
  requireValid(typeof p.digest === 'string' && /^[a-f0-9]{64}$/.test(p.digest))
  requireValid(Number.isSafeInteger(p.expires) && p.expires > Date.now())
  requireValid(p.as === 'asker' || (!passing && p.as === 'resource_owner'))
  dense(p.receivers)
  if (passing) requireValid(id(p.toBotId) && p.receivers.length > 0)
  const seen = new Set<string>()
  for (const receiver of p.receivers) {
    shape(receiver, ['memberId', 'name', 'why'], ['botId'])
    const { memberId, name, why, botId } = receiver
    requireValid(id(memberId) && !seen.has(memberId) && visible(name))
    requireValid(['you', 'started', 'chosen', 'member', 'bot_owner', 'runs_computer', 'group_owner'].includes(why))
    if (botId !== undefined) requireValid(id(botId) && (!passing || botId === p.toBotId))
    seen.add(memberId)
  }

  dense(p.input)
  requireValid(p.input.length > 0)
  for (const item of p.input) {
    shape(item, ['label', 'value'])
    requireValid(visible(item.label) && visible(item.value))
  }
  const { input, ability } = p
  if (ability === 'create_event' || ability === 'free_busy') {
    requireValid(passing || ability === 'create_event')
    const resource = input[0].value
    const time = { start: Date.parse(input[1]?.value), end: Date.parse(input[2]?.value) }
    // Compare the full signed order, including every repeated Invite field.
    const call = exactCall(ability === 'create_event'
      ? { ability, resource, input: { ...time, title: input[3]?.value, invitees: input.slice(4).map(item => item.value) } }
      : { ability, resource, input: time })
    requireValid(isDeepStrictEqual(input, fields(call)))
  } else if (ability === 'deploy') {
    requireValid(input.filter(item => item.label === 'target').length === 1)
  } else {
    requireValid(passing && ['calendar_details', 'files', 'project_status'].includes(ability))
  }
}

function projection(row: GroupRequest, scope: List) {
  shape(row, ['groupId', 'channelId', 'requestId', 'version', 'messageId', 'botId', 'askerId', 'state', 'can'],
    ['conversationId', 'notice', 'opens', 'owner', 'confirm'])
  requireValid(row.groupId === scope.groupId && row.channelId === scope.channelId &&
    row.conversationId === scope.conversationId)
  requireValid(id(row.askerId) && id(row.messageId) && id(row.botId))
  requireValid(typeof row.requestId === 'string' && /^[a-zA-Z0-9_:.-]{1,128}$/.test(row.requestId))
  requireValid(Number.isSafeInteger(row.version) && row.version >= 0)
  dense(row.can)
  const { state, notice, confirm, opens, owner, can } = row
  requireValid((state === 'notice') === (notice !== undefined))
  if (owner !== undefined) {
    requireValid(id(owner) && (notice === 'waiting_for_owner' ||
      (owner !== row.askerId && (notice === 'refused' || notice === 'too_many' || notice === 'no_answer'))))
  }
  if (opens !== undefined) requireValid(id(opens) && (notice === 'answered_privately' || notice === 'may_have_run'))
  if (confirm !== undefined) requireValid(notice === 'confirm_action' || notice === 'confirm_passing_on')

  function only(action?: GroupRequest['can'][number]) {
    requireValid(action ? can.length === 1 && can[0] === action : can.length === 0)
  }
  switch (notice) {
    case undefined:
      if (state === 'waiting' || state === 'working') return only(can.length ? 'cancel' : undefined)
      requireValid(state === 'done' || state === 'cancelled')
      return only()
    case 'confirm_action':
    case 'confirm_passing_on':
      requireValid(confirm)
      prompt(confirm, notice === 'confirm_passing_on')
      return only('confirm')
    case 'answered_privately':
    case 'may_have_run':
      return only(opens ? 'open_place' : undefined)
    case 'steered_without_right':
      return only(can.length ? 'do_this_myself' : undefined)
    case 'waiting_for_owner':
      requireValid(owner)
      return only('cancel')
    case 'bot_away':
      return only('cancel')
    case 'other_reader_not_allowed':
      return only('ask_privately')
    case 'refused':
    case 'no_answer':
    case 'too_many':
    case 'cannot_check':
      return only()
    default:
      fail()
  }
}

/** The scoped native client verifies the actor and filters before delivery. It must
 * atomically compare the current signed prompt, digest and expiry, and replay only
 * the same actor's exact operation. Never retry an uncertain action here. */
export function nativeRequestHandlers(groupId: string, session: Session): GroupPermissionHandlers {
  const { lifetime } = session
  if (!id(groupId) || lifetime.aborted || !Array.isArray(session.methods)) return {}
  const offered = new Set(session.methods)
  function bind<M extends Method>(method: M) {
    return async (params: GroupPermissionCalls[M][0], signal?: AbortSignal) => {
      try {
        const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime
        function current() {
          if (active.aborted || session.lifetime !== lifetime || !offered.has(method) ||
              !session.methods.includes(method)) fail()
        }
        current()
        requireValid(validPermissionInput(method, params) && params.groupId === groupId)
        const input = structuredClone(params)
        if (method === 'groups.requests.mine' && 'requestId' in input && input.requestId === input.opId)
          fail('not_available')
        const result = await session.call(method, structuredClone(input), active)
        current()
        if (method === 'groups.requests.list') {
          shape(result, ['requests'])
          const { requests } = result as { requests: GroupRequest[] }
          dense(requests)
          const seen = new Set<string>()
          for (const row of requests) {
            projection(row, input as List)
            requireValid(!seen.has(row.requestId))
            seen.add(row.requestId)
          }
          const answer = structuredClone({ requests })
          const now = Date.now()
          requireValid(answer.requests.every(row => !row.confirm || row.confirm.expires > now))
          current()
          return answer as GroupPermissionCalls[M][1]
        }
        shape(result, [])
        return {} as GroupPermissionCalls[M][1]
      } catch (error) {
        if (!signal?.aborted && !lifetime.aborted && session.lifetime === lifetime &&
          Array.isArray(session.methods) && session.methods.includes(method) &&
          error instanceof DomainRpcError && ['stale_revision', 'not_available', 'id_conflict', 'approval_void'].includes(error.code))
          fail(error.code)
        fail()
      }
    }
  }
  const handlers: GroupPermissionHandlers = {}
  for (const method of requestMethods) {
    if (offered.has(method)) Object.assign(handlers, { [method]: bind(method) })
  }
  return handlers
}
