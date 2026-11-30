export type MicrophoneKind = 'voice chat' | 'dictation' | 'meeting'

export type MicrophoneClaim = { token: number } | { holder: MicrophoneKind }

/** The conversation a voice chat is talking in: a thread (a composer's or the pill's Quick chat) or a bot chat. */
export type VoiceConversation = { threadId: string } | { botId: string }
