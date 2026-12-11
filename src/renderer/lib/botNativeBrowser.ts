import type { BotBrowserView } from '../../shared/bots/personal/browser'
import type { BotSummary } from '../../shared/bots/personal/chat'
import { botBrowserPartition } from '../../shared/browser/botTabs'
import type { BrowserTabState } from '../../shared/types'

export interface BotBrowserScope { botId: string; homeThreadId: string }

/**
 * A bot of this computer browses in in-app tabs of its home thread, in its own partition (`botBrowserPartition`). The
 * owner sees and uses those tabs in the bot's side panel (the one Browser panel, docked there), as a thread's: typing, menus, file pickers and passkeys
 * are the page's own. A bot of another computer, and a bot working in its signed-out browser without a window
 * (`BotBrowserView.background`), are still watched as pictures (`WatchedBrowserPane`).
 */
export function botHasNativeBrowser(bot: Pick<BotSummary, 'lives' | 'homeThreadId'>, view: Pick<BotBrowserView, 'background'> | undefined, profileId: string): boolean {
  if (bot.lives || !bot.homeThreadId || view?.background) return false
  if (!botBrowserPartition(profileId, bot.homeThreadId)) return false
  return Boolean(typeof window !== 'undefined' && window.mousse?.inAppBrowser)
}

/** The tabs of a bot's own browser: those of its home thread. Never a tab kept in every thread, nor the owner's. */
export function botBrowserTabs(tabs: readonly BrowserTabState[], homeThreadId: string): BrowserTabState[] {
  return tabs.filter((tab) => tab.bot && tab.ownerThreadId === homeThreadId)
}

/**
 * The tab a bot's request for a tab is answered with: the one its home thread shows, else its newest. Its page is gone
 * when the window reloaded (or the tab unloaded out of sight), so it loads again rather than a new tab opening each
 * time. Undefined when the bot has no tab yet.
 */
export function botTabForRequest(tabs: readonly BrowserTabState[], homeThreadId: string, shownTabId: string | undefined): string | undefined {
  const own = botBrowserTabs(tabs, homeThreadId)
  return (own.find((tab) => tab.id === shownTabId) ?? own[own.length - 1])?.id
}
