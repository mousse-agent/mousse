import { useAppStore } from '../stores/appStore'
import { useThreadFilterStore } from '../stores/threadFilterStore'
import { startedBotIdHere } from './threadFilter'

/**
 * A bot's "See all": the sidebar opens on its Threads tab, filtered to the threads the bot started (hidden ones too).
 * Archived, opened there, keeps the same filter. Like the tab, it leaves the workspace beside the sidebar as it is.
 */
export function showBotThreads(botId: string): void {
  useThreadFilterStore.getState().showBot(botId)
  const app = useAppStore.getState()
  app.revealThreadsSidebarView('threads')
  if (!app.threadsSidebarOpen) app.setThreadsSidebarOpen(true)
}

/**
 * How many threads a bot started that are not archived: the count on its "See all". Subagents are not counted. `botId`
 * is the bot as the Bots list names it (`<node>:<botId>` for a bot of another computer), and each thread's bot is named
 * the same way (`startedBotIdHere`), so a bot of another computer counts the threads it started there.
 */
export function botThreadCount(threads: ReadonlyArray<Parameters<typeof startedBotIdHere>[0] & { archivedAt?: string; lineage?: unknown }>, botId: string, self: string | undefined): number {
  let count = 0
  for (const thread of threads) if (!thread.archivedAt && !thread.lineage && startedBotIdHere(thread, self) === botId) count += 1
  return count
}
