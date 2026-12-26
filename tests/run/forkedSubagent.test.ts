/**
 * Issue #3456 end to end: a real `OrchestratorService`, Run Engine and effect worker with a scripted pi adapter.
 * - A person's review (`startForkedSubagent`) gets the parent's conversation up to the message it names, plus the
 *   excerpt, as its first prompt (with no prior history of its own), runs read-only on the model named, starts no turn
 *   of the parent, and its reply reaches the parent's agent once, with the next sent message.
 * - One that cannot run as named (unknown agent, at its usage limit, an incognito parent) is refused and nothing starts.
 * - A takeaway reaches the parent's next sent message once, attributed, and a wake with a subagent's result skips it.
 * - An agent's `thread_create` with `fork` starts with the conversation up to its latest finished turn.
 */
import { describe, expect, it, vi } from 'vitest'
import type { TurnInput } from '../../src/mms/harness/adapter'
import { isPersonsReviewQuestion } from '../../src/shared/agentMessageWords'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { waitFor } from './phase6Fixture'
import { useSubagentWorld, type Json } from './subagentWorld'

const listed = (instanceId: string, model: string): InstanceSnapshot => ({
  instanceId,
  driver: 'pi',
  displayName: 'Scripted',
  builtIn: false,
  scope: { kind: 'device' },
  enabled: { device: true, effective: true, setBy: 'device' },
  install: { state: 'installed', canInstall: false },
  runs: { state: 'yes' },
  auth: { state: 'signed_in' },
  caps: { toolControl: 'exact' },
  checkedAt: '2026-12-01T00:00:00.000Z',
  models: { entries: [{ id: model, label: model, source: 'catalog', capabilities: { efforts: [] }, hidden: false, favorite: false }] }
}) as unknown as InstanceSnapshot

describe('forked subagents (issue #3456)', () => {
  const world = useSubagentWorld()

  /** A world whose child turns are recorded, and whose parent answers each message with "answer: <message>". */
  const forkWorld = (child?: (input: TurnInput) => Promise<string> | string) => {
    const childTurns: TurnInput[] = []
    const w = world(async (input) => {
      childTurns.push(input)
      return child ? child(input) : 'The plan looks sound.'
    }, (input) => `answer: ${input.prompt.split('\n').at(-1)}`)
    const parentRuns = () => w.d.engine.listRuns(w.parent.id)
    const ask = async (prompt: string) => {
      const before = parentRuns().length
      await w.say(prompt)
      await waitFor(() => parentRuns().length > before && parentRuns()[0]!.status === 'completed', `the parent to answer "${prompt}"`)
    }
    const own = (w.d.orch as any).resolvedForThread(w.parent.id) as { instanceId: string; model: string }
    // The picker's listing: the scripted agent, signed in, with its model.
    vi.spyOn((w.d.orch as any).harness.instances, 'snapshots').mockResolvedValue([listed(own.instanceId, own.model)])
    return { ...w, childTurns, parentRuns, ask, own }
  }

  it('a person\'s review forks at the message it names, runs on its own, and its reply reaches the parent with the next message', async () => {
    const w = forkWorld()
    await w.ask('Plan the cache')
    await w.ask('Now the eviction')
    const head = w.d.orch.getMessages(w.parent.id).find((message) => message.role === 'assistant' && message.content === 'answer: Plan the cache')!
    const runsBefore = w.parentRuns().length
    // Whether the parent's thread is shown as waiting on its subagents, at every change.
    const runtimes = new ThreadRuntimeManager()
    w.d.orch.setRuntimeManager(runtimes)
    const waitingMarks: boolean[] = []
    const mark = runtimes.setPendingDelegations.bind(runtimes)
    vi.spyOn(runtimes, 'setPendingDelegations').mockImplementation((threadId, pending) => {
      if (threadId === w.parent.id) waitingMarks.push(pending)
      mark(threadId, pending)
    })
    const defaulted = await w.d.orch.startForkedSubagent({
      threadId: w.parent.id, prompt: 'Review the plan', instanceId: w.own.instanceId, model: w.own.model,
      headEntryId: head.id, excerpt: { text: 'Use an LRU keyed by path', messageId: head.id }
    }, 'local') as Json
    // Read-only is the default: this thread has no folder to hold a read-only review in, so it is refused as such.
    expect(defaulted).toMatchObject({ started: false, code: 'read_only_needs_folder' })
    const review = await w.d.orch.startForkedSubagent({
      threadId: w.parent.id, prompt: 'Review the plan', instanceId: w.own.instanceId, model: w.own.model,
      headEntryId: head.id, excerpt: { text: 'Use an LRU keyed by path', messageId: head.id }, readOnly: false
    }, 'local') as Json
    expect(review).toMatchObject({ started: true, forkedFrom: { origin: 'direct', sourceThreadId: w.parent.id, headEntryId: head.id, readOnly: false, instanceId: w.own.instanceId, model: w.own.model } })
    const started = review
    await w.settled(started.childRunId)
    const [first] = w.childTurns
    expect(first!.threadId).toBe(started.childThreadId)
    expect(first!.prompt).toContain('User: Plan the cache')
    expect(first!.prompt).toContain('Assistant: answer: Plan the cache')
    expect(first!.prompt).toContain('<transfer label="excerpt to review">\nUse an LRU keyed by path\n</transfer>')
    expect(first!.prompt).toContain('Review the plan')
    expect(first!.prompt).not.toContain('Now the eviction')
    expect(first!.priorHistory).toBe('')
    // The chat shows the question as the person's, though it is stored with the parent as its origin.
    const question = w.d.orch.getMessages(started.childThreadId).find((message) => message.role === 'user')!
    expect(isPersonsReviewQuestion(question.content, question.origin)).toBe(true)
    // It is told its questions go to the person, never that they reach the parent.
    expect(first!.prompt).toContain('question_ask questions go to the user')
    expect(first!.prompt).not.toContain('reach your parent')
    // No turn of the parent started, nothing waits in its inbox, and its row shows the finished review as read.
    await waitFor(() => w.d.engine.delegations.get(started.delegationId)?.status === 'acknowledged', 'the review to settle')
    w.reconciler.runOnce()
    expect(w.parentRuns()).toHaveLength(runsBefore)
    expect(waitingMarks.length).toBeGreaterThan(0)
    expect(waitingMarks.every((pending) => !pending)).toBe(true)
    expect(w.d.engine.inbox.listForThread(w.parent.id)).toEqual([])
    const row = ((w.d.orch as any).subagentView(w.parent.id) as Json[]).find((entry) => entry.childThreadId === started.childThreadId)!
    expect(row).toMatchObject({ state: 'done', unread: false, forkedFrom: { origin: 'direct' } })
    // Its question goes to the person and a capability it lacks to nobody: neither reaches the parent's inbox.
    void (w.d.orch as any).questions.requestAnswers([{ id: 'q1', prompt: 'Which cache?', options: [{ id: 'a', label: 'A' }] }], started.childThreadId).catch(() => undefined)
    ;(w.d.orch as any).reportSubagentLacks({ threadId: started.childThreadId, parentThreadId: w.parent.id, runId: started.childRunId, tool: 'shell', lacks: 'shell', to: 'parent' })
    expect(w.d.engine.inbox.listForThread(w.parent.id)).toEqual([])
    // The next message carries the review's reply to the parent's agent, attributed, and the one after does not.
    await w.ask('What next?')
    await w.ask('And after that?')
    const delivered = w.adapter.turns.filter((turn) => turn.threadId === w.parent.id && turn.prompt.includes('takeaways from subagent'))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.prompt).toContain('What next?')
    expect(delivered[0]!.prompt).toContain('The plan looks sound.')
    // A retry with the same request id returns the same review.
    const again = await w.d.orch.startForkedSubagent({ threadId: w.parent.id, prompt: 'Review the plan', instanceId: w.own.instanceId, model: w.own.model, readOnly: false, clientRequestId: 'r1' }, 'local')
    const replay = await w.d.orch.startForkedSubagent({ threadId: w.parent.id, prompt: 'Review the plan', instanceId: w.own.instanceId, model: w.own.model, readOnly: false, clientRequestId: 'r1' }, 'local')
    expect(replay).toMatchObject({ started: true, replayed: true, childThreadId: (again as Json).childThreadId })
  })

  it('a review that cannot run on exactly what was named is refused and nothing starts', async () => {
    const w = forkWorld()
    await w.ask('Plan the cache')
    const request = { threadId: w.parent.id, prompt: 'Review', instanceId: w.own.instanceId, model: w.own.model, readOnly: false }
    expect(await w.d.orch.startForkedSubagent({ ...request, instanceId: 'agy9' }, 'local')).toMatchObject({ started: false, code: 'unknown_instance' })
    ;(w.d.orch as any).usageLimits().markModelLimited(w.own.instanceId, w.own.model, new Date(Date.now() + 3_600_000).toISOString())
    expect(await w.d.orch.startForkedSubagent(request, 'local')).toMatchObject({ started: false, code: 'usage_limited' })
    const incognito = w.d.store.createThread('Incognito', undefined, undefined, { incognito: true })
    expect(await w.d.orch.startForkedSubagent({ ...request, threadId: incognito.id }, 'local')).toMatchObject({ started: false, code: 'incognito' })
    expect(w.d.engine.delegations.listForParentThread(w.parent.id)).toEqual([])
    expect(w.childTurns).toEqual([])
    // An agent's fork that names another agent but no model is refused: the thread's model is never grafted onto it.
    ;(w.d.orch as any).usageLimits().clearInstance(w.own.instanceId)
    expect((w.d.orch as any).subagentForkSpec(w.parent.id, { origin: 'agent', instanceId: 'claude', readOnly: false })).toMatchObject({ ok: false, code: 'model_not_offered' })
    expect((w.d.orch as any).subagentForkSpec(w.parent.id, { origin: 'agent', instanceId: w.own.instanceId, readOnly: false })).toMatchObject({ ok: true, fork: { instanceId: w.own.instanceId, model: w.own.model } })
  })

  it('an agent\'s fork starts with the conversation so far; a takeaway skips the wake and reaches the next sent message once', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const w = forkWorld(async () => {
      await gate
      return 'Eviction by size is fine.'
    })
    await w.ask('Plan the cache')
    w.steps['delegate review'] = async (tools) => {
      w.out.task = await tools.delegateTask({ prompt: 'Review the cache plan', title: 'Cache reviewer', workspace: 'shared', fork: {} } as never, { toolCallId: 'fork-call' }) as Json
    }
    await w.say('delegate review')
    await waitFor(() => w.childTurns.length === 1, 'the forked subagent to start')
    expect(w.childTurns[0]!.prompt).toContain('User: Plan the cache')
    expect(w.childTurns[0]!.prompt).not.toContain('delegate review')
    expect(w.childTurns[0]!.priorHistory).toBe('')
    const taken = await w.d.orch.attachSubagentTakeaway({ threadId: w.parent.id, childThreadId: w.out.task!.childThreadId, text: 'Keep the LRU, cap it at 64 MB.' })
    expect(taken).toMatchObject({ attached: true })
    // Not a merge-back: the parent's queue stays open.
    expect(w.d.orch.queueSnapshot(w.parent.id).open).toBe(true)
    release()
    await w.settled(w.out.task!.childRunId)
    // The agent's fork reports as every subagent does: its result wakes the parent, whose wake turn leaves the takeaway.
    await waitFor(() => w.d.engine.inbox.listForThread(w.parent.id).some((row) => row.kind === 'child_result'), 'the result notice')
    w.reconciler.runOnce()
    await waitFor(() => w.parentRuns().some((run) => run.source === 'wake' && run.status === 'completed'), 'the wake turn')
    const parentPrompts = () => w.adapter.turns.filter((turn) => turn.threadId === w.parent.id).map((turn) => turn.prompt)
    expect(parentPrompts().filter((prompt) => prompt.includes('cap it at 64 MB'))).toEqual([])
    await w.ask('What next?')
    await w.ask('And after that?')
    const delivered = parentPrompts().filter((prompt) => prompt.includes('cap it at 64 MB'))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('<transfer label="takeaways from subagent Cache reviewer')
    expect(delivered[0]).toContain('What next?')
    expect(w.d.orch.getMessages(w.parent.id).filter((message) => message.kind === 'context_handoff' && message.contextHandoff?.transfer === 'takeaway').map((message) => message.content)).toEqual(['Takeaways from Cache reviewer'])
  })
})
