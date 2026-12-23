import { create } from 'zustand'
import { openThread } from '../lib/openThread'
import { useAppStore } from './appStore'

/** A request to show a runtime workflow's node in Nest: its thread and its call's row. */
export interface AgentWorkflowReveal {
  threadId: string
  runId: string
  /** Tells two requests for the same run apart, so a second click scrolls to it again. */
  seq: number
}

interface AgentWorkflowViewState {
  reveal: AgentWorkflowReveal | null
  show: (threadId: string, runId: string) => void
  taken: (seq: number) => void
}

export const useAgentWorkflowViewStore = create<AgentWorkflowViewState>((set, get) => ({
  reveal: null,
  show: (threadId, runId) => set({ reveal: { threadId, runId, seq: (get().reveal?.seq ?? 0) + 1 } }),
  taken: (seq) => {
    if (get().reveal?.seq === seq) set({ reveal: null })
  }
}))

/**
 * Shows a run in Nest: the side card opens (over the chat when it has no room beside it), Nest unfolds, and the run's
 * node opens and takes focus (`LineageSection`).
 */
export function revealAgentWorkflow(threadId: string, runId: string): void {
  const app = useAppStore.getState()
  if (app.sideCardFits === false) app.setSideCardOverlayOpen(true)
  else app.setSideCardOn(true)
  // Nest's saved fold choice keeps the key the section had when it was called Lineage.
  app.setSideCardSectionCollapsed('Lineage', false)
  useAgentWorkflowViewStore.getState().show(threadId, runId)
}

/**
 * Shows a run in Nest from wherever its card is: Nest shows only the open thread's work, so a run of another thread (a
 * subagent's transcript beside its parent's) opens that thread first.
 */
export async function showAgentWorkflow(threadId: string, runId: string): Promise<void> {
  if (useAppStore.getState().activeThreadId !== threadId) await openThread(threadId)
  revealAgentWorkflow(threadId, runId)
}
