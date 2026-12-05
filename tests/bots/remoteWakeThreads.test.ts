/**
 * A bot's wake on a thread on another computer (a qualified id) is read there and followed there: its run's end there is
 * told to the bots at once, as a run's end here is, and a refusal of this computer there ends it rather than throwing.
 */
import { describe, expect, it, vi } from 'vitest'
import { RemoteWakeThreads, type RemoteWakeReads } from '../../src/mms/bots/remoteWakeThreads'
import type { RunWaitReply } from '../../src/mms/run/runWait'

const refusal = (code: string, message: string) => Object.assign(new Error(message), { code })

/** A follower over scripted replies: each `follow` takes the next one (a function is called with the request). */
function follower(replies: Array<RunWaitReply | Error | ((request: { runId?: string; timeoutMs: number; signal?: AbortSignal }) => Promise<RunWaitReply>)>, wanted = () => true) {
  const requests: Array<{ runId?: string; timeoutMs: number }> = []
  const reads: RemoteWakeReads = {
    follow: vi.fn(async (_target, request) => {
      requests.push({ ...(request.runId ? { runId: request.runId } : {}), timeoutMs: request.timeoutMs })
      const next = replies.shift()
      if (!next) return new Promise<RunWaitReply>((resolve) => request.signal?.addEventListener('abort', () => resolve({ status: 'timeout' })))
      if (next instanceof Error) throw next
      return typeof next === 'function' ? next(request) : next
    })
  }
  const ended = vi.fn()
  const threads = new RemoteWakeThreads({
    reads: () => reads,
    describe: () => ({ computer: 'Mac mini', title: 'Build' }),
    wanted: (threadId) => wanted() && threadId === 'nod_7xwp4dj8cje2ccefp29rcjnxs4:t1',
    ended,
    retryMs: 1,
    idleMs: 1
  })
  return { threads, requests, ended, reads }
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 1))
}

describe('a bot wake on a thread on another computer', () => {
  it('reads the running run there, follows it, and tells the bots when it ends there', async () => {
    let finish!: (reply: RunWaitReply) => void
    const { threads, requests, ended } = follower([
      { status: 'timeout', run: { runId: 'r9', status: 'running' } },
      () => new Promise<RunWaitReply>((resolve) => { finish = resolve })
    ])
    expect(await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')).toEqual({ state: 'running', title: 'Build', runId: 'r9', busy: true })
    await until(() => requests.length === 2)
    // The loop waits on that run there, not on whichever runs next.
    expect(requests[1]).toMatchObject({ runId: 'r9' })
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r9')).toMatchObject({ state: 'running', runId: 'r9' })
    finish({ status: 'finished', run: { runId: 'r9', status: 'completed' } })
    await until(() => ended.mock.calls.length > 0)
    expect(ended).toHaveBeenCalledWith('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', expect.objectContaining({ status: 'completed', runId: 'r9' }))
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r9')).toMatchObject({ state: 'idle', lastRun: { status: 'completed' } })
    threads.stop()
  })

  it('a late answer that an earlier run ended never makes a newer run, seen running since, look finished', async () => {
    let late!: (reply: RunWaitReply) => void
    const { threads, requests, ended } = follower([
      { status: 'timeout', run: { runId: 'r9', status: 'running' } },
      () => new Promise<RunWaitReply>((resolve) => { late = resolve }),
      // A second wake reads the thread again: r10 runs now.
      { status: 'timeout', run: { runId: 'r10', status: 'running' } }
    ])
    await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')
    await until(() => requests.length === 2)
    await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')
    late({ status: 'finished', run: { runId: 'r9', status: 'completed' } })
    await until(() => requests.length >= 4)
    // The bots hear that r9 ended, with its own outcome, and the thread is still followed, now on r10.
    expect(ended).toHaveBeenCalledWith('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', expect.objectContaining({ status: 'completed', runId: 'r9' }))
    expect(requests.length).toBeGreaterThanOrEqual(4)
    expect(requests.at(-1)).toMatchObject({ runId: 'r10' })
    expect(threads.following()).toEqual(['nod_7xwp4dj8cje2ccefp29rcjnxs4:t1'])
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r10')).toMatchObject({ state: 'running', runId: 'r10' })
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r9')).toMatchObject({ state: 'idle', lastRun: { status: 'completed' } })
    threads.stop()
  })
  it('a computer that refuses this one makes the thread unreachable, with its reason, and is never followed', async () => {
    const { threads } = follower([refusal('outside_agent_reach', 'The wait was refused: the person on Mac mini does not let this computer\'s agents change any thread there.')])
    expect(await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')).toMatchObject({ state: 'unreachable', problem: expect.stringContaining('Mac mini') })
    expect(threads.following()).toEqual([])
  })

  it('a computer that does not answer is asked again, never taken as the run ending', async () => {
    const { threads, requests, ended } = follower([
      { status: 'timeout', run: { runId: 'r9', status: 'running' } },
      refusal('computer_offline', 'Mac mini is offline.'),
      { status: 'finished', run: { runId: 'r9', status: 'failed' } }
    ])
    await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')
    await until(() => ended.mock.calls.length > 0)
    // Asked again about the same run after the failed read.
    expect(requests[2]).toMatchObject({ runId: 'r9' })
    expect(ended).toHaveBeenCalledTimes(1)
    expect(ended).toHaveBeenCalledWith('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', expect.objectContaining({ status: 'failed', runId: 'r9' }))
    threads.stop()
  })

  it('a thread deleted there ends its wakes as deleted', async () => {
    const { threads, ended } = follower([
      { status: 'timeout', run: { runId: 'r9', status: 'running' } },
      refusal('remote_thread_gone', 'Mac mini no longer shares this thread with this computer.')
    ])
    await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')
    await until(() => ended.mock.calls.length > 0)
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r9')).toEqual({ state: 'deleted' })
    threads.stop()
  })

  it('stops following once no wake waits on the thread', async () => {
    let wanted = true
    const { threads } = follower([
      { status: 'timeout', run: { runId: 'r9', status: 'running' } },
      { status: 'idle' }
    ], () => wanted)
    await threads.prime('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1')
    wanted = false
    await until(() => threads.following().length === 0)
    expect(threads.following()).toEqual([])
  })

  it('after a restart, follows the run the wake waits for, so a run that ended meanwhile is told as itself', async () => {
    const { threads, requests, ended } = follower([{ status: 'finished', run: { runId: 'r9', status: 'failed' } }])
    // Nothing read yet: the detector's first look starts the loop on the wake's run.
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r9')).toBeUndefined()
    await until(() => ended.mock.calls.length > 0)
    expect(requests[0]).toMatchObject({ runId: 'r9' })
    expect(threads.state('nod_7xwp4dj8cje2ccefp29rcjnxs4:t1', 'r9')).toMatchObject({ state: 'idle', lastRun: { status: 'failed' } })
    threads.stop()
  })

  it('a thread with a message queued behind its run is not done when that run ends, only once the queued work ran', async () => {
    const id = 'nod_7xwp4dj8cje2ccefp29rcjnxs4:t1'
    const { threads, ended } = follower([
      { status: 'timeout', run: { runId: 'r9', status: 'running' } },
      // r9 ends; its answer does not say a message waits behind it.
      { status: 'finished', run: { runId: 'r9', status: 'completed' } },
      { status: 'timeout', pending: 'queued_message' },
      { status: 'timeout', run: { runId: 'r10', status: 'running' } },
      { status: 'finished', run: { runId: 'r10', status: 'completed' } },
      { status: 'idle' }
    ])
    // What a wake on the thread being done sees each time the bots are told to look.
    const seen: Array<boolean | undefined> = []
    ended.mockImplementation(() => { seen.push(threads.state(id)?.busy) })
    await threads.prime(id)
    await until(() => seen.length >= 3)
    // Busy after r9 and after r10 ended; done only once the thread there was read idle.
    expect(seen).toEqual([true, true, false])
    expect(ended).toHaveBeenCalledWith(id, expect.objectContaining({ status: 'completed', runId: 'r10' }))
    threads.stop()
  })
})