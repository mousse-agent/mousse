import type { MicrophoneKind, VoiceConversation } from '../../shared/microphone'

export class MicrophoneInUseError extends Error {
  constructor(readonly holder: MicrophoneKind) {
    super(`The microphone is in use by ${holder === 'meeting' ? 'a meeting recording' : holder}.`)
  }
}

/** Claim before opening a device. Release after stopping it, including on capture failure. */
export async function claimMicrophone(kind: MicrophoneKind): Promise<() => void> {
  return (await claim(kind)).release
}

export interface VoiceChatMicrophone {
  release(): void
  /** The conversation the voice chat talks in, so main keeps the replies it speaks from alerting as well. */
  talkingIn(conversation: VoiceConversation): void
}

/** The microphone claim of a voice chat, which also tells main the conversation it talks in. */
export async function claimVoiceChatMicrophone(): Promise<VoiceChatMicrophone> {
  const { token, release } = await claim('voice chat')
  return {
    release,
    talkingIn: (conversation) => {
      void window.mousse.speech.voiceConversation(token, conversation).catch((error: unknown) => {
        console.warn('[speech] Could not tell main the voice chat conversation', error)
      })
    }
  }
}

async function claim(kind: MicrophoneKind): Promise<{ token: number; release: () => void }> {
  const speech = window.mousse.speech
  const claim = await speech.claimMicrophone(kind)
  if ('holder' in claim) throw new MicrophoneInUseError(claim.holder)
  return {
    token: claim.token,
    release: () => {
      void speech.releaseMicrophone(claim.token).catch((error: unknown) => {
        console.warn('[speech] Could not release the microphone claim', error)
      })
    }
  }
}
