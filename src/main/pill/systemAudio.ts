import type { Session, WebFrameMain } from 'electron'
import type { SystemAudioAvailability } from '../../shared/pill'

export interface SystemAudioHost {
  session: Pick<Session, 'setDisplayMediaRequestHandler'>
  isPillFrame(frame: WebFrameMain): boolean
  platform?: NodeJS.Platform
}

export function systemAudioAvailability(platform: NodeJS.Platform, hasOutput?: boolean): SystemAudioAvailability {
  if (platform !== 'win32')
    return { available: false, reason: 'Computer audio cannot be captured here.' }
  if (hasOutput === undefined)
    return { available: false, reason: 'Could not check for a computer audio output.' }
  if (!hasOutput)
    return { available: false, reason: 'No audio output device is available for computer audio.' }
  return { available: true, reason: null }
}

/** The shared session grants no screen video and no capture outside an armed meeting. */
export function installSystemAudioHandler(
  session: Pick<Session, 'setDisplayMediaRequestHandler'>,
  platform: NodeJS.Platform,
  takeGrant: (frame: WebFrameMain) => boolean
): void {
  session.setDisplayMediaRequestHandler((request, callback) => {
    if (platform === 'win32' && request.audioRequested && !request.videoRequested &&
        request.frame && takeGrant(request.frame)) {
      callback({ audio: 'loopback' })
    } else {
      // @ts-expect-error Electron accepts null to decline without trying to satisfy a video request.
      callback(null)
    }
  })
}
