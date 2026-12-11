export const MOUSSE_BROWSER_PARTITION = 'persist:mousse-browser'

export function profileBrowserPartition(profileId: string): string {
  const id = profileId.trim().toLowerCase()
  if (!id) return MOUSSE_BROWSER_PARTITION
  return `persist:mousse-profile-${id}`
}

/**
 * Google and other identity providers reject or alter flows for Electron-branded UAs.
 * Keep the real Chromium version while removing only the application/runtime products.
 */
export function browserCompatibleUserAgent(userAgent: string, appName = 'Mousse'): string {
  const escapedAppName = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return userAgent
    .replace(/\sElectron\/[\w.-]+/gi, '')
    .replace(new RegExp(`\\s${escapedAppName}/[\\w.-]+`, 'gi'), '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Only normal web pages and an initial blank popup may stay inside Mousse. */
export function isAllowedBrowserPopupUrl(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Addresses a page may hand to the computer's own apps (mail, phone, messages); every other scheme stays refused. */
const EXTERNAL_POPUP_SCHEMES = new Set(['mailto:', 'tel:', 'sms:'])

/** Where a new window a browser page asks for opens. Never a window of its own. */
export type BrowserPopupDecision =
  /** A popup tab: main keeps the page Chromium makes, with its `window.opener`, and shows it as a tab. */
  | { kind: 'popup' }
  /** An ordinary tab after the opener, loading the address in a page of its own; `background` leaves the opener shown. */
  | { kind: 'tab'; background: boolean }
  /** The opener's own tab loads the address. */
  | { kind: 'same-tab' }
  /** A mail, phone or message address, for the computer's own app. */
  | { kind: 'external'; url: string }
  | { kind: 'deny' }

/**
 * What becomes of a new window a browser page asks for, decided before Chromium makes anything:
 * - a window with window features (`window.open(url, name, 'width=…')`, how sign-in popups open: `new-window`) is a
 *   popup tab, so it keeps its opener and its `window.close()` closes the tab;
 * - so is a blank one (the page scripts the window it gets back) and a form posted to a new window (its address alone
 *   would lose the form's body);
 * - a link to a new tab (`target=_blank`) or a plain `window.open(url)` is an ordinary tab, in front or, for a middle
 *   or Ctrl click, behind; it has no opener;
 * - any other way loads the address in the same tab;
 * - a mail, phone or message address goes to the computer's own app, and any other scheme is refused.
 */
export function browserPopupDecision(input: { url: string; disposition: string; postBody?: unknown }): BrowserPopupDecision {
  const { url, disposition } = input
  if (url === '' || url === 'about:blank') return { kind: 'popup' }
  if (!isAllowedBrowserPopupUrl(url)) {
    try {
      const parsed = new URL(url)
      if (EXTERNAL_POPUP_SCHEMES.has(parsed.protocol)) return { kind: 'external', url: parsed.href }
    } catch { /* not an address */ }
    return { kind: 'deny' }
  }
  if (input.postBody !== undefined && input.postBody !== null) return { kind: 'popup' }
  if (disposition === 'new-window') return { kind: 'popup' }
  if (disposition === 'foreground-tab' || disposition === 'background-tab') return { kind: 'tab', background: disposition === 'background-tab' }
  return { kind: 'same-tab' }
}
