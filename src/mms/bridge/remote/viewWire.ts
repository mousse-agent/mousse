import type { WatchedBrowserTab } from '../../../shared/browser/watched'
import { engineLimits } from '../../netEngine/limits'

/**
 * Keeping a live view's messages (`RemoteBotBrowsers`, `RemoteThreadBrowsers`) under the engine's message size. A
 * message is its JSON header and its binary parts, at most `maxMessageBytes` in all; a picture's head carries a part
 * of up to the view's part size, which leaves far less room for its header.
 *
 * - A state or an update whose tab list does not fit (64 tabs with long addresses and titles do not) keeps every tab,
 *   by id and in order, and the shown tab whole; the other tabs' addresses and titles are cut short, as little as
 *   fits. They are labels in the list: a tab is shown by its id, never by that address.
 * - An update with a picture whose header would not fit beside its first part goes as two messages, in order on the
 *   stream: the update without the picture, then the picture with its own keys only.
 *
 * Only messages that carry a tab list or a page's text are measured; a normal picture is sent as it was.
 */

/** Keys of an update or a state that can be long (lists and page text). */
const LONG_KEYS = ['tabs', 'tab', 'dialog', 'problem', 'chooser', 'closePrompt', 'asks', 'hostAsks'] as const

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

/** What a message without parts may take for its header. */
export function viewHeaderBudget(): number {
  return engineLimits().maxMessageBytes - engineLimits().headerReserveBytes
}

/** What a picture's head may take for its header beside a first part of `partBytes`. */
export function pictureHeaderBudget(partBytes: number): number {
  return engineLimits().maxMessageBytes - partBytes - 1024
}

function longKeys(value: object): boolean {
  return LONG_KEYS.some((key) => (value as Record<string, unknown>)[key] !== undefined)
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const points = Array.from(text)
  return points.length <= max ? text : `${points.slice(0, max).join('')}…`
}

/**
 * `tabs`, with every tab but `activeId` cut to the longest address and title for which `measure(tabs)` is at most
 * `budget`; the list as it is when it fits. Ids and order never change.
 */
export function fitTabs(tabs: WatchedBrowserTab[], activeId: string | undefined, measure: (tabs: WatchedBrowserTab[]) => number, budget: number): WatchedBrowserTab[] {
  if (measure(tabs) <= budget) return tabs
  const longest = tabs.reduce((most, tab) => Math.max(most, tab.url.length, tab.title.length), 0)
  const at = (max: number) => tabs.map((tab) => (tab.id === activeId ? tab : { id: tab.id, url: cut(tab.url, max), title: cut(tab.title, max) }))
  let low = 0
  let high = longest
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(at(mid)) <= budget) low = mid
    else high = mid - 1
  }
  return at(low)
}

/** A view's state as its first message (`{ t: 'view', browser }`) under the message size. */
export function fitViewMessage<V extends { tabs?: WatchedBrowserTab[]; tabId?: string }, M extends { browser: V }>(message: M): M {
  const tabs = message.browser.tabs
  if (!tabs?.length) return message
  const budget = viewHeaderBudget()
  const fitted = fitTabs(tabs, message.browser.tabId, (next) => bytesOf({ ...message, browser: { ...message.browser, tabs: next } }), budget)
  return fitted === tabs ? message : { ...message, browser: { ...message.browser, tabs: fitted } }
}

/** An update without a picture (`{ t: 'update', event }`) under the message size. */
export function fitUpdate<E extends { tabs?: WatchedBrowserTab[]; tabId?: string }>(event: E, activeId: string | undefined): E {
  const tabs = event.tabs
  if (!tabs?.length) return event
  const fitted = fitTabs(tabs, event.tabId ?? activeId, (next) => bytesOf({ t: 'update', event: { ...event, tabs: next } }), viewHeaderBudget())
  return fitted === tabs ? event : { ...event, tabs: fitted }
}

/**
 * An update with a picture: whether its long keys go first as their own update (`before`), leaving the picture's head
 * only the keys every picture has. Measured only when the update carries long keys.
 */
export function splitPictureUpdate<E extends { watchId: string; tabs?: WatchedBrowserTab[]; tabId?: string }>(event: E, meta: object, partBytes: number, activeId: string | undefined): { before?: E; head: E } {
  if (!longKeys(event)) return { head: event }
  // The largest a head's own numbers can be: as many parts as a picture may have, and a picture number far ahead.
  if (bytesOf({ t: 'update', event: { ...event, frame: meta }, pieces: 999, n: Number.MAX_SAFE_INTEGER }) <= pictureHeaderBudget(partBytes)) return { head: event }
  const head = { watchId: event.watchId } as E
  return { before: fitUpdate(event, activeId), head }
}
