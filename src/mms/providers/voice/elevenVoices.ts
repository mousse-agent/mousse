import { isElevenVoiceId, speaks, type VoiceAbility } from '../../../shared/voiceModels'
import { pinnedFetch } from '../local/http'
import type { VoiceConnection } from './voicePlug'

/** The account list includes cloned voices. Keep only picker fields, never samples or sharing metadata. */
export async function readElevenVoices(connection: VoiceConnection, stop: AbortSignal): Promise<VoiceAbility | undefined> {
  const url = new URL('/v2/voices?page_size=100', connection.baseUrl)
  const get = pinnedFetch({ origin: url.origin, keyless: false }, connection.fetch)
  const signal = AbortSignal.any([stop, AbortSignal.timeout(15_000)])
  const key = connection.headers['xi-api-key']
  const voices = new Map<string, string>()
  const pages = new Set<string>()
  for (let page = 0; page < 100; page++) {
    const response = await get(url.href, { headers: connection.headers, signal })
    if (!response.ok) {
      await response.body?.cancel()
      return
    }
    const { voices: rows, has_more, next_page_token } = await response.json()
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      const id = row?.voice_id
      if (!isElevenVoiceId(id) || (key && id.includes(key))) continue
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      voices.set(id, name && !(key && name.includes(key)) ? name : id)
    }
    if (!has_more) {
      if (!voices.size) return
      const names = new Set<string>()
      return speaks(Array.from(voices, ([id, name]) => {
        const label = names.has(name) ? `${name} (${id})` : name
        names.add(name)
        return { id, name: label }
      }))
    }
    if (typeof next_page_token !== 'string' || !next_page_token || pages.has(next_page_token) || (key && next_page_token.includes(key))) return
    pages.add(next_page_token)
    url.searchParams.set('next_page_token', next_page_token)
  }
}
