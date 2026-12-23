import type { ErrorDefinition } from '../errors'

/**
 * Stable Mousse Net error codes. The code is the contract; messages may change. Each message can reach a person, so it
 * says what to do in plain words.
 * `retryable` classifies the failure only: the caller still decides replay safety.
 */
export const NET_ERRORS = {
  unsupported_version: {
    category: 'unsupported',
    retryable: false,
    message: 'These two devices run versions of Mousse that can’t talk to each other. Update both.'
  },
  incompatible_peer: {
    category: 'unsupported',
    retryable: false,
    message: 'These two devices run versions of Mousse that can’t talk to each other. Update both.'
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
  bad_request: { category: 'invalid', retryable: false, message: 'That didn’t work. Update Mousse on both devices, then try again.' },
  too_large: {
    category: 'invalid',
    retryable: false,
    message: 'That’s too large to send.'
  },
  bad_signature: {
    category: 'denied',
    retryable: false,
    message: 'The other device’s identity couldn’t be checked. Pair it again.'
  },
  bad_delegation: {
    category: 'denied',
    retryable: false,
    message: 'This device’s pass has run out. Pair it again.'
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
    message: 'The device that answered isn’t the one that was paired. Pair it again.'
  },
  revoked: { category: 'denied', retryable: false, message: 'This device was removed. Pair it again to use it.' },
  awaiting_approval: { category: 'denied', retryable: false, message: 'This device is waiting for approval.' },
  policy_denied: { category: 'denied', retryable: false, message: 'This computer’s access settings refused the request.' },
  stale_generation: { category: 'conflict', retryable: false, message: 'These devices were paired again since. Try again.' },
  update_needed: { category: 'unsupported', retryable: false, message: 'Update Mousse to connect this device.' },
  disabled: {
    category: 'denied',
    retryable: false,
    message: 'Connecting to other devices is off on this computer. Pair a device in Settings → Devices to turn it on.'
  },
  not_enrolled: { category: 'denied', retryable: false, message: 'This device isn’t paired yet.' },
  not_member: { category: 'denied', retryable: false, message: 'Not a member of this space.' },
  forbidden: { category: 'denied', retryable: false, message: 'That isn’t allowed from this device.' },
  invite_invalid: {
    category: 'denied',
    retryable: false,
    message: 'This link has run out or was already used. Make a new one on the other computer.'
  },
  roster_conflict: {
    category: 'conflict',
    retryable: false,
    message: 'Two different lists of your devices were found. Choose which computer keeps the list.'
  },
  conflict: {
    category: 'conflict',
    retryable: false,
    message: 'Something changed in the meantime. Try again.'
  },
  stream_unknown: { category: 'invalid', retryable: false, message: 'That is no longer open. Try again.' },
  snapshot_required: {
    category: 'conflict',
    retryable: true,
    message: 'This is out of date. Load it again.'
  },
  meta_stale: {
    category: 'unavailable',
    retryable: true,
    message: 'The list of devices is still being updated. Try again in a moment.'
  },
  space_frozen: { category: 'unavailable', retryable: false, message: 'This space is frozen.' },
  rate_limited: { category: 'unavailable', retryable: true, message: 'That was too many tries at once. Wait a moment and try again.' },
  quota_exceeded: {
    category: 'unavailable',
    retryable: false,
    message: 'There’s no room left for this.'
  },
  storage_full: { category: 'unavailable', retryable: false, message: 'The disk is full.' },
  storage_corrupt: {
    category: 'internal',
    retryable: false,
    message: 'Saved data on this computer is damaged.'
  },
  keystore_locked: {
    category: 'unavailable',
    retryable: false,
    message: 'This computer’s keys are locked. Unlock the system keychain, then try again.'
  },
  identity_unsaved: {
    category: 'unavailable',
    retryable: true,
    message: 'This computer’s new id could not be saved. Try again.'
  },
  keystore_missing: {
    category: 'unavailable',
    retryable: false,
    message: 'This computer isn’t set up to connect to other devices yet.'
  },
  clock_skew: {
    category: 'unavailable',
    retryable: true,
    message: 'The clocks on the two devices are too far apart. Set both to the correct time, then try again.'
  },
  route_unreachable: {
    category: 'unavailable',
    retryable: true,
    message: 'The other device can’t be reached right now.'
  },
  peer_offline: { category: 'unavailable', retryable: true, message: 'The other device is offline.' },
  authority_offline: {
    category: 'unavailable',
    retryable: true,
    message: 'The computer that adds devices to this account is offline.'
  },
  deadline_exceeded: { category: 'timeout', retryable: true, message: 'That took too long. Try again.' },
  cancelled: { category: 'cancelled', retryable: false, message: 'That was cancelled.' },
  budget_exhausted: {
    category: 'unavailable',
    retryable: false,
    message: 'The bot budget is exhausted.'
  },
  profile_unsupported: {
    category: 'unsupported',
    retryable: false,
    message: 'This computer can’t keep the bot to those limits.'
  },
  repo_not_bound: {
    category: 'unavailable',
    retryable: false,
    message: 'This repository is not linked on the target device.'
  },
  outcome_uncertain: {
    category: 'conflict',
    retryable: false,
    message: 'That may have gone through. Check before trying again.'
  },
  internal: { category: 'internal', retryable: false, message: 'Something went wrong. Try again.' }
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
 * so it refuses every call that would start, change or stop work. Bot calls are not refused for it.
 * `full_control_needed`: only a device with Full control there may update that computer's Mousse.
 * `bots_off`: the other computer lets this device reach none of its bots: an earlier version's switch there, until the
 * bots' own lists say it.
 * `bots_full_needed`: this device uses the other computer's bots without the Full access it takes to set one up or
 * make one (the bot method's level is Full).
 * `full_access_needed`: a bot call that would let the bot use threads with full access (Allow on "use your threads",
 * Allow everything) needs Full access there, which this device does not have: the owner allows it on that computer.
 * `answer_on_computer`: a bot's ask that only that computer can answer (an automation let alone with a tool; a computer
 * from before a memory export could be saved from another device refuses that ask so too).
 * `not_greeted`: the connection the call came on never finished its hello there, so nothing is served on it.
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
  'answer_on_computer',
  'not_greeted'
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
