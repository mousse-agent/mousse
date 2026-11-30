import type { CSSProperties } from 'react'
import { Mic, Monitor } from '../lib/icons'
import { Switch } from '../components/settings/SettingsRow'
import { useToastHeight } from './PillToast'
import { MEETING_CARD_WIDTH } from './pillLayout'
import { closeMeetingCard, setMeetingComputerAudio, startMeeting, usePillMeetingStore, type PillMeetingCard as Card } from './pillMeeting'

/** Where speech is turned into text: this computer, or the provider's name (rule 13). */
function speechLine(card: Card): string | null {
  if (card.loading) return null
  if (!card.speech) return 'Choose a dictation model in Mousse under Settings › Speech to record a meeting.'
  return card.speech.local
    ? 'Speech is turned into text on this computer.'
    : `Speech is sent to ${card.speech.provider} to be turned into text.`
}

/**
 * Meeting notes' start card, beside the bead as a menu is: what will be recorded (the microphone, and computer audio
 * where it can be captured), where speech is turned into text, and the line to tell the others. Start recording is the
 * only way a meeting begins (rule 8); until then nothing is open. Where computer audio cannot be captured, the card
 * says so and records the microphone only (rule 14).
 */
export function PillMeetingCard({ style, placed, onHeight }: {
  style: CSSProperties
  /** Main has made the window room for it: until then it is laid out, to be measured, but not shown. */
  placed: boolean
  onHeight(height: number): void
}) {
  const element = useToastHeight(onHeight)
  const card = usePillMeetingStore((store) => store.card)
  const starting = usePillMeetingStore((store) => store.phase === 'starting')
  if (!card) return null
  const computerAudio = card.computerAudio
  const speech = speechLine(card)
  const canStart = !card.loading && !starting && card.speech !== null
  const openMousse = () => {
    closeMeetingCard()
    void window.mousse.pill.openMousse().catch((error: unknown) => console.error('The pill could not open Mousse:', error))
  }
  return (
    <div
      ref={element}
      className="threads-context-menu pill-menu pill-meeting-card settings-scope"
      role="dialog"
      aria-label="Meeting notes"
      style={{ ...style, width: MEETING_CARD_WIDTH, visibility: placed ? undefined : 'hidden' }}
    >
      <div className="pill-meeting-card-title">Meeting notes</div>
      <div className="pill-meeting-card-sources" role="group" aria-label="Recorded">
        <div className="pill-meeting-card-source">
          <Mic size={14} strokeWidth={1.8} aria-hidden="true" />
          <span className="pill-meeting-card-source-name">Microphone</span>
        </div>
        {computerAudio?.available && (
          <div className="pill-meeting-card-source">
            <Monitor size={14} strokeWidth={1.8} aria-hidden="true" />
            <span className="pill-meeting-card-source-name" id="pill-meeting-computer-audio">Computer audio</span>
            <Switch
              labelledBy="pill-meeting-computer-audio"
              checked={card.includeComputerAudio}
              disabled={starting}
              onChange={setMeetingComputerAudio}
            />
          </div>
        )}
        {computerAudio && !computerAudio.available && (
          <div className="pill-meeting-card-source" data-unavailable="true">
            <Monitor size={14} strokeWidth={1.8} aria-hidden="true" />
            <span className="pill-meeting-card-source-name">
              Computer audio
              <span className="pill-meeting-card-note">{computerAudio.reason} Only the microphone is recorded.</span>
            </span>
          </div>
        )}
      </div>
      {speech && (
        <p className="pill-meeting-card-line" data-tone={card.speech && !card.speech.local ? 'provider' : undefined}>{speech}</p>
      )}
      <p className="pill-meeting-card-line">Tell the others you are recording.</p>
      {card.error && <p className="pill-meeting-card-error" role="alert">{card.error}</p>}
      <div className="pill-meeting-card-actions">
        {!card.loading && !card.speech && (
          <button type="button" className="settings-btn" onClick={openMousse}>Open Mousse</button>
        )}
        <button type="button" className="settings-btn" onClick={closeMeetingCard}>Cancel</button>
        <button type="button" className="settings-btn pill-meeting-start" disabled={!canStart} onClick={startMeeting}>
          {starting ? 'Starting…' : 'Start recording'}
        </button>
      </div>
    </div>
  )
}
