import { errorText, isRequestTimeout } from '../lib/errorText'

/** Transcribes a recording with a provider's speech-to-text model (the daemon makes the request). */
export async function transcribeWithProvider(providerId: string, modelId: string, recording: Blob): Promise<string> {
  const audio = new Uint8Array(await recording.arrayBuffer())
  const { text } = await window.mousse.dictation.transcribeWithProvider({ providerId, modelId, audio, mimeType: recording.type })
  return text
}

/**
 * Whether the same request may work a moment later: it did not arrive, or the service was busy or broke; not a refusal.
 * One without an answer in time may still be heard, and paid for.
 */
export function mayWorkNextTime(error: unknown): boolean {
  if (isRequestTimeout(error)) return false
  const status = Number(/\(HTTP (\d+)\)/.exec(errorText(error))?.[1])
  return !status || status === 408 || status === 429 || status >= 500
}
