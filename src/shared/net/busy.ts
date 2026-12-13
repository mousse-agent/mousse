import { NetError } from './errors'

/**
 * Which computer refused a call as busy (`rate_limited`): this one (its own places or queues were full) or the other
 * one (it refused the stream or the call).
 */
export type BusySide = 'this_computer' | 'other_computer'

/**
 * What a busy refusal says about itself, in its `details`: the limit that refused (its name as the code or the
 * settings call it), that limit's value when it is known, and which computer refused. Anything more (how long the
 * call waited, how often it was refused) is extra.
 */
export interface BusyDetails {
  limit: string
  value?: number
  side: BusySide
  [extra: string]: unknown
}

/** A busy refusal that names its limit (`BusyDetails`). */
export function busyError(details: BusyDetails, message?: string): NetError {
  return new NetError('rate_limited', message, { details })
}

/** The limit a busy error named, if it named one. */
export function busyDetails(error: unknown): BusyDetails | undefined {
  const details = (error as { details?: unknown } | undefined)?.details as Partial<BusyDetails> | undefined
  if (!details || typeof details !== 'object' || typeof details.limit !== 'string') return undefined
  if (details.side !== 'this_computer' && details.side !== 'other_computer') return undefined
  return details as BusyDetails
}

/** The same limit, as the other computer sees it: what this one refused is the other one's refusal there. */
export function busyFromOtherSide(details: BusyDetails): BusyDetails {
  return { ...details, side: details.side === 'this_computer' ? 'other_computer' : 'this_computer' }
}

const lastLogged = new Map<string, { at: number; quiet: number }>()
/** One line per limit and place this often at most; the refusals in between are counted into the next line. */
export const BUSY_LOG_EVERY_MS = 10_000

/**
 * Writes one log line where a busy refusal is made, so the service log says which limit refused and on which
 * computer. Lines for the same `key` (a limit and where it applies) come at most once every `BUSY_LOG_EVERY_MS`; the
 * next one says how many refusals were not written.
 */
export function logBusy(key: string, line: string, now = Date.now()): void {
  const last = lastLogged.get(key)
  if (last && now - last.at < BUSY_LOG_EVERY_MS) {
    last.quiet += 1
    return
  }
  const quiet = last?.quiet ?? 0
  lastLogged.set(key, { at: now, quiet: 0 })
  if (lastLogged.size > 256) lastLogged.delete(lastLogged.keys().next().value!)
  console.warn(`[busy] ${line}${quiet ? ` (${quiet} more refused since the last line)` : ''}`)
}

/** @internal Forgets what `logBusy` wrote, for tests. */
export function resetBusyLog(): void {
  lastLogged.clear()
}
