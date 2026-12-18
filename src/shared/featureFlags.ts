export interface MousseFeatureFlags {
  subagentLifecycleV2: boolean
  repositoryCoordination: boolean
  externalThreadStorage: boolean
  threadWorkspaces: boolean
  turnCheckpoints: boolean
  publish: boolean
  latestTurnUndo: boolean
  conversationBranches: boolean
  codeRevertRedo: boolean
  threadTrashGc: boolean
  /** Threads kept in one SQLite database per thread (`docs/thread-storage.md`). */
  sqliteThreadStore: boolean
  /**
   * Threads idle for a while are released from the daemon's memory and reload from disk when next needed
   * (`docs/design/idle-thread-release.md`). Off is the kill switch; it takes effect at the next sweep.
   */
  releaseIdleThreads: boolean
}

export const DEFAULT_FEATURE_FLAGS: MousseFeatureFlags = {
  subagentLifecycleV2: false,
  repositoryCoordination: false,
  externalThreadStorage: false,
  threadWorkspaces: false,
  turnCheckpoints: false,
  publish: false,
  latestTurnUndo: false,
  conversationBranches: false,
  codeRevertRedo: false,
  threadTrashGc: false,
  sqliteThreadStore: true,
  releaseIdleThreads: true
}

const PREDECESSORS: Array<[keyof MousseFeatureFlags, keyof MousseFeatureFlags]> = [
  ['repositoryCoordination', 'subagentLifecycleV2'],
  ['externalThreadStorage', 'repositoryCoordination'],
  ['threadWorkspaces', 'externalThreadStorage'],
  ['turnCheckpoints', 'threadWorkspaces'],
  ['publish', 'turnCheckpoints'],
  ['latestTurnUndo', 'publish'],
  ['conversationBranches', 'latestTurnUndo'],
  ['codeRevertRedo', 'conversationBranches'],
  ['threadTrashGc', 'latestTurnUndo']
]

export function validateFeatureFlags(flags: MousseFeatureFlags): void {
  for (const [feature, predecessor] of PREDECESSORS) {
    if (flags[feature] && !flags[predecessor]) {
      throw new Error(`${feature} requires ${predecessor}`)
    }
  }
}
