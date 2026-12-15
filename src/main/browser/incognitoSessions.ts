import type { Session, WebContents } from 'electron'

/**
 * Which Electron sessions are incognito chats' own, in-memory ones (`mousse-incognito-<profile>--<owner>.<nonce>`, issue
 * #3164). Main fills it when `will-attach-webview` accepts an incognito partition, and reads it from the real
 * `guest.session` of an attached tab, so whether a tab is incognito never comes from the window's page.
 */
const incognitoSessions = new WeakMap<object, string>()

/** `will-attach-webview` accepted an incognito partition: its session is that chat's (`key`). */
export function markIncognitoSession(target: Session, key: string): void {
  incognitoSessions.set(target, key)
}

/** The incognito session key of the session a guest page runs in, or undefined for any other session. */
export function incognitoKeyOfGuest(guest: Pick<WebContents, 'session'>): string | undefined {
  try { return incognitoSessions.get(guest.session) } catch { return undefined }
}

/** What discarding an incognito session needs of Electron (tests pass fakes). */
export interface IncognitoDiscardDeps {
  /** The tab pages of the window, live. */
  guests(): Array<Pick<WebContents, 'session' | 'isDestroyed' | 'close' | 'once' | 'forcefullyCrashRenderer'>>
  fromPartition(partition: string): Pick<Session, 'clearStorageData' | 'clearCache' | 'clearAuthCache'>
  /** How long a page may take to close before its session is cleared anyway. */
  closeTimeoutMs?: number
}

/**
 * Ends incognito sessions (`key` → its partition): every page of the window still in one closes first, so nothing can
 * write to it again, then its cookies, storage, cache and sign-in cache are cleared. Resolves once all of it is done.
 * A tab page is the window's `<webview>`, which only the window removes, so a page still there after close() has its
 * process ended at once (no script of it runs again) and is waited for until the window drops it, or the timeout.
 */
export async function discardIncognitoSessions(sessions: ReadonlyMap<string, string>, deps: IncognitoDiscardDeps): Promise<void> {
  if (sessions.size === 0) return
  const closing = deps.guests().filter((guest) => !guest.isDestroyed() && sessions.has(incognitoKeyOfGuest(guest) ?? ''))
  await Promise.all(closing.map((guest) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, deps.closeTimeoutMs ?? 2_000)
    guest.once('destroyed', () => { clearTimeout(timer); resolve() })
    try {
      guest.close({ waitForBeforeUnload: false })
      if (!guest.isDestroyed()) guest.forcefullyCrashRenderer()
    } catch { clearTimeout(timer); resolve() }
  })))
  await Promise.all([...sessions.values()].map(async (partition) => {
    const session = deps.fromPartition(partition)
    await Promise.all([session.clearStorageData(), session.clearCache(), session.clearAuthCache()])
  }))
}

/** The incognito partitions each window's pages used, by window, to clear when the window closes. */
const partitionsByWindow = new Map<number, Map<string, string>>()

/** A page of window `windowId` attached in incognito session `key` (`partition`). */
export function noteWindowIncognitoSession(windowId: number, key: string, partition: string): void {
  let sessions = partitionsByWindow.get(windowId)
  if (!sessions) partitionsByWindow.set(windowId, (sessions = new Map()))
  sessions.set(key, partition)
}

/** The incognito sessions window `windowId` used, taken: it closed, and they are cleared. */
export function takeWindowIncognitoSessions(windowId: number): Map<string, string> {
  const sessions = partitionsByWindow.get(windowId) ?? new Map<string, string>()
  partitionsByWindow.delete(windowId)
  return sessions
}

/**
 * Ends the incognito sessions a window's page used once that page is gone (issue #3164): reloaded (the new page does not
 * know their keys, so nothing would ever end them), its process lost, or the window closed (the app can stay open in the
 * tray). Its tab pages went with the page, so each session is cleared at once (`clear`).
 */
export function endIncognitoSessionsWithPage(
  page: Pick<WebContents, 'id'> & { on(event: 'did-navigate' | 'render-process-gone' | 'destroyed', listener: () => void): unknown },
  clear: (sessions: Map<string, string>) => Promise<void>
): void {
  const windowId = page.id
  const end = (): void => {
    const sessions = takeWindowIncognitoSessions(windowId)
    if (sessions.size) void clear(sessions).catch((error: unknown) => console.warn('[browser] Could not clear incognito sessions:', error))
  }
  page.on('did-navigate', end)
  page.on('render-process-gone', end)
  page.on('destroyed', end)
}
