import { describe, expect, it, vi } from 'vitest'

import { SerializedAutosave, reconcileWithDisk } from '../src/renderer/utils/fileWorkspace'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}



describe('what a read of an open file means', () => {
  const opened = { content: 'old', savedContent: 'old', revision: 'r1' }
  it.each([
    ['nothing changed', { ...opened, content: 'mine' }, { content: 'old', revision: 'r1' }, 'unchanged'],
    ['a clean editor takes the disk', opened, { content: 'theirs', revision: 'r2' }, 'replace'],
    ['a clean editor takes bytes that are no longer UTF-8 and look the same', opened, { content: 'old', revision: 'r2', notUtf8: true }, 'replace'],
    ['an edit is never dropped', { ...opened, content: 'mine' }, { content: 'theirs', revision: 'r2' }, 'conflict'],
    ['the unanswered save arrived', { ...opened, content: 'more', sent: 'mine' }, { content: 'mine', revision: 'r2' }, 'arrived'],
    ['the unanswered save never arrived', { ...opened, content: 'more', sent: 'mine' }, { content: 'old', revision: 'r1' }, 'unchanged'],
    ['bytes that are not UTF-8 are not the text that was sent', { ...opened, sent: 'mine' }, { content: 'mine', revision: 'r2', notUtf8: true }, 'conflict'],
    ['another text came after the unanswered save', { ...opened, sent: 'mine' }, { content: 'theirs', revision: 'r2' }, 'conflict']
  ] as const)('%s', (_name, file, disk, found) => {
    expect(reconcileWithDisk(file, disk)).toBe(found)
  })
})

describe('SerializedAutosave', () => {
  it('writes edits made during a save after it, one save at a time', async () => {
    const first = deferred<string>()
    const writes: string[] = []
    const onSaved = vi.fn()
    const queue = new SerializedAutosave({
      save: async (content) => { writes.push(content); return writes.length === 1 ? first.promise : 'v2' },
      onSaved, onError: vi.fn(), delay: 1
    })
    queue.schedule('b')
    const flushing = queue.flush()
    queue.schedule('c')
    expect(writes).toEqual(['b'])
    first.resolve('v1')
    await flushing
    expect(writes).toEqual(['b', 'c'])
    expect(onSaved.mock.calls).toEqual([['b', 'v1'], ['c', 'v2']])
  })

  it('disposes pending follow-up writes and suppresses stale completion callbacks', async () => {
    const first = deferred<string>()
    const writes: string[] = []
    const onSaved = vi.fn()
    const queue = new SerializedAutosave({ save: async (content) => { writes.push(content); return first.promise }, onSaved, onError: vi.fn(), delay: 1 })
    queue.schedule('b')
    const flushing = queue.flush()
    queue.schedule('c')
    queue.dispose()
    first.resolve('v1')
    await flushing
    expect(writes).toEqual(['b'])
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('retains the latest pending edit after a failed save for explicit retry', async () => {
    const save = vi.fn(async (_content: string) => 'v1').mockRejectedValueOnce(new Error('offline'))
    const onError = vi.fn()
    const queue = new SerializedAutosave({ save, onSaved: vi.fn(), onError, delay: 1 })
    queue.schedule('')
    await queue.flush()
    expect(onError).toHaveBeenCalledOnce()
    await queue.flush()
    expect(save.mock.calls).toEqual([[''], ['']])
  })
})
