import type { ErrorDefinition } from '../errors'

/**
 * Stable Mousse Net error codes. The code is the contract; messages may change.
 * `retryable` classifies the failure only: the caller still decides replay safety.
 */
export const NET_ERRORS = {
  unsupported_version: {
    category: 'unsupported',
    retryable: false,
    message: 'The peer uses an unsupported protocol version.'
  },
  incompatible_peer: {
    category: 'unsupported',
    retryable: false,
    message: 'This device and the peer run incompatible versions.'
  },
  upgrade_required: {
    category: 'unsupported',
    retryable: false,
    message: 'This space uses a feature that needs a newer version.'
  },
  downgrade_unsupported: {
    category: 'unsupported',
    retryable: false,
    message: 'The stored data was written by a newer version.'
  },
  bad_request: { category: 'invalid', retryable: false, message: 'The request is malformed.' },
  too_large: {
    category: 'invalid',
    retryable: false,
    message: 'The payload exceeds the size limit.'
  },
  bad_signature: {
    category: 'denied',
    retryable: false,
    message: 'The signature does not verify.'
  },
  bad_delegation: {
    category: 'denied',
    retryable: false,
    message: 'The delegation is invalid or expired.'
  },
  unknown_computer: {
    category: 'invalid',
    retryable: false,
    message:
      'No computer with that id is paired with this one. Computer ids differ on each computer: run mousse-cli bridge nodes here to see the ids this computer uses.'
  },
  peer_key_mismatch: {
    category: 'denied',
    retryable: false,
    message: 'The peer did not present the expected key.'
  },
  revoked: { category: 'denied', retryable: false, message: 'This device has been revoked.' },
  awaiting_approval: { category: 'denied', retryable: false, message: 'This device is waiting for approval.' },
  policy_denied: { category: 'denied', retryable: false, message: 'This computer’s access settings refused the request.' },
  stale_generation: { category: 'conflict', retryable: false, message: 'This connection belongs to an earlier pairing.' },
  update_needed: { category: 'unsupported', retryable: false, message: 'Update Mousse to connect this device.' },
  disabled: {
    category: 'denied',
    retryable: false,
    message: 'Mousse Net is disabled for this profile. Opt in with net init or bridge join.'
  },
  not_enrolled: { category: 'denied', retryable: false, message: 'This device is not enrolled.' },
  not_member: { category: 'denied', retryable: false, message: 'Not a member of this space.' },
  forbidden: { category: 'denied', retryable: false, message: 'Not permitted.' },
  invite_invalid: {
    category: 'denied',
    retryable: false,
    message: 'The invite is invalid, expired or already used.'
  },
  roster_conflict: {
    category: 'conflict',
    retryable: false,
    message: 'Conflicting identity records were found; choose an authority to continue.'
  },
  conflict: {
    category: 'conflict',
    retryable: false,
    message: 'The same identifier was used with different content.'
  },
  stream_unknown: { category: 'invalid', retryable: false, message: 'Unknown stream.' },
  snapshot_required: {
    category: 'conflict',
    retryable: true,
    message: 'The position is no longer available; a snapshot is needed.'
  },
  meta_stale: {
    category: 'unavailable',
    retryable: true,
    message: 'Membership information is not up to date yet.'
  },
  space_frozen: { category: 'unavailable', retryable: false, message: 'This space is frozen.' },
  rate_limited: { category: 'unavailable', retryable: true, message: 'Too many requests.' },
  quota_exceeded: {
    category: 'unavailable',
    retryable: false,
    message: 'The storage quota is exhausted.'
  },
  storage_full: { category: 'unavailable', retryable: false, message: 'The disk is full.' },
  storage_corrupt: {
    category: 'internal',
    retryable: false,
    message: 'Stored data failed an integrity check.'
  },
  keystore_locked: {
    category: 'unavailable',
    retryable: false,
    message: 'The key store is locked.'
  },
  identity_unsaved: {
    category: 'unavailable',
    retryable: true,
    message: 'This computer’s new id could not be saved. Try again.'
  },
  keystore_missing: {
    category: 'unavailable',
    retryable: false,
    message: 'No identity exists on this device yet.'
  },
  clock_skew: {
    category: 'unavailable',
    retryable: true,
    message: 'The clock differs too much from the peer.'
  },
  route_unreachable: {
    category: 'unavailable',
    retryable: true,
    message: 'No route to the peer is reachable.'
  },
  peer_offline: { category: 'unavailable', retryable: true, message: 'The peer is offline.' },
  authority_offline: {
    category: 'unavailable',
    retryable: true,
    message: 'The computer that adds devices to this account is offline.'
  },
  deadline_exceeded: { category: 'timeout', retryable: true, message: 'The operation timed out.' },
  cancelled: { category: 'cancelled', retryable: false, message: 'The operation was cancelled.' },
  budget_exhausted: {
    category: 'unavailable',
    retryable: false,
    message: 'The bot budget is exhausted.'
  },
  profile_unsupported: {
    category: 'unsupported',
    retryable: false,
    message: 'This runtime cannot enforce the requested bot profile.'
  },
  repo_not_bound: {
    category: 'unavailable',
    retryable: false,
    message: 'This repository is not linked on the target device.'
  },
  outcome_uncertain: {
    category: 'conflict',
    retryable: false,
    message: 'The operation may have partly happened; check before retrying.'
  },
  internal: { category: 'internal', retryable: false, message: 'Internal error.' }
} as const satisfies Record<string, ErrorDefinition>

export type NetErrorCode = keyof typeof NET_ERRORS

export function isNetErrorCode(value: unknown): value is NetErrorCode {
  return typeof value === 'string' && Object.hasOwn(NET_ERRORS, value)
}

/**
 * Why a routed call to another computer was refused (`forbidden`). It lets the caller say "turn on
 * Works on threads", "this computer blocked this device" or "turned the setting off" instead of a
 * bare "not permitted". Fixed words only: it is the one detail of an error that crosses the wire.
 * `not_connected`: the other computer has not connected this device (a connection it refuses for that reason is
 * tried again slowly, never given up).
 * `work_off`: the other computer lets this device view threads only ("Work on threads from this device" is off there),
 * so it refuses every call that would start, change or stop work. Bot calls follow the bot level, not this.
 * `full_control_needed`: only a device with Full control there may update that computer's Mousse.
 * `bots_off`: the other computer's bot level for this device is Off, so it refuses every bot call.
 * `bots_full_needed`: the other computer's bot level for this device is Use, so it refuses every call that sets a bot
 * up or makes one (the bot method's level is Full).
 * `full_access_needed`: a bot call that would let the bot use threads with full access (Allow on "use your threads",
 * Allow everything) needs Full access there, which this device does not have: the owner allows it on that computer.
 * `answer_on_computer`: a bot's ask that only that computer can answer (an automation let alone with a tool; a computer
 * from before a memory export could be saved from another device refuses that ask so too).
 */
export const FORBIDDEN_REASONS = [
  'capability',
  'blocked',
  'setting_off',
  'terminal_off',
  'not_connected',
  'work_off',
  'full_control_needed',
  'bots_off',
  'bots_full_needed',
  'full_access_needed',
  'answer_on_computer'
] as const
export type ForbiddenReason = (typeof FORBIDDEN_REASONS)[number]
export const isForbiddenReason = (value: unknown): value is ForbiddenReason =>
  (FORBIDDEN_REASONS as readonly unknown[]).includes(value)
/** The reason a `forbidden` error carries in its details, if it names one. */
export function forbiddenReason(details: unknown): ForbiddenReason | undefined {
  const reason = (details as { reason?: unknown } | null | undefined)?.reason
  return isForbiddenReason(reason) ? reason : undefined
}

/** Error with a stable code and an optional preserved cause chain. */
export class NetError extends Error {
  readonly code: NetErrorCode
  readonly details?: unknown

  constructor(
    code: NetErrorCode,
    message?: string,
    options?: { cause?: unknown; details?: unknown }
  ) {
    super(
      message ?? NET_ERRORS[code].message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    )
    this.name = 'NetError'
    this.code = code
    this.details = options?.details
  }

  get retryable(): boolean {
    return NET_ERRORS[this.code].retryable
  }
}

/** Bytes as a person reads them: `1.4 GB`, `2 GB`, `350 MB`, `300 KB`. */
export const shownBytes = (bytes: number): string =>
  bytes >= 1024 ** 3
    ? `${Number((bytes / 1024 ** 3).toFixed(1))} GB`
    : bytes >= 1024 ** 2
      ? `${Math.floor(bytes / 1024 ** 2)} MB`
      : `${Math.max(0, Math.floor(bytes / 1024))} KB`

/** The words for a disk refusal of a sent file, rebuilt from the free space it names. */
export const stageNoRoomText = (freeBytes: number): string =>
  `The computer has ${shownBytes(freeBytes)} free, which isn't enough for this. Free up some space there and send it again.`

/**
 * What a refusal of a file sent to a bot carries across (`details`): which one, and the number it names. Only these
 * cross; the words are rebuilt from them on receipt (`stageRefusalText`).
 */
export type StageRefusalDetails =
  | { reason: 'stage_no_room'; freeBytes: number }
  | { reason: 'stage_too_large'; limitBytes: number }

/** The plain words for `details` when they are a stage refusal with its number, else undefined. */
export function stageRefusalText(details: unknown): string | undefined {
  const d = details as { reason?: unknown; freeBytes?: unknown; limitBytes?: unknown; scope?: unknown } | null | undefined
  if (d?.reason === 'stage_no_room' && Number.isSafeInteger(d.freeBytes)) return stageNoRoomText(d.freeBytes as number)
  if (d?.reason === 'stage_too_large' && Number.isSafeInteger(d.limitBytes))
    return d.scope === 'message'
      ? `Together these files are larger than the ${shownBytes(d.limitBytes as number)} this computer takes from another device at once.`
      : `That file is larger than the ${shownBytes(d.limitBytes as number)} another device may send a bot.`
  return undefined
}
