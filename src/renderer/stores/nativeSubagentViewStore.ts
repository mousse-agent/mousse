import { create } from 'zustand'
import { useAppStore } from './appStore'

/** The native subagent whose live page covers a thread's chat: the thread and the call that started it. */
export interface NativeSubagentView {
  threadId: string
  toolCallId: string
  /**
   * An agent of a runtime workflow (`toolCallId` is then the workflow's row): its log is read from the run's folder
   * (`agentWorkflows.agentLog`), as it has no call in the transcript.
   */
  workflowAgent?: { agentId: string; dir: string; label: string; phase?: string; runTitle: string }
  /**
   * It shows in the side panel beside its thread's chat (`mainView: 'subagent'`), as a Mousse subagent does; otherwise
   * its page covers the chat. Opened with `openNativeSubagent`.
   */
  panel?: true
}

interface NativeSubagentViewState {
  open: NativeSubagentView | null
  show: (view: NativeSubagentView) => void
  close: () => void
}

/**
 * Which native subagent (Claude Code's `Agent` call) shows on its own page: beside its thread's chat in the side panel,
 * or over that chat where the panel cannot show. It has no thread of its own, so the page is drawn from its parent's
 * transcript (and a background agent's own transcript) and closes back to that chat.
 */
export const useNativeSubagentViewStore = create<NativeSubagentViewState>((set) => ({
  open: null,
  show: (view) => set({ open: view }),
  close: () => set({ open: null })
}))

// Switching profiles closes a native subagent open from the previous profile, as its side threads are.
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) useNativeSubagentViewStore.getState().close()
})

/** The native subagent open beside `threadId` in its side panel, if any. */
export function nativeSubagentInPanel(open: NativeSubagentView | null, threadId: string | null): NativeSubagentView | null {
  return open?.panel && open.threadId === threadId ? open : null
}

/** The native subagent whose page covers `threadId`'s chat, if any. */
export function nativeSubagentOverChat(open: NativeSubagentView | null, threadId: string | null): NativeSubagentView | null {
  return open && !open.panel && open.threadId === threadId ? open : null
}
