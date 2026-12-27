import type { StoreApi } from 'zustand'
import type { ChatMessage, Thread } from '../../shared/types'
import { useAppStore, type AppState } from './appStore'
import { addSideThreadMessage, dropSideThreadMessage, markSideThreadMessageTaken, sideChatMessages, unlistedSideChat, useSideChatsStore } from './sideChatsStore'

const EMPTY_MESSAGES: ChatMessage[] = []

/** The app's chat state as seen by one fixed thread. Chat writes stay in that thread's transcript. */
export function threadPaneStore(threadId: string, fork: boolean): Pick<StoreApi<AppState>, 'getState' | 'getInitialState' | 'subscribe'> {
  let seen: ReturnType<typeof useSideChatsStore.getState> | undefined
  let app: AppState | undefined
  let previous: AppState | undefined
  let transcript: readonly ChatMessage[] | undefined
  let messages = EMPTY_MESSAGES
  let withRow: { row: Thread; listed: Thread[]; threads: Thread[] } | undefined
  const threadsWith = (row: Thread, listed: Thread[]): Thread[] => {
    if (withRow?.row !== row || withRow.listed !== listed) withRow = { row, listed, threads: [...listed, row] }
    return withRow.threads
  }

  const actions = {
    addMessage: (message: ChatMessage) => addSideThreadMessage(threadId, message),
    updateMessage: (message: ChatMessage) => addSideThreadMessage(threadId, message),
    dropMessage: (owner: string | null, id: string) => { if (owner === threadId) dropSideThreadMessage(threadId, id) },
    markMessageTaken: (owner: string | null, id: string) => { if (owner === threadId) markSideThreadMessageTaken(threadId, id) }
  }
  const getState = (): AppState => {
    const state = useAppStore.getState()
    const side = useSideChatsStore.getState()
    if (previous && app === state && seen === side) return previous
    const nextTranscript = side.transcripts[threadId]
    if (transcript !== nextTranscript) {
      transcript = nextTranscript
      messages = transcript ? (fork ? sideChatMessages(transcript) : [...transcript]) : EMPTY_MESSAGES
    }
    app = state
    seen = side
    // A side chat not in the thread list yet has its row here, for the pane that shows it.
    const unlisted = fork ? unlistedSideChat(state, threadId) : undefined
    previous = {
      ...state,
      ...actions,
      ...(unlisted ? { threads: threadsWith(unlisted, state.threads) } : {}),
      activeThreadId: threadId,
      openingThreadId: null,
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
      const unsubs = [useAppStore.subscribe(changed), useSideChatsStore.subscribe(changed)]
      return () => unsubs.forEach((off) => off())
    }
  }
}
