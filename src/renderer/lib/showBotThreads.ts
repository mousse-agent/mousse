import { useAppStore } from '../stores/appStore'
import { useThreadFilterStore } from '../stores/threadFilterStore'

/**
 * A bot's "See all": the sidebar opens on its Threads tab, filtered to the threads the bot started (hidden ones too).
 * Archived, opened there, keeps the same filter. Like the tab, it leaves the workspace beside the sidebar as it is.
 */
export function showBotThreads(botId: string): void {
  useThreadFilterStore.getState().showBot(botId)
  const app = useAppStore.getState()
  app.setThreadsSidebarView('threads')
  if (!app.threadsSidebarOpen) app.setThreadsSidebarOpen(true)
}

/** How many threads a bot started that are not archived: the count on its "See all". Subagents are not counted. */
export function botThreadCount(threads: ReadonlyArray<{ startedByBot?: { botId: string }; archivedAt?: string; lineage?: unknown }>, botId: string): number {
  let count = 0
  for (const thread of threads) if (thread.startedByBot?.botId === botId && !thread.archivedAt && !thread.lineage) count += 1
  return count
}
