/**
 * `subagents.list` and `subagents.updated` through a real daemon and socket (plan v2 PR B): the
 * method is advertised and required by the GUI, answers per parent thread, and the event reaches
 * clients and the GUI bridge when a delegation is created.
 */
import { afterEach, expect, it } from 'vitest'
import type { ProtocolEvent } from '../src/mms/protocol'
import type { SubagentSummary } from '../src/shared/subagents'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'

type Harness = Awaited<ReturnType<typeof lifecycleHarness>>
let f: Harness | undefined
afterEach(async () => {
  await f?.close()
  f = undefined
})

/** A parent with one running run and one delegated child, over a real daemon, with a subscribed client. */
async function parentWithChild() {
  f = await lifecycleHarness()
  const { thread: parent } = await f.rpc.request<{ thread: { id: string } }>('threads.create', { name: 'Parent' })
  const events: ProtocolEvent[] = []
  f.rpc.onEvent((event) => events.push(event))
  await f.rpc.subscribe()
  const engine = f.services.runEngine
  const sent = await engine.dispatch({ kind: 'send', starter: 'local', threadId: parent.id, clientRequestId: 'parent-run', source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  engine.markStarting(sent.runId)
  engine.markRunning(sent.runId)
  const child = await engine.requestDelegation({
    parentThreadId: parent.id, parentRunId: sent.runId, clientRequestId: `delegation:${sent.runId}:call-1`,
    prompt: 'Inspect the module', title: 'Reviewer', workspace: 'isolated', wake: 'settled_only'
  })
  /** Pushes received so far that name `parentThreadId`. */
  const count = (parentThreadId: string) =>
    events.filter((event) => event.type === 'subagents.updated' && (event.data as { parentThreadId: string }).parentThreadId === parentThreadId).length
  /** A round trip, so every push sent before it has arrived. */
  const settle = async () => {
    await f!.rpc.request('subagents.list', { threadId: parent.id })
  }
  const listed = async () => (await f!.rpc.request<{ subagents: SubagentSummary[] }>('subagents.list', { threadId: parent.id })).subagents[0]
  return { parent, child, engine, count, settle, listed }
}

it('a subagent whose thread was deleted is listed apart with its task outcome; its result text goes when the delete is final', async () => {
  const { parent, child, engine } = await parentWithChild()
  engine.markStarting(child.childRunId)
  engine.markRunning(child.childRunId)
  engine.markTerminal(child.childRunId, 'completed', undefined, { resultText: 'Found two bugs:\n\nthe retry loop and the cache key.' })
  // Its delete is recorded and its folder moved aside; its data is not deleted yet.
  f!.services.threads.lifecycleStore.update(child.childThreadId, (record) => { record.state = 'deleting' })
  await f!.services.trashThread(child.childThreadId)
  const list = () => f!.rpc.request<{ subagents: SubagentSummary[]; removed: SubagentSummary[] }>('subagents.list', { threadId: parent.id })

  // Being deleted: listed apart, its card still shows the start of its result.
  const trashed = await list()
  expect(trashed.subagents).toEqual([])
  expect(trashed.removed).toHaveLength(1)
  expect(trashed.removed[0].tasks).toEqual([
    expect.objectContaining({ delegationId: child.delegationId, outcome: 'done', summary: 'Found two bugs: the retry loop and the cache key.' })
  ])

  await f!.services.deleteThreadForGood(child.childThreadId)
  await f!.services.deletesSettled()
  expect(f!.services.threads.lifecycleStore.require(child.childThreadId).state).toBe('purged')

  // Deleted for good: still listed apart with its outcome, but none of its text is left (#3212).
  const listed = await list()
  expect(listed.subagents).toEqual([])
  expect(listed.removed).toHaveLength(1)
  expect(listed.removed[0]).toMatchObject({ childThreadId: child.childThreadId, removed: true, state: 'done', title: '' })
  expect(listed.removed[0].tasks).toEqual([expect.objectContaining({ delegationId: child.delegationId, outcome: 'done' })])
  expect(listed.removed[0].tasks[0]).not.toHaveProperty('summary')
  expect(JSON.stringify(listed)).not.toContain('retry loop')
}, 60_000)

it('a takeaway attached over the protocol shows on its subagent\'s row with a push, and is removed again (issue #3456)', async () => {
  const { parent, child, count, settle, listed } = await parentWithChild()
  await settle()
  const before = count(parent.id)
  const attached = await f!.rpc.request<{ attached: boolean; takeaway: { transferId: string } }>('subagents.attachTakeaway', { threadId: parent.id, childThreadId: child.childThreadId, text: 'Cap the cache at 64 MB.' })
  expect(attached.attached).toBe(true)
  await settle()
  expect(count(parent.id)).toBeGreaterThan(before)
  expect((await listed()).pendingTakeaway).toMatchObject({ transferId: attached.takeaway.transferId, childThreadId: child.childThreadId, text: 'Cap the cache at 64 MB.' })
  expect(await f!.rpc.request('subagents.cancelTakeaway', { threadId: parent.id, transferId: attached.takeaway.transferId })).toEqual({ cancelled: true })
  expect((await listed()).pendingTakeaway).toBeUndefined()
  // A forked review that cannot start as named is refused over the protocol, with nothing started.
  expect(await f!.rpc.request('subagents.fork', { threadId: parent.id, prompt: 'Review', instanceId: 'no-such-agent', model: 'none' })).toMatchObject({ started: false, code: 'unknown_instance' })
  expect(f!.services.runEngine.delegations.listForParentThread(parent.id)).toHaveLength(1)
}, 60_000)
