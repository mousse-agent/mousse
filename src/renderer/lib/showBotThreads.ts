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
  app.setThreadsSidebarView('threads')
  if (!app.threadsSidebarOpen) app.setThreadsSidebarOpen(true)
}

/**
 * How many threads a bot started that are not archived: the count on its "See all". Subagents are not counted. `botId`
 * is the bot as the Bots list names it (`<node>:<botId>` for a bot of another computer), and each thread's bot is named
 * the same way (`startedBotIdHere`), so a bot of another computer counts the threads it started there. The threads its
 * summary lists (`launched`, `BotSummary.threads`) count too, unless the lists say they are archived: the total is never
 * below the rows its list shows, even for a thread the lists do not have yet or that names no bot.
 */
export function botThreadCount(
  threads: ReadonlyArray<Parameters<typeof startedBotIdHere>[0] & { id: string; archivedAt?: string; lineage?: unknown }>,
  botId: string,
  self: string | undefined,
  launched: ReadonlyArray<{ threadId: string }> = []
): number {
  const ids = new Set<string>()
  const listed = new Set(launched.map((thread) => thread.threadId))
  const archived = new Set<string>()
  for (const thread of threads) {
    if (thread.archivedAt) { if (listed.has(thread.id)) archived.add(thread.id) }
    else if (!thread.lineage && startedBotIdHere(thread, self) === botId) ids.add(thread.id)
  }
  for (const id of listed) if (!archived.has(id)) ids.add(id)
  return ids.size
}
