import type { PillSettings } from '../../shared/pill'
import type { AudioLevels } from '../speech/audioLevels'
import { useDictationStore } from '../dictation/dictationStore'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { useSpeechPreferences } from '../speech/speechPreferences'
import { useAppStore } from '../stores/appStore'
import { VoiceSession, type VoiceSessionSnapshot } from '../voice/VoiceSession'
import { createQuickChatVoiceTarget } from '../voice/threadVoiceTarget'
import type { VoiceTarget } from '../voice/voiceTarget'
import { sendQuickChatText, useQuickChatStore } from './quickChatStore'

/**
 * What voice chat in the pill loads when it starts, and only then (rule 11): the voice session, the speech stores and
 * the Quick chat target.
 */

/**
 * Points the speech stores at the profile this window is bound to. The pill has no profile of its own; the speech
 * choices are kept per profile in this computer's storage, which the pill shares with the main window.
 */
export async function readBoundProfile(): Promise<void> {
  const profileId = (await window.mousse.profiles.status()).binding?.profileId
  if (profileId && profileId !== useAppStore.getState().profileId) useAppStore.setState({ profileId })
}

/**
 * The speech model voice chat still needs, or null when both are chosen. The picker that chooses one is in the main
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
  if (!useDictationStore.getState().selection) return 'dictation'
  if (!useReadAloudStore.getState().selection) return 'read aloud'
  return null
}

/**
 * Voice chat's target: the pill's Quick chat. A spoken turn goes through Quick chat's own send (rule 6), so the first
 * one makes the thread and later ones go to it. The reply is read from the thread's messages and turn as main forwards
 * them to the pill.
 */
export function quickChatVoiceTarget(): VoiceTarget {
  return createQuickChatVoiceTarget(async (text, options) => {
    if (!useQuickChatStore.getState().voice) throw new Error('Voice chat ended.')
    await sendQuickChatText(text, options)
  }, {
    getSnapshot: () => {
      const { threadId, messages, turn } = useQuickChatStore.getState()
      return { threadId, messages, ...(turn ? { turn } : {}) }
    },
    subscribe: (refresh) => useQuickChatStore.subscribe((state, previous) => {
      if (state.threadId !== previous.threadId || state.messages !== previous.messages || state.turn !== previous.turn) refresh()
    })
  })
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

export function createPillVoiceSession(settings: PillSettings['voice'] | undefined, onChange: (snapshot: VoiceSessionSnapshot) => void): VoiceSession {
  return new VoiceSession({ target: quickChatVoiceTarget(), ...(settings ? { settings } : {}), onChange })
}
