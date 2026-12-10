/**
 * The in-app tabs agents are waiting for: a thread agent at the window that has no tab of its thread yet asks the
 * window to open one (`MmsBrowserService.requestAccess`), and the Browser panel opens it. A bot's run asks the same way
 * for a tab in its own partition (`bot`): the window opens it in `botBrowserPartition(profileId, threadId)`.
 *
 * The window asks with `visible` while it is on screen: the service then knows a window can open and show tabs, and a
 * bot uses its in-app tabs; with none, a bot falls back to a browser without a window.
 *
 * `botPurges`: partitions of deleted bots whose sign-ins and site data the window's main process must erase
 * (`purgeBotBrowserPartition`); it says so with `browser.botPurged`.
 */
export interface BrowserTabRequests {
  tabRequests: Array<{ requestId: string; threadId: string; bot?: true }>
  botPurges?: string[]
}

export const BROWSER_TAB_REQUEST_METHODS = ['browser.tabRequests', 'browser.botPurged'] as const
export type BrowserTabRequestMethod = (typeof BROWSER_TAB_REQUEST_METHODS)[number]
