import type { BotBrowserView } from '../../shared/bots/personal/browser'
import type { BotSummary } from '../../shared/bots/personal/chat'
import { botBrowserPartition } from '../../shared/browser/botTabs'
import type { BrowserTabState } from '../../shared/types'
import { useAppStore } from '../stores/appStore'

/** The bot whose own browser the Browser panel shows (`AppState.botBrowserPanel`). */
/** The Browser panel's id while it shows a bot's tabs: the tab panel its tab strip controls. */
export const BOT_BROWSER_PANEL_ID = 'bot-browser-panel'

export interface BotBrowserScope { botId: string; homeThreadId: string }

/**
 * A bot of this computer browses in in-app tabs of its home thread, in its own partition (`botBrowserPartition`). The
 * owner sees and uses those tabs in the app's Browser panel, as a thread's: typing, menus, file pickers and passkeys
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

/** Shows the bot's tabs in the Browser panel beside its chat; with none yet, a new tab in its partition to sign in. */
export function openBotBrowserPanel(bot: Pick<BotSummary, 'id' | 'homeThreadId'>): void {
  const homeThreadId = bot.homeThreadId
  if (!homeThreadId) return
  const store = useAppStore.getState()
  if (botBrowserTabs(store.browserTabs, homeThreadId).length === 0) store.addBrowserTab(homeThreadId, { bot: true })
  // The panel shows while this is set (App.tsx): the active thread's own panel state is left as it is.
  store.setBotBrowserPanel({ botId: bot.id, homeThreadId })
}

/** Closes the bot's Browser panel (its tabs keep their pages). */
export function closeBotBrowserPanel(botId?: string): void {
  const store = useAppStore.getState()
  if (!store.botBrowserPanel || (botId && store.botBrowserPanel.botId !== botId)) return
  store.setBotBrowserPanel(null)
}
