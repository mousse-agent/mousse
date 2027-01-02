import type { PillSettings } from '../../shared/pill'
import type { AudioLevels } from '../speech/audioLevels'
import { useDictationStore } from '../dictation/dictationStore'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { learnedNames } from '../voice/learnedNames'
import { currentSpeechPreferences, useSpeechPreferences } from '../speech/speechPreferences'
import { speechRoute } from '../speech/speechRoute'
import { useAppStore } from '../stores/appStore'
import { VoiceSession, type VoiceSessionSnapshot } from '../voice/VoiceSession'
import type { MissingSpeech } from '../dictation/missingSpeech'
import type { VoiceTarget } from '../voice/voiceTarget'
import { openPillBotVoice, type PillBotVoice } from './pillBotVoice'
import { voiceToast } from './quickChatStore'

/**
 * What voice chat in the pill loads when it starts, and only then (rule 11): the voice session, the speech stores and
 * the bot chat target with the bots store.
 */

export { readBoundProfile } from './pillSpeechProfile'

/**
 * The speech model voice chat still needs, or null when both are chosen. A computer chosen to run one under Settings,
 * Speech counts as chosen. The picker that chooses one is in the main
 * window, so the pill says which is missing instead of opening it. The main window changes these choices, so each
 * start reads them again (the models, the voice, the speed and noise reduction) instead of keeping the first read.
 */
export function missingSpeechModel(): 'dictation' | 'read aloud' | null {
  const { profileId } = useAppStore.getState()
  useDictationStore.setState({ selectionProfileId: null })
  useDictationStore.getState().syncProfile(profileId)
  useReadAloudStore.setState({ selectionProfileId: null })
  useReadAloudStore.getState().syncProfile(profileId)
  useSpeechPreferences.setState({ profileId: null })
  const preferences = currentSpeechPreferences()
  // The pill is a window of its own: known before the first turn ends.
  learnedNames()
  if (!speechRoute('dictation', preferences, useDictationStore.getState().selection)) return 'dictation'
  if (!speechRoute('readAloud', preferences, useReadAloudStore.getState().selection)) return 'read aloud'
  return null
}

/**
 * Voice chat's target: the pill's bot's own chat (`pillBotVoice.ts`). A spoken turn goes through the bot chat's Send
 * (rule 6), and the reply is read from that chat, so the main window's bot chat shows the whole conversation.
 */
export function openPillVoiceTarget(botId: string, wanted: () => boolean): Promise<PillBotVoice> {
  return openPillBotVoice(botId, voiceToast, wanted)
}

/** Why voice chat could not start, in the app's words: without the prefix Electron adds to a main-process error. */
export { ipcErrorMessage as errorText } from '../utils/voiceErrors'

/** The loudness of the reply being spoken, for the bar's read-aloud wave, as it changes. Returns a stop function. */
export function watchSpeakerLevels(onLevels: (levels: AudioLevels | null) => void): () => void {
  onLevels(useReadAloudStore.getState().levels)
  return useReadAloudStore.subscribe((state, previous) => {
    if (state.levels !== previous.levels) onLevels(state.levels)
  })
}

export function createPillVoiceSession(target: VoiceTarget, settings: PillSettings['voice'] | undefined, onChange: (snapshot: VoiceSessionSnapshot) => void, onUnsentAfterEnd: (error: string) => void, onMissing: (missing: MissingSpeech) => void): VoiceSession {
  return new VoiceSession({ target, ...(settings ? { settings } : {}), onChange, onUnsentAfterEnd, onMissing })
}
