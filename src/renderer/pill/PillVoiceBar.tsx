import type { CSSProperties } from 'react'
import type { BotFaceState } from '../components/bots/face/BotFace'
import type { LiveWords } from '../dictation/liveWords'
import { ArrowUp, Mic, MicOff, Square, User, X } from '../lib/icons'
import { SpeechHistoryWave } from '../speech/SpeechHistoryWave'
import { SpeechWave } from '../speech/SpeechWave'
import type { VoiceSessionSnapshot, VoiceSessionState } from '../voice/VoiceSession'
import type { BotLook } from '../../shared/bots/personal/look'
import { PillBead } from './PillBead'
import { useToastHeight } from './PillToast'
import type { PillSigns } from './pillStore'
import { dismissPillVoiceNotice, endPillVoice, interruptPillVoice, learnPillVoice, mutePillVoice, sendPillVoiceNow, usePillVoiceStore, type PillVoiceNotice } from './pillVoice'

const STATE_TEXT: Record<VoiceSessionState, string> = {
  starting: 'Starting…',
  listening: 'Listening',
  hearing: 'Listening',
  thinking: 'Thinking…',
  speaking: 'Speaking',
  'needs-you': 'Needs you',
  learning: 'Say a few words…',
  muted: 'Muted',
  ended: 'Ended'
}

/** The face's pose for each state. Muted rests, as a paused bot does. */
const FACE: Record<VoiceSessionState, BotFaceState> = {
  starting: 'thinking',
  listening: 'listening',
  hearing: 'listening',
  thinking: 'thinking',
  speaking: 'speaking',
  'needs-you': 'listening',
  learning: 'listening',
  muted: 'paused',
  ended: 'idle'
}

/** The words heard fill one line, which keeps the latest of them. Ones that may still change are dimmed. */
export function PillWords({ words }: { words: LiveWords }) {
  return (
    <span className="pill-voice-words" data-tone="words">
      <bdi>{words.settled}<span className="pill-words-open">{words.open}</span></bdi>
    </span>
  )
}

/**
 * While the reply is spoken, the read-aloud wave in the accent; otherwise the microphone's wave. One of them shows
 * whenever voice chat runs (rule 8); the speaking face at bead size looks much like the idle one, so the wave says it.
 */
function VoiceWave({ state, levels }: { state: VoiceSessionState; levels: VoiceSessionSnapshot['levels'] }) {
  const speakerLevels = usePillVoiceStore((store) => (state === 'speaking' ? store.speakerLevels : null))
  return state === 'speaking'
    ? <SpeechWave levels={speakerLevels} className="pill-voice-wave pill-voice-speaking-wave" />
    : <SpeechHistoryWave levels={state === 'muted' ? null : levels} className="pill-voice-wave" />
}

/**
 * Voice chat in the pill: the composer's shape with the bot's face in its pose, the wave and the words as they are
 * heard where the field was, then Mute, End and Send now (Stop the voice while the reply is spoken). The reply comes in
 * Quick chat's toast. Nothing here takes focus (rule 10).
 */
export function PillVoiceBar({ name, look, signs, diameter, height, mirrored, snapshot, style }: {
  name: string
  look: BotLook
  signs: PillSigns
  diameter: number
  height: number
  /** The pill is at the right of the screen: the face is on the right and the bar grows to its left. */
  mirrored: boolean
  snapshot: VoiceSessionSnapshot
  style: CSSProperties
}) {
  const { state, levels, error } = snapshot
  const muted = state === 'muted'
  const words = state === 'hearing' ? snapshot.words : null
  const shownError = !words && state !== 'starting' && error ? error : ''
  return (
    <div
      className="pill-composer pill-voice"
      data-voice-state={state}
      data-mirrored={mirrored ? 'true' : undefined}
      style={{ ...style, height }}
    >
      <button type="button" className="pill-composer-face" aria-label="End voice chat" title="End voice chat · Esc" onClick={endPillVoice}>
        <PillBead name={name} look={look} signs={signs} diameter={diameter} face={FACE[state]} />
      </button>
      <div className="pill-voice-live" role="status" aria-label={`Voice chat: ${STATE_TEXT[state]}`}>
        <VoiceWave state={state} levels={levels} />
        {words ? <PillWords words={words} /> : (
          <span className="pill-voice-words" data-tone={shownError ? 'error' : 'state'} title={shownError || undefined}>
            {shownError || STATE_TEXT[state]}
          </span>
        )}
      </div>
      <button
        type="button"
        className="pill-button pill-voice-mute"
        aria-label="Mute"
        aria-pressed={muted}
        title={muted ? 'Unmute' : 'Mute'}
        disabled={state === 'starting'}
        onClick={() => mutePillVoice(!muted)}
      >
        {muted ? <MicOff size={16} strokeWidth={1.8} aria-hidden="true" /> : <Mic size={16} strokeWidth={1.8} aria-hidden="true" />}
      </button>
      {snapshot.canLearnVoice && (
        <button
          type="button"
          className="pill-button pill-voice-mute"
          aria-label="Use my voice"
          aria-pressed={state === 'learning'}
          title={state === 'learning' ? 'Keep the voice from before' : 'Use my voice'}
          disabled={state === 'starting' || muted}
          onClick={() => learnPillVoice(state !== 'learning')}
        >
          <User size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      <button type="button" className="pill-button" aria-label="End voice chat" title="End voice chat · Esc" onClick={endPillVoice}>
        <X size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {state === 'speaking' ? (
        <button type="button" className="pill-send" data-stop="true" aria-label="Stop the voice" title="Stop the voice" onClick={interruptPillVoice}>
          <Square size={14} strokeWidth={2} fill="currentColor" aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          className="pill-send"
          data-ready={state === 'hearing' ? 'true' : undefined}
          aria-label="Send now"
          title="Send now"
          disabled={state !== 'hearing'}
          onClick={sendPillVoiceNow}
        >
          <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

/**
 * Why voice chat stopped or could not start, in the app's error toast beside the bead. It stays until × (or until voice
 * chat or Quick chat starts again). A speech model is chosen in the main window, so that notice offers Open Mousse.
 */
export function PillVoiceNotice({ notice, style, placed, onHeight }: {
  notice: PillVoiceNotice
  style: CSSProperties
  /** Main has made the window room for it: until then it is laid out, to be measured, but not shown. */
  placed: boolean
  onHeight(height: number): void
}) {
  const element = useToastHeight(onHeight)
  const openMousse = () => {
    dismissPillVoiceNotice()
    void window.mousse.pill.openMousse().catch((error: unknown) => console.error('The pill could not open Mousse:', error))
  }
  return (
    <div ref={element} className="ui-toaster pill-toaster" style={{ ...style, visibility: placed ? undefined : 'hidden' }}>
      <div className="ui-toast-card ui-toast ui-toast-error pill-toast" role="alert">
        <div className="pill-toast-body">
          <div className="pill-toast-error">
            <span className="ui-toast-title">{notice.text}</span>
          </div>
          {notice.openMousse && (
            <div className="ui-toast-tools pill-toast-tools">
              <button type="button" className="ui-toast-action pill-toast-open" onClick={openMousse}>Open Mousse</button>
            </div>
          )}
        </div>
        <span className="ui-toast-corner">
          <button type="button" className="ui-toast-close" aria-label="Dismiss" title="Dismiss" onClick={dismissPillVoiceNotice}>
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </span>
      </div>
    </div>
  )
}
