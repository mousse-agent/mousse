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

export function isMeetingId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}
