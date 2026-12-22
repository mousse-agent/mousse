import type { Thread, ThreadLineage } from '../../shared/types'

/** The lineage a new child of `parent` gets: rooted where the parent is rooted. */
export function lineageForChild(parent: Pick<Thread, 'id' | 'lineage'>): ThreadLineage {
  return { parentThreadId: parent.id, rootThreadId: parent.lineage?.rootThreadId ?? parent.id, relationship: 'subagent' }
}
