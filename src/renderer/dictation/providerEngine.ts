import { isRequestTimeout } from '../lib/errorText'
import { encodeWav } from '../speechRelay/audioEncoding'

/**
 * Transcribes a piece of sound with a provider's speech-to-text model (the daemon makes the request). It goes as WAV,
 * the one format every service and every server of one's own takes: 32 kB a second at 16,000 samples.
 */
export async function transcribeWithProvider(providerId: string, modelId: string, samples: Float32Array, sampleRate: number): Promise<string> {
  const { text } = await window.mousse.dictation.transcribeWithProvider({ providerId, modelId, audio: encodeWav(samples, sampleRate), mimeType: 'audio/wav' })
  return text
}

/**
 * How a failed request may be sent again: null when that will not help, `tooMany` when the service takes no more for
 * now, for `afterMs` when it says. One without an answer in time may still be heard, and paid for.
 */
export function howAgain(error: unknown): { tooMany: boolean; afterMs?: number } | null {
  if (isRequestTimeout(error)) return null
  const { status, retryAfterMs, reason } = (error as { details?: { status?: number; retryAfterMs?: number; reason?: string } } | null)?.details ?? {}
  if (status === 429) return reason ? null : { tooMany: true, afterMs: retryAfterMs }
  // No status: the request did not arrive.
  return status === undefined || status === 408 || status >= 500 ? { tooMany: false } : null
}
