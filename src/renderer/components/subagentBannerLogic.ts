import { isRunningSubagent, type SubagentSummary } from '../../shared/subagents'
import { lineageSubagentName } from './sideCard/lineageLogic'

/** How many subagent levels below the thread the background-work island looks for a question. */
export const BANNER_MAX_DEPTH = 3

export interface NeedingInput {
  childThreadId: string
  /** The thread a row opens: the subagent's own, or for a remote subagent its thread on that computer, where it is answered. */
  openId: string
  /** The computer a remote subagent asks on. */
  computer?: string
  /** The subagent that asks. */
  title: string
  /** The subagent of this thread it belongs to, when it is deeper than a direct subagent. */
  via: string | null
  /** That subagent's thread id: the asker's own for a direct subagent. */
  under: string
  /** The provider the asker runs on, when it names one. */
  provider?: string
}

/**
 * The subagents below `rootThreadId` that are waiting on an answer, from the lists the store holds,
 * nearest first. A subagent can start subagents of its own and one of those can ask, so the walk
 * follows every subagent that is still going, down to `BANNER_MAX_DEPTH` levels.
 */
export function collectNeedingInput(
  listsByParent: Readonly<Record<string, readonly SubagentSummary[]>>,
  rootThreadId: string | null | undefined,
  maxDepth = BANNER_MAX_DEPTH
): NeedingInput[] {
  if (!rootThreadId) return []
  const found: NeedingInput[] = []
  const visited = new Set<string>([rootThreadId])
  const walk = (parentId: string, depth: number, via: string | null, under: string | null): void => {
    for (const subagent of listsByParent[parentId] ?? []) {
      if (subagent.state === 'needs_input') {
        found.push({
          childThreadId: subagent.childThreadId,
          openId: subagent.computer?.ref ?? subagent.childThreadId,
          title: lineageSubagentName(subagent),
          via,
          under: under ?? subagent.childThreadId,
          ...(subagent.provider ? { provider: subagent.provider } : {}),
          ...(subagent.computer && !subagent.computer.local ? { computer: subagent.computer.name } : {})
        })
      }
      if (depth < maxDepth && isRunningSubagent(subagent) && !visited.has(subagent.childThreadId)) {
        visited.add(subagent.childThreadId)
        walk(subagent.childThreadId, depth + 1, via ?? lineageSubagentName(subagent), under ?? subagent.childThreadId)
      }
    }
  }
  walk(rootThreadId, 1, null, null)
  return found
}

/** What a subagent that asks says: its name, and which subagent of the thread it hangs under. */
export function needingInputLabel(entry: NeedingInput): string {
  const where = entry.computer ? ` on ${entry.computer}` : ''
  return entry.via ? `${entry.title} has a question${where}, via ${entry.via}` : `${entry.title} has a question${where}`
}
