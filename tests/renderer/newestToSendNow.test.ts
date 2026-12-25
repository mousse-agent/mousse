import { describe, expect, it } from 'vitest'
import { newestToSendNow } from '../../src/renderer/lib/queuedContent'
import { forkedReviewPreamble } from '../../src/mms/run/delegation/guidance'
import type { QueuedMessage, SteerWaitState } from '../../src/shared/types'

/** A message sent at 10:`minute`. */
const item = (id: string, minute: number, patch: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ id, threadId: 't1', content: id, enqueuedAt: `2026-11-13T10:${String(minute).padStart(2, '0')}:00.000Z`, order: 1, intent: 'normal', state: 'pending', source: 'gui', ...patch }) as QueuedMessage
const steer = (id: string, minute: number): QueuedMessage => item(id, minute, { intent: 'steer', state: 'steering', steerRunId: 'run-1' })
const wait = (messageIds: string[], patch: Partial<SteerWaitState> = {}): SteerWaitState =>
  ({ runId: 'run-1', waitRev: 3, messageIds, reason: { kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }], interruptible: true }, since: '2026-11-13T10:00:00.000Z', ...patch })
const agent = { origin: { kind: 'agent', threadId: 't2' } } as Partial<QueuedMessage>
const guidance = `${forkedReviewPreamble('Cache user lookups', 't2')}\n\n`
const question = { content: `${guidance}Is the key right?`, origin: { kind: 'agent', threadId: 't2', body: { head: guidance.length, tail: 0 } } } as Partial<QueuedMessage>

type Queue = Parameters<typeof newestToSendNow>[0]
type Turn = Parameters<typeof newestToSendNow>[1]
const pick = (queue: Partial<Queue>, turn: Turn = {}): string | undefined => {
  const target = newestToSendNow({ items: [], steers: [], busyIds: {}, editDraft: null, interrupting: null, ...queue }, turn)
  if (!target || target === 'sending') return target
  return 'wait' in target ? `wait ${target.wait.waitRev}` : 'arriving' in target ? `arriving ${target.arriving.id}` : target.itemId
}

describe('what the steer chord in an empty composer is for', () => {
  const held = wait(['s'])
  const blocked = wait(['s'], { reason: { kind: 'approval', interruptible: false } })
  const offered = wait(['s'], { reason: { kind: 'tool', calls: [], interruptible: false }, offered: true })
  const unanswered = { unanswered: { computer: 'Mac mini', remove: () => {}, takeBack: () => {} } } as Partial<QueuedMessage>
  it.each<[string, Partial<Queue>, Turn, string | undefined]>([
    ['nothing waits', {}, {}, undefined],
    ['the newest of several queued, not the first', { items: [item('a', 1), item('b', 2)] }, {}, 'b'],
    ['the newest sent, also when it was moved to the front', { items: [item('b', 2), item('a', 1)] }, {}, 'b'],
    ['a waiting steer newer than a queued message', { items: [item('a', 1)], steers: [steer('s', 2)] }, { wait: held }, 'wait 3'],
    ['a queued message newer than a waiting steer', { items: [item('b', 3)], steers: [steer('s', 2)] }, { wait: held }, 'b'],

    // On its way: the press is that message's, never an older one's.
    ['one on its way to the queue, by whatever clock', { items: [item('a', 9), item('optimistic:1', 2)] }, {}, 'arriving optimistic:1'],
    ['one its computer has taken and not listed', { items: [item('a', 1), item('optimistic:1', 2, { taken: true } as never)] }, {}, 'arriving optimistic:1'],
    ['one on its way as a steer', { items: [item('a', 1), item('optimistic:1', 2, { intent: 'steer', state: 'steering' })] }, {}, 'sending'],
    ['a steer the composer just sent', { items: [item('a', 9)] }, { sendingSteers: ['2026-11-13T10:02:00.000Z'] }, 'sending'],
    ['one whose Send now has no answer yet', { items: [item('a', 1), item('b', 2)], busyIds: { b: true } }, {}, 'sending'],
    ['one that waits for its turn to be set up', { items: [item('a', 1), steer('b', 2)] }, {}, 'sending'],
    ['a steer whose wait has not shown', { items: [item('a', 1)], steers: [steer('s', 2)] }, {}, 'sending'],
    ['a steer the provider is being offered', { items: [item('a', 1)], steers: [steer('s', 2)] }, { wait: offered }, 'sending'],
    ['a wait Send now was already pressed for', { items: [item('a', 1)], steers: [steer('s', 2)], interrupting: held }, { wait: held }, 'sending'],

    // Not to be sent now for a reason that lasts: the next newest.
    ['one its computer has not answered', { items: [item('a', 1), item('optimistic:1', 2, unanswered)] }, {}, 'a'],
    ['a wait that cannot be interrupted', { items: [item('a', 1)], steers: [steer('s', 2)] }, { wait: blocked }, 'a'],
    ['only a wait that cannot be interrupted', { steers: [steer('s', 2)] }, { wait: blocked }, undefined],
    ['a steer the agent has', { items: [item('a', 1)], steers: [steer('s', 2)] }, { taken: ['s'] }, 'a'],
    ['one open in its editor', { items: [item('a', 1), item('b', 2)], editDraft: { itemId: 'b' } }, {}, 'a'],
    ['a fixed steer item, such as a subagent result', { items: [item('a', 1), item('b', 2, { intent: 'steer' })] }, {}, 'a'],
    ['a workflow command, which no reply takes', { items: [item('a', 1), item('b', 2, { workflowInvocationId: 'w1' })] }, {}, 'a'],

    ["an agent's newer message comes after the person's", { items: [item('b', 2, agent), item('a', 1)] }, {}, 'a'],
    ["an agent's message when nothing of the person's waits", { items: [item('a', 1, agent), item('b', 2, agent)] }, {}, 'b'],
    ["the question of a review the person started, which is theirs", { items: [item('a', 1), item('b', 2, question)] }, {}, 'b']
  ])('%s', (_name, queue, turn, expected) => {
    expect(pick(queue, turn)).toBe(expected)
  })
})
