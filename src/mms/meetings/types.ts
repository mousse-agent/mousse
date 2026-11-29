export const MEETING_SOURCES = ['microphone', 'computerAudio'] as const
export type MeetingSource = (typeof MEETING_SOURCES)[number]
export const MEETING_STATES = ['recording', 'paused', 'transcribing', 'done', 'interrupted'] as const
export type MeetingState = (typeof MEETING_STATES)[number]

export interface MeetingRecord {
  id: string
  sources: MeetingSource[]
  state: MeetingState
  startedAt: string
  finishedAt?: string
  notesThreadId?: string
}

export interface MeetingSegment {
  /** Milliseconds from the start of the recording. */
  start: number
  end: number
  source: 'You' | 'Others'
  text: string
}

export interface MeetingDetail extends MeetingRecord {
  segments: MeetingSegment[]
}

export const MEETING_SAMPLE_RATE = 16_000
// Float32 + base64 for the local daemon socket fits its 2 MiB outbound queue.
export const MEETING_CHUNK_SECONDS = 20
export const MEETING_CHUNK_BYTES = MEETING_SAMPLE_RATE * MEETING_CHUNK_SECONDS * Float32Array.BYTES_PER_ELEMENT

export type MeetingAudioChunk = Omit<MeetingSegment, 'text'> & { samples: Float32Array }
export type MeetingWireChunk = Omit<MeetingAudioChunk, 'samples'> & { pcm: string }

export function isMeetingId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}
