import { useAppStore } from '../stores/appStore'

/**
 * Points the speech stores at the profile this window is bound to. The pill has no profile of its own; the speech
 * choices are kept per profile in this computer's storage, which the pill shares with the main window. Voice chat and
 * dictation load this when they start, not before (rule 11).
 */
export async function readBoundProfile(): Promise<void> {
  const profileId = (await window.mousse.profiles.status()).binding?.profileId
  if (profileId && profileId !== useAppStore.getState().profileId) useAppStore.setState({ profileId })
}
