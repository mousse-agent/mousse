/**
 * Where Mousse Plus lives for the networking helper. The helper is Plus's only client and reads its address from
 * `MOUSSE_NET_PLUS_URL` once at start; this build fills it in so Plus works out of the box.
 */

/** The variable the helper reads (mousse-net `limits.rs`, "Settings"). */
export const PLUS_URL_VARIABLE = 'MOUSSE_NET_PLUS_URL'

/** The Plus address releases use. */
export const DEFAULT_PLUS_URL = 'https://mousse.work'

/** The Plus website where a sign-in is approved, when the Plus address is the default one. */
export const DEFAULT_PLUS_WEB_ORIGIN = 'https://dash.mousse.work'

/**
 * The Plus address the helper gets: `MOUSSE_NET_PLUS_URL` in the app's environment when it is an origin the helper
 * takes (`https://host[:port]`, or, with `localHttp`, `http://` on loopback for a local stand-in: only a debug helper
 * takes that, so a packaged app does not pass it), else the default. `off` (or `0`) starts the helper with no Plus
 * (undefined). A value the helper would refuse is not passed on, so a typo can't stop the helper from starting.
 *
 * A helper named by `MOUSSE_NET_HELPER` may predate Plus and refuse to start on the variable, so it gets the default
 * only when the variable is set; nothing is added for it otherwise.
 */
export function plusUrl(
  env: NodeJS.ProcessEnv = process.env,
  { localHttp = true }: { localHttp?: boolean } = {}
): string | undefined {
  const raw = env[PLUS_URL_VARIABLE]?.trim()
  if (raw === 'off' || raw === '0') return undefined
  if (!raw && env.MOUSSE_NET_HELPER?.trim()) return undefined
  const origin = raw ? plusOrigin(raw) : undefined
  if (origin && (localHttp || origin.startsWith('https:'))) return origin
  return DEFAULT_PLUS_URL
}

/** `text` as a bare Plus origin, or undefined. */
function plusOrigin(text: string): string | undefined {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return undefined
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return undefined
  // `new URL` adds the `/` and drops `?`/`#` when empty: compare with the text so `https://h/?` is refused too.
  if (text.replace(/\/$/, '').toLowerCase() !== url.origin) return undefined
  return url.origin
}
