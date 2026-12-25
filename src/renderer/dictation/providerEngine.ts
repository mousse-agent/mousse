/** Transcribes a recording with a provider's speech-to-text model (the daemon makes the request). */
export async function transcribeWithProvider(providerId: string, modelId: string, recording: Blob): Promise<string> {
  const audio = new Uint8Array(await recording.arrayBuffer())
  const { text } = await window.mousse.dictation.transcribeWithProvider({ providerId, modelId, audio, mimeType: recording.type })
  return text
}
