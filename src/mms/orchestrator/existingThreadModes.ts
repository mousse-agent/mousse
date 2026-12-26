import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { narrowPermissionMode, permissionModeSettled, type PermissionMode } from '../../shared/permissionMode'
import type { Thread } from '../../shared/types'

/** Kept in the profile's folder once its threads have their modes. */
const DONE_FILE = 'thread-modes-written'

export interface ExistingThreadModesDeps {
  homeDir: string
  threads: readonly Thread[]
  /** What a thread without a mode of its own ran in until now. */
  defaultMode: PermissionMode
  /** The nearest mode `thread`'s model has (`HarnessGateway.fitPermissionMode`). */
  fit: (thread: Thread, mode: PermissionMode) => PermissionMode
  /** The mode the thread's last turn on its model ran in when it asked for `mode`; undefined when none did. */
  lastRanIn: (thread: Thread, mode: PermissionMode) => PermissionMode | undefined
  write: (threadId: string, mode: PermissionMode) => void
  /** Every thread has its mode: what waits in a stricter one is stopped (`OrchestratorService.stopStricterWork`). */
  written: () => void
}

/**
 * Once per profile: every started thread gets the mode it runs in now, so nothing changes it afterwards. Until now a
 * thread could follow the profile's default, a subagent was held to its parents' modes at every turn, and a mode its
 * model lacks ran as the nearest stricter one. Returns how many threads were written, or null when it was done before.
 */
export function writeExistingThreadModes(deps: ExistingThreadModesDeps): number | null {
  const done = join(deps.homeDir, DONE_FILE)
  if (existsSync(done)) return null
  const byId = new Map(deps.threads.map((thread) => [thread.id, thread]))
  const heldTo = (thread: Thread): PermissionMode => {
    let mode = thread.permissionMode ?? deps.defaultMode
    const seen = new Set([thread.id])
    let above = thread.lineage?.relationship === 'subagent' ? byId.get(thread.lineage.parentThreadId) : undefined
    while (above && !seen.has(above.id)) {
      seen.add(above.id)
      mode = narrowPermissionMode(mode, above.permissionMode ?? deps.defaultMode)
      above = above.lineage?.relationship === 'subagent' ? byId.get(above.lineage.parentThreadId) : undefined
    }
    return mode
  }
  // Read before anything is written: a parent's new mode is not what its subagents were held to.
  const modes: Array<[string, PermissionMode]> = []
  for (const thread of deps.threads) {
    // A provider's own subagent and another computer's run no turns here. An empty chat still chooses its mode.
    if (thread.native || thread.runsOn || !permissionModeSettled(thread)) continue
    const held = heldTo(thread)
    // Whether an agent has Auto shows only once it was checked, later in the start: its last turn says what Auto ran as.
    const mode = held === 'auto' ? deps.lastRanIn(thread, held) ?? held : deps.fit(thread, held)
    if (mode !== thread.permissionMode) modes.push([thread.id, mode])
  }
  let failed = 0
  for (const [threadId, mode] of modes) {
    try {
      deps.write(threadId, mode)
    } catch (error) {
      failed += 1
      console.warn('a thread\'s permission mode could not be written; the next start tries again', { threadId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  deps.written()
  if (!failed) writeFileSync(done, `${new Date().toISOString()}\n`)
  return modes.length - failed
}
