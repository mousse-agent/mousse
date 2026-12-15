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

/**
 * Named as the window's error kinds are (#2287 stage 1), so status and errors read as one vocabulary: `update` is the
 * kind an error with code `computer_needs_update` has, `not_used` the kind of `computer_not_used`. `online` is the
 * status's alone.
 */
export type ComputerStatusKind = 'offline' | 'connecting' | 'online' | 'update' | 'denied' | 'not_used'

interface StatusBase {
  /** When the kind last changed (ms). */
  since: number
  /** The last time a link with it was up (ms); absent when never seen. */
  lastSeenAt?: number
  links: ComputerLinks
  facts: ComputerStatusFacts
  /**
   * Grows with each change the service tells (never below the time of the change, so it keeps growing across a
   * restart of the service): a window keeps the status with the highest one, whichever way it arrived.
   */
  revision: number
  /**
   * Set while this computer checks a link that was up before it slept (resume, unlock, network change) and catches up
   * on what it missed (ms, when the check began); absent otherwise. Ends with the catch-up, its failure, or after 10 s.
   */
  catchingUpSince?: number
}

/** A device row's connection state (`bridge.nodes` `state`) as the status reads. */
export function deviceStateOf(status: ComputerStatus | undefined): 'open' | 'connecting' | 'closed' {
  return status?.kind === 'online' ? 'open' : status?.kind === 'connecting' ? 'connecting' : 'closed'
}

/** The newer of two statuses of one computer (`b` on a tie: the later arrival). */
export function newerStatus(a: ComputerStatus | undefined, b: ComputerStatus): ComputerStatus {
  return a && a.revision > b.revision ? a : b
}

export type ComputerStatus =
  /** This computer can call it now. */
  | (StatusBase & { kind: 'online' })
  /** A connection is coming: this computer's own is saying hello, or the other computer's is up here. */
  | (StatusBase & { kind: 'connecting' })
  | (StatusBase & { kind: 'offline' })
  /** Nothing of it is used until one side updates. */
  | (StatusBase & { kind: 'update'; side: 'there' | 'here' })
  /** It no longer accepts this computer. */
  | (StatusBase & { kind: 'denied' })
  /**
   * Paired one way: it uses this computer, and this computer never calls it (let in only, or the computer that added
   * this one over SSH). Never offline: its connection here may be up. Using it needs the other direction turned on.
   */
  | (StatusBase & { kind: 'not_used' })

/** The pushed change: `status` undefined when the pairing went away. */
export interface ComputerStatusChange {
  profileId?: string
  node: string
  status?: ComputerStatus
}
