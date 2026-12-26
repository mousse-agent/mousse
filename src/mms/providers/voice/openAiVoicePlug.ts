import { knownAppError } from '../../../shared/errors'
import { UNSAID_VOICE_ABILITY, type VoiceModel, type VoicePrices } from '../../../shared/voiceModels'
import { pinnedFetch } from '../local/http'
import type { VoiceConnection, VoicePlug } from './voicePlug'

const ERROR_SNIPPET_CHARS = 200

const EXTENSIONS: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav'
}

const mediaType = (value: string): string => value.split(';')[0]!.trim()

/** The upload needs a filename whose extension matches the container, since providers sniff it. */
export function recordingName(mimeType: string): string {
  return `recording.${EXTENSIONS[mediaType(mimeType).toLowerCase()] ?? 'webm'}`
}

/** What a "too many requests" answer says of the next one: how long to wait, or that waiting won't help as the money is used up. */
function limitOf(response: Response, text: string): { retryAfterMs?: number; reason?: string } {
  if (/"(?:type|code)"\s*:\s*"\w*(?:quota|credit|spend)\w*"/.test(text)) return { reason: 'out_of_credit' }
  const header = response.headers.get('retry-after')?.trim()
  if (!header) return {}
  const ms = Number.isNaN(Number(header)) ? Date.parse(header) - Date.now() : Number(header) * 1000
  return Number.isFinite(ms) ? { retryAfterMs: Math.max(0, Math.round(ms)) } : {}
}

/**
 * `POST {baseUrl}{path}`; an error answer throws with its status and the start of what it says, which the person sees
 * and which decide whether a recording is sent again (`howAgain`). A redirect is refused: it would take the
 * person's text or recording to an address they did not choose.
 */
export async function post(connection: VoiceConnection, path: string, what: string, body: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const url = `${connection.baseUrl.replace(/\/+$/, '')}${path}`
  const send = pinnedFetch({ origin: new URL(url).origin, keyless: false }, connection.fetch)
  const response = await send(url, {
    method: 'POST',
    headers: { ...headers, ...connection.headers },
    body
  })
  if (response.ok) return response
  const text = await response.text().catch(() => '')
  const said = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(text)?.[1] ?? text
  const snippet = said.replace(/\s+/g, ' ').trim().slice(0, ERROR_SNIPPET_CHARS)
  const details = { status: response.status, ...(response.status === 429 ? limitOf(response, text) : {}) }
  throw knownAppError({ code: 'voice_provider_failed', details, message: `${connection.label} ${what} failed (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}` }, { category: 'unavailable', retryable: false })
}

/**
 * Voice models behind OpenAI's audio API: `/audio/transcriptions` and `/audio/speech`. `can` says what a model does;
 * `listed` names the ones on offer when the provider's voice models are not in its ordinary list.
 */
export function openAiVoicePlug(can: VoicePlug['can'], listed?: () => ReadonlyArray<{ id: string; label: string; price?: VoicePrices }>): VoicePlug {
  return {
    can,
    list: (provider) =>
      (listed?.() ?? provider.models.map(({ id, label }) => ({ id, label, price: undefined })))
        .map((model) => {
          const ability = can(model.id)
          const entry: VoiceModel = { providerId: provider.id, providerLabel: provider.label, modelId: model.id, label: model.label, can: ability, ...(model.price ? { price: model.price } : {}) }
          return ability === UNSAID_VOICE_ABILITY ? { ...entry, unsaid: true as const } : entry
        })
        .filter((model) => model.can.listen || model.can.speak),
    listen: async (connection, { modelId, audio, mimeType }) => {
      const form = new FormData()
      form.append('model', modelId)
      form.append('response_format', 'json')
      form.append('file', new Blob([audio as BlobPart], { type: mimeType }), recordingName(mimeType))
      // No Content-Type header: fetch adds the multipart boundary itself.
      const response = await post(connection, '/audio/transcriptions', 'transcription', form)
      const payload = (await response.json().catch(() => undefined)) as { text?: unknown } | undefined
      if (typeof payload?.text !== 'string') throw new Error(`${connection.label} returned no transcript`)
      return { text: payload.text.trim() }
    },
    speak: async (connection, { modelId, text, voice }) => {
      const format = can(modelId).speak?.format ?? 'mp3'
      const body = JSON.stringify({ model: modelId, input: text, voice, response_format: format })
      const response = await post(connection, '/audio/speech', 'text-to-speech', body, { 'Content-Type': 'application/json' })
      const audio = new Uint8Array(await response.arrayBuffer())
      if (audio.byteLength === 0) throw new Error(`${connection.label} returned no audio`)
      const said = mediaType(response.headers.get('content-type') ?? '')
      return { audio, mimeType: said.startsWith('audio/') ? said : format === 'wav' ? 'audio/wav' : 'audio/mpeg' }
    }
  }
}
