import { isAgentWorkingPhase, isTurnActivePhase, type TurnStateSnapshot } from '../../shared/types'

/** Whether any turn went from running to finished between two snapshots. */
export function anyTurnEnded(previous: TurnStateSnapshot, next: TurnStateSnapshot): boolean {
  if (previous === next) return false
  return Object.values(previous).some((turn) => {
    const after = next[turn.threadId]
    return isTurnActivePhase(turn.phase) && after !== undefined && !isTurnActivePhase(after.phase)
  })
}

/** Whether an agent began or ended its work in any thread between two snapshots, a stop at a question included. */
export function anyAgentWorkChanged(previous: TurnStateSnapshot, next: TurnStateSnapshot): boolean {
  if (previous === next) return false
  return Object.keys({ ...previous, ...next }).some((id) => isAgentWorkingPhase(previous[id]?.phase) !== isAgentWorkingPhase(next[id]?.phase))
}
