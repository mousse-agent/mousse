/**
 * How a thread a bot handed work to stands as its subagents end (`jobThreadIn`), on the real run engine. Between a
 * subagent's end and the turn that answers it, the thread runs nothing: it must not read as done, or the bot is told an
 * old reply as the final one. A turn's own end must read as done at once.
 */
import { afterEach, expect, it } from 'vitest'
import { jobThreadIn, type LaunchedThreadMeta } from '../../src/mms/bots/launchedThreads'
import { readRunResultText } from '../../src/mms/run/delegation/hold'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'

let f: DelegationFixture
afterEach(() => f.dispose())

it('is not done until the turn that answers its subagent ended, and gives each turn\'s own reply', async () => {
  f = delegationFixture()
  const first = await f.runningRun('parent')
  const task = await f.delegate(first.runId, 'review')
  const threads: LaunchedThreadMeta[] = [
    { id: 'parent', name: 'Page A', createdByThreadId: 'chat' },
    { id: task.childThreadId, createdByThreadId: 'parent', lineage: { parentThreadId: 'parent', rootThreadId: 'parent', relationship: 'subagent' } }
  ]
  const asking = new Set<string>()
  const seen = () => jobThreadIn({
    threads: { listAllThreads: () => threads }, engine: f.engine, asks: (id) => asking.has(id),
    recorded: (threadId, runId) => readRunResultText(f.store, threadId, runId)
  }, 'parent')
  f.engine.markTerminal(first.runId, 'completed', undefined, { resultText: 'Which color?' })
  expect(seen()).toMatchObject({ status: 'subagents', runId: first.runId })

  // The subagent waits for a person: the reply is there all the same.
  asking.add(task.childThreadId)
  expect(seen()).toMatchObject({ status: 'needs_input', runId: first.runId })
  asking.clear()

  f.finish(task.childRunId, 'Looks good.')
  for (const effect of f.outbox.listForThread('parent')) f.outbox.cancel(effect.effectId, f.now(), 'test')
  expect(seen()).toMatchObject({ status: 'subagents', runId: first.runId })

  const wake = f.reconciler.runOnce().wakes.wakes.find((id) => f.engine.getRun(id)!.threadId === 'parent')!
  expect(seen().status).not.toBe('done')
  f.engine.markStarting(wake)
  f.engine.markRunning(wake)
  expect(seen().status).toBe('running')
  // The effect that started the turn is still open here: the end is told once, as the end.
  f.engine.markTerminal(wake, 'completed', undefined, { resultText: 'Page A is fixed.' })
  expect(seen()).toMatchObject({ status: 'done', runId: wake })
})
