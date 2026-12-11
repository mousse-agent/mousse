import type { BrowserAgentCursor } from './agentCursor'
import type { AttachedControlState } from './attached'

/**
 * Renderer-facing IDs are local tab IDs; native handles and private paths stay in main.
 * `threadId` is the thread whose agent the tab is bound to, when it is bound.
 */
export type InAppBrowserState = Partial<AttachedControlState> & { uiTabId: string; profileId: string; threadId?: string }
/** Where an agent acts in a window's tab (`uiTabId` is the window's local tab id), drawn over that tab. */
export interface InAppBrowserCursor { uiTabId: string; profileId: string; cursor: BrowserAgentCursor }

/**
 * The person's use of a tab outside its page, reported by the window: a click or key in the toolbar or on the agent's
 * shield (`input`), and the address bar or element picker in use (`pin` until `unpin`). Each keeps the tab the person's.
 */
export type InAppBrowserActivity =
  | { localTabId: string; kind: 'input' }
  | { localTabId: string; kind: 'pin' | 'unpin'; pin: 'address' | 'picker' }

/** What main asks the window to do with its tabs for an agent (`browser_tabs`). */
export type InAppBrowserTabCommand =
  /** `bot`: the thread is a bot's home thread; the tab opens in that bot's own partition (`botBrowserPartition`). */
  | { kind: 'open'; requestId: string; threadId: string; activate: boolean; bot?: true }
  | { kind: 'close'; localTabId: string }

/** A page a popup tab could not open, as Electron's `did-fail-load` reports it for the popup's main frame. */
export interface InAppBrowserPopupFailure { url: string; errorCode: number; errorDescription: string }

/**
 * A page of a window's browser tab asked for a new window. A sign-in popup (`opened`): main keeps the page Chromium made
 * for it, with its `window.opener`, and the window shows it as a tab (a popup tab) right after its opener. A link to a
 * new tab (`open-url`): an ordinary tab after its opener loads the address. `openerWebContentsId` is the opener tab's
 * page; `webContentsId` the popup's own. Never a window of its own.
 */
export type InAppBrowserPopupEvent =
  | { kind: 'opened'; popupId: string; openerWebContentsId: number; webContentsId: number; url: string }
  | {
    kind: 'state'; popupId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean
    /** The page the popup could not open, until a page commits. */
    failure?: InAppBrowserPopupFailure
  }
  /** The popup's page is gone: it closed itself (`window.close()`), crashed, or main closed it. */
  | { kind: 'closed'; popupId: string }
  /** An ordinary tab after its opener opens the address; `background` (a middle or Ctrl click) leaves the opener shown. */
  | { kind: 'open-url'; openerWebContentsId: number; url: string; background?: true }

/** Where the window shows a popup tab's page, in its own CSS pixels. `null`: not shown (another tab, a menu over it). */
export interface InAppBrowserPopupView {
  popupId: string
  bounds: { x: number; y: number; width: number; height: number } | null
}

/** What the toolbar asks of a popup tab's page. */
export type InAppBrowserPopupCommand =
  | { popupId: string; command: 'back' | 'forward' | 'reload' | 'reloadIgnoringCache' | 'stop' | 'devtools' }
  | { popupId: string; command: 'navigate'; url: string }
  | { popupId: string; command: 'zoom'; factor: number }

export interface InAppBrowserApi {
  /** `agentOpened`: the window opened the tab because an agent asked for one (agents may close only such tabs). */
  registerTab(input: { localTabId: string; webContentsId: number; threadId?: string; openRequestId?: string; agentOpened?: boolean }): Promise<{ uiTabId: string }>
  selectTab(input: { localTabId: string; threadId: string }): Promise<void>
  resumeAgent(localTabId: string): Promise<void>
  /** The person used the tab (see `InAppBrowserActivity`). */
  reportActivity(activity: InAppBrowserActivity): Promise<void>
  /** The thread a tab belongs to changed (`null`: kept in every thread). */
  setTabOwner(input: { localTabId: string; threadId: string | null }): Promise<void>
  onState(listener: (state: InAppBrowserState) => void): () => void
  onCursor(listener: (event: InAppBrowserCursor) => void): () => void
  onTabCommand(listener: (command: InAppBrowserTabCommand) => void): () => void
  /** Pages tabs opened as new windows, their state, and their closing (see `InAppBrowserPopupEvent`). */
  onPopup(listener: (event: InAppBrowserPopupEvent) => void): () => void
  setPopupView(view: InAppBrowserPopupView): Promise<void>
  popupCommand(command: InAppBrowserPopupCommand): Promise<void>
  /** Closes a popup tab's page: its tab closed, or unloaded and loads its address anew when shown. */
  closePopup(popupId: string): Promise<void>
}
