import type { MeetingSource } from '../../mms/meetings/types'
import type { DictationSelection } from '../../shared/dictation'
import { DEFAULT_PILL_SETTINGS, type SystemAudioAvailability } from '../../shared/pill'
import type { MicrophoneKind } from '../../shared/microphone'
import { useDictationStore } from '../dictation/dictationStore'
import { MeetingMicrophoneBusyError, startMeetingRecorder, type MeetingRecorder, type MeetingRecorderSnapshot } from '../meeting/meetingRecorder'
import { systemAudioAvailability } from '../meeting/systemAudio'
import { currentSpeechPreferences, useSpeechPreferences } from '../speech/speechPreferences'
import { useAppStore } from '../stores/appStore'
import { ipcErrorMessage } from '../utils/voiceErrors'

/**
 * What meeting notes load when the start card opens, and only then (rule 11): the recorder, the speech stores and the
 * computer audio check. Nothing here opens a microphone or starts a meeting until `startRecorder`.
 */

/** Where speech is turned into text: on this computer, or by the provider named. */
export type MeetingSpeechPlace = { local: true } | { local: false; provider: string }

export interface MeetingStartFacts {
  profileId: string
  /** The dictation model the card names; null when none is chosen. */
  selection: DictationSelection | null
  computerAudio: SystemAudioAvailability
  /** `settings.pill.meeting.sources` asks for computer audio. */
  wantsComputerAudio: boolean
}

/**
 * The provider's name from a provider selection's label ("OpenAI · Whisper"), which the speech picker writes as the
 * provider's name, a dot and the model's.
 */
export function speechPlaceOf(selection: DictationSelection): MeetingSpeechPlace {
  if (selection.source === 'local') return { local: true }
  const provider = selection.label.split(' · ')[0]?.trim()
  return { local: false, provider: provider || selection.providerId }
}

/**
 * Reads what the start card shows. The pill has no profile of its own: the speech choices are kept per profile in the
 * storage it shares with the main window, so each card reads them again for the profile this window is bound to.
 */
export async function readStartFacts(): Promise<MeetingStartFacts> {
  const [status, settings, computerAudio] = await Promise.all([
    window.mousse.profiles.status(),
    window.mousse.settings.get().catch(() => undefined),
    systemAudioAvailability().catch((): SystemAudioAvailability => ({ available: false, reason: 'Could not check for a computer audio output.' }))
  ])
  const profileId = status.binding?.profileId
  if (!profileId) throw new Error('This window is not connected to a profile.')
  if (profileId !== useAppStore.getState().profileId) useAppStore.setState({ profileId })
  useDictationStore.setState({ selectionProfileId: null })
  useDictationStore.getState().syncProfile(profileId)
  const sources = settings?.pill?.meeting?.sources ?? DEFAULT_PILL_SETTINGS.meeting.sources
  return {
    profileId,
    selection: useDictationStore.getState().selection,
    computerAudio,
    wantsComputerAudio: sources.includes('computerAudio')
  }
}

/** Checks computer audio again: the card asks again when a source it offered went away before Start. */
export function readComputerAudio(): Promise<SystemAudioAvailability> {
  return systemAudioAvailability()
}

/** Starts the recorder with what the card confirmed. Only Start calls this (rule 8). */
export function startRecorder(options: {
  profileId: string
  selection: DictationSelection
  sources: MeetingSource[]
  onChange(snapshot: MeetingRecorderSnapshot): void
}): Promise<MeetingRecorder> {
  useSpeechPreferences.setState({ profileId: null })
  return startMeetingRecorder({ ...options, reduceNoise: currentSpeechPreferences().reduceNoise })
}

const HOLDER_NAME: Record<MicrophoneKind, string> = {
  'voice chat': 'Voice chat',
  dictation: 'Dictation',
  meeting: 'Another meeting recording'
}

/** Says which use holds the microphone (rule 7). */
export function microphoneBusyText(holder: MicrophoneKind): string {
  return `${HOLDER_NAME[holder]} is using the microphone. End it to record the meeting.`
}

/** Why a meeting could not start, in the app's words. A held microphone names its holder (rule 7). */
export function startErrorText(error: unknown): string {
  if (error instanceof MeetingMicrophoneBusyError) return microphoneBusyText(error.holder)
  return ipcErrorMessage(error) || 'The meeting could not start.'
}
