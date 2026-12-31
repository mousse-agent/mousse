import { quoteSourcesNote } from '../../src/shared/quoteSources'
/**
 * A message that waits in a subagent's queue says who sent it, as it will once its turn starts: a real
 * `OrchestratorService`, Run Engine and effect worker with a scripted pi adapter.
 * - A task its parent agent sent while the subagent works, also once a person sends it now.
 * - A review's question, and an agent's first task, put back in the queue because their turn could not start yet.
 * - Only what is listed says so. The saved item, which every rule of the queue reads, stays as it was.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MmsRemoteBackend } from '../../src/mms/bridge/remote/MmsBackend'
import type { TurnInput } from '../../src/mms/harness/adapter'
import * as executionLease from '../../src/mms/queue/ThreadExecutionLease'
import { queueRevision } from '../../src/mms/queue/ThreadMessageQueue'
import { agentMessageWords, isPersonsReviewQuestion } from '../../src/shared/agentMessageWords'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { AgentOrigin, QueuedMessage } from '../../src/shared/types'
import { waitFor } from './phase6Fixture'
import { useSubagentWorld, type Json } from './subagentWorld'

describe('who a queued message is from', () => {
  const world = useSubagentWorld()

  /** A subagent whose first task runs until `release`, with whatever is sent to it meanwhile waiting in its queue. */
  const busySubagent = async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const w = world(async (input) => {
      if (input.prompt.endsWith('Review adder')) await gate
      return 'answer'
    })
    const { d, adapter, steps, out, say, start } = w
    steps['go'] = async (tools) => { out.first = await start(tools, 'adder') }
    await say('go')
    const child = out.first.childThreadId as string
    await waitFor(() => adapter.turns.some((turn) => turn.threadId === child), 'the first task to start')
    const follow = async (prompt: string): Promise<Json> => {
      steps[`send ${prompt}`] = async (tools) => { out[prompt] = await tools.continueSubagent({ subagent: 'adder', prompt }, { toolCallId: prompt }) as Json }
      await say(`send ${prompt}`)
      return out[prompt]
    }
    const person = (content: string) => d.orch.send(content, false, { threadId: child, clientRequestId: content, forceQueue: true, awaitMode: 'ack', source: 'gui' })
    const saved = (content: string) => d.engine.queue.list(child).find((item) => item.content === content)!
    const message = (content: string) => d.orch.getMessages(child).find((entry) => entry.role === 'user' && entry.content === content)
    return { ...w, child, follow, person, release, saved, message }
  }

  it('keeps quote context off older phones and reconciles their plain text edits', async () => {
    const w = await busySubagent()
    const words = '> retry\n\nwhy?'
    const note = quoteSourcesNote(words, [{ quote: 0, messageId: 'm7', part: 0, start: 4, end: 9, before: 'Now ' }])
    const content = words + '\n\n' + note
    try {
      await w.person(content)
      const saved = w.saved(content)
      expect(w.d.orch.queueSnapshot(w.child).items[0]!.content).toBe(words)
      const edit = (text: string) => w.d.orch.editQueuedItem(w.child, saved.id, { content: text }, { expectedRevision: w.d.orch.queueSnapshot(w.child).revision })
      expect(edit(words + '!').content).toBe(words + '!\n\n' + note)
      expect(edit('> stop\n\nwhy?').content).toBe('> stop\n\nwhy?')
    } finally { w.release() }
  })

  it('lists a parent agent\'s waiting task as that agent\'s, and a person\'s message as theirs, everywhere the queue is read', async () => {
    const w = await busySubagent()
    const updates: QueuedMessage[][] = []
    w.d.orch.on('queue-updated', (event: { threadId: string; items: QueuedMessage[] }) => { if (event.threadId === w.child) updates.push(event.items) })
    const task = await w.follow('And the tests')
    await w.person('Mine')
    const theirs = { kind: 'agent', threadId: w.parent.id, title: 'Parent', body: { head: 0, tail: 0 } }
    const phone = new MmsRemoteBackend({ orchestrator: w.d.orch, runEngine: w.d.engine, threads: w.d.store } as never)
    const rows = await phone.execute('queue.list', { threadId: w.child }, { caller: 'phone', signal: new AbortController().signal } as never) as { items: QueuedMessage[] }
    const lists = { listed: w.d.orch.listQueue(w.child), snapshot: w.d.orch.queueSnapshot(w.child).items, update: updates.at(-1)!, phone: rows.items }
    for (const [name, items] of Object.entries(lists)) {
      expect(items.map((item) => item.content), name).toEqual(['And the tests', 'Mine'])
      expect(items[0]!.origin, name).toMatchObject(theirs)
      expect(items[1]!.origin, name).toBeUndefined()
    }
    // The saved item is as before, so nothing the queue allows changed, and the revision is still that of the saved queue.
    expect(w.saved('And the tests')).toMatchObject({ source: 'delegation', runId: task.childRunId })
    expect(w.saved('And the tests').origin).toBeUndefined()
    expect(w.d.orch.queueSnapshot(w.child).revision).toBe(queueRevision(w.d.engine.queue.list(w.child)))
    w.release()
    await waitFor(() => Boolean(w.message('And the tests') && w.message('Mine')), 'both turns to start')
    expect(w.message('And the tests')!.origin).toEqual(lists.listed[0]!.origin)
    expect(w.message('Mine')!.origin).toBeUndefined()
  })

  it('keeps a task a person sent now as its agent\'s while it waits for the reply, and once that reply ended without it', async () => {
    const w = await busySubagent()
    const task = await w.follow('And the tests')
    expect(w.d.orch.promoteQueueItem(w.child, w.saved('And the tests').id)).toEqual({ ok: true })
    const theirs = { kind: 'agent', threadId: w.parent.id }
    expect(w.d.orch.listQueue(w.child)).toMatchObject([{ content: 'And the tests', intent: 'steer', origin: theirs }])
    // As before, it gives up its own run and is no agent's message to the queue's rules.
    expect(w.saved('And the tests').runId).toBeUndefined()
    expect(w.saved('And the tests').origin).toBeUndefined()
    expect(w.d.engine.getRun(task.childRunId)?.status).toBe('cancelled')
    w.release()
    await waitFor(() => Boolean(w.message('And the tests')), 'the task to be read')
    expect(w.message('And the tests')!.origin).toMatchObject(theirs)
  })

  describe('a first task put back in the queue because its turn could not start yet', () => {
    /** Other work holds the folder of each new subagent until `free`, for every reader of the lease: a turn that is put back waits for it. */
    const heldFolders = (parentDir: string) => {
      const tryAcquire = executionLease.tryAcquireExecutionLease
      const held = new Map<string, executionLease.ThreadLeaseHandle | null>()
      let holding = true
      vi.spyOn(executionLease, 'tryAcquireExecutionLease').mockImplementation((...args) => {
        const [dir] = args
        if (!holding || dir === parentDir) return tryAcquire(...args)
        if (!held.has(dir)) held.set(dir, tryAcquire(dir, { source: 'other-work' }))
        return null
      })
      const free = () => {
        holding = false
        for (const lease of held.values()) if (lease) executionLease.releaseExecutionLeaseHandle(lease)
        held.clear()
      }
      onTestFinished(free)
      return free
    }
    const waiting = async (w: ReturnType<typeof world>, child: string) => {
      await waitFor(() => w.d.orch.listQueue(child).length === 1, 'the task to wait')
      expect(w.d.engine.queue.list(child)[0]).toMatchObject({ source: 'lease-race' })
      expect(w.d.engine.queue.list(child)[0]!.origin).toBeUndefined()
      return w.d.orch.listQueue(child)[0]!
    }
    const asRun = async (w: ReturnType<typeof world>, child: string) => {
      await waitFor(() => w.d.orch.getMessages(child).some((message) => message.role === 'user'), 'its turn to start')
      return w.d.orch.getMessages(child).find((message) => message.role === 'user')!
    }

    it('shows a review\'s question as the person\'s, with only their words', async () => {
      const turns: TurnInput[] = []
      const w = world(async (input) => { turns.push(input); return 'Sound.' })
      await w.say('Plan the cache')
      await waitFor(() => w.d.engine.listRuns(w.parent.id)[0]?.status === 'completed', 'the parent to answer')
      const own = (w.d.orch as any).resolvedForThread(w.parent.id) as { instanceId: string; model: string }
      vi.spyOn((w.d.orch as any).harness.instances, 'snapshots').mockResolvedValue([listed(own.instanceId, own.model)])
      const free = heldFolders(w.d.store.getThreadDir(w.parent.id))
      const review = await w.d.orch.startForkedSubagent({ threadId: w.parent.id, prompt: 'Is the key right?', instanceId: own.instanceId, model: own.model, readOnly: false }) as Json
      const item = await waiting(w, review.childThreadId)
      expect(isPersonsReviewQuestion(item.content, item.origin)).toBe(true)
      expect(agentMessageWords(item.content, item.origin)).toBe('Is the key right?')
      free()
      const message = await asRun(w, review.childThreadId)
      expect(isPersonsReviewQuestion(message.content, message.origin)).toBe(true)
      expect(agentMessageWords(message.content, message.origin)).toBe('Is the key right?')
    })

    it('stays the person\'s when they rewrote all of it, guidance too', async () => {
      const w = world(async () => 'Sound.')
      await w.say('Plan the cache')
      await waitFor(() => w.d.engine.listRuns(w.parent.id)[0]?.status === 'completed', 'the parent to answer')
      const own = (w.d.orch as any).resolvedForThread(w.parent.id) as { instanceId: string; model: string }
      vi.spyOn((w.d.orch as any).harness.instances, 'snapshots').mockResolvedValue([listed(own.instanceId, own.model)])
      heldFolders(w.d.store.getThreadDir(w.parent.id))
      const review = await w.d.orch.startForkedSubagent({ threadId: w.parent.id, prompt: 'Is the key right?', instanceId: own.instanceId, model: own.model, readOnly: false }) as Json
      const item = await waiting(w, review.childThreadId)
      w.d.orch.editQueuedItem(review.childThreadId, item.id, { content: 'Is the size right?' }, { starter: 'local' })
      expect(w.d.orch.listQueue(review.childThreadId)[0]).toMatchObject({ content: 'Is the size right?' })
      expect(w.d.orch.listQueue(review.childThreadId)[0]!.origin).toBeUndefined()
    })

    it('shows an agent\'s first task as that agent\'s, without the guidance before it', async () => {
      const w = world()
      const free = heldFolders(w.d.store.getThreadDir(w.parent.id))
      w.steps['go'] = async (tools) => { w.out.first = await w.start(tools, 'adder') }
      await w.say('go')
      const child = w.out.first.childThreadId as string
      const item = await waiting(w, child)
      expect(item.origin).toMatchObject({ kind: 'agent', threadId: w.parent.id })
      expect(isPersonsReviewQuestion(item.content, item.origin)).toBe(false)
      expect(agentMessageWords(item.content, item.origin)).toBe('Review adder')
      free()
      const message = await asRun(w, child)
      expect(message.origin).toEqual(item.origin as AgentOrigin)
    })
  })
})

/** The model picker's listing: the scripted agent, signed in, with its model. */
function listed(instanceId: string, model: string): InstanceSnapshot {
  return {
    instanceId, driver: 'pi', displayName: 'Scripted', builtIn: false, scope: { kind: 'device' },
    enabled: { device: true, effective: true, setBy: 'device' }, install: { state: 'installed', canInstall: false },
    runs: { state: 'yes' }, auth: { state: 'signed_in' }, caps: { toolControl: 'exact' }, checkedAt: '2026-12-01T00:00:00.000Z',
    models: { entries: [{ id: model, label: model, source: 'catalog', capabilities: { efforts: [] }, hidden: false, favorite: false }] }
  } as unknown as InstanceSnapshot
}
