export type MicrophoneKind = 'voice chat' | 'dictation' | 'meeting'

export type MicrophoneClaim = { token: number } | { holder: MicrophoneKind }
