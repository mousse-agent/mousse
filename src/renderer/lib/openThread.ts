import { confirmNavigation } from '../services/navigationGuards'
import { useAppStore } from '../stores/appStore'
import { openAndSelect } from './threadActions'

/**
 * Opens a thread the way a sidebar click does: leaves any other view, asks to discard unsaved
 * changes, then selects it. Used where a thread is opened from outside the sidebar, such as a
 * subagent row in Lineage or the link back to a subagent's parent.
 */
export async function openThread(threadId: string): Promise<void> {
  if (!await confirmNavigation()) return
  const state = useAppStore.getState()
  state.setSidebarMode('projects')
  await openAndSelect(threadId)
}

/**
 * Opens a thread and waits until it is on screen, for what must show in its own panel; false when it did not open or
 * another one was opened meanwhile.
 */
export async function openThreadOnScreen(threadId: string): Promise<boolean> {
  if (useAppStore.getState().activeThreadId !== threadId) {
    await openThread(threadId)
    await new Promise<void>((resolve) => {
      const check = () => { if (useAppStore.getState().openingThreadId !== threadId) { stop(); resolve() } }
      const stop = useAppStore.subscribe(check)
      check()
    })
  }
  return useAppStore.getState().activeThreadId === threadId
}

/**
 * Whether `threadId` is the thread this window shows, or is opening: a started thread with nothing cached is held in
 * `openingThreadId` until its view arrives, so right after `openThread` it is not yet `activeThreadId`. A page that
 * gives way to an opened thread (Settings) checks this, so it still steps aside when the thread is being opened.
 */
export function isThreadShownOrOpening(threadId: string): boolean {
  const state = useAppStore.getState()
  return (state.openingThreadId ?? state.activeThreadId) === threadId
}
