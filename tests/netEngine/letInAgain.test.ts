/**
 * A computer that another one stops letting in, and lets in again: its list of threads, and a thread left open in a
 * window, go on by themselves. Letting it in again leaves the connection as it is, so only the other computer's word
 * (`access.changed`) says when to ask again.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { allow, modesOf } from '../access/modes'
import { eventually, pairProfiles, type Pair } from './checks/harness'

let pair: Pair
let thread: string

const say = (id: string) => {
  const message = { id, role: 'assistant', content: `Text of ${id}`, timestamp: new Date().toISOString() }
  pair.owner.orchestrator.getOrCreateSession(thread).messages.push(message as never)
  pair.owner.orchestrator.emit('thread-message', { threadId: thread, message } as never)
}
/** What the caller's list says of the thread. */
const listed = (): 'shared' | 'not shared' | 'offline' | undefined => {
  const row = pair.caller.bridge.lists?.row(pair.q(thread)) as { notShared?: boolean; offline?: boolean } | undefined
  return row && (row.notShared ? 'not shared' : row.offline ? 'offline' : 'shared')
}
/** What the window was sent of the thread since `from`, as text. */
const shown = (from: number) => JSON.stringify(pair.events.slice(from).filter((event) => event.threadId === pair.q(thread)))
const connection = () => pair.caller.netEngine.client(pair.ownerOnCaller).connection

beforeAll(async () => {
  pair = await pairProfiles({ back: false })
  await pair.fabric.settledConnection(pair.callerComputer, pair.ownerOnCaller)
  // Only a thread somebody wrote in is listed for a reader.
  thread = pair.owner.threads.createThread('Left open').id
  pair.owner.threads.markThreadStarted(thread)
  // The window opens the thread once, here.
  await pair.dispatch('threads.focus', { threadId: pair.q(thread) })
  await pair.dispatch('thread.snapshot', { threadId: pair.q(thread) })
  await eventually(() => expect(listed()).toBe('shared'))
}, 120_000)
afterAll(() => pair?.close(), 60_000)


it.each(['full', 'read'] as const)('goes on by itself once the device is Off and then %s', async (level) => {
  const before = connection()
  allow(modesOf(pair.owner), pair.callerOnOwner, 'off')
  await eventually(() => expect(listed()).toBe('not shared'))
  const from = pair.events.length
  say(`while off, ${level}`)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(shown(from)).not.toContain('Text of')

  allow(modesOf(pair.owner), pair.callerOnOwner, level)
  await eventually(() => {
    expect(listed()).toBe('shared')
    expect(shown(from)).toContain(`Text of while off, ${level}`)
  }, 5_000)
  say(`after, ${level}`)
  await eventually(() => expect(shown(from)).toContain(`Text of after, ${level}`), 5_000)
  expect(before.isOpen()).toBe(true)
}, 60_000)
