import type { CSSProperties } from 'react'
import { X } from '../lib/icons'
import { useToastHeight } from './PillToast'
import { dismissMeetingNotice, makeMeetingNotes, openMeetingNotes, type PillMeetingNotice as Notice } from './pillMeeting'

const TONE: Record<Notice['kind'], string> = { error: 'error', ready: 'success', interrupted: 'attention' }

/**
 * What meeting notes have to say, in the app's toast beside the pill: "Notes ready" with Open in Mousse; a recording
 * that stopped early, with "Make notes from what was recorded"; or why something was refused (a hide while recording,
 * a second microphone use). It stays until ×, and never takes focus (rule 10).
 */
export function PillMeetingNotice({ notice, style, placed, onHeight }: {
  notice: Notice
  style: CSSProperties
  /** Main has made the window room for it: until then it is laid out, to be measured, but not shown. */
  placed: boolean
  onHeight(height: number): void
}) {
  const element = useToastHeight(onHeight)
  const tone = TONE[notice.kind]
  return (
    <div ref={element} className="ui-toaster pill-toaster" style={{ ...style, visibility: placed ? undefined : 'hidden' }}>
      <div className={`ui-toast-card ui-toast ui-toast-${tone} pill-toast pill-meeting-notice`} role={notice.kind === 'error' ? 'alert' : 'status'}>
        <div className="pill-toast-body">
          {notice.kind === 'error' && (
            <div className="pill-toast-error">
              <span className="ui-toast-title">{notice.text}</span>
            </div>
          )}
          {notice.kind === 'ready' && (
            <div className="pill-meeting-notice-row">
              <span className="ui-toast-title">Notes ready</span>
              <button type="button" className="ui-toast-action pill-toast-open" onClick={openMeetingNotes}>Open in Mousse</button>
            </div>
          )}
          {notice.kind === 'interrupted' && (
            <>
              <div className="pill-toast-error">
                <span className="ui-toast-title">A meeting recording stopped early</span>
                <span className="ui-toast-message">{notice.text ?? 'What was recorded is kept.'}</span>
              </div>
              <div className="ui-toast-tools pill-toast-tools">
                <button
                  type="button"
                  className="ui-toast-action pill-toast-open"
                  disabled={notice.busy}
                  onClick={() => void makeMeetingNotes()}
                >{notice.busy ? 'Making notes…' : 'Make notes from what was recorded'}</button>
              </div>
            </>
          )}
        </div>
        <span className="ui-toast-corner">
          <button type="button" className="ui-toast-close" aria-label="Dismiss" title="Dismiss" onClick={dismissMeetingNotice}>
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </span>
      </div>
    </div>
  )
}
