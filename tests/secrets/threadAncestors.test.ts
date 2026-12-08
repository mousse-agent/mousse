/**
 * A subagent's text is masked with the secrets of every thread above it. The lookup runs for every piece of a streamed
 * reply, so it reads threads from the warm lists, and in full only for a thread the lists do not have.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { threadAncestors } from '../../src/mms/secrets/threadAncestors'

let home: string
let store: ThreadDataStore
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-thread-ancestors-'))
  process.env.MOUSSE_HOME = home
  store = new ThreadDataStore(new ProjectManager())
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
})

function chain() {
  const root = store.createThread('Root').id
  const child = store.createThread('Child', undefined, undefined, { lineage: { parentThreadId: root, rootThreadId: root, relationship: 'subagent' } }).id
  const grandchild = store.createThread('Grandchild', undefined, undefined, { lineage: { parentThreadId: child, rootThreadId: root, relationship: 'subagent' } }).id
  return { root, child, grandchild }
}

it('names every thread above a subagent, without reading a thread the lists hold', () => {
  const { root, child, grandchild } = chain()
  store.listAllThreads()
  const reads = vi.spyOn(store, 'getThread')
  expect(threadAncestors(store, grandchild)).toEqual([root, child])
  expect(threadAncestors(store, child)).toEqual([root])
  expect(threadAncestors(store, root)).toEqual([])
  expect(reads).not.toHaveBeenCalled()
})

it('reads a thread the lists do not hold', () => {
  const { root, child, grandchild } = chain()
  const lists = vi.spyOn(store, 'peekThread').mockReturnValue(undefined)
  expect(threadAncestors(store, grandchild)).toEqual([root, child])
  lists.mockRestore()
})
