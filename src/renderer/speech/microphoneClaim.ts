import type { MicrophoneKind } from '../../shared/microphone'

export class MicrophoneInUseError extends Error {
  constructor(readonly holder: MicrophoneKind) {
    super(`The microphone is in use by ${holder === 'meeting' ? 'a meeting recording' : holder}.`)
  }
}

/** Claim before opening a device. Release after stopping it, including on capture failure. */
export async function claimMicrophone(kind: MicrophoneKind): Promise<() => void> {
  const speech = window.mousse.speech
  const claim = await speech.claimMicrophone(kind)
  if ('holder' in claim) throw new MicrophoneInUseError(claim.holder)
  return () => {
    void speech.releaseMicrophone(claim.token).catch((error: unknown) => {
      console.warn('[speech] Could not release the microphone claim', error)
    })
  }
}
