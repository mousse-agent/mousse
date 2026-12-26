import { groupRetry } from '../../shared/groupRetry'

/** Failures that end with time. A refusal, a missing pass or an old version does not: those wait for a word. */
const PASSES = new Set<unknown>([
  'busy',
  'rate_limited',
  'unavailable',
  'timeout',
  'offline',
  'disconnected',
  'internal',
  'no_capacity',
  'issuer_not_ready',
  'conflict',
  'storage_unavailable',
  'stale_revision',
  'revision_conflict'
])
const LONGEST_SERVER_WAIT_MS = 3_600_000

export const passes = (error: unknown) => PASSES.has((error as { code?: unknown } | null)?.code)

/** How long the server said to wait, when it said so. */
export function retryAfterMsOf(error: unknown): number | undefined {
  type Said = { retryAfterMs?: unknown; retryAfter?: unknown; retry_after?: unknown }
  const { details, ...own } = (error ?? {}) as Said & { details?: Said | null }
  // A thrown Error keeps these on itself, one from the service in its details.
  const said = { ...details, ...own }
  const seconds = said.retryAfter ?? said.retry_after
  const ms = said.retryAfterMs ?? (typeof seconds === 'number' ? seconds * 1000 : undefined)
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), LONGEST_SERVER_WAIT_MS) : undefined
}

export type ReadRetry = ReturnType<typeof readRetry>

/**
 * One read in Groups that failed: `go` does it again after the pauses of `groupRetry`, or at a word that it may work
 * now, but never before the server's own wait is over. Whoever reads drops this once a read worked, so nothing asks
 * while all is well.
 */
export function readRetry(go: () => void) {
  const pace = groupRetry()
  let turn = 0
  let pausing = false
  let notBefore = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  /** The read is done now by somebody else, or not wanted any more. The pauses go on growing from here. */
  function stop() {
    turn++
    clearTimeout(timer)
    if (pausing) pace.wake()
    pausing = false
  }
  const held = () => Date.now() < notBefore
  function word() {
    stop()
    if (!held()) return go()
    timer = setTimeout(() => {
      notBefore = 0
      go()
    }, notBefore - Date.now())
  }
  return {
    stop,
    /** The server asked for a longer wait. */
    held,
    /** Something says that it may work now. */
    word,
    /** The person asks: the server's wait does not hold that back. */
    hurry() {
      notBefore = 0
    },
    /** `heard`: such a word came while the read was on its way, too late for it. */
    failed(error: unknown, heard = false) {
      stop()
      const wait = retryAfterMsOf(error)
      // Up to a quarter later, as everybody else was told the same.
      notBefore = wait === undefined ? 0 : Date.now() + wait * (1 + Math.random() / 4)
      if (heard) return word()
      if (!passes(error)) return
      const mine = turn
      pausing = true
      void pace.wait().then(() => {
        if (mine !== turn) return
        pausing = false
        word()
      })
    }
  }
}
