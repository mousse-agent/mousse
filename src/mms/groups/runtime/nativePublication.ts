import { isDeepStrictEqual } from 'node:util'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { freeBusy } from '../abilities/calendar'
import type { Fence } from '../abilities/execute'
import { digest, exactCall } from '../abilities/inputs'
import type { AbilityMessage, AbilityTransport } from '../abilities/publication'
import type { ActionJournal, ActionRecord } from '../abilities/reservations'

export const publicationMethods = [
  'groups.owner.journal.read',
  'groups.owner.journal.append',
  'groups.owner.publication.lookup',
  'groups.owner.publication.commit'
] as const

type Session = {
  lifetime: AbortSignal
  methods: readonly string[]
  call(method: string, input: unknown, signal: AbortSignal): Promise<unknown>
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new DomainRpcError('cannot_check', 'Group delivery unavailable')
}

function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(
    value &&
      typeof value === 'object' &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
  check(Reflect.ownKeys(value).length === keys.length)
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    check(field?.enumerable && 'value' in field && field.value !== undefined)
  }
}

function token(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    Buffer.byteLength(value) <= 256 &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  )
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function event(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value)
}

function record(value: unknown): ActionRecord {
  check(value && typeof value === 'object')
  const finished = Object.hasOwn(value, 'eventId')
  exact(value, finished ? ['digest', 'attempt', 'eventId'] : ['digest', 'attempt'])
  const { digest, attempt, eventId } = value
  check(hash(digest) && token(attempt))
  if (!finished) return { digest, attempt }
  check(event(eventId))
  return { digest, attempt, eventId }
}

function identities(values: readonly string[]) {
  check(
    Array.isArray(values) &&
      values.length &&
      Array.from(values).every(token) &&
      new Set(values).size === values.length
  )
}

function validateMessage(fence: Fence, message: AbilityMessage) {
  const { route, group, requestId, step, audienceVersion, sourceVersion, rightsVersion } = fence
  if (message.kind === 'pass') {
    exact(message, ['kind', 'to', 'call', 'confirmed'])
    const { to, call, confirmed } = message
    check(isDeepStrictEqual(route.botIds, [to]) && isDeepStrictEqual(call, exactCall(call)))
    check(Array.isArray(confirmed) && confirmed.length <= 1)
    for (const proof of confirmed) {
      identities(proof.receivers)
      check(token(proof.by) && Number.isSafeInteger(proof.expires) && proof.expires > Date.now())
      check(isDeepStrictEqual(new Set(proof.receivers), new Set(route.readers)))
      check(
        isDeepStrictEqual(proof, {
          by: proof.by,
          request: requestId,
          step,
          do: 'pass',
          bot: to,
          ability: call.ability,
          resource: call.resource,
          input: digest(call),
          receivers: proof.receivers,
          audienceVersion,
          rightsVersion,
          sourceVersion,
          expires: proof.expires
        })
      )
    }
    return
  }
  check(message.kind === 'answer' || message.kind === 'result')
  const item = message.kind === 'answer' ? message.result.item : message.item
  exact(item, ['id', 'group', 'place', 'readers', 'from'])
  check(
    token(item.id) &&
      item.group === group &&
      item.place === route.place &&
      isDeepStrictEqual(item.readers, route.readers) &&
      Array.isArray(item.from)
  )
  for (const origin of item.from) {
    exact(origin, ['right', 'ability', 'resource'])
    check(token(origin.right) && token(origin.ability) && token(origin.resource))
  }
  if (message.kind === 'answer') {
    exact(message, ['kind', 'result'])
    exact(message.result, ['text', 'item'])
    check(
      item.id === requestId && typeof message.result.text === 'string' && message.result.text.trim()
    )
  } else {
    exact(message, ['kind', 'data', 'item'])
    const { data } = message
    if ('eventId' in data) {
      exact(data, ['eventId'])
      check(event(data.eventId))
    } else {
      exact(data, ['slots'])
      const { slots } = data
      check(Array.isArray(slots) && slots.length)
      const window = { start: slots[0].start, end: slots[slots.length - 1].end }
      check(
        isDeepStrictEqual(
          slots,
          freeBusy(
            window,
            slots.filter((slot) => slot.state === 'busy')
          )
        )
      )
    }
  }
}

/** One verified dispatch. Native rechecks the signed step and destination at commit.
 * Recovery belongs to reservations/publication, never to a second write here. */
export function nativePublication(
  signed: Fence,
  session: Session
): {
  journal: ActionJournal
  transport: AbilityTransport
} {
  const fence = structuredClone(signed)
  const { group, requestId, step, route } = fence
  exact(fence, [
    'group',
    'requestId',
    'step',
    'route',
    'audienceVersion',
    'rightsVersion',
    'sourceVersion'
  ])
  check(
    token(group) &&
      token(requestId) &&
      token(step) &&
      token(fence.sourceVersion) &&
      token(fence.rightsVersion) &&
      Number.isSafeInteger(fence.audienceVersion) &&
      fence.audienceVersion >= 0
  )
  exact(route, [
    'do',
    'place',
    'readers',
    'botIds',
    ...(Object.hasOwn(route, 'quote') ? ['quote'] : [])
  ])
  check(
    route.do === 'go' &&
      token(route.place) &&
      route.place !== 'new private' &&
      (route.quote === undefined || typeof route.quote === 'string')
  )
  identities(route.readers)
  identities(route.botIds)
  const { lifetime } = session
  const dispatch = session.call.bind(session)
  function current() {
    check(
      lifetime &&
        !lifetime.aborted &&
        session.lifetime === lifetime &&
        Array.isArray(session.methods) &&
        publicationMethods.every((method) => session.methods.includes(method))
    )
  }
  current()
  async function call(method: (typeof publicationMethods)[number], input: unknown) {
    current()
    try {
      return await dispatch(method, input, lifetime)
    } catch {
      throw new DomainRpcError('cannot_check', 'Group delivery unavailable')
    }
  }

  const action = digest(['group-action', group, requestId])
  const key = (kind: string) => digest(['group-ability', group, requestId, step, kind])
  const operations = new Set(['answer', 'result', 'pass', 'reply'].map(key))
  function receipt(value: unknown, opId: string) {
    exact(value, ['opId', 'commitment'])
    check(value.opId === opId && hash(value.commitment))
    return { opId, commitment: value.commitment }
  }
  return {
    journal: {
      async read(id) {
        check(id === action)
        const reply = await call('groups.owner.journal.read', { groupId: group, id })
        current()
        if (reply && typeof reply === 'object' && Object.hasOwn(reply, 'record')) {
          exact(reply, ['record'])
          return record(reply.record)
        }
        exact(reply, [])
        return undefined
      },
      async append(id, expected, next) {
        check(id === action)
        const after = record(next)
        const before = expected === undefined ? undefined : record(expected)
        if (before) {
          check(
            !before.eventId &&
              after.eventId &&
              before.attempt === after.attempt &&
              before.digest === after.digest
          )
        } else check(!after.eventId)
        const reply = await call('groups.owner.journal.append', {
          groupId: group,
          id,
          ...(before && { expected: before }),
          next: after
        })
        current()
        exact(reply, ['accepted'])
        check(typeof reply.accepted === 'boolean')
        return reply.accepted
      }
    },
    transport: {
      async lookup(groupId, opId) {
        check(groupId === group && operations.has(opId))
        const reply = await call('groups.owner.publication.lookup', { groupId, opId })
        current()
        return reply === 'unknown' || reply === 'absent' ? reply : receipt(reply, opId)
      },
      async commit(input) {
        const body = structuredClone(input)
        const { message, opId, commitment } = body
        const pass = message.kind === 'pass'
        exact(body, ['opId', 'commitment', 'fence', 'message', ...(pass ? [] : ['legacyOpId'])])
        check(
          isDeepStrictEqual(body.fence, fence) &&
            opId === key(message.kind) &&
            (pass || body.legacyOpId === key('reply')) &&
            commitment === digest({ fence, message })
        )
        validateMessage(fence, message)
        const reply = await call('groups.owner.publication.commit', body)
        current()
        if (reply === 'stale') return reply
        const saved = receipt(reply, opId)
        check(saved.commitment === commitment)
        return saved
      }
    }
  }
}
