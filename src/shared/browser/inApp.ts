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

/** What main asks the window to do with its tabs: for an agent (`browser_tabs`), or for a page that opened a new tab. */
export type InAppBrowserTabCommand =
  /** `bot`: the thread is a bot's home thread; the tab opens in that bot's own partition (`botBrowserPartition`). */
  | { kind: 'open'; requestId: string; threadId: string; activate: boolean; bot?: true }
  /**
   * A page of tab `openerLocalTabId` opened `url` as a new tab (`target=_blank`, `window.open(url)`): a tab next to it,
   * in its thread and session. `activate`: shown in its place; else it opens behind it.
   */
  | { kind: 'open'; openerLocalTabId: string; url: string; activate: boolean }
  | { kind: 'close'; localTabId: string }
  /**
   * A page of a tab kept in every thread went to `url` while the window shows an incognito chat: main stopped it there,
   * and the chat opens it in a tab of its own (`setIncognito`).
   */
  | { kind: 'incognito-open'; url: string }

/** A JPEG picture of an in-app tab, scaled down (`captureTab`). */
export interface InAppBrowserThumbnail {
  data: string
  width: number
  height: number
}

export interface InAppBrowserApi {
  /**
   * `agentOpened`: the window opened the tab because an agent asked for one (agents may close only such tabs). `kept`: a
   * bot's tab its owner took back (as `setBotTab` says), so it is never the bot's between registering and that report.
   */
  registerTab(input: { localTabId: string; webContentsId: number; threadId?: string; openRequestId?: string; agentOpened?: boolean; kept?: boolean }): Promise<{ uiTabId: string }>
  selectTab(input: { localTabId: string; threadId: string }): Promise<void>
  resumeAgent(localTabId: string): Promise<void>
  /** The person used the tab (see `InAppBrowserActivity`). */
  reportActivity(activity: InAppBrowserActivity): Promise<void>
  /** The thread a tab belongs to changed (`null`: kept in every thread). */
  setTabOwner(input: { localTabId: string; threadId: string | null }): Promise<void>
  /**
   * Whether the window shows an incognito chat (issue #3164): a page of a tab kept in every thread then opens in a tab
   * of that chat's instead of in place (`incognito-open`).
   */
  setIncognito?(on: boolean): Promise<void>
  /**
   * A bot's tab: whether it shows no page yet (`blank`), and whether its owner took it back from the bot (`kept`), so the
   * bot's runs choose among its tabs and leave a taken-back one alone.
   */
  setBotTab?(input: { localTabId: string; blank?: boolean; kept?: boolean }): Promise<void>
  /** A small still picture of a bot's tab (the chat's preview of it); none while its page is not painted. */
  captureTab?(localTabId: string): Promise<InAppBrowserThumbnail | null>
  onState(listener: (state: InAppBrowserState) => void): () => void
  onCursor(listener: (event: InAppBrowserCursor) => void): () => void
  onTabCommand(listener: (command: InAppBrowserTabCommand) => void): () => void
}
