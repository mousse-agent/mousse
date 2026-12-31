/**
 * The runs of bots' work on other computers are followed to their end (`RemoteWorkRuns`): the end is told once, for the run
 * the work waits for and no other, through a computer that is away, and never after the work moved on.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { RemoteWorkRuns, type RemoteWork } from '../../src/mms/bots/remoteWorkRuns'
import type { RunWaitReply } from '../../src/mms/run/runWait'

const work: RemoteWork = { jobId: 'j1', threadId: 'nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', runId: 'r1', starter: 'local' }
const refusal = (code: string) => Object.assign(new Error(code), { code })
const finished = (runId: string, status: 'completed' | 'failed' | 'interrupted' = 'completed', more: Partial<RunWaitReply> = {}): RunWaitReply => ({ status: 'finished', run: { runId, status }, resultText: `Reply of ${runId}.`, ...more })
let runs: RemoteWorkRuns
afterEach(() => runs.stop())

function follower(replies: Array<RunWaitReply | Error>, open: () => RemoteWork | undefined = () => work) {
  const ended = vi.fn()
  const follow = vi.fn(async (_target: unknown, request: { signal?: AbortSignal }) => {
    const next = replies.shift()
    if (!next) return new Promise<RunWaitReply>((resolve) => request.signal?.addEventListener('abort', () => resolve({ status: 'timeout' })))
    if (next instanceof Error) throw next
    return next
  })
  runs = new RemoteWorkRuns({ reads: () => ({ follow: follow as never }), computer: () => 'Mac mini', open, ended, retryMs: 1, idleMs: 1 })
  return { ended, follow }
}
const settled = () => vi.waitFor(() => expect(runs.following()).toEqual([]))

it.each<[string, Array<RunWaitReply | Error>, unknown]>([
  ['its reply', [{ status: 'timeout', run: { runId: 'r1', status: 'running' } }, finished('r1')], { status: 'done', result: 'Reply of r1.' }],
  ['a computer that was away', [refusal('computer_offline'), refusal('computer_offline'), finished('r1')], { status: 'done', result: 'Reply of r1.' }],
  ['a person asked there first', [{ status: 'needs_input', run: { runId: 'r1', status: 'running' }, needsInput: { requests: 1 } }, finished('r1', 'failed', { resultText: undefined })], { status: 'failed' }],
  ['a restart there', [finished('r1', 'interrupted', { run: { runId: 'r1', status: 'interrupted', interruptedBy: 'daemon_restart', restartCause: 'crash' }, resultText: undefined })], { status: 'stopped', stoppedBy: 'crash' }],
  ['the run that carried it on after a pause', [finished('r2', 'completed', { continuedFrom: 'r1' })], { status: 'done', result: 'Reply of r2.', endedRunId: 'r2' }],
  ['never the end of an earlier run', [finished('r0'), finished('r1')], { status: 'done', result: 'Reply of r1.' }],
  ['its thread gone', [refusal('remote_thread_gone')], { status: 'gone' }]
])('tells the end once: %s', async (_name, replies, end) => {
  const { ended, follow } = follower(replies)
  runs.follow([work])
  // Looked at again on each upkeep pass: still one loop.
  runs.follow([work])
  await settled()
  expect(ended.mock.calls).toEqual([[work, end]])
  expect(follow).toHaveBeenLastCalledWith(expect.objectContaining({ remoteThreadId: 't1', starter: 'local' }), expect.objectContaining({ runId: 'r1' }))
})

it('looks again at a run after which more comes, until the thread there went on with another or is done', async () => {
  const { ended } = follower([finished('r1', 'completed', { more: true }), finished('r1', 'completed', { more: true, nextRunId: 'r2' }), finished('r2', 'completed', { more: false })], () => current)
  let current = work
  runs.follow([current])
  await settled()
  expect(ended.mock.calls.map(([, end]) => end)).toEqual([
    { status: 'done', result: 'Reply of r1.', more: true }, { status: 'done', result: 'Reply of r1.', more: true, nextRunId: 'r2' }
  ])
  current = { ...work, runId: 'r2' }
  runs.follow([current])
  await settled()
  expect(ended).toHaveBeenLastCalledWith(current, { status: 'done', result: 'Reply of r2.', more: false })
})

it('stops at a refusal, and asks again only for a new run', async () => {
  const { ended, follow } = follower([refusal('computer_not_shared'), finished('r2')], () => current)
  let current = work
  runs.follow([current])
  await settled()
  runs.follow([current])
  expect(follow).toHaveBeenCalledTimes(1)
  current = { ...work, runId: 'r2' }
  runs.follow([current])
  await settled()
  expect(ended.mock.calls).toEqual([[current, { status: 'done', result: 'Reply of r2.' }]])
})

it('work that ended or moved on meanwhile is let go, with nothing told', async () => {
  let open: RemoteWork | undefined = work
  const { ended } = follower([{ status: 'timeout', run: { runId: 'r1', status: 'running' } }], () => { const now = open; open = undefined; return now })
  runs.follow([work])
  await settled()
  expect(ended).not.toHaveBeenCalled()
})

it('older work is read two at a time for each computer, and one that refuses makes room', async () => {
  const older = Array.from({ length: 4 }, (_, index): RemoteWork => ({ ...work, jobId: `old${index}`, older: true }))
  const elsewhere: RemoteWork = { ...older[0]!, jobId: 'far', threadId: 'nod_22222222222222222222222222:t9' }
  follower([refusal('computer_not_shared')], () => work)
  runs.follow([...older, elsewhere, work])
  expect(runs.following()).toEqual(['old0:r1', 'old1:r1', 'far:r1', 'j1:r1'])
  await vi.waitFor(() => expect(runs.following()).not.toContain('old0:r1'))
  runs.follow(older)
  expect(runs.following()).toEqual(['old1:r1', 'far:r1', 'j1:r1', 'old2:r1'])
})
