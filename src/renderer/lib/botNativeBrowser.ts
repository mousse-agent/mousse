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

/**
 * Home threads whose bot's last in-app tab the owner closed (Close or a dismissed preview): its browser stays closed,
 * with no blank tab opened for it, until the owner opens it again.
 */
export const botLastTabClosed = new Set<string>()

/** The tabs of a bot's own browser: those of its home thread. Never a tab kept in every thread, nor the owner's. */
export function botBrowserTabs(tabs: readonly BrowserTabState[], homeThreadId: string): BrowserTabState[] {
  return tabs.filter((tab) => tab.bot && tab.ownerThreadId === homeThreadId)
}

/** How long a bot's request waits for one of its tabs still loading to register before a new tab opens instead. */
export const BOT_TAB_REGISTER_WAIT_MS = 5_000

/**
 * How the window answers a bot run's request for a tab. The run asks only when none of the bot's registered tabs
 * (`registeredTabs`) is free: another run drives it, or a person took it over. A tab of the bot not registered yet (its
 * page loading again after the window reloaded; bots' tabs always load) registers by itself and answers the run, so
 * the window waits for it (`wait`), up to `BOT_TAB_REGISTER_WAIT_MS`; otherwise it opens a new tab (`open`).
 */
export function botTabRequestAnswer(tabs: readonly BrowserTabState[], homeThreadId: string, registeredTabs: number | undefined, waitedMs: number): 'wait' | 'open' {
  const own = botBrowserTabs(tabs, homeThreadId).length
  return own > (registeredTabs ?? 0) && waitedMs < BOT_TAB_REGISTER_WAIT_MS ? 'wait' : 'open'
}

/** A tab that shows no page yet. */
export function isBlankBrowserTab(tab: Pick<BrowserTabState, 'url'>): boolean {
  return !tab.url || tab.url === 'about:blank'
}

/** Who a bot's tab is shown as being with: the bot once it drives it or was handed it, else its owner ("You"). */
export function botTabHolder(tab: Pick<BrowserTabState, 'botHolder'>): 'bot' | 'user' {
  return tab.botHolder === 'bot' ? 'bot' : 'user'
}

/** The words on a bot's tab saying who has it. */
export function botTabHolderLabel(tab: Pick<BrowserTabState, 'botHolder'>, botName: string): string {
  return botTabHolder(tab) === 'bot' ? botName : 'You'
}

/**
 * What the window tells main of a bot's tab, for the bot's runs to choose among its tabs (`BotTabs.tabFor`): whether it
 * shows no page yet, and whether its owner took it back (the bot leaves it alone).
 */
export function botTabFacts(tab: Pick<BrowserTabState, 'url' | 'botHolder'>): { blank: boolean; kept: boolean } {
  return { blank: isBlankBrowserTab(tab), kept: tab.botHolder === 'user' }
}

/**
 * The bot's tab the chat's preview shows, from the same tab list as its side panel: the tab in front when it shows a
 * page, else the newest tab that does; while a run of the bot works in its browser (`working`), the tab in front even
 * blank. None (no preview) when every tab is blank and nothing runs.
 */
export function botPreviewTab(tabs: readonly BrowserTabState[], homeThreadId: string, activeId: string | undefined, working: boolean): BrowserTabState | undefined {
  const own = botBrowserTabs(tabs, homeThreadId)
  const front = own.find((tab) => tab.id === activeId)
  if (front && !isBlankBrowserTab(front)) return front
  const page = [...own].reverse().find((tab) => !isBlankBrowserTab(tab))
  if (page) return page
  return working ? front ?? own[0] : undefined
}
