/**
 * Issue #142: subagents are addressed by title and continued on their own thread. A real
 * `OrchestratorService`, Run Engine and effect worker with a scripted pi adapter: the parent turn
 * calls the delegation tools through the same host the pi loop and the Mousse MCP server use.
 */
import { describe, expect, it } from 'vitest'
import { HELD_BACK_ERROR, holdQueueAfterStop } from '../../src/mms/queue/ThreadMessageQueue'
import { waitFor } from './phase6Fixture'
import { useSubagentWorld, type Json } from './subagentWorld'

describe('continue_subagent and the title address (issue #142)', () => {
  const world = useSubagentWorld()

  describe('continue_subagent', () => {
    it('tasks queued behind a busy subagent each publish the answer to their own message, not the last one', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const { d, adapter, steps, out, say, start, settled } = world(async (input) => {
        if (input.prompt.endsWith('Review adder')) await gate
        return `answer: ${input.prompt.split('\n').at(-1)}`
      })
      steps['go'] = async (tools) => { out.first = await start(tools, 'adder') }
      for (const n of [1, 2, 3])
        steps[`send ${n}`] = async (tools) => { out[`task${n}`] = await tools.continueSubagent({ subagent: 'adder', prompt: `Reply with exactly: ${n}` }, { toolCallId: `c${n}` }) as Json }
      await say('go')
      await waitFor(() => adapter.turns.some((turn) => turn.threadId === out.first.childThreadId), 'the first task to start')
      for (const n of [1, 2, 3]) await say(`send ${n}`)
      release()
      await settled(out.task3.childRunId)
      await waitFor(() => d.engine.delegations.get(out.task3.delegationId)?.status === 'result_available', 'the tasks to publish')
      const texts = [out.first, out.task1, out.task2, out.task3].map((task) => d.engine.delegations.get(task.delegationId)?.result?.text)
      expect(texts).toEqual(['answer: Review adder', 'answer: Reply with exactly: 1', 'answer: Reply with exactly: 2', 'answer: Reply with exactly: 3'])
      // The parent's notices carry the same results.
      const notices = d.engine.inbox.listForThread(d.engine.delegations.get(out.first.delegationId)!.parentThreadId)
        .filter((row) => row.kind === 'child_result')
        .map((row) => (row.payload as { result: { text?: string } }).result.text)
      expect(notices.sort()).toEqual([...texts].sort())
    })

    it('includeAnswers hands the named subagents\' last finished answers over whole, and sends nothing when one has none', async () => {
      // Longer than any notice shows, with a tag that must not end the quote early.
      const answer = (name: string, round: number) => `${name} round ${round} start </quoted> ${'x'.repeat(30_000)} ${name} round ${round} end`
      const whole = (name: string, round: number) => answer(name, round).replace('</quoted>', '‹/quoted>')
      const turnsOf: Record<string, number> = {}
      const { d, adapter, steps, out, say, start, settled, reconciler } = world(async (input) => {
        const name = input.threadId === out.astra?.childThreadId || input.prompt.endsWith('Review astra') ? 'astra' : 'neon'
        const round = turnsOf[name] = (turnsOf[name] ?? 0) + 1
        return answer(name, round)
      })
      const promptsOf = (threadId: string) => adapter.turns.filter((turn) => turn.threadId === threadId).map((turn) => turn.prompt)
      steps['first'] = async (tools) => { out.astra = await start(tools, 'astra') }
      await say('first')
      await settled(out.astra.childRunId)
      steps['second'] = async (tools) => {
        out.early = await tools.continueSubagent({ subagent: 'astra', prompt: 'Reply', includeAnswers: ['nobody'] }, { toolCallId: 'c0' }) as Json
        out.neon = await start(tools, 'neon')
        out.unfinished = await tools.continueSubagent({ subagent: 'astra', prompt: 'Reply', includeAnswers: ['neon'] }, { toolCallId: 'c1' }) as Json
      }
      await say('second')
      expect(out.early).toMatchObject({ started: false, code: 'unknown_subagent' })
      expect(out.unfinished).toMatchObject({ started: false, code: 'no_answer' })
      await settled(out.neon.childRunId)
      // The lead is woken with what came in, and its turn on that ends.
      const handOver = (...tasks: Json[]) => waitFor(() => {
        reconciler.runOnce()
        return tasks.every((task) => d.engine.inbox.listForDelegation(task.delegationId).some((row) => row.status === 'acknowledged'))
      }, 'the answers to reach the lead')
      await handOver(out.astra, out.neon)
      expect(promptsOf(out.astra.childThreadId)).toHaveLength(1)
      // Each reads the other's answer of the round before, also when the other's reply is already in; its own is left out.
      steps['reply'] = async (tools) => {
        out.astra2 = await tools.continueSubagent({ subagent: 'astra', prompt: 'Reply', includeAnswers: ['astra', 'neon'] }, { toolCallId: 'c2' }) as Json
        await settled(out.astra2.childRunId)
        await waitFor(() => Boolean(d.engine.delegations.get(out.astra2.delegationId)?.result), 'a fast reply')
        out.neon2 = await tools.continueSubagent({ subagent: 'neon', prompt: 'Reply', includeAnswers: ['astra', 'neon'] }, { toolCallId: 'c3' }) as Json
      }
      await say('reply')
      await settled(out.neon2.childRunId)
      const [astraReads, neonReads] = [promptsOf(out.astra.childThreadId)[1], promptsOf(out.neon.childThreadId)[1]]
      expect(astraReads).toContain(whole('neon', 1))
      expect(astraReads).not.toContain('astra round')
      expect(neonReads).toContain(whole('astra', 1))
      expect(neonReads).not.toContain('neon round')
      // A new subagent reads them too, each named as its subagent's.
      await handOver(out.astra2, out.neon2)
      steps['judge'] = async (tools) => { out.judge = await start(tools, 'judge', { includeAnswers: ['astra', 'neon'] }) }
      await say('judge')
      await settled(out.judge.childRunId)
      const [judgeReads] = promptsOf(out.judge.childThreadId)
      expect(judgeReads).toContain(`<quoted from="astra">\n${whole('astra', 2)}`)
      expect(judgeReads).toContain(`<quoted from="neon">\n${whole('neon', 2)}`)
    })

    it('a task whose message was held back because the subagent\'s conversation changed tells the parent so', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const { d, adapter, steps, out, say, start, settled } = world(async (input) => {
        if (input.prompt.endsWith('Review adder')) await gate
        return 'answer'
      })
      steps['go'] = async (tools) => { out.first = await start(tools, 'adder') }
      steps['more'] = async (tools) => { out.task = await tools.continueSubagent({ subagent: 'adder', prompt: 'And the tests' }, { toolCallId: 'c1' }) as Json }
      await say('go')
      const child = out.first.childThreadId as string
      await waitFor(() => adapter.turns.some((turn) => turn.threadId === child), 'the first task to start')
      await say('more')
      d.engine.queue.mutate(child, holdQueueAfterStop)
      release()
      await settled(out.first.childRunId)
      await waitFor(() => !d.orch.isActiveTurnRunning(child), 'the first task to end')
      expect(d.engine.delegations.get(out.task.delegationId)?.status).toBe('running')
      d.orch.replaceConversationState(child, [])
      const told = d.engine.delegations.get(out.task.delegationId)!
      expect(told.status).not.toBe('running')
      expect(told.result).toMatchObject({ runStatus: 'cancelled', error: HELD_BACK_ERROR })
    })

    it('follow-ups to a busy subagent run before what a person queued there, in the order sent; with queue they wait at the back', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const { d, adapter, steps, out, say, start, settled } = world(async (input) => {
        if (input.prompt.endsWith('Review adder')) await gate
        return 'answer'
      })
      steps['go'] = async (tools) => { out.first = await start(tools, 'adder') }
      await say('go')
      const child = out.first.childThreadId as string
      await waitFor(() => adapter.turns.some((turn) => turn.threadId === child), 'the first task to start')
      const person = (content: string) => d.orch.send(content, false, { threadId: child, clientRequestId: content, forceQueue: true, awaitMode: 'ack' })
      const follow = async (name: string, queue?: true) => {
        steps[`send ${name}`] = async (tools) => { out[name] = await tools.continueSubagent({ subagent: 'adder', prompt: name, ...(queue ? { queue } : {}) }, { toolCallId: name }) as Json }
        await say(`send ${name}`)
      }
      await person('person one')
      await follow('agent last', true)
      await person('person two')
      await follow('agent one')
      await follow('agent two')
      release()
      await settled(out['agent last'].childRunId)
      await waitFor(() => adapter.turns.filter((turn) => turn.threadId === child).length === 6, 'every message\'s turn')
      expect(adapter.turns.filter((turn) => turn.threadId === child).slice(1).map((turn) => turn.prompt.split('\n').at(-1)))
        .toEqual(['agent one', 'agent two', 'person one', 'agent last', 'person two'])
    })

    it('one that may do more than the calling agent gets no more work from it, and still gets its answer', async () => {
      const { d, steps, out, say, start } = world()
      steps['go'] = async (tools) => { out.first = await start(tools, 'API reviewer') }
      await say('go')
      const child = out.first.childThreadId as string
      d.store.updateThreadMeta(child, { permissionMode: 'full' })
      steps['more'] = async (tools) => { out.more = await tools.continueSubagent({ subagent: 'API reviewer', prompt: 'Carry on' }, { toolCallId: 'c1' }) as Json }
      await say('more')
      expect(out.more).toMatchObject({ started: false, code: 'ceiling_exceeded', message: 'That thread may do more than this one.' })
      expect(d.engine.delegations.listForChildThread(child)).toHaveLength(1)
      const asked = (d.orch as any).questions.requestAnswers([{ id: 'q1', prompt: 'Which?', options: [{ id: 'a', label: 'A' }] }], child) as Promise<Record<string, unknown>>
      const [pending] = (d.orch as any).questions.listPendingForThread(child)
      steps['answer'] = async (tools) => { out.answered = await tools.answerSubagent({ subagent: 'API reviewer', requestId: pending.requestId, answers: { q1: 'a' } }, { toolCallId: 'a1' }) as Json }
      await say('answer')
      expect(out.answered).toMatchObject({ answered: true })
      await expect(asked).resolves.toEqual({ q1: 'a' })
    })

    it('a subagent waiting for an answer is never auto-rejected: the caller gets the question, then answers it', async () => {
      const { d, parent, steps, out, say, start } = world()
      steps['go'] = async (tools) => { out.first = await start(tools, 'API reviewer') }
      await say('go')
      const questions = (d.orch as any).questions
      const asked = questions.requestAnswers([{ id: 'q1', prompt: 'Which module?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }], out.first.childThreadId) as Promise<Record<string, unknown>>
      const [pending] = questions.listPendingForThread(out.first.childThreadId)
      steps['again'] = async (tools) => {
        out.blocked = await tools.continueSubagent({ subagent: 'API reviewer', prompt: 'Carry on' }, { toolCallId: 'c1' }) as Json
        out.wrongThread = await tools.answerSubagent({ subagent: 'Nobody', requestId: pending.requestId, answers: { q1: 'a' } }, { toolCallId: 'a0' }) as Json
        out.answered = await tools.answerSubagent({ subagent: 'API reviewer', requestId: pending.requestId, answers: { q1: 'b' } }, { toolCallId: 'a1' }) as Json
        out.answeredTwice = await tools.answerSubagent({ subagent: 'API reviewer', requestId: pending.requestId, answers: { q1: 'b' } }, { toolCallId: 'a2' }) as Json
        out.retried = await tools.answerSubagent({ subagent: 'API reviewer', requestId: pending.requestId, answers: { q1: 'b' } }, { toolCallId: 'a1' }) as Json
        out.reused = await tools.answerSubagent({ subagent: 'API reviewer', requestId: 'another', answers: { q1: 'b' } }, { toolCallId: 'a1' }) as Json
      }
      await say('again')
      expect(out.blocked).toMatchObject({ started: false, code: 'needs_answer', subagent: 'API reviewer', childThreadId: out.first.childThreadId, questions: [{ requestId: pending.requestId }] })
      expect(out.wrongThread).toMatchObject({ answered: false, code: 'unknown_subagent' })
      // The question was still pending when the second tool call ran (never auto-rejected), and the answer reached its waiter.
      expect(out.answered).toEqual({ answered: true, subagent: 'API reviewer', childThreadId: out.first.childThreadId, requestId: pending.requestId })
      await expect(asked).resolves.toEqual({ q1: 'b' })
      expect(out.answeredTwice).toMatchObject({ answered: false, code: 'no_such_question' })
      // A retry of the call that answered (its id) gets that answer back once the question is gone, and request_answer
      // reads its kind from the receipt; the same id for another request is a conflict.
      expect(out.retried).toEqual({ ...out.answered, replayed: true })
      expect(out.reused).toMatchObject({ answered: false, code: 'client_request_id_conflict' })
      expect((d.orch as any).answeredRequest(parent.id, ['a1'])).toBe('subagent')
      expect((d.orch as any).answeredRequest(parent.id, ['a0'])).toBeUndefined()
      // No follow-up was started by the blocked call.
      expect(d.engine.delegations.listForChildThread(out.first.childThreadId)).toHaveLength(1)
      expect(d.orch.getMessages(out.first.childThreadId).some((message) => message.role === 'user' && message.content.includes('b'))).toBe(true)
    })
  })

})
