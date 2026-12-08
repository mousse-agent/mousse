/**
 * The codes of a call to a thread on another computer that a window tells apart: it shows the offline
 * state (`computer_offline`, `computer_connecting`), says why an action is refused (`computer_forbidden`), offers to
 * update the other computer (`computer_outdated`, `computer_needs_update`) and says an action "may have happened"
 * (`outcome_uncertain`). A refusal of the owner keeps the owner's own code and message.
 */
export const COMPUTER_ERROR_CODES = [
  'computer_connecting',
  'computer_offline',
  'computer_needs_update',
  'computer_not_used',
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

/**
 * Why a call to another computer failed, in one fixed set. The per-computer connection state maps onto the same names,
 * so a window, a bot and an agent say the same thing about the same computer.
 */
export const COMPUTER_FAILURE_KINDS = ['connecting', 'offline', 'busy', 'no_answer', 'denied', 'update', 'not_used', 'uncertain'] as const

export type ComputerFailureKind = (typeof COMPUTER_FAILURE_KINDS)[number]

/** The kind each code names. `computer_*` codes are about another computer whatever they carry. */
const KIND_OF_CODE: Readonly<Record<string, ComputerFailureKind>> = {
  computer_connecting: 'connecting',
  computer_offline: 'offline',
  computer_unreachable: 'offline',
  computer_not_shared: 'denied',
  computer_slow: 'no_answer',
  computer_forbidden: 'denied',
  computer_not_allowed: 'denied',
  computer_outdated: 'update',
  computer_needs_update: 'update',
  computer_not_used: 'not_used',
  outcome_uncertain: 'uncertain'
}

/** Codes other parts of the app use too: they name a kind only on an error about another computer (`details.node`). */
const KIND_OF_SHARED_CODE: Readonly<Record<string, ComputerFailureKind>> = {
  rate_limited: 'busy',
  deadline_exceeded: 'no_answer'
}

/** Net's own codes, as a call to another computer that kept its code fails with them. */
const KIND_OF_NET_CODE: Readonly<Record<string, ComputerFailureKind>> = {
  peer_offline: 'offline',
  route_unreachable: 'offline',
  authority_offline: 'offline',
  disabled: 'offline',
  budget_exhausted: 'busy',
  forbidden: 'denied',
  revoked: 'denied',
  bad_delegation: 'denied',
  bad_signature: 'denied',
  peer_key_mismatch: 'denied',
  not_enrolled: 'denied',
  unsupported_version: 'update',
  incompatible_peer: 'update',
  upgrade_required: 'update',
  outcome_uncertain: 'uncertain'
}

/**
 * The kind a code names, for a code known to come from a call to another computer (a read of a bot's level there):
 * the router's codes and Net's alike. Undefined for any other code.
 */
export function computerFailureKindOfCode(code: string): ComputerFailureKind | undefined {
  for (const table of [KIND_OF_CODE, KIND_OF_SHARED_CODE, KIND_OF_NET_CODE]) if (Object.hasOwn(table, code)) return table[code]
  return undefined
}

function codeAndNode(error: unknown): { code?: string; node?: string } {
  if (!error || typeof error !== 'object') return {}
  const { code, details } = error as { code?: unknown; details?: unknown }
  const node = details && typeof details === 'object' ? (details as { node?: unknown }).node : undefined
  return { ...(typeof code === 'string' ? { code } : {}), ...(typeof node === 'string' && node ? { node } : {}) }
}

/** The kind a failed call to another computer names, by its code; undefined for any other failure. */
export function computerFailureKind(error: unknown): ComputerFailureKind | undefined {
  const { code, node } = codeAndNode(error)
  if (!code) return undefined
  if (Object.hasOwn(KIND_OF_CODE, code)) return KIND_OF_CODE[code]
  return node && Object.hasOwn(KIND_OF_SHARED_CODE, code) ? KIND_OF_SHARED_CODE[code] : undefined
}

/** The few fixed words a kind is shown with, for the computer named `computer`. */
export function computerFailureLine(kind: ComputerFailureKind, computer: string): string {
  switch (kind) {
    case 'connecting':
      return `${computer} is connecting`
    case 'offline':
      return `${computer} is offline`
    case 'busy':
      return `${computer} is busy`
    case 'no_answer':
      return `${computer} didn't answer`
    case 'denied':
      return `Access denied on ${computer}`
    case 'update':
      return 'Update needed'
    case 'not_used':
      return 'Not used from here'
    case 'uncertain':
      return 'May have happened'
  }
}

/**
 * Why a computer paired one way can't be used from here (`computer_not_used`): it uses this computer, and the other
 * direction is off. Says where it is turned on, so nobody waits for it to come online.
 */
export function notUsedMessage(computer: string): string {
  return `This computer doesn't use ${computer}: they are paired one way, so only ${computer} uses this one. To use it from here, choose "Use ${computer} from here…" on its row in Settings → Devices.`
}

/**
 * The codes of a computer that cannot be reached now: offline, its connection still coming up, or cut off until one of
 * the two computers is updated. Whatever needs that computer waits for it, or says it is away.
 */
const UNREACHED_CODES: ReadonlySet<string> = new Set(['computer_offline', 'computer_connecting', 'computer_needs_update'])

export function isUnreachedCode(code: unknown): boolean {
  return typeof code === 'string' && UNREACHED_CODES.has(code)
}

/** Whether `error` says the computer cannot be reached now (`isUnreachedCode`). */
export function isComputerUnreached(error: unknown): boolean {
  return isUnreachedCode(codeAndNode(error).code)
}

/**
 * The computer an "update needed" failure names (its `details.name`), for an action that offers to update it. Undefined
 * when this computer is the one to update (`details.needsUpdate: 'here'`): the failure still names the other one.
 */
export function outdatedComputerName(error: unknown): string | undefined {
  if (computerFailureKind(error) !== 'update') return undefined
  const details = (error as { details?: { name?: unknown; needsUpdate?: unknown } }).details
  if (details?.needsUpdate === 'here') return undefined
  const named = details?.name
  return typeof named === 'string' && named ? named : undefined
}

/**
 * The codes of a read of a thread on another computer that asking again at once will not change: the computer is
 * offline, not answering or too slow, or it refuses this computer until something changes there. A window waits for
 * that computer (or a while) before it reads such a thread again.
 */
const COMPUTER_WAIT_CODES: ReadonlySet<string> = new Set([
  ...UNREACHED_CODES,
  'computer_unreachable',
  'computer_slow',
  'computer_outdated',
  'computer_forbidden',
  'computer_not_shared',
  'computer_not_allowed',
  'not_available_remotely'
])

export function waitsForComputer(error: unknown): boolean {
  const code = codeAndNode(error).code
  return code !== undefined && COMPUTER_WAIT_CODES.has(code)
}

/**
 * A window's call that names a thread of another computer and reached a method that stays on the computer it is called
 * on (`not_available_remotely`, thrown by the router for a method without a routed row). It says which computer the
 * action happens on, and goes to the window as a message (`GuiMmsController` emits it, the window shows it), so the
 * refusal never stays in the console of a caller that does not show its errors.
 */
export interface LocalOnlyRefusal {
  /** The computer that runs the thread. */
  node: string
  /** Its name, as the message says it. */
  name: string
  /** The method that was refused. */
  method: string
  message: string
}

/** The local-only refusal `error` is, or undefined for any other failure (one without the computer it names, too). */
export function localOnlyRefusal(error: unknown): LocalOnlyRefusal | undefined {
  if (!error || typeof error !== 'object') return undefined
  const { code, message, details } = error as { code?: unknown; message?: unknown; details?: unknown }
  if (code !== 'not_available_remotely' || typeof message !== 'string' || !message || !details || typeof details !== 'object') return undefined
  const { node, name, method } = details as { node?: unknown; name?: unknown; method?: unknown }
  if (typeof node !== 'string' || !node || typeof name !== 'string' || !name || typeof method !== 'string' || !method) return undefined
  return { node, name, method, message }
}
