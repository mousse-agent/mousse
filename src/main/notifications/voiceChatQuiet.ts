import type { VoiceConversation } from '../../shared/microphone'
import type { ThreadNotificationKind } from './threadNotification'

/** The voice chat running now, as the notification code needs it. */
export interface ActiveVoiceChat {
  /** One per voice chat session (its microphone claim's token). */
  session: number
  profileId: string
  conversation: VoiceConversation
}

/** What a thread or bot event does while a voice chat may be talking in it. */
export type VoiceChatVerdict =
  /** Not the conversation a voice chat talks in, or one that needs the person for the first time: alert as usual. */
  | 'alert'
  /** A reply the voice chat speaks: no banner, toast, sound or Done marker. */
  | 'spoken'
  /** A question or pause already announced in this voice chat: not again. */
  | 'quiet'

/** The event's conversation: a thread (with the thread it is announced under, for a subagent's question) or a bot. */
export type NotifiedConversation = { profileId: string; threadIds: readonly string[] } | { profileId: string; botId: string }

/**
 * The one place that decides whether a voice chat keeps a notification quiet. A voice chat speaks each reply in its
 * conversation, so the turn's end is not news there: no banner, no toast, no sound and no Done marker. A question or a
 * pause still needs the person (voice chat cannot answer an approval), so the first one in a voice chat alerts as usual
 * and later ones stay quiet. Other conversations, and every conversation once the voice chat ends, alert as usual.
 */
export class VoiceChatQuiet {
  /** Conversations of the current voice chat that already alerted for a question or a pause. */
  private asked: { session: number; keys: Set<string> } = { session: -1, keys: new Set() }

  constructor(private readonly active: () => ActiveVoiceChat | undefined) {}

  decide(about: NotifiedConversation, kind: ThreadNotificationKind): VoiceChatVerdict {
    const voice = this.active()
    if (!voice || voice.profileId !== about.profileId) return 'alert'
    const talking = voice.conversation
    const matches = 'botId' in about
      ? 'botId' in talking && talking.botId === about.botId
      : 'threadId' in talking && about.threadIds.includes(talking.threadId)
    if (!matches) return 'alert'
    if (kind === 'completed') return 'spoken'
    if (this.asked.session !== voice.session) this.asked = { session: voice.session, keys: new Set() }
    const key = 'botId' in talking ? `bot:${talking.botId}` : `thread:${talking.threadId}`
    if (this.asked.keys.has(key)) return 'quiet'
    this.asked.keys.add(key)
    return 'alert'
  }
}
