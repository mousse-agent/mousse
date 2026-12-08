/**
 * A picture of another computer in a window is one state with fixed steps (`pictureLoad.ts`): every state against
 * every event, and why a read failed, from its error's code alone.
 */
import { describe, expect, it } from 'vitest'
import { PICTURE_RETRIES, nextPicture, pictureFailure, pictureFailureLine, type PictureEvent, type PictureLoad } from '../../src/renderer/lib/pictureLoad'

const idle: PictureLoad = { step: 'idle' }
const loading: PictureLoad = { step: 'loading', attempt: 0 }
const lastTry: PictureLoad = { step: 'loading', attempt: PICTURE_RETRIES }
const waiting: PictureLoad = { step: 'waiting', reason: 'busy', attempt: 0 }
const ready: PictureLoad = { step: 'ready', url: 'blob:a' }
const failed: PictureLoad = { step: 'failed', reason: 'offline' }

const start: PictureEvent = { type: 'start' }
const loaded: PictureEvent = { type: 'loaded', url: 'blob:b' }
const busy: PictureEvent = { type: 'failed', reason: 'busy' }
const offline: PictureEvent = { type: 'failed', reason: 'offline' }
const missing: PictureEvent = { type: 'failed', reason: 'missing' }
const due: PictureEvent = { type: 'due' }
const again: PictureEvent = { type: 'again' }

describe('the steps of a picture of another computer', () => {
  // [from, event, to]; `same` means the state is left as it is (the same object).
  const same = Symbol('same')
  it.each<[string, PictureLoad, PictureEvent, PictureLoad | typeof same]>([
    ['idle, asked for', idle, start, { step: 'loading', attempt: 0 }],
    ['idle, asked again', idle, again, { step: 'loading', attempt: 0 }],
    ['idle, read', idle, loaded, same],
    ['idle, failed', idle, offline, same],
    ['idle, wait over', idle, due, same],

    ['loading, asked for', loading, start, same],
    ['loading, read', loading, loaded, { step: 'ready', url: 'blob:b' }],
    ['loading, a passing failure', loading, busy, { step: 'waiting', reason: 'busy', attempt: 0 }],
    ['loading, connecting', loading, { type: 'failed', reason: 'connecting' }, { step: 'waiting', reason: 'connecting', attempt: 0 }],
    ['loading, no answer', loading, { type: 'failed', reason: 'no_answer' }, { step: 'waiting', reason: 'no_answer', attempt: 0 }],
    ['loading, a passing failure on the last try', lastTry, busy, { step: 'failed', reason: 'busy' }],
    ['loading, offline', loading, offline, { step: 'failed', reason: 'offline' }],
    ['loading, access denied', loading, { type: 'failed', reason: 'denied' }, { step: 'failed', reason: 'denied' }],
    ['loading, update needed', loading, { type: 'failed', reason: 'update' }, { step: 'failed', reason: 'update' }],
    ['loading, file missing', loading, missing, { step: 'failed', reason: 'missing' }],
    ['loading, wait over', loading, due, same],
    ['loading, asked again', loading, again, same],

    ['waiting, asked for', waiting, start, same],
    ['waiting, wait over', waiting, due, { step: 'loading', attempt: 1 }],
    ['waiting, asked again', waiting, again, { step: 'loading', attempt: 0 }],
    ['waiting, read', waiting, loaded, same],
    ['waiting, failed', waiting, offline, same],

    ['ready, asked for', ready, start, same],
    ['ready, asked again', ready, again, same],
    ['ready, read', ready, loaded, same],
    ['ready, failed', ready, offline, same],
    ['ready, wait over', ready, due, same],

    ['failed, asked for', failed, start, same],
    ['failed, asked again', failed, again, { step: 'loading', attempt: 0 }],
    ['failed, read', failed, loaded, same],
    ['failed, failed', failed, missing, same],
    ['failed, wait over', failed, due, same]
  ])('%s', (_name, from, event, to) => {
    const next = nextPicture(from, event)
    if (to === same) expect(next).toBe(from)
    else expect(next).toEqual(to)
  })

  it('reads a picture at most once plus its retries after passing failures, then says why', () => {
    let state = nextPicture(idle, start)
    let reads = 1
    while (state.step === 'loading') {
      state = nextPicture(state, busy)
      if (state.step === 'waiting') {
        state = nextPicture(state, due)
        reads += 1
      }
    }
    expect(reads).toBe(PICTURE_RETRIES + 1)
    expect(state).toEqual({ step: 'failed', reason: 'busy' })
  })
})

describe('why a picture of another computer could not be read', () => {
  it.each<[string, unknown, string, string]>([
    ['the computer is offline', { code: 'computer_offline' }, 'offline', 'Laptop is offline'],
    ['its connection is coming up', { code: 'computer_connecting' }, 'connecting', 'Laptop is connecting'],
    ['it needs an update', { code: 'computer_needs_update' }, 'update', 'Update needed'],
    ['it is too old for the call', { code: 'computer_outdated' }, 'update_there', 'Update Mousse on Laptop'],
    ['it was cut off for its version', { code: 'computer_needs_update', details: { needsUpdate: 'there' } }, 'update_there', 'Update Mousse on Laptop'],
    ['this computer was cut off for its version', { code: 'computer_needs_update', details: { needsUpdate: 'here' } }, 'update_here', 'Update Mousse here'],
    ['it refuses this device', { code: 'computer_forbidden' }, 'denied', 'Access denied on Laptop'],
    ['the bot there refuses this device', { code: 'forbidden' }, 'denied', 'Access denied on Laptop'],
    ['it did not answer in time', { code: 'deadline_exceeded', details: { node: 'n_laptop' } }, 'no_answer', "Laptop didn't answer"],
    ['it is busy', { code: 'rate_limited', details: { node: 'n_laptop' } }, 'busy', 'Laptop is busy'],
    ['the file is not there', { code: 'stream_unknown' }, 'missing', 'File not found'],
    ['the reply shows no such picture', { code: 'image_not_found' }, 'missing', 'File not found'],
    ['the bot is gone', { code: 'bot_not_found' }, 'missing', 'File not found'],
    ['a path out of the bot’s folder', { code: 'invalid_params' }, 'outside', 'Not in the bot’s folder'],
    ['an SVG', { code: 'conflict', details: { reason: 'svg' } }, 'not_picture', 'Not a picture'],
    ['bytes that are no picture', { code: 'not_an_image' }, 'not_picture', 'Not a picture'],
    ['a file with other names', { code: 'conflict', details: { reason: 'linked' } }, 'unreadable', 'Can’t be read'],
    ['too large', { code: 'image_too_large' }, 'too_large', 'Too large to show'],
    ['an error without a code, whatever its words', new Error('Update Mousse on Laptop to do this.'), 'unreadable', 'Can’t be read'],
    // A picture from the web, as the computer that fetched it says why: here (`web_picture_failed`), or the bot's
    // computer through its plain refusal (`conflict`).
    ['a web picture at a private address', { code: 'web_picture_failed', details: { reason: 'web_blocked_address' } }, 'blocked', 'Private address'],
    ['a web picture from another computer that is no picture', { code: 'conflict', details: { reason: 'web_not_picture' } }, 'not_picture', 'Not a picture'],
    ['a web picture too large', { code: 'conflict', details: { reason: 'web_too_large' } }, 'too_large', 'Too large to show'],
    ['a web picture too slow', { code: 'web_picture_failed', details: { reason: 'web_too_slow' } }, 'unreachable', 'Couldn’t load'],
    ['a web picture with an unknown reason', { code: 'conflict', details: { reason: 'web_something_new' } }, 'unreachable', 'Couldn’t load']
  ])('%s', (_name, error, reason, line) => {
    const kind = pictureFailure(error)
    expect(kind).toBe(reason)
    expect(pictureFailureLine(kind, 'Laptop')).toBe(line)
  })
})
