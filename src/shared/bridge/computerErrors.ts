/**
 * The codes of a call to a thread on another computer that a window tells apart: it shows the offline
 * state (`computer_offline`), says why an action is refused (`computer_forbidden`), offers to update the
 * other computer (`computer_outdated`) and says an action "may have happened" (`outcome_uncertain`).
 * A refusal of the owner keeps the owner's own code and message.
 */
export const COMPUTER_ERROR_CODES = [
  'computer_offline',
  'computer_forbidden',
  'computer_outdated',
  'mixed_computers',
  'not_available_remotely',
  'outcome_uncertain'
] as const

export type ComputerErrorCode = (typeof COMPUTER_ERROR_CODES)[number]

export function isComputerErrorCode(value: unknown): value is ComputerErrorCode {
  return typeof value === 'string' && (COMPUTER_ERROR_CODES as readonly string[]).includes(value)
}

/** "Update Mousse on <computer> to do this." as the router words `computer_outdated`. */
const OUTDATED_MESSAGE = /^Update Mousse on (.+) to do this\.$/

/**
 * The computer a `computer_outdated` message names. The message is all that survives a call that crossed
 * the window's process boundary, so it is read when the error carries no details.
 */
export function outdatedComputerName(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const { code, message, details } = error as { code?: unknown; message?: unknown; details?: unknown }
  const named = details && typeof details === 'object' ? (details as { name?: unknown }).name : undefined
  if (code === 'computer_outdated' && typeof named === 'string' && named) return named
  if (typeof message !== 'string') return undefined
  const line = message.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(?:Error|GitError):\s*/i, '').trim()
  return OUTDATED_MESSAGE.exec(line)?.[1]
}

/**
 * The codes of a read of a thread on another computer that asking again at once will not change: the computer is
 * offline, not answering or too slow, or it refuses this computer until something changes there. A window waits for
 * that computer (or a while) before it reads such a thread again.
 */
const COMPUTER_WAIT_CODES: ReadonlySet<string> = new Set([
  'computer_offline',
  'computer_unreachable',
  'computer_slow',
  'computer_outdated',
  'computer_forbidden',
  'computer_not_shared',
  'computer_not_allowed',
  'not_available_remotely'
])

export function waitsForComputer(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && COMPUTER_WAIT_CODES.has(code)
}

/** Why a call to another computer failed, as a window says it in a few fixed words. */
export type ComputerProblem = 'offline' | 'busy' | 'no_answer' | 'denied' | 'update'

/** The router's own sentences (`mms/bridge/routed/computerErrors.ts`, `RoutedClient`), by the problem each names. */
const PROBLEM_SENTENCES: ReadonlyArray<[ComputerProblem, RegExp]> = [
  ['update', /(?: needs a Mousse update\.|^Update Mousse here to use .+\.|^Update Mousse on .+ to do this\.)$/],
  ['no_answer', / did not answer in time\b/],
  ['busy', / is busy(?: with other reads)?\. Try again in a moment\.$/],
  [
    'denied',
    /(?: refused this (?:device|request)\.|^Works on threads is off on |^This computer is not allowed to work on threads on | hasn't connected this computer\.| lets this computer view threads only\.)/
  ],
  ['offline', /(?: is offline\.| is not sharing its threads right now\.)$/]
]

/** The problem each error code of a call to another computer names, Net's own codes and the router's alike. */
const PROBLEM_CODES: Readonly<Record<string, ComputerProblem>> = {
  peer_offline: 'offline',
  route_unreachable: 'offline',
  authority_offline: 'offline',
  disabled: 'offline',
  computer_offline: 'offline',
  rate_limited: 'busy',
  budget_exhausted: 'busy',
  deadline_exceeded: 'no_answer',
  computer_slow: 'no_answer',
  forbidden: 'denied',
  revoked: 'denied',
  bad_delegation: 'denied',
  bad_signature: 'denied',
  peer_key_mismatch: 'denied',
  not_enrolled: 'denied',
  computer_forbidden: 'denied',
  computer_not_allowed: 'denied',
  computer_not_shared: 'denied',
  unsupported_version: 'update',
  incompatible_peer: 'update',
  upgrade_required: 'update',
  computer_outdated: 'update'
}

/** The problem a failed call's error code names, where the call kept its code; undefined for any other code. */
export function computerProblemOfCode(code: string): ComputerProblem | undefined {
  return Object.hasOwn(PROBLEM_CODES, code) ? PROBLEM_CODES[code] : undefined
}

/**
 * The problem a failed call to another computer names. The message is all that survives a call that crossed the
 * window's process boundary, so it is read; undefined for a message that is not one of the router's.
 */
export function computerProblem(message: string | undefined): ComputerProblem | undefined {
  if (!message) return undefined
  const line = message.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(?:Error|MmsProtocolError):\s*/i, '').trim()
  return PROBLEM_SENTENCES.find(([, sentence]) => sentence.test(line))?.[0]
}
