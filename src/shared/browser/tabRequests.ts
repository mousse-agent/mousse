/**
 * The in-app tabs thread agents are waiting for: a thread agent at the window that has no tab of its thread yet asks the
 * window to open one (`MmsBrowserService.requestAccess`), and the Browser panel opens it.
 */
export interface BrowserTabRequests {
  tabRequests: Array<{ requestId: string; threadId: string }>
}

export const BROWSER_TAB_REQUEST_METHODS = ['browser.tabRequests'] as const
export type BrowserTabRequestMethod = (typeof BROWSER_TAB_REQUEST_METHODS)[number]
