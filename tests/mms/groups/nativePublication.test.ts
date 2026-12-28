import { expect, it, vi } from 'vitest'
import type { Fence } from '../../../src/mms/groups/abilities/execute'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import { publication, type AbilityMessage } from '../../../src/mms/groups/abilities/publication'
import { reservations, type ActionRecord } from '../../../src/mms/groups/abilities/reservations'
import {
  nativePublication,
  publicationMethods
} from '../../../src/mms/groups/runtime/nativePublication'

const group = '1'.repeat(32)
const requestId = 'request'
const fence: Fence = {
  group,
  requestId,
  step: 'step',
  audienceVersion: 3,
  sourceVersion: 's',
  rightsVersion: 'r',
  route: { do: 'go', place: 'room', readers: ['a', 'b'], botIds: ['bot'] }
}
const item = { id: requestId, group, place: 'room', readers: ['a', 'b'], from: [] }
const answer = { text: 'sealed', item }
const action = { group, requestId, digest: digest('operation') }
const journalId = digest(['group-action', group, requestId])
const key = (kind: string) => digest(['group-ability', group, requestId, fence.step, kind])
function wire(message: AbilityMessage, bound = fence) {
  return {
    opId: key(message.kind),
    commitment: digest({ fence: bound, message }),
    fence: bound,
    message,
    ...(message.kind !== 'pass' && { legacyOpId: key('reply') })
  }
}
function setup(run: (method: string, input: unknown) => unknown) {
  const epoch = new AbortController()
  const methods = [...publicationMethods]
  const call = vi.fn(async (method: string, input: unknown) => run(method, input))
  const ports = nativePublication(fence, { lifetime: epoch.signal, methods, call })
  return { ...ports, methods, epoch, call, output: publication(ports.transport, () => {}) }
}

it('reserves once, preserves pending uncertainty across restart and recovers a lost finish receipt', async () => {
  let row: ActionRecord | undefined
  const { journal } = setup((method, input) => {
    if (method === 'groups.owner.journal.read') return row ? { record: row } : {}
    const { expected, next } = input as { expected?: ActionRecord; next: ActionRecord }
    if (method !== 'groups.owner.journal.append' || !next || expected?.attempt !== row?.attempt)
      return { accepted: false }
    row = next
    if (row.eventId) throw new Error('lost')
    return { accepted: true }
  })
  const worker = reservations(journal)
  expect(await worker.reserve(action)).toBe('new')
  expect(await reservations(journal).reserve(action)).toBe('unknown')
  await worker.finish(action, 'event')
  expect(await reservations(journal).reserve(action)).toEqual({ eventId: 'event' })
  expect(await reservations(journal).reserve({ ...action, digest: digest('other') })).toBe(
    'conflict'
  )
})

it('does not accept foreign actions, mismatched predecessors or an ambiguous append', async () => {
  const { journal, call } = setup(() => ({ accepted: 'true' }))
  const pending = { digest: action.digest, attempt: 'one' }
  await expect(journal.read(digest('other'))).rejects.toThrow()
  await expect(
    journal.append(journalId, pending, { ...pending, attempt: 'two', eventId: 'e' })
  ).rejects.toThrow()
  expect(call).not.toHaveBeenCalled()
  await expect(journal.append(journalId, undefined, pending)).rejects.toThrow()
})

it.each([
  null,
  { record: null },
  { record: { digest: action.digest, attempt: 'a', text: 'private' } }
])('never treats a malformed journal read as an empty stream %#', async (reply) => {
  const { journal } = setup(() => reply)
  await expect(reservations(journal).reserve(action)).rejects.toThrow()
})

it('recovers only the exact commitment after a lost commit, without a second send', async () => {
  const writes: unknown[] = []
  const expected = wire({ kind: 'answer', result: answer })
  const { output } = setup((method, input) => {
    if (method === 'groups.owner.publication.commit') {
      writes.push(input)
      throw new Error('lost')
    }
    return writes.length ? { opId: expected.opId, commitment: expected.commitment } : 'absent'
  })
  await output.publish(fence, answer)
  await output.publish(fence, answer)
  await expect(output.publish(fence, { ...answer, text: 'changed' })).rejects.toThrow()
  expect(writes).toEqual([expected])
})

it.each(['unknown', null, {}, { opId: key('result'), commitment: digest('other') }])(
  'does not publish on indeterminate or mismatched lookup %#',
  async (reply) => {
    const { output, call } = setup(() => reply)
    await expect(output.publish(fence, answer)).rejects.toThrow()
    expect(call).toHaveBeenCalledTimes(1)
  }
)

it('rejects self-consistent replacements for the signed destination and step before dispatch', async () => {
  const { transport, call } = setup(() => 'stale')
  const message = { kind: 'answer', result: answer } as const
  for (const changed of [
    { ...fence, step: 'other' },
    { ...fence, route: { ...fence.route, botIds: ['another'] } },
    { ...fence, route: { ...fence.route, readers: ['a'] } },
    { ...fence, rightsVersion: 'new' }
  ])
    await expect(transport.commit(wire(message, changed))).rejects.toThrow()
  await expect(
    transport.commit(
      wire({ kind: 'answer', result: { ...answer, item: { ...item, readers: ['a', 'b', 'c'] } } })
    )
  ).rejects.toThrow()
  expect(call).not.toHaveBeenCalled()
})

it('rejects late replies after revocation and never falls back on capability loss', async () => {
  const { transport, epoch } = setup(() => {
    epoch.abort()
    return 'absent'
  })
  await expect(transport.lookup(group, key('answer'))).rejects.toThrow()
  const next = setup(() => 'absent')
  next.methods.pop()
  await expect(next.output.publish(fence, answer)).rejects.toThrow()
  expect(next.call).not.toHaveBeenCalled()
})

it('binds a passed calendar call to the exact step, invitation and full receiver set', async () => {
  const sent: unknown[] = []
  const { output } = setup((method, input) => {
    if (method === 'groups.owner.publication.lookup') return 'absent'
    sent.push(input)
    const { opId, commitment } = input as ReturnType<typeof wire>
    return { opId, commitment }
  })
  const call = {
    ability: 'create_event' as const,
    resource: 'calendar',
    input: { start: 0, end: 1, title: 'Meeting', invitees: ['one@example.org'] }
  }
  const proof = {
    by: 'a',
    request: requestId,
    step: fence.step,
    do: 'pass' as const,
    bot: 'bot',
    ability: call.ability,
    resource: call.resource,
    input: digest(call),
    receivers: ['a', 'b'],
    audienceVersion: fence.audienceVersion,
    rightsVersion: fence.rightsVersion,
    sourceVersion: fence.sourceVersion,
    expires: Number.MAX_SAFE_INTEGER
  }
  for (const changed of [
    { step: 'old' },
    { receivers: ['a'] },
    { expires: 0 },
    { rightsVersion: 'old' }
  ])
    await expect(output.pass(fence, 'bot', call, [{ ...proof, ...changed }])).rejects.toThrow()
  await expect(
    output.pass(fence, 'bot', { ...call, input: { ...call.input, invitees: [] } }, [proof])
  ).rejects.toThrow()
  await output.pass(fence, 'bot', call, [proof])
  expect(sent).toEqual([wire({ kind: 'pass', to: 'bot', call, confirmed: [proof] })])
})

it('never duplicates a legacy delivery or treats an uncertain prior receipt as absence', async () => {
  const expected = wire({ kind: 'answer', result: answer })
  let legacy: unknown = { opId: key('reply'), commitment: expected.commitment }
  const { output, call } = setup((_, input) =>
    (input as { opId: string }).opId === key('reply') ? legacy : 'absent'
  )
  await output.publish(fence, answer)
  legacy = 'unknown'
  await expect(output.publish(fence, answer)).rejects.toThrow()
  expect(call.mock.calls.every(([method]) => method === 'groups.owner.publication.lookup')).toBe(
    true
  )
})

it('keeps pass and return separate and reports stale instead of attempting a new publication', async () => {
  const writes: unknown[] = []
  const { output } = setup((method, input) => {
    if (method === 'groups.owner.publication.lookup') return 'absent'
    writes.push(input)
    return 'stale'
  })
  const call = { ability: 'free_busy' as const, resource: 'calendar', input: { start: 1, end: 10 } }
  await expect(output.pass(fence, 'bot', call, [])).rejects.toThrow()
  await expect(output.deliver(fence, { eventId: 'event' }, item)).rejects.toThrow()
  expect(writes).toEqual([
    wire({ kind: 'pass', to: 'bot', call, confirmed: [] }),
    wire({ kind: 'result', data: { eventId: 'event' }, item })
  ])
})
