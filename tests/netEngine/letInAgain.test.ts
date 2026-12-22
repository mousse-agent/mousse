/**
 * A computer that another one stops letting in, and lets in again: its list of threads, and a thread left open in a
 * window, go on by themselves. Letting it in again leaves the connection as it is, so only the other computer's word
 * (`access.changed`) says when to ask again.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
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
  thread = pair.owner.threads.createThread('Left open').id
  // The window opens the thread once, here.
  await pair.dispatch('threads.focus', { threadId: pair.q(thread) })
  await pair.dispatch('thread.snapshot', { threadId: pair.q(thread) })
  await eventually(() => expect(listed()).toBe('shared'))
}, 120_000)
afterAll(() => pair?.close(), 60_000)

const letWork = (enabled: boolean) => pair.ownerLocal('netEngine.workOnThreads', { enabled })
const letIn = (on: boolean) => pair.ownerLocal('bridge.policy', { node: pair.callerOnOwner, blocked: !on })

it.each([
  ['work on threads is turned off and on again', letWork, 'stays'],
  // Turning a device off narrows its role, for which the helper drops the connection and makes it again (pairing flow
  // design §8.3); the fake one leaves the second half to the test.
  ['the device is turned off and on again', letIn, 'drops']
] as const)('goes on by itself once %s', async (name, turn, link) => {
  const before = connection()
  await turn(false)
  if (link === 'drops') {
    await eventually(() => expect(before.isOpen()).toBe(false))
    await pair.fabric.connect(pair.callerComputer, pair.ownerOnCaller)
  }
  await eventually(() => expect(listed()).toBe('not shared'))
  const from = pair.events.length
  const whileOff = connection()
  say(`while off, ${name}`)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(shown(from)).not.toContain('Text of')

  await turn(true)
  await eventually(() => {
    expect(listed()).toBe('shared')
    expect(shown(from)).toContain(`Text of while off, ${name}`)
  }, 5_000)
  say(`after, ${name}`)
  await eventually(() => expect(shown(from)).toContain(`Text of after, ${name}`), 5_000)
  expect(connection()).toBe(whileOff)
}, 60_000)
