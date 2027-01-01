/**
 * How the jobs a bot handed to threads stand in the lists it reads ("Your work now"): each as the run engine, or the
 * lists of the computer it runs on, say when the turn is built. The ledger keeps what it kept, and nothing is told.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { jobThreadIn, remoteStandingOf, type LaunchedThreadMeta } from '../../src/mms/bots/launchedThreads'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import type { RemoteListsPort } from '../../src/mms/protocol/remoteListsPort'
import type { RunPause } from '../../src/mms/run/types'
import type { QueuedMessage, Thread, ThreadActivityState } from '../../src/shared/types'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

const FAR = 'nod_7xwp4dj8cje2ccefp29rcjnxs4:t1'
const UNTIL = '2026-11-07T14:05:00.000Z'

let f: BotFixture
let botId: string
let threads: LaunchedThreadMeta[]
let asking: Set<string>
let lists: Pick<RemoteListsPort, 'threads' | 'activity' | 'live'> | undefined

beforeEach(async () => {
  f = botFixture()
  threads = [{ id: 't1', name: 'Fix the login page', createdByThreadId: 'chat' }]
  asking = new Set()
  lists = undefined
  f.host.jobThread = (threadId, runId) => jobThreadIn({ threads: { listAllThreads: () => threads }, engine: f.runs, asks: (id) => asking.has(id) }, threadId, runId)
  f.host.remoteStanding = (threadId) => remoteStandingOf(lists, threadId)
  const { journal, pack } = createProfileBotMemory({
    memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store,
    context: {
      timeZone: () => 'UTC', situation: (id) => ({ work: f.bots.listWork(id).now }), jobs: (id, limit, since) => f.store.recentJobs(id, limit, since),
      jobStanding: (job) => f.bots.jobStanding(job)
    }
  })
  f.host.journal!.appendInTx = (tx, row) => journal.appendInTx(tx, row)
  f.host.context = pack
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Alpha', description: 'Help me with my work.', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

async function chat(text: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: text })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}
/** A run of `threadId`, in `running`. */
async function runs(threadId: string, key = `send:${threadId}`) {
  const sent = await f.runs.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: key, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  f.runs.markStarting(sent.runId)
  return f.runs.markRunning(sent.runId)
}
const pauses = (runId: string, more: Partial<RunPause>) =>
  f.runs.pauseRun({ runId, pause: { reason: 'usage_limit', until: UNTIL, estimated: false, count: 1, autoResume: true, ...more }, ...(more.autoResume === false ? {} : { resumeAt: UNTIL }) })
/** A message whose turn did not start: back in the queue, which waits for a person there. */
async function stuck(more: Partial<QueuedMessage>) {
  const sent = await f.runs.dispatch({ kind: 'send', starter: 'local', threadId: 't1', clientRequestId: 's1', source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  const at = new Date(f.clock.now).toISOString()
  f.outbox.cancel(f.outbox.enqueue({ threadId: 't1', runId: sent.runId, kind: 'turn.start', payload: {} }).effectId, at, 'test')
  f.runs.queue.mutate('t1', (items) => [...items, { id: 'q1', threadId: 't1', content: 'And the page', intent: 'normal', state: 'pending', runId: sent.runId, order: 1, createdAt: at, ...more } as QueuedMessage])
}
const there = (state: ThreadActivityState | undefined, row: Partial<Thread> = {}, live = true) => {
  lists = {
    threads: () => [{ id: FAR, node: FAR.split(':')[0], name: 'Fix the login page', updatedAt: '2026-10-11T09:00:00.000Z', ...row } as Thread],
    activity: (): Record<string, ThreadActivityState> => (state ? { [FAR]: state } : {}), live: () => live
  }
}
/** Every row the bots keep but the memory's own, which each turn writes. */
const kept = () => f.store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'bot_memory%' AND name NOT LIKE 'sqlite%'")
  .map(({ name }) => [name, f.store.all(`SELECT * FROM "${String(name)}"`)])
const noticeTurns = () => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('job:'))

/** `told`: whether the ledger tells the bot of that state by itself, as it always has: only when a person must act. */
it.each<[string, { on?: string; now: () => unknown; says: string[]; never?: string[]; told?: number }]>([
  ['its turn runs', { now: () => runs('t1'), says: ['(mousse://thread/t1, working)'] }],
  ['its turn waits to start', { now: () => f.runs.dispatch({ kind: 'send', starter: 'local', threadId: 't1', clientRequestId: 's1', source: 'gui' }), says: ['queued'], never: ['working'] }],
  ['only its subagent works', {
    now: async () => {
      threads.push({ id: 'child', createdByThreadId: 't1', lineage: { parentThreadId: 't1', rootThreadId: 't1', relationship: 'subagent' } })
      f.runs.markTerminal((await runs('t1')).runId, 'completed')
      await runs('child')
    }, says: ['waiting on its subagents'], never: ['working']
  }],
  ['a usage limit that ends by itself', { now: async () => pauses((await runs('t1')).runId, {}), says: ['paused', 'usage limit', 'by itself at Sat 7 Nov 2026, 14:05'], never: ['working'] }],
  ['a usage limit only a person ends', { now: async () => pauses((await runs('t1')).runId, { autoResume: false }), says: ['paused', 'usage limit', 'until a person'], never: ['working', 'by itself'], told: 1 }],
  ['its next message is held since a Stop', { now: () => stuck({ heldAfterStop: true }), says: ['paused after a Stop', 'until a person'], never: ['working', 'by itself'], told: 1 }],
  ['its next turn could not start', { now: () => stuck({}), says: ['paused', 'could not start', 'until a person'], never: ['working', 'by itself'], told: 1 }],
  ['it asks something', { now: async () => { await runs('t1'); asking.add('t1') }, says: ['waiting for a person'], never: ['working'], told: 1 }],
  ['nothing of it runs', { now: () => {}, says: ['not running'], never: ['working'] }],
  ['another computer that works on it', { on: FAR, now: () => there('processing'), says: [`(mousse://thread/${FAR}, working)`] }],
  ['another computer where it waits for a person', { on: FAR, now: () => there('awaiting_input'), says: ['waiting for a person'] }],
  ['another computer whose list is an old copy', { on: FAR, now: () => there('processing', {}, false), says: ["can't check, last heard from 7 Nov 2026"], never: ['working', 'not running', 'done'] }],
  ['another computer that is not listed', { on: FAR, now: () => { lists = undefined }, says: ["can't check, last heard from 7 Nov 2026"], never: ['working', 'not running', 'done'] }]
])('a job reads as it stands now: %s', async (_name, { on = 't1', now, says, never = [], told = 0 }) => {
  const turn = await chat('Fix the login page')
  const { jobId } = f.bots.openJob(botId, turn.activation.id, { threadId: on, title: 'Fix the login page', sent: 'Fix it.' })
  await finish(f, turn.payload, 'completed', { text: 'Started.' })
  await now()
  const asked = await chat('How is it going?')
  const before = kept()
  const view = /^Your work now: .*$/m.exec(f.host.context!.chatWorkNow!({ botId, activationId: asked.activation.id, work: { jobs: f.store.openJobsOf(botId), replyTo: [], related: [], words: '', touched: {} } }))![0]
  // The list the turn got, read once more: the same words, and nothing the bots keep changed by reading it.
  expect(asked.prepared.preamble).toContain(view)
  expect(kept()).toEqual(before)
  for (const part of says) expect(view).toContain(part)
  for (const part of never) expect(view).not.toContain(part)
  // The ledger says what it always said, and looks at its thread as before.
  expect(f.store.job(jobId)).toMatchObject({ state: 'running' })
  await finish(f, asked.payload, 'completed', { text: 'Like this.' })
  f.bots.checkJobs(on)
  await flush()
  expect(f.store.job(jobId)).toMatchObject({ state: told ? 'needs_input' : 'running' })
  expect(noticeTurns()).toHaveLength(told)
})
