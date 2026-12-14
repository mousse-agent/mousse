/**
 * Where Mousse Plus lives for the networking helper. The helper is Plus's only client and reads its address from
 * `MOUSSE_NET_PLUS_URL` once at start; this build fills it in so Plus works out of the box. Labs → Advanced can name
 * another address for a profile, for testing a Plus server.
 */

/** The variable the helper reads (mousse-net `limits.rs`, "Settings"). */
export const PLUS_URL_VARIABLE = 'MOUSSE_NET_PLUS_URL'

/** The Plus address releases use. */
export const DEFAULT_PLUS_URL = 'https://mousse.work'

/** The Plus website where a sign-in is approved, when the Plus address is the default one. */
export const DEFAULT_PLUS_WEB_ORIGIN = 'https://dash.mousse.work'

/**
 * The Plus address the helper gets: `MOUSSE_NET_PLUS_URL` in the app's environment when it is set (it wins), else
 * this profile's Labs setting (`setting`), else the default. An address counts when it is an origin the helper takes
 * (`https://host[:port]`, or, in the environment with `localHttp`, `http://` on loopback for a local stand-in: only a
 * debug helper takes that, so a packaged app does not pass it; the Labs setting is https only). `off` (or `0`) in
 * the environment starts the helper with no Plus (undefined). A value the helper would refuse is not passed on, so a
 * typo can't stop the helper from starting.
 *
 * A helper named by `MOUSSE_NET_HELPER` may predate Plus and refuse to start on the variable, so it gets the default
 * only when the variable or the setting names an address; nothing is added for it otherwise.
 */
export function plusUrl(
  env: NodeJS.ProcessEnv = process.env,
  { localHttp = true, setting }: { localHttp?: boolean; setting?: string } = {}
): string | undefined {
  const raw = plusUrlFromEnvironment(env)
  if (raw === 'off' || raw === '0') return undefined
  if (raw) return checkPlusAddress(raw, { localHttp }) ?? DEFAULT_PLUS_URL
  const saved = setting?.trim()
  if (saved) return checkPlusAddress(saved, { localHttp: false }) ?? DEFAULT_PLUS_URL
  return env.MOUSSE_NET_HELPER?.trim() ? undefined : DEFAULT_PLUS_URL
}

/** The helper's switch for account access (mousse-net `limits.rs`, `ACCOUNT_ACCESS`, 0 or 1). */
export const ACCOUNT_ACCESS_VARIABLE = 'MOUSSE_NET_ACCOUNT_ACCESS'

/**
 * Account access for a helper with Plus at `plus` (mousse-net docs/account-trust-design.md): phones signed in to this
 * computer's Plus account get in with no pairing. It goes with Plus, not with a sign-in: with it on, the helper links
 * as a computer from the first sign-in and starts serving the account the moment the link is made, with no restart.
 * `0` in the app's environment turns it off; any other value reads as on, since the helper refuses one out of range.
 * Without Plus it is left out. A helper named by `MOUSSE_NET_HELPER` may predate it and refuse to start on it, so it
 * gets it only when the variable is set.
 */
export function accountAccess(env: NodeJS.ProcessEnv, plus: string | undefined): '0' | '1' | undefined {
  if (!plus) return undefined
  const raw = env[ACCOUNT_ACCESS_VARIABLE]?.trim()
  if (raw) return raw === '0' ? '0' : '1'
  return env.MOUSSE_NET_HELPER?.trim() ? undefined : '1'
}

/** `MOUSSE_NET_PLUS_URL` as the app's environment sets it (trimmed), or undefined when it is unset or empty. */
export function plusUrlFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[PLUS_URL_VARIABLE]?.trim() || undefined
}

/** A Plus address as the helper would take it: its origin, or undefined (http on loopback only with `localHttp`). */
export function checkPlusAddress(text: string, { localHttp = true }: { localHttp?: boolean } = {}): string | undefined {
  const origin = plusOrigin(text.trim())
  return origin && (localHttp || origin.startsWith('https:')) ? origin : undefined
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
  // `new URL` adds the `/` and drops `?`/`#` when empty: compare with the text so `https://h/?` is refused too. It
  // also drops a default port, which the helper takes: `https://h:443` is `https://h`.
  const typed = text
    .replace(/\/$/, '')
    .toLowerCase()
    .replace(url.protocol === 'https:' ? /:443$/ : /:80$/, '')
  if (typed !== url.origin) return undefined
  return url.origin
}
