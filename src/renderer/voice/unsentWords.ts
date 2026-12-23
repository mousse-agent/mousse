import { withDraftAppended } from '../hooks/useThreadQueue'
import { useAppStore } from '../stores/appStore'

/** Spoken words that were not sent wait in the thread's composer, after what is written there. */
export function keepUnsentWords(threadId: string | null, text: string): void {
  const store = useAppStore.getState()
  store.setComposerDraft(threadId, withDraftAppended(store.composerDrafts[threadId ?? '__blank__'] ?? '', text))
}
