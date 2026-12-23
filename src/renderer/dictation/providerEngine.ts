import { onlineVoiceAbility } from '../../shared/voiceModels'

/** Transcribes a recording with a provider's speech-to-text model (the daemon makes the request). */
export async function transcribeWithProvider(providerId: string, modelId: string, recording: Blob): Promise<string> {
  const maxBytes = onlineVoiceAbility(providerId, modelId).listen?.maxBytes
  if (maxBytes !== undefined && recording.size > maxBytes) {
    const limit = (maxBytes / 1_000_000).toFixed(1)
    throw new Error(`This recording is too long for a provider model (limit about ${limit} MB). Record a shorter clip or use a local model.`)
  }
  const audio = new Uint8Array(await recording.arrayBuffer())
  const { text } = await window.mousse.dictation.transcribeWithProvider({ providerId, modelId, audio, mimeType: recording.type })
  return text
}
