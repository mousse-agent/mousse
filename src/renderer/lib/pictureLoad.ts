import { FILE_REMOVED_LABEL } from '../../shared/bridge/threadFiles'
import { computerFailureKind, computerFailureKindOfCode, computerFailureLine, type ComputerFailureKind } from '../../shared/bridge/computerErrors'

/**
 * Where a picture of another computer stands in a window: a picture a reply of a thread there names by its path
 * (`thread.replyImage`), or one a bot there names in its words (`bots.remote.file`). One state, with fixed steps:
 *
 * - `idle`: not asked for yet.
 * - `loading`: being read; `attempt` counts the reads after the first.
 * - `waiting`: the last read failed for a passing reason (the computer connecting, busy, or slow to answer, or a call
 *   lost on the way to a computer that is online); read again when the wait is over (`due`).
 * - `ready`: shown.
 * - `failed`: it can't be shown, and why; read again only when asked to (`again`: its chat read again or looked
 *   at again, its computer back).
 */
export type PictureFailure = ComputerFailureKind | UpdateSide | 'missing' | 'outside' | 'not_picture' | 'too_large' | 'unreadable' | 'removed' | WebPictureFailure

/**
 * Which Mousse is too old, when that is known: `update_there`, the computer that has the picture (it lacks the call, or a
 * connection was cut off for its version); `update_here`, this one. An update whose side is not known stays `update`.
 */
export type UpdateSide = 'update_there' | 'update_here'

/**
 * Why a picture from the web could not be read, as the computer that fetches it says (`web_…` in the error's details):
 * `blocked`, its address leads to a private or local network; `unreachable`, its server could not be reached, refused,
 * or was too slow.
 */
export type WebPictureFailure = 'blocked' | 'unreachable'
const WEB_REASONS: Readonly<Record<string, PictureFailure>> = {
  web_blocked_address: 'blocked',
  web_not_picture: 'not_picture',
  web_too_large: 'too_large',
  web_not_https: 'unreachable',
  web_too_slow: 'unreachable',
  web_refused: 'unreachable',
  web_unreachable: 'unreachable'
}

export type PictureLoad =
  | { step: 'idle' }
  | { step: 'loading'; attempt: number }
  | { step: 'waiting'; reason: PictureFailure; attempt: number }
  | { step: 'ready'; url: string }
  | { step: 'failed'; reason: PictureFailure }

export type PictureEvent =
  | { type: 'start' }
  | { type: 'loaded'; url: string }
  | { type: 'failed'; reason: PictureFailure; passing?: boolean }
  | { type: 'due' }
  | { type: 'again' }

export const PICTURE_IDLE: PictureLoad = { step: 'idle' }

/** How many times a picture is read again after a passing failure, before it is given up on. */
export const PICTURE_RETRIES = 2

/** Reasons that may be gone in a moment: the picture is read again after a wait. */
const PASSING: ReadonlySet<PictureFailure> = new Set<PictureFailure>(['connecting', 'busy', 'no_answer', 'uncertain'])

/** The next state of a picture. An event that means nothing in a state leaves it as it is (the same object). */
export function nextPicture(state: PictureLoad, event: PictureEvent): PictureLoad {
  switch (state.step) {
    case 'idle':
      return event.type === 'start' || event.type === 'again' ? { step: 'loading', attempt: 0 } : state
    case 'loading':
      if (event.type === 'loaded') return { step: 'ready', url: event.url }
      if (event.type === 'failed') {
        return (event.passing || PASSING.has(event.reason)) && state.attempt < PICTURE_RETRIES
          ? { step: 'waiting', reason: event.reason, attempt: state.attempt }
          : { step: 'failed', reason: event.reason }
      }
      return state
    case 'waiting':
      if (event.type === 'due') return { step: 'loading', attempt: state.attempt + 1 }
      if (event.type === 'again') return { step: 'loading', attempt: 0 }
      return state
    case 'ready':
      return state
    case 'failed':
      return event.type === 'again' ? { step: 'loading', attempt: 0 } : state
  }
}

/** Codes of the computer that has the file, by what they mean for a picture. */
const REASON_OF_CODE: Readonly<Record<string, PictureFailure>> = {
  // The file is not there (any more), or the reply or bot that named it is gone.
  stream_unknown: 'missing',
  image_not_found: 'missing',
  not_found: 'missing',
  file_not_found: 'missing',
  file_unavailable: 'missing',
  file_gone: 'missing',
  bot_not_found: 'missing',
  thread_not_found: 'missing',
  // A path outside what that computer hands over.
  invalid_params: 'outside',
  path_outside_root: 'outside',
  not_an_image: 'not_picture',
  image_too_large: 'too_large',
  too_large: 'too_large',
  forbidden: 'denied'
}

/** Why a read of a picture of another computer failed, from its error's code (never its words). */
export function pictureFailure(error: unknown): PictureFailure {
  const { code, details } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; details?: { reason?: unknown; needsUpdate?: unknown } }
  const kind = computerFailureKind(error)
  if (kind === 'update') {
    if (code === 'computer_outdated' || (code === 'computer_needs_update' && details?.needsUpdate === 'there')) return 'update_there'
    if (code === 'computer_needs_update' && details?.needsUpdate === 'here') return 'update_here'
  }
  if (kind) return kind
  if (typeof code !== 'string') return 'unreadable'
  // A picture from the web: why, as the computer that fetched it says (here, or the bot's computer).
  if (typeof details?.reason === 'string' && details.reason.startsWith('web_')) return WEB_REASONS[details.reason] ?? 'unreachable'
  // Its copy went with the files of archived threads (Settings, Storage).
  if (code === 'file_gone' && details?.reason === 'removed') return 'removed'
  // An SVG, or bytes that are no picture whatever the name says; a file with other names (`linked`) can't be read.
  if (code === 'conflict') return details?.reason === 'linked' ? 'unreadable' : 'not_picture'
  return REASON_OF_CODE[code] ?? computerFailureKindOfCode(code) ?? 'unreadable'
}

/** The few words a picture that can't be shown says, for the computer named `computer`. */
export function pictureFailureLine(reason: PictureFailure, computer: string): string {
  switch (reason) {
    case 'missing':
      return 'File not found'
    case 'removed':
      return FILE_REMOVED_LABEL
    case 'outside':
      return 'Not in the bot’s folder'
    case 'not_picture':
      return 'Not a picture'
    case 'too_large':
      return 'Too large to show'
    case 'unreadable':
      return 'Can’t be read'
    case 'blocked':
      return 'Private address'
    case 'unreachable':
      return 'Couldn’t load'
    case 'update_there':
      return `Update Mousse on ${computer}`
    case 'update_here':
      return 'Update Mousse here'
    default:
      return computerFailureLine(reason, computer)
  }
}

/**
 * The few words a picture from the web that can't be shown says. Its reply or chat gone, or an older computer that
 * does not fetch pictures from the web (it answers as for a missing file), read as "Couldn't load": the link beside it
 * still opens the picture.
 */
export function webPictureFailureLine(reason: PictureFailure, computer: string): string {
  return reason === 'missing' || reason === 'outside' || reason === 'unreadable' ? 'Couldn’t load' : pictureFailureLine(reason, computer)
}
