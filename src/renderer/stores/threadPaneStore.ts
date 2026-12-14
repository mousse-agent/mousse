import { createStore, type StoreApi } from 'zustand'
import type { ChatMessage } from '../../shared/types'
import { useAppStore, type AppState } from './appStore'
import { addSideThreadMessage, dropSideThreadMessage, sideChatMessages, useSideChatsStore } from './sideChatsStore'

const EMPTY_MESSAGES: ChatMessage[] = []

/** The app's chat state as seen by one fixed thread. Chat writes stay in that thread's transcript. */
export function threadPaneStore(threadId: string, fork: boolean): Pick<StoreApi<AppState>, 'getState' | 'getInitialState' | 'subscribe'> {
  const loading = createStore<boolean>(() => false)
  let seen: ReturnType<typeof useSideChatsStore.getState> | undefined
  let app: AppState | undefined
  let previous: AppState | undefined
  let transcript: readonly ChatMessage[] | undefined
  let messages = EMPTY_MESSAGES

  const actions = {
    setLoading: (busy: boolean) => loading.setState(busy, true),
    addMessage: (message: ChatMessage) => addSideThreadMessage(threadId, message),
    updateMessage: (message: ChatMessage) => addSideThreadMessage(threadId, message),
    dropMessage: (owner: string | null, id: string) => { if (owner === threadId) dropSideThreadMessage(threadId, id) }
  }
  const getState = (): AppState => {
    const state = useAppStore.getState()
    const side = useSideChatsStore.getState()
    const busy = loading.getState()
    if (previous && app === state && seen === side && previous.loading === busy) return previous
    const nextTranscript = side.transcripts[threadId]
    if (transcript !== nextTranscript) {
      transcript = nextTranscript
      messages = transcript ? (fork ? sideChatMessages(transcript) : [...transcript]) : EMPTY_MESSAGES
    }
    app = state
    seen = side
    previous = {
      ...state,
      ...actions,
      activeThreadId: threadId,
      openingThreadId: null,
      loading: busy,
      messages,
      // Still read with nothing to show: a copy shown before stays on screen while it is read again.
      transcriptPending: !side.loaded[threadId] && messages.length === 0,
      transcriptFailed: null
    }
    return previous
  }

  return {
    getState,
    getInitialState: getState,
    subscribe: (listener) => {
      let last = getState()
      const changed = () => {
        const before = last
        last = getState()
        if (before !== last) listener(last, before)
      }
      const unsubs = [useAppStore.subscribe(changed), useSideChatsStore.subscribe(changed), loading.subscribe(changed)]
      return () => unsubs.forEach((off) => off())
    }
  }
}
