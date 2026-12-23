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
