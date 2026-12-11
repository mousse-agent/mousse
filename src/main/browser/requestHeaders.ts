import type { OnBeforeSendHeadersListenerDetails, Session } from 'electron'

/** Returns the headers a request goes out with; it may return the ones it was given. */
export type RequestHeaderRewrite = (details: OnBeforeSendHeadersListenerDetails, headers: Record<string, string>) => Record<string, string>

type HeaderSession = Pick<Session, 'webRequest'>

const rewritesBySession = new WeakMap<HeaderSession, RequestHeaderRewrite[]>()

/**
 * Adds a rewrite of the headers of every request of a browser session. A session has a single `onBeforeSendHeaders`
 * listener (setting one replaces the last), so every change to a browser session's request headers goes through
 * here: the first call sets the one listener, and it runs each rewrite in the order they were added. A rewrite that
 * throws is skipped, and the request goes out with the headers the others made.
 */
export function addRequestHeaderRewrite(target: HeaderSession, rewrite: RequestHeaderRewrite): void {
  const existing = rewritesBySession.get(target)
  if (existing) {
    if (!existing.includes(rewrite)) existing.push(rewrite)
    return
  }
  const rewrites = [rewrite]
  rewritesBySession.set(target, rewrites)
  target.webRequest.onBeforeSendHeaders((details, callback) => {
    let headers = details.requestHeaders
    for (const next of rewrites) {
      try {
        headers = next(details, headers)
      } catch {
        // One broken rewrite must not hold the request or drop the others' changes.
      }
    }
    callback({ requestHeaders: headers })
  })
}
