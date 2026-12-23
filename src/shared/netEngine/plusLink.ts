/** The default Plus website: the dashboard where the account, plan and devices are managed. */
export const DEFAULT_PLUS_DASHBOARD = 'https://dash.mousse.work'

/**
 * A dashboard page (`/`, or `/devices` where a device is removed from the account) on `origin`, the Plus website this
 * computer uses (`NetEnginePlus.dashboard`), or on the default website when none is given.
 */
export function plusDashboardUrl(origin: string | undefined, page: '/' | '/devices' | '/plan' | '/account' = '/'): string {
  return new URL(page, origin || DEFAULT_PLUS_DASHBOARD).toString()
}

/** What a sign-in code Plus refused reads as (`code_rejected`): the Plus page can show a new one. */
export const PLUS_CODE_REJECTED = "Mousse ID didn't accept that code. Show a new code on the Mousse ID page and paste it."

/** How a Mousse Plus sign-in continues on the Plus website: with the email the user typed, or with Google. */
export type PlusSignInWay = { email: string } | { provider: 'google' }

/** A plausible email address: something, an `@`, and a domain with a dot. The Plus website checks it properly. */
export function plausibleEmail(text: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim())
}

/**
 * The page the browser opens to finish a Plus sign-in: the website's link page with the code, and the email or
 * provider when known, in the fragment (`#code=…&email=…`). A fragment never reaches a server or its logs, so the code is never
 * put in the query; a query or fragment Plus put on the page is dropped. Undefined when `verifyUrl` is not an
 * `https` page (or `http` on loopback, for a local stand-in).
 */
export function plusSignInUrl(verifyUrl: string, code: string, way?: PlusSignInWay): string | undefined {
  let url: URL
  try {
    url = new URL(verifyUrl)
  } catch {
    return undefined
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return undefined
  url.search = ''
  const fragment = new URLSearchParams({ code })
  if (way && 'email' in way) fragment.set('email', way.email.trim())
  else if (way) fragment.set('provider', way.provider)
  url.hash = fragment.toString()
  return url.toString()
}
