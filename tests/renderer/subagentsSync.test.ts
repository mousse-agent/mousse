/**
 * The side panel's subagent list for a thread, kept current by `createSubagentsSync`. A thread on another computer is
 * read over the network (a large list is a paged read), which can take longer than its running subagents take to change.
 *
 * Inputs: reads that answer in order, late, or fail; `subagents.updated` notes while a read is out or not; the panel
 * letting go of the thread and opening it again while a read is out.
 * Rules: every answer that comes back is shown, in order, and the newest change is always read in the end; a failed read
 * is asked again while the thread is watched; at most one read per thread is out; an answer for a thread let go is
 * never shown.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSubagentsSync } from '../../src/renderer/lib/subagentsSync'
import type { SubagentSummary, SubagentsUpdatedEvent } from '../../src/shared/subagents'

interface Read {
  threadId: string
  resolve: (rows: SubagentSummary[]) => void
  reject: (error: Error) => void
}

const row = (title: string, state: SubagentSummary['state']): SubagentSummary => ({ childThreadId: title, title, state }) as SubagentSummary

/** Lets settled reads run their handlers and zero-length waits fire (the sync's debounce and retry are 0 here). */
const tick = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function harness(retryDelaysMs: readonly number[] = [0], debounceMs = 0) {
  const reads: Read[] = []
  const applied: Array<{ threadId: string; titles: string[] }> = []
  let notify: ((event: SubagentsUpdatedEvent) => void) | null = null
  const sync = createSubagentsSync({
    list: (threadId) => new Promise((resolve, reject) => reads.push({ threadId, resolve, reject })),
    onUpdated: (cb) => {
      notify = cb
      return () => (notify = null)
    },
    apply: (threadId, rows) => applied.push({ threadId, titles: rows.map((entry) => `${entry.title}:${entry.state}`) }),
    debounceMs,
    retryDelaysMs
  })
  return {
    sync,
    reads,
    applied,
    update: async (parentThreadId: string) => {
      notify?.({ parentThreadId })
      await tick()
    },
    answer: async (index: number, rows: SubagentSummary[]) => {
      reads[index].resolve(rows)
      await tick()
    },
    fail: async (index: number) => {
      reads[index].reject(new Error('The answer from AEONIX expired before it was read. Try again.'))
      await tick()
    }
  }
}

describe('subagent list sync', () => {
  it('shows each answer while the subagents keep changing faster than a read comes back', async () => {
    const h = harness()
    h.sync.watch('remote:parent')
    expect(h.reads).toHaveLength(1)
    // Three subagents start while the first read is still out: no second read is sent yet.
    await h.update('remote:parent')
    await h.update('remote:parent')
    expect(h.reads).toHaveLength(1)
    await h.answer(0, [row('A', 'starting')])
    expect(h.applied.at(-1)?.titles).toEqual(['A:starting'])
    // The changes made while it was out are read once, and again for a change during that read.
    expect(h.reads).toHaveLength(2)
    await h.update('remote:parent')
    await h.answer(1, [row('A', 'working'), row('B', 'starting')])
    expect(h.applied.at(-1)?.titles).toEqual(['A:working', 'B:starting'])
    expect(h.reads).toHaveLength(3)
    await h.answer(2, [row('A', 'done'), row('B', 'working')])
    expect(h.applied.map((entry) => entry.titles)).toEqual([['A:starting'], ['A:working', 'B:starting'], ['A:done', 'B:working']])
    expect(h.reads).toHaveLength(3)
  })

  it('asks again after a failed read instead of leaving the panel empty or stale', async () => {
    const h = harness()
    h.sync.watch('remote:parent')
    await h.fail(0)
    expect(h.applied).toEqual([])
    expect(h.reads).toHaveLength(2)
    await h.fail(1)
    expect(h.reads).toHaveLength(3)
    await h.answer(2, [row('A', 'done')])
    expect(h.applied).toEqual([{ threadId: 'remote:parent', titles: ['A:done'] }])
  })

  it('reads a change made during a failed read without waiting out the retry', async () => {
    // A retry a minute away: only the change made during the failed read can bring the next read forward.
    const h = harness([60_000])
    h.sync.watch('remote:parent')
    await h.answer(0, [row('A', 'starting')])
    await h.update('remote:parent')
    await h.update('remote:parent')
    expect(h.reads).toHaveLength(2)
    await h.update('remote:parent')
    await h.fail(1)
    expect(h.reads).toHaveLength(3)
    await h.answer(2, [row('A', 'working')])
    expect(h.applied.at(-1)?.titles).toEqual(['A:working'])
  })

  describe('while notes keep coming', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    // Notes every 100 ms, closer together than the 150 ms debounce: each must not move the next read back.
    const steady = async (h: ReturnType<typeof harness>, ms: number) => {
      for (let at = 0; at < ms; at += 100) {
        void h.update('remote:parent')
        await vi.advanceTimersByTimeAsync(100)
      }
    }

    it('still reads the list after a change, however often the notes come', async () => {
      vi.useFakeTimers()
      const h = harness([60_000], 150)
      h.sync.watch('remote:parent')
      h.reads[0].resolve([row('A', 'starting')])
      await vi.advanceTimersByTimeAsync(0)
      await steady(h, 1_000)
      expect(h.reads.length).toBeGreaterThan(1)
    })

    it('still asks again after a failed read, however often the notes come', async () => {
      vi.useFakeTimers()
      const h = harness([1_000], 150)
      h.sync.watch('remote:parent')
      h.reads[0].reject(new Error('busy'))
      await vi.advanceTimersByTimeAsync(0)
      await steady(h, 1_000)
      expect(h.reads.length).toBeGreaterThan(1)
    })
  })

  it('never shows an answer for a thread the panel let go of, and reads afresh when it opens it again', async () => {
    const h = harness()
    const release = h.sync.watch('remote:parent')
    release()
    h.sync.watch('remote:parent')
    expect(h.reads).toHaveLength(2)
    // The read from before the release answers last-but-one; only the new read is shown.
    await h.answer(1, [row('A', 'working')])
    await h.answer(0, [row('A', 'starting')])
    expect(h.applied).toEqual([{ threadId: 'remote:parent', titles: ['A:working'] }])
    // A failure of the old read asks nothing more.
    expect(h.reads).toHaveLength(2)
  })

  it('stops asking a failed thread once nothing watches it', async () => {
    const h = harness()
    const release = h.sync.watch('remote:parent')
    release()
    await h.fail(0)
    expect(h.reads).toHaveLength(1)
  })

  it('reads each watched thread on its own and ignores notes for threads nobody watches', async () => {
    const h = harness()
    h.sync.watch('a')
    h.sync.watch('b')
    await h.update('elsewhere')
    expect(h.reads.map((read) => read.threadId)).toEqual(['a', 'b'])
    await h.update('a')
    await h.answer(1, [row('B', 'done')])
    await h.answer(0, [row('A', 'working')])
    expect(h.reads.map((read) => read.threadId)).toEqual(['a', 'b', 'a'])
    expect(h.applied).toEqual([
      { threadId: 'b', titles: ['B:done'] },
      { threadId: 'a', titles: ['A:working'] }
    ])
  })
})
