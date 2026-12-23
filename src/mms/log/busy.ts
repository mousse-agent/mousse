import { logWarn } from './diag'
import { SpacedLines } from './spacedLines'

/** One line per limit and place this often at most; the refusals in between are counted into the next line. */
const BUSY_LOG_EVERY_MS = 10_000
const lines = new SpacedLines(BUSY_LOG_EVERY_MS)

/**
 * Writes one line to the service log where a busy refusal (`busyError`) is made, so it says which limit refused and on
 * which computer. Lines for the same `key` (a limit and where it applies) come at most once every `BUSY_LOG_EVERY_MS`;
 * the next one says how many refusals were not written.
 */
export function logBusy(key: string, line: string, now = Date.now()): void {
  const quiet = lines.take(key, now)
  if (quiet !== undefined) logWarn('busy', `${line}${quiet ? ` (${quiet} more refused since the last line)` : ''}`)
}
