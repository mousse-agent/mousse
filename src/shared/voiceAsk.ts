import type { VoiceConversation } from './microphone'
import { isSpeechSpeed, type SpeechSpeed } from './settings'

/** How voice chat speaks and listens on one device: read aloud speed, the waiting sound, and the pause that ends a turn. */
export interface VoiceValues {
  speed: SpeechSpeed
  processingCues: boolean
  endOfTurnMs: number
}

/**
 * What an agent's voice tool asks of the device its person talks on (`voice.ask`): change `set`, close the voice chat
 * once the reply is spoken (`end`), or with neither only say what its values are. The device answers with the values it
 * has then (`threads.voiceAnswer`, `bots.chat.voiceAnswer`); one that cannot do it does not answer.
 */
export type VoiceAsk = VoiceConversation & { askId: string; set?: Partial<VoiceValues>; end?: true }

export const END_OF_TURN_MS_RANGE = { min: 500, max: 1500 } as const

const HOLDS: { [K in keyof VoiceValues]: (value: unknown) => boolean } = {
  speed: isSpeechSpeed,
  processingCues: (value) => typeof value === 'boolean',
  endOfTurnMs: (value) => Number.isInteger(value) && (value as number) >= END_OF_TURN_MS_RANGE.min && (value as number) <= END_OF_TURN_MS_RANGE.max
}

/** Whether `value` holds nothing but valid voice values. */
function isPart(value: unknown): value is Partial<VoiceValues> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.entries(value).every(([key, field]) => Object.hasOwn(HOLDS, key) && HOLDS[key as keyof VoiceValues](field))
}

/** The values a device answered with, or null when they are not that. */
export function voiceValuesOf(value: unknown): VoiceValues | null {
  return isPart(value) && Object.keys(value).length === Object.keys(HOLDS).length ? (value as VoiceValues) : null
}

export function isVoiceAskId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
}

/** The ask an event brought, or null when it is not one: its values are checked here too, not only by the tool. */
export function voiceAskOf(value: unknown): VoiceAsk | null {
  if (typeof value !== 'object' || value === null) return null
  const { threadId, botId, askId, set, end } = value as Record<string, unknown>
  if (!isVoiceAskId(askId) || (set !== undefined && !isPart(set)) || (end !== undefined && end !== true)) return null
  const rest: Pick<VoiceAsk, 'askId' | 'set' | 'end'> = { askId, ...(set ? { set } : {}), ...(end ? { end: true } : {}) }
  if (typeof botId === 'string') return { botId, ...rest }
  return typeof threadId === 'string' ? { threadId, ...rest } : null
}
