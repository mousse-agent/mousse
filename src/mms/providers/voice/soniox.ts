import WebSocket from 'ws'
import { knownAppError } from '../../../shared/errors'
import type { VoicePlug } from './voicePlug'

interface SonioxResult {
  tokens?: { text: string; is_final: boolean }[]
  finished?: boolean
  error_code?: number
}

function failure(status: number) {
  return knownAppError({
    code: 'voice_provider_failed',
    details: { status },
    message: `Soniox transcription failed (${status}).`
  }, { category: 'unavailable', retryable: false })
}

/** One recording per connection. Intermediate hypotheses can change until Soniox marks the tokens final. */
export const transcribeSoniox: VoicePlug['listen'] = async ({ baseUrl, headers }, { modelId, audio }) => {
  const socket = new WebSocket(baseUrl, { headers, followRedirects: false, handshakeTimeout: 15_000, perMessageDeflate: false })
  let text = ''
  try {
    return await new Promise<{ text: string }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Soniox transcription timed out.')), 120_000)
      socket.once('close', () => {
        clearTimeout(timeout)
        reject(new Error('Soniox disconnected before finishing the transcript.'))
      })
      socket.on('error', reject)
      socket.once('unexpected-response', (_, response) => {
        reject(failure(response.statusCode ?? 502))
        response.destroy()
      })
      socket.once('open', () => {
        socket.send(JSON.stringify({ model: modelId, audio_format: 'auto' }))
        // Soniox accepts up to 2,097,144 bytes per frame and ends the stream on an empty text frame.
        const chunk = 1024 * 1024
        for (let i = 0; i < audio.length; i += chunk) socket.send(audio.subarray(i, i + chunk))
        socket.send('')
      })
      socket.on('message', (data) => {
        try {
          const result = JSON.parse(data.toString()) as SonioxResult
          if (result.error_code) return reject(failure(result.error_code))
          for (const token of result.tokens ?? []) {
            if (typeof token.text !== 'string' || typeof token.is_final !== 'boolean') throw new Error()
            if (token.is_final) text += token.text
          }
          if (result.finished) resolve({ text: text.trim() })
        } catch {
          reject(new Error('Soniox returned an invalid transcript.'))
        }
      })
    })
  } finally {
    socket.terminate()
  }
}
