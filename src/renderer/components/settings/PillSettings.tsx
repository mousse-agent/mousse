import { useState } from 'react'
import { DEFAULT_PILL_SETTINGS, type PillSettings as PillSettingsValue } from '../../../shared/pill'
import type { MousseSettings, MousseSettingsUpdate } from '../../../shared/settings'
import { Monitor } from '../../lib/icons'
import { SettingsGroup, SettingsRow, Switch } from './SettingsRow'

/** What "Show the pill" says when it cannot be turned off (rule 8). */
export const STOP_RECORDING_FIRST = 'Stop the meeting recording first.'

/**
 * Whether a meeting is recording now. While one is, "Show the pill" cannot be turned off (rule 8 of
 * docs/plans/pill.md). Nothing records yet: slice E5 returns the meeting's real state here.
 */
export function useMeetingRecording(): boolean {
  return false
}

/**
 * Settings › Pill. Every control writes `settings.pill` through the service, which deep-merges the patch, so each
 * control sends only its own field. Main makes the pill window and registers the desktop shortcuts while
 * "Show the pill" is on, and removes both when it is off (rule 12).
 */
export function PillSettings({
  settings,
  onUpdate,
  meetingRecording
}: {
  settings: MousseSettings
  onUpdate: (partial: MousseSettingsUpdate) => Promise<void>
  /** For tests: a meeting recording, in place of `useMeetingRecording`. */
  meetingRecording?: boolean
}) {
  const recordingNow = useMeetingRecording()
  const recording = meetingRecording ?? recordingNow
  const pill = settings.pill ?? {}
  const enabled = pill.enabled ?? DEFAULT_PILL_SETTINGS.enabled
  const [refused, setRefused] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const save = (patch: PillSettingsValue): void => {
    setSaveError(null)
    onUpdate({ pill: patch }).catch(() => setSaveError('Could not save the setting. Try again.'))
  }

  const setEnabled = (next: boolean): void => {
    if (!next && recording) {
      setRefused(true)
      return
    }
    setRefused(false)
    save({ enabled: next })
  }

  return (
    <section id="pill" className="settings-section">
      {saveError && <p className="settings-error" role="alert">{saveError}</p>}
      <SettingsGroup title="On screen" icon={Monitor}>
        <SettingsRow
          title="Show the pill"
          anchor="pill-show"
          htmlFor="pill-show"
          description={refused && recording
            ? <span className="settings-status-warn" role="alert">{STOP_RECORDING_FIRST}</span>
            : 'A small window above your other apps for Quick chat, voice, dictation and meeting notes.'}
          control={<Switch id="pill-show" label="Show the pill" checked={enabled} onChange={setEnabled} />}
        />
      </SettingsGroup>
    </section>
  )
}
