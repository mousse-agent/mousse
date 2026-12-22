import { create } from 'zustand'

/** A side panel tab the person closed, and what opens it again. */
export interface ClosedPanelTab {
  label: string
  /** Throws, or gives false, when the tab did not open. */
  reopen: () => void | Promise<void | boolean>
}

/** Closed tabs kept per thread; the oldest go first. */
const MAX_CLOSED_TABS = 10

/** Each thread's closed panel tabs, newest last, for the life of this window. */
export const useClosedPanelTabs = create<{ byThread: Record<string, readonly ClosedPanelTab[]> }>(() => ({ byThread: {} }))

export function rememberClosedTab(key: string, tab: ClosedPanelTab): void {
  useClosedPanelTabs.setState(({ byThread }) => ({
    byThread: { ...byThread, [key]: [...(byThread[key] ?? []), tab].slice(-MAX_CLOSED_TABS) }
  }))
}

/** Takes the tab closed last off the list. */
export function takeClosedTab(key: string): ClosedPanelTab | undefined {
  const { byThread } = useClosedPanelTabs.getState()
  const tab = byThread[key]?.at(-1)
  if (tab) useClosedPanelTabs.setState({ byThread: { ...byThread, [key]: byThread[key]!.slice(0, -1) } })
  return tab
}
