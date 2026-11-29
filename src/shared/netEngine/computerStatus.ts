/**
 * One status per paired computer, owned by the background service (`docs/plans/online-status.md`). Windows and the
 * service's own parts read it instead of deciding "online" each on its own.
 */

/** This computer's own connection to it: none, saying hello, or ready for calls. */
export type OutLink = 'down' | 'opening' | 'ready'

export interface ComputerLinks {
  out: OutLink
  /** The other computer's connection here is up (it can reach this computer). */
  in: boolean
}

/** What else decides the kind, besides the links. */
export interface ComputerStatusFacts {
  /** This computer calls it (false for a computer only let in here). */
  calls: boolean
  /** It still accepts this computer (false after it removed the pairing or refused this device, until it lets it in again). */
  accepted: boolean
  /** Cut off for version: `there`, it runs the older Mousse; `here`, this computer does. */
  cutOff?: 'there' | 'here'
}

export type ComputerStatusKind = 'offline' | 'connecting' | 'online' | 'needs_update' | 'denied'

interface StatusBase {
  /** When the kind last changed (ms). */
  since: number
  /** The last time a link with it was up (ms); absent when never seen. */
  lastSeenAt?: number
  links: ComputerLinks
  facts: ComputerStatusFacts
}

export type ComputerStatus =
  /** This computer can call it now. */
  | (StatusBase & { kind: 'online' })
  /** A connection is coming: this computer's own is saying hello, or the other computer's is up here. */
  | (StatusBase & { kind: 'connecting' })
  | (StatusBase & { kind: 'offline' })
  /** Nothing of it is used until one side updates. */
  | (StatusBase & { kind: 'needs_update'; side: 'there' | 'here' })
  /** It no longer accepts this computer. */
  | (StatusBase & { kind: 'denied' })

/** The pushed change: `status` undefined when the pairing went away. */
export interface ComputerStatusChange {
  profileId?: string
  node: string
  status?: ComputerStatus
}
