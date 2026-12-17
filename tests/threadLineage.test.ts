import { describe, expect, it } from 'vitest'
import { buildThreadLineageIndex, isLocalOnlyThread } from '../src/shared/threadLineage'
import type { ThreadLineage } from '../src/shared/types'

const sub = (id: string, parent: string, root = parent): { id: string; lineage: ThreadLineage } => ({
  id,
  lineage: { parentThreadId: parent, rootThreadId: root, relationship: 'subagent' }
})

describe('isLocalOnlyThread with a lineage index', () => {
  const privateRoot = { id: 'p', localOnly: true as const }
  const list = [
    privateRoot,
    // Written before children carried the flag: only the root says it is private.
    { ...sub('p-child', 'p'), localOnly: undefined },
    { ...sub('p-grandchild', 'p-child', 'p'), localOnly: undefined },
    // Carries the flag itself.
    { ...sub('p-flagged', 'p'), localOnly: true as const },
    { id: 'shared' },
    { ...sub('s-child', 'shared'), localOnly: undefined },
    { ...sub('s-grandchild', 's-child', 'shared'), localOnly: undefined },
    // Its root is gone from the list.
    { ...sub('orphan', 'gone'), localOnly: undefined },
    // The same id twice, once private: the array scan finds the private one.
    { id: 'twice', localOnly: true as const },
    { id: 'twice' },
    { ...sub('twice-child', 'twice'), localOnly: undefined }
  ]

  it('answers as the array scan does for every thread', () => {
    const index = buildThreadLineageIndex(list)
    const scanned = list.map((thread) => isLocalOnlyThread(thread, list))
    expect(list.map((thread) => isLocalOnlyThread(thread, index))).toEqual(scanned)
    expect(Object.fromEntries(list.map((thread, at) => [thread.id, scanned[at]]))).toMatchObject({
      'p-child': true,
      'p-grandchild': true,
      's-grandchild': false,
      orphan: false,
      'twice-child': true
    })
  })
})
