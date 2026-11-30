import { computerFailureLine } from '../bridge/computerErrors'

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
 * kind an error with code `computer_needs_update` has. `online` is the status's alone.
 */
export type ComputerStatusKind = 'offline' | 'connecting' | 'online' | 'update' | 'denied'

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
}

/** A call to it may go now: it is online, or connecting (a call waits for it, bounded by `connectWaitMs`). */
export function callable(kind: ComputerStatusKind): boolean {
  return kind === 'online' || kind === 'connecting'
}

/** Why nothing can be asked of a computer whose status is not callable, as an agent or a person is told. */
export function unreachableRefusal(kind: ComputerStatusKind, name: string): { code: string; message: string } {
  // Cut off for its version: its own code, so it is never read as offline nor as one action this version lacks.
  if (kind === 'update') return { code: 'computer_needs_update', message: `${name} and this computer need the same Mousse version: update the older one.` }
  if (kind === 'denied') return { code: 'computer_forbidden', message: `${name} no longer lets this computer in.` }
  return { code: 'computer_offline', message: `${computerFailureLine('offline', name)}.` }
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

/** The pushed change: `status` undefined when the pairing went away. */
export interface ComputerStatusChange {
  profileId?: string
  node: string
  status?: ComputerStatus
}
