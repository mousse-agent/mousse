import type { ProviderTranscriptionResult } from '../../../shared/dictation'
import type { ProviderSpeechResult } from '../../../shared/readAloud'
import type { LlmProviderOption } from '../../../shared/settings'
import type { VoiceAbility, VoiceModel } from '../../../shared/voiceModels'

/** Where a provider's voice models are reached, and as whom. */
export interface VoiceConnection {
  /** The provider's name, for messages. */
  label: string
  baseUrl: string
  /** Signs each request in. Never part of a message. */
  headers: Readonly<Record<string, string>>
  fetch: typeof fetch
}

export interface ListenRequest {
  modelId: string
  audio: Uint8Array
  /** Recorded container type, e.g. `audio/webm;codecs=opus`. */
  mimeType: string
}

export interface SpeakRequest {
  modelId: string
  text: string
  /** One of the model's voices; absent when it names none. */
  voice?: string
}

/** One way of talking to online voice models. Nothing outside a plug knows which company or format is behind a model. */
export interface VoicePlug {
  /** The voice models among the ones `provider` lists. */
  list(provider: LlmProviderOption): VoiceModel[]
  /** What a model can do, listed or not; empty when the plug cannot use it for voice. */
  can(modelId: string): VoiceAbility
  listen(connection: VoiceConnection, request: ListenRequest): Promise<ProviderTranscriptionResult>
  speak(connection: VoiceConnection, request: SpeakRequest): Promise<ProviderSpeechResult>
}
