import { useEffect, useState, type CSSProperties } from 'react'
import type { BotLook } from '../../shared/bots/personal/look'
import { Check, Loader2, X } from '../lib/icons'
import { SpeechHistoryWave } from '../speech/SpeechHistoryWave'
import { PillBead } from './PillBead'
import { cancelPillDictation, finishPillDictation, usePillDictationStore, type PillDictationPhase } from './pillDictation'
import type { PillSigns } from './pillStore'
import { PillWords } from './PillVoiceBar'

const PHASE_TEXT: Record<Exclude<PillDictationPhase, 'recording'>, string> = {
  starting: 'Starting…',
  transcribing: 'Transcribing…',
  // The plan's one word for the wait between Done and the toast.
  typing: 'Transcribing…'
}

/** The recording's length as the composer's recorder shows it: m:ss. */
function formatTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/** The time since recording began. Its timer runs only while the recorder shows (rule 11). */
function RecordingTime({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [])
  return <span className="pill-dictation-time">{formatTime((now - startedAt) / 1000)}</span>
}

/**
 * Dictation in the pill: the composer's recorder in the composer's shape, as voice chat's bar is. The bot's face, then
 * the red dot, the time, the wave and the words as they are heard while the microphone is open (rule 8), or what
 * dictation is doing; then Cancel and Done. Nothing here takes focus (rule 10): the text goes to the app in front.
 */
export function PillDictationBar({ name, look, signs, diameter, height, mirrored, style }: {
  name: string
  look: BotLook
  signs: PillSigns
  diameter: number
  height: number
  /** The pill is at the right of the screen: the face is on the right and the bar grows to its left. */
  mirrored: boolean
  style: CSSProperties
}) {
  const phase = usePillDictationStore((store) => store.phase) ?? 'starting'
  const startedAt = usePillDictationStore((store) => store.startedAt)
  const levels = usePillDictationStore((store) => store.levels)
  const words = usePillDictationStore((store) => store.words)
  const recording = phase === 'recording'
  return (
    <div
      className="pill-composer pill-dictation"
      data-dictation-phase={phase}
      data-mirrored={mirrored ? 'true' : undefined}
      style={{ ...style, height }}
    >
      <span className="pill-composer-face">
        <PillBead name={name} look={look} signs={signs} diameter={diameter} face={recording ? 'listening' : 'thinking'} />
      </span>
      {recording ? (
        <div className="pill-dictation-live" role="group" aria-label="Recording">
          <span className="pill-dictation-dot" aria-hidden="true" />
          <RecordingTime startedAt={startedAt} />
          <SpeechHistoryWave levels={levels} className={words ? 'pill-voice-wave' : 'pill-dictation-wave'} />
          {words && <PillWords words={words} />}
        </div>
      ) : (
        <div className="pill-dictation-live" role="status">
          {phase !== 'starting' && <Loader2 size={14} strokeWidth={2} className="icon-spin" aria-hidden="true" />}
          <span className="pill-dictation-label">{PHASE_TEXT[phase]}</span>
        </div>
      )}
      <button
        type="button"
        className="pill-button"
        aria-label="Cancel dictation"
        title="Cancel · nothing is typed"
        disabled={phase === 'typing'}
        onClick={cancelPillDictation}
      >
        <X size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="pill-send pill-dictation-done"
        aria-label="Done"
        title="Done · type the text"
        disabled={!recording}
        onClick={finishPillDictation}
      >
        <Check size={16} strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>
  )
}
