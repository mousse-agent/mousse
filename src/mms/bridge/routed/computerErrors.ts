import { NetError, forbiddenReason, type ForbiddenReason, type NodeId } from '../../../shared/net'
import { busyDetails, type BusySide } from '../../../shared/net/busy'
import { terminalOffMessage, type RoutedRefusal } from '../../../shared/bridge/routed'
import { notUsedMessage } from '../../../shared/bridge/computerErrors'
import { ROUTED_FILES_KEY } from '../../../shared/bridge/threadFiles'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { ComputerStatus } from '../../../shared/netEngine/computerStatus'

/**
 * Errors of a call that goes to another computer, with words a person can act on. Their codes name one of the fixed
 * kinds a window, a bot and an agent tell apart (`computerFailureKind` in `shared/bridge/computerErrors.ts`):
 * connecting, offline, busy, didn't answer, access denied, update needed, may have happened. A refusal of the owner
 * keeps the owner's own code and message.
 */
export { COMPUTER_ERROR_CODES } from '../../../shared/bridge/computerErrors'

/** Why a computer refused this device, as the `cause` of the refusal says; `unknown` when it did not say. */
export type ComputerForbiddenReason = ForbiddenReason | 'unknown'

export interface ComputerRef {
  node: NodeId
  name: string
}

export function computerOffline(computer: ComputerRef, lastSeen?: number): DomainRpcError {
  return new DomainRpcError('computer_offline', `${computer.name} is offline.`, {
    node: computer.node,
    name: computer.name,
    ...(lastSeen === undefined ? {} : { lastSeen })
  })
}

/** The computer's connection is still coming up: a call waited for it (`connectWaitMs`), and it was not ready in time. */
export function computerConnecting(computer: ComputerRef): DomainRpcError {
  return new DomainRpcError('computer_connecting', `${computer.name} is still connecting. Try again in a moment.`, {
    node: computer.node,
    name: computer.name
  })
}

/**
 * The computer is cut off for its version (pair-with-IP design §5): no call reaches it, its threads hidden, until
 * the computer named by `who` (`there`, that one; `here`, this one) is updated.
 */
export function computerNeedsUpdate(computer: ComputerRef, who: 'there' | 'here'): DomainRpcError {
  return new DomainRpcError(
    'computer_needs_update',
    who === 'here' ? `Update Mousse here to use ${computer.name}.` : `${computer.name} needs a Mousse update.`,
    { node: computer.node, name: computer.name, needsUpdate: who }
  )
}

/** Paired one way: `computer` uses this one, and this one never calls it, until the other direction is turned on. */
export function computerNotUsed(computer: ComputerRef): DomainRpcError {
  return new DomainRpcError('computer_not_used', notUsedMessage(computer.name), { node: computer.node, name: computer.name })
}

/**
 * What a call to a computer whose status is not callable is refused with, before anything is sent: offline (since when
 * it was last seen), cut off for its version (which side is older), no longer letting this computer in, or paired one
 * way so this computer never calls it. Undefined for a status a call goes on with (online, or connecting, which it
 * waits for).
 */
export function statusRefusal(status: ComputerStatus, computer: ComputerRef): DomainRpcError | undefined {
  switch (status.kind) {
    case 'offline':
      return computerOffline(computer, status.lastSeenAt)
    case 'update':
      return computerNeedsUpdate(computer, status.side)
    case 'denied':
      return computerForbidden(computer, 'blocked')
    case 'not_used':
      return computerNotUsed(computer)
    default:
      return undefined
  }
}

const FORBIDDEN_WORDS: Record<ComputerForbiddenReason, (name: string) => string> = {
  blocked: (name) => `${name} refused this device.`,
  setting_off: (name) => `Works on threads is off on ${name}.`,
  capability: (name) =>
    `This computer is not allowed to work on threads on ${name}. Turn on Works on threads for this computer in Settings, Devices, on the computer that manages your devices.`,
  terminal_off: terminalOffMessage,
  not_connected: (name) => `${name} hasn't connected this computer.`,
  work_off: (name) => `${name} lets this computer view threads only.`,
  full_control_needed: (name) => `Only a computer with Full control on ${name} can update it.`,
  bots_off: (name) => `${name} doesn't let this device reach its bots.`,
  bots_full_needed: (name) => `${name} lets this device use its bots, not set them up. That needs Full control there.`,
  full_access_needed: (name) => `Allow this on ${name}.`,
  answer_on_computer: (name) => `Answer this on ${name}.`,
  not_greeted: (name) => `${name} dropped a connection that was not set up in time. Restart Mousse here to connect again.`,
  unknown: (name) => `${name} refused this request.`
}

export function computerForbidden(
  computer: ComputerRef,
  reason: ComputerForbiddenReason,
  /** The Net code the other computer refused with, when it says more than `reason` (`bad_delegation`). */
  cause?: string
): DomainRpcError {
  return new DomainRpcError('computer_forbidden', FORBIDDEN_WORDS[reason](computer.name), {
    node: computer.node,
    name: computer.name,
    reason,
    ...(cause ? { cause } : {})
  })
}

/** Refusals that say this computer lost its access there: what it had started there was ended with it. */
const LOST_THERE: ReadonlySet<unknown> = new Set<ComputerForbiddenReason>(['blocked', 'setting_off', 'capability', 'work_off', 'not_connected'])
export const lostThere = (error: unknown): boolean =>
  error instanceof DomainRpcError &&
  (error.code === 'unknown_computer' || (error.code === 'computer_forbidden' && LOST_THERE.has((error.details as { reason?: unknown } | undefined)?.reason)))

/**
 * An action the other computer's version does not have: only that action says so. Files on a message (`files`, or a
 * video in them) are named, since the same message without them still goes.
 */
export function computerOutdated(computer: ComputerRef, method: string, key?: string): DomainRpcError {
  const action = key === ROUTED_FILES_KEY ? 'send it files' : 'do this'
  return new DomainRpcError('computer_outdated', `Update Mousse on ${computer.name} to ${action}.`, {
    node: computer.node,
    name: computer.name,
    method,
    ...(key === undefined ? {} : { key })
  })
}

/**
 * A computer id this computer has never heard of: neither on its roster nor one of its pairings. Pairing ids are each
 * computer's own, so an id copied from another computer is unknown here; it is not offline.
 */
export function unknownComputer(node: string): DomainRpcError {
  return new DomainRpcError(
    'unknown_computer',
    `No computer with the id ${node} is paired with this one. Computer ids differ on each computer: run mousse-cli bridge nodes here to see the ids this computer uses.`,
    { node }
  )
}

export function mixedComputers(): DomainRpcError {
  return new DomainRpcError(
    'mixed_computers',
    'One action cannot involve threads on more than one computer.'
  )
}

/**
 * Whether a caller may work on a thread or bot of another computer: a person on this computer, in a window or at the
 * command line. A call that came here from another computer (`bridgeCaller`) never goes on to a third, and an agent's
 * call is marked by this computer's daemon on its own path (`remoteAgent.ts`), never through a router.
 */
export function routesForPerson<C extends { readonly clientType?: string; readonly bridgeCaller?: unknown }>(
  connection: C | undefined
): connection is C {
  return (connection?.clientType === 'gui' || connection?.clientType === 'cli') && !connection.bridgeCaller
}

/** The refusal of any other caller (`routesForPerson`). */
export function onlyThisComputer(): DomainRpcError {
  return new DomainRpcError('forbidden', 'Only a Mousse window or the command line on this computer can work on another computer.')
}

/**
 * A method that stays on the computer it is called on, called with a thread or bot of another computer. A window shows
 * it as a message (`localOnlyRefusal` in `shared/bridge/computerErrors.ts`), so it names the computer and nothing else.
 */
export function notAvailableRemotely(computer: ComputerRef, method: string): DomainRpcError {
  return new DomainRpcError(
    'not_available_remotely',
    `This happens on ${computer.name}, not from here.`,
    { node: computer.node, name: computer.name, method }
  )
}

export function mayHaveHappened(computer: ComputerRef, method: string): DomainRpcError {
  return new DomainRpcError(
    'outcome_uncertain',
    `${computer.name} did not confirm this. It may have happened; check before trying again.`,
    { node: computer.node, name: computer.name, method }
  )
}

/** Why a pairing can never serve again: the computer was paired again, under a new pairing id, or the pairing ended. */
export type PairingGone = 'paired_again' | 'ended'

/**
 * The pairing a call was on is gone, so its link never comes back: the call ends with it. The codes are those of a
 * computer that went away; the words are not, as it may well be connected under its new pairing.
 */
export function pairingGone(computer: ComputerRef, why: PairingGone, durable: boolean): DomainRpcError {
  const what = why === 'paired_again' ? `${computer.name} was paired again` : `The pairing with ${computer.name} ended`
  return new DomainRpcError(
    durable ? 'outcome_uncertain' : 'computer_offline',
    durable
      ? `${what} before it confirmed this. It may have happened; check it there.`
      : `${what} before it answered.${why === 'paired_again' ? ' Try again.' : ''}`,
    { node: computer.node, name: computer.name, pairing: why }
  )
}

/** The owner's refusal, rethrown as the error its own window would have shown. */
export function refusalError(
  refusal: RoutedRefusal,
  details: (value: unknown) => unknown = (value) => value
): DomainRpcError {
  return new DomainRpcError(refusal.code, refusal.message, details(refusal.details))
}

/**
 * Whether the link was lost because the computer stopped answering (the helper's `unresponsive`: a call waited and
 * nothing at all came back in time), not because it closed or went offline. The call in flight gets no answer; the
 * link is dialled again in the background.
 */
export function isUnresponsive(error: unknown): boolean {
  return (
    error instanceof NetError &&
    error.code === 'peer_offline' &&
    (error.details as { reason?: unknown } | undefined)?.reason === 'unresponsive'
  )
}

/** A read that stopped getting answers (`isUnresponsive`): no answer, not offline. */
export function stoppedAnswering(computer: ComputerRef): DomainRpcError {
  return new DomainRpcError('computer_slow', `${computer.name} stopped answering.`, {
    node: computer.node,
    name: computer.name
  })
}

/**
 * Whether `error` says the link to the computer was lost, not that the computer answered no. A call that
 * timed out on a link that is still open is not one: the computer is slow, and may still be working.
 */
export function isLinkLoss(error: unknown): boolean {
  return (
    error instanceof NetError &&
    ['peer_offline', 'route_unreachable'].includes(error.code)
  )
}

/**
 * What a Net error from a routed call means for the person. `undefined` for an error that is not
 * about the computer (a bug on this side), which the caller rethrows as it is.
 */
export function translateNetError(
  error: unknown,
  computer: ComputerRef,
  method: string,
  /** `reasons`: a bot call, whose refusal's `reason` is passed on. */
  options: { reasons?: boolean } = {}
): DomainRpcError | undefined {
  if (error instanceof DomainRpcError) return error
  if (!(error instanceof NetError)) return undefined
  switch (error.code) {
    case 'forbidden':
    case 'policy_denied':
      return computerForbidden(computer, forbiddenReason(error.details) ?? 'unknown')
    case 'revoked':
    case 'not_enrolled':
    case 'bad_delegation':
      return computerForbidden(computer, 'capability', error.code)
    case 'stale_generation':
    case 'peer_offline':
    case 'route_unreachable':
      return computerOffline(computer)
    case 'outcome_uncertain':
      return mayHaveHappened(computer, method)
    case 'disabled':
      return new DomainRpcError('computer_offline', `${computer.name} is not sharing its threads right now.`, {
        node: computer.node,
        name: computer.name
      })
    case 'rate_limited':
      return new DomainRpcError('rate_limited', `${computer.name} is busy. Try again in a moment.`, {
        node: computer.node,
        name: computer.name,
        // This computer's link refused it before sending anything (`queueFullError`): it can go again as it is.
        ...((error.details as { queueFull?: unknown } | undefined)?.queueFull === true ? { queueFull: true } : {}),
        // Which limit refused, its value and on which computer, when it said (`BusyDetails`).
        ...busyFields(error)
      })
    case 'deadline_exceeded':
      return new DomainRpcError('deadline_exceeded', `${computer.name} did not answer in time.`, {
        node: computer.node,
        name: computer.name
      })
    case 'cancelled':
      return new DomainRpcError('cancelled', 'The request was cancelled.')
    default: {
      // A bot's computer names why it refused an action (`reason`, a plain code); that, and nothing else it said,
      // reaches the window. Thread calls pass on no details: their ids would not be named as this computer names them.
      const reason = options.reasons ? (error.details as { reason?: unknown } | undefined)?.reason : undefined
      return new DomainRpcError(error.code, error.message, {
        node: computer.node,
        name: computer.name,
        ...(typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason) ? { reason } : {})
      })
    }
  }
}

/**
 * Whether the code a live view was refused with is its computer's own no: what it shows is gone, or not for this
 * computer. Any other refusal (one of the two needs an update, it is not used from here) leaves what is kept as it is.
 */
export const isOwnersNo = (code: string | undefined): boolean =>
  code !== undefined && ['stream_unknown', 'forbidden', 'policy_denied', 'revoked', 'computer_forbidden'].includes(code)

/** The parts of a busy refusal's `BusyDetails` a person's error carries: the limit, its value, which computer refused. */
function busyFields(error: unknown): { limit?: string; value?: number; side?: BusySide } {
  const busy = busyDetails(error)
  if (!busy) return {}
  return { limit: busy.limit, ...(busy.value === undefined ? {} : { value: busy.value }), side: busy.side }
}
