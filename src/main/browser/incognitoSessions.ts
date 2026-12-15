import type { Session, WebContents } from 'electron'

/**
 * Which Electron sessions are incognito chats' own, in-memory ones (`mousse-incognito-<profile>--<key>`, issue #3164).
 * Main fills it when `will-attach-webview` accepts an incognito partition, and reads it from the real `guest.session`
 * of an attached tab, so whether a tab is incognito never comes from the window's page.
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
