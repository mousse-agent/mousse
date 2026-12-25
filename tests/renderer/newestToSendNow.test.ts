import { describe, expect, it } from 'vitest'
import { newestToSendNow } from '../../src/renderer/lib/queuedContent'
import type { QueuedMessage, SteerWaitState } from '../../src/shared/types'

/** A message sent at 10:`minute`. */
const item = (id: string, minute: number, patch: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ id, threadId: 't1', content: id, enqueuedAt: `2026-11-13T10:${String(minute).padStart(2, '0')}:00.000Z`, order: 1, intent: 'normal', state: 'pending', source: 'gui', ...patch }) as QueuedMessage
const steer = (id: string, minute: number): QueuedMessage => item(id, minute, { intent: 'steer', state: 'steering', steerRunId: 'run-1' })
const wait = (messageIds: string[], patch: Partial<SteerWaitState> = {}): SteerWaitState =>
  ({ runId: 'run-1', waitRev: 3, messageIds, reason: { kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }], interruptible: true }, since: '2026-11-13T10:00:00.000Z', ...patch })
const agent = { origin: { kind: 'agent', threadId: 't2' } } as Partial<QueuedMessage>

type Queue = Parameters<typeof newestToSendNow>[0]
const pick = (queue: Partial<Queue>, steerWait?: SteerWaitState): string | undefined => {
  const target = newestToSendNow({ items: [], steers: [], busyIds: {}, editDraft: null, interrupting: null, ...queue }, steerWait)
  return target && ('wait' in target ? `wait ${target.wait.waitRev}` : target.itemId)
}

describe('what the steer chord sends now from an empty composer', () => {
  const held = wait(['s'])
  const blocked = wait(['s'], { reason: { kind: 'approval', interruptible: false } })
  it.each<[string, Partial<Queue>, SteerWaitState | undefined, string | undefined]>([
    ['nothing waits', {}, undefined, undefined],
    ['the newest of several queued, not the first', { items: [item('a', 1), item('b', 2)] }, undefined, 'b'],
    ['the newest sent, also when it was moved to the front', { items: [item('b', 2), item('a', 1)] }, undefined, 'b'],
    ['a waiting steer newer than a queued message', { items: [item('a', 1)], steers: [steer('s', 2)] }, held, 'wait 3'],
    ['a queued message newer than a waiting steer', { items: [item('b', 3)], steers: [steer('s', 2)] }, held, 'b'],
    ['a wait that cannot be interrupted gives way', { items: [item('a', 1)], steers: [steer('s', 2)] }, blocked, 'a'],
    ['only a wait that cannot be interrupted', { steers: [steer('s', 2)] }, blocked, undefined],
    ['a wait Send now was already pressed for gives way', { items: [item('a', 1)], steers: [steer('s', 2)], interrupting: held }, held, 'a'],
    ['a steer the turn has, or that waits for nothing yet, gives way', { items: [item('a', 1)], steers: [steer('s', 2)] }, undefined, 'a'],
    ['one on its way', { items: [item('a', 1), item('optimistic:1', 2)] }, undefined, 'a'],
    ['one with a change in flight', { items: [item('a', 1), item('b', 2)], busyIds: { b: true } }, undefined, 'a'],
    ['one open in its editor', { items: [item('a', 1), item('b', 2)], editDraft: { itemId: 'b' } }, undefined, 'a'],
    ['a fixed steer item, such as a subagent result', { items: [item('a', 1), item('b', 2, { intent: 'steer' })] }, undefined, 'a'],
    ['a workflow command, which no reply takes', { items: [item('a', 1), item('b', 2, { workflowInvocationId: 'w1' })] }, undefined, 'a'],
    ["an agent's newer message comes after the person's", { items: [item('b', 2, agent), item('a', 1)] }, undefined, 'a'],
    ["an agent's message when nothing of the person's waits", { items: [item('a', 1, agent), item('b', 2, agent)] }, undefined, 'b']
  ])('%s', (_name, queue, steerWait, expected) => {
    expect(pick(queue, steerWait)).toBe(expected)
  })
})
