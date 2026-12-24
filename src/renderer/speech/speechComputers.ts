import { SPEECH_WHERE_MAX, type SpeechComputerNow } from '../../shared/speechRelay'
import { useComputersStore } from '../lib/computers'
import { useAppStore } from '../stores/appStore'
import { currentSpeechPreferences, savedSpeechComputers, useSpeechPreferences, type SpeechPreferences } from './speechPreferences'

/** Asks the service where the computers saved for speech are now, and saves what changed. */
async function lookForSpeechComputers(): Promise<void> {
  const { profileId } = useAppStore.getState()
  const saved = savedSpeechComputers(currentSpeechPreferences()).slice(0, SPEECH_WHERE_MAX)
  if (!saved.length) return
  try {
    const { computers } = await window.mousse.platformRequest.request<{ computers: SpeechComputerNow[] }>('speech.remote.where', { computers: saved })
    if (useAppStore.getState().profileId !== profileId) return
    const { listed } = useComputersStore.getState()
    useSpeechPreferences.getState().followComputers(computers.map((computer) => ({ ...computer, name: listed.find((device) => device.node === (computer.now ?? computer.node))?.name })))
  } catch {
    // Asked again when the computers are next read; until then the choice stays as it is.
  }
}

const names = (preferences: SpeechPreferences): string => JSON.stringify(savedSpeechComputers(preferences))

/**
 * Keeps the computers chosen for speech right while the window is open. A pairing that ends or is made again changes the
 * list of computers this window reads; one just chosen is asked about at once, while it is there to be known by.
 */
export function keepSpeechComputers(): () => void {
  void lookForSpeechComputers()
  const stops = [
    useComputersStore.subscribe((state, previous) => {
      if (state.listed !== previous.listed) void lookForSpeechComputers()
    }),
    useSpeechPreferences.subscribe((state, previous) => {
      if (state.preferences !== previous.preferences && names(state.preferences) !== names(previous.preferences)) void lookForSpeechComputers()
    })
  ]
  return () => stops.forEach((stop) => stop())
}
