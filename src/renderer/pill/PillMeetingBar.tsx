import { useEffect, useState, type CSSProperties } from 'react'
import type { BotLook } from '../../shared/bots/personal/look'
import { Pause, Play } from '../lib/icons'
import { PillBead } from './PillBead'
import { pauseMeeting, resumeMeeting, stopMeeting, usePillMeetingStore } from './pillMeeting'
import type { PillSigns } from './pillStore'

/** The recording's length: m:ss, or h:mm:ss past an hour. */
export function formatMeetingTime(ms: number): string {
  const whole = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const seconds = String(whole % 60).padStart(2, '0')
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`
}

/** The recorded time. It ticks once a second while recording, and stands still while paused. */
function MeetingTime({ elapsedMs, runningSince }: { elapsedMs: number; runningSince: number | null }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (runningSince === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [runningSince])
  const ms = elapsedMs + (runningSince === null ? 0 : now - runningSince)
  return <span className="pill-meeting-time">{formatMeetingTime(ms)}</span>
}

const RING_R = 7
const RING_C = 2 * Math.PI * RING_R

/**
 * The share of the recording turned into text after Stop: a small ring and the percentage. Until the recorder has
 * counted the pieces left (total 0), the ring is empty and no percentage shows.
 */
function Progress({ completed, total }: { completed: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((100 * completed) / total)) : 0
  return (
    <>
      <svg className="pill-meeting-ring" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="pill-meeting-ring-track" cx="9" cy="9" r={RING_R} />
        <circle className="pill-meeting-ring-fill" cx="9" cy="9" r={RING_R} strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - percent / 100)} />
      </svg>
      <span className="pill-meeting-label">Transcribing</span>
      {total > 0 && <span className="pill-meeting-percent">{percent}%</span>}
    </>
  )
}

/**
 * The meeting recording in the pill, in the composer's shape as voice chat's bar is: the bot's face, the recording
 * dot and the time (rule 8: the place it started from shows the microphone is open), then Pause or Resume and Stop.
 * Paused, the dot turns grey and the time stands still. After Stop, the progress while the rest is transcribed.
 * Nothing here takes focus (rule 10).
 */
export function PillMeetingBar({ name, look, signs, diameter, height, mirrored, style }: {
  name: string
  look: BotLook
  signs: PillSigns
  diameter: number
  height: number
  /** The pill is at the right of the screen: the face is on the right and the bar grows to its left. */
  mirrored: boolean
  style: CSSProperties
}) {
  const phase = usePillMeetingStore((store) => store.phase) ?? 'recording'
  const elapsedMs = usePillMeetingStore((store) => store.elapsedMs)
  const runningSince = usePillMeetingStore((store) => store.runningSince)
  const progress = usePillMeetingStore((store) => store.progress)
  const paused = phase === 'paused'
  const transcribing = phase === 'transcribing'
  const status = transcribing ? 'Meeting: transcribing' : paused ? 'Meeting: paused' : 'Meeting: recording'
  return (
    <div
      className="pill-composer pill-meeting"
      data-meeting-phase={phase}
      data-mirrored={mirrored ? 'true' : undefined}
      style={{ ...style, height }}
    >
      <span className="pill-composer-face">
        {/* The bar's own dot says it records; the bead's corner dot would say it twice. After Stop the bar's dot goes,
            so the bead's dot shows until the recorder has closed the microphone (rule 8). */}
        <PillBead name={name} look={look} signs={{ ...signs, recording: transcribing && signs.recording }} diameter={diameter} face={transcribing ? 'thinking' : paused ? 'paused' : 'listening'} />
      </span>
      <div className="pill-meeting-live" role="status" aria-label={status}>
        {transcribing ? <Progress {...progress} /> : (
          <>
            <span className="pill-meeting-dot" data-paused={paused ? 'true' : undefined} aria-hidden="true" />
            <MeetingTime elapsedMs={elapsedMs} runningSince={runningSince} />
            <span className="pill-meeting-label">{paused ? 'Paused' : 'Recording'}</span>
          </>
        )}
      </div>
      {!transcribing && (
        <>
          <button
            type="button"
            className="pill-button"
            aria-label={paused ? 'Resume' : 'Pause'}
            title={paused ? 'Resume recording' : 'Pause recording'}
            disabled={phase === 'starting'}
            onClick={paused ? resumeMeeting : pauseMeeting}
          >
            {paused ? <Play size={16} strokeWidth={1.8} aria-hidden="true" /> : <Pause size={16} strokeWidth={1.8} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="pill-send pill-meeting-stop"
            aria-label="Stop"
            title="Stop and make the notes"
            disabled={phase === 'starting'}
            onClick={stopMeeting}
          >
            <span className="pill-meeting-stop-square" aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  )
}
