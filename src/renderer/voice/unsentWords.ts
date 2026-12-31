import { withDraftAppended } from '../hooks/useThreadQueue'
import { inProfile } from '../lib/newChatSends'
import { useAppStore } from '../stores/appStore'

/**
 * Spoken words that were not sent wait in the composer of the thread they were said in, in `profileId`: after what is
 * written there or `instead` of part of it.
 */
export function keepUnsentWords(profileId: string, threadId: string | null, text: string, instead?: string): void {
  inProfile(profileId, () => {
    const store = useAppStore.getState()
    store.setComposerDraft(threadId, withDraftAppended(store.composerDrafts[threadId ?? '__blank__'] ?? '', text, instead))
  })
}
