/**
 * The in-app tabs agents are waiting for: a thread agent at the window that has no tab of its thread yet asks the
 * window to open one (`MmsBrowserService.requestAccess`), and the Browser panel opens it. A bot's run asks the same way
 * for a tab in its own partition (`bot`): the window opens it in `botBrowserPartition(profileId, threadId)`.
 *
 * The window asks with `visible` while it is on screen: the service then knows a window can open and show tabs, and a
 * bot uses its in-app tabs; with none, a bot falls back to a browser without a window.
 *
 * A bot's request says how many of its tabs are registered now (`registeredTabs`): a run asks only when none of those is
 * free (another run drives it, or a person took it over), so the window opens a new tab, unless the bot has a tab not
 * registered yet (its page still loading after the window reloaded), which registers by itself and answers the run.
 *
 * `botPurges`: partitions of deleted bots whose sign-ins and site data the window's main process must erase
 * (`purgeBotBrowserPartition`); it says so with `browser.botPurged`.
 */
export interface BrowserTabRequests {
  tabRequests: Array<{ requestId: string; threadId: string; bot?: true; registeredTabs?: number }>
  botPurges?: string[]
}

export const BROWSER_TAB_REQUEST_METHODS = ['browser.tabRequests', 'browser.botPurged'] as const
export type BrowserTabRequestMethod = (typeof BROWSER_TAB_REQUEST_METHODS)[number]

/**
 * The main process of each window says, every `BROWSER_WINDOW_PRESENCE_INTERVAL_MS`, that the window is alive
 * (`{ profileId, present: true }`), shown or not: its in-app tabs exist, so bots use them (`windowPresent`). Only main
 * calls it; it is not one of the window's own requests.
 */
export const BROWSER_WINDOW_PRESENCE_METHOD = 'browser.windowPresence'
export const BROWSER_WINDOW_PRESENCE_INTERVAL_MS = 1_000
/** How long after its last beat a window still counts as alive. */
export const BROWSER_WINDOW_PRESENCE_TTL_MS = 5_000
