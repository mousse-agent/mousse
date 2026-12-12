// @vitest-environment jsdom
/**
 * The Projects tree reads each group's threads from one pass over the list: the same threads, in the same order, as
 * filtering the list once per group, while asking each thread's group once.
 */
import { describe, expect, it } from 'vitest'
import { threadsByListGroup } from '../../src/renderer/components/ThreadsSidebar'

const OTHER = '__other__'
// Projects `p1` and `p2` are one group (the same project on two computers); `gone` was removed from the sidebar.
const groupOfProject: Record<string, string> = { p1: 'g1', p2: 'g1', p3: 'g3' }
const listGroupOf = (projectId: string | undefined): string => (projectId && groupOfProject[projectId]) || OTHER

const threads = [
  { id: 't1', projectId: 'p1' },
  { id: 't2', projectId: undefined },
  { id: 't3', projectId: 'p3' },
  { id: 't4', projectId: 'p2' },
  { id: 't5', projectId: 'gone' },
  { id: 't6', projectId: 'p1' }
]

describe('threadsByListGroup', () => {
  it('gives each group the threads a per-group filter gives, in list order', () => {
    const byGroup = threadsByListGroup(threads, listGroupOf)
    for (const groupId of ['g1', 'g3', OTHER]) {
      expect(byGroup.get(groupId)).toEqual(threads.filter((thread) => listGroupOf(thread.projectId) === groupId))
    }
    expect(byGroup.get('g1')?.map((thread) => thread.id)).toEqual(['t1', 't4', 't6'])
    expect(byGroup.get(OTHER)?.map((thread) => thread.id)).toEqual(['t2', 't5'])
    // A group with no threads has no entry: the tree reads it as none.
    expect(byGroup.has('g-empty')).toBe(false)
  })

  it('asks each thread\'s group once, however many groups there are', () => {
    let asked = 0
    threadsByListGroup(threads, (projectId) => {
      asked += 1
      return listGroupOf(projectId)
    })
    expect(asked).toBe(threads.length)
  })
})
