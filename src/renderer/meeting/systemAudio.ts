import type { SystemAudioAvailability } from '../../shared/pill'

/** Preflight for the start card. Enumerating devices does not open capture. */
export async function systemAudioAvailability(): Promise<SystemAudioAvailability> {
  const devices = navigator.mediaDevices
  let hasOutput: boolean | undefined
  if (typeof devices?.getDisplayMedia === 'function') {
    try {
      hasOutput = (await devices.enumerateDevices()).some(device => device.kind === 'audiooutput')
    } catch { /* The start card gets an unavailable reason if enumeration fails. */ }
  }
  return window.mousse.meetings.systemAudioAvailability(hasOutput)
}

export async function openSystemAudio(onEnded: () => void): Promise<{ stream: MediaStream; stop(): void }> {
  const message = 'Computer audio could not be opened. Check the audio output or record with the microphone only.'
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: false,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    })
  } catch {
    throw new Error(message)
  }
  const tracks = stream.getTracks()
  const [track] = tracks
  const stop = (): void => {
    track?.removeEventListener('ended', onEnded)
    for (const track of tracks) track.stop()
  }
  if (tracks.length !== 1 || track?.kind !== 'audio' || track.readyState !== 'live') {
    stop()
    throw new Error(message)
  }
  track.addEventListener('ended', onEnded, { once: true })
  return { stream, stop }
}
