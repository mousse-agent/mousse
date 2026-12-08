/**
 * A turn a provider refused until the account it runs on is verified (Google's 403 `VALIDATION_REQUIRED`, which
 * Antigravity reports as "⚠ Verification Required"). Browser-safe: the harness makes the error, a bot's chat and the
 * transcript offer its link.
 */

/**
 * The error's code. Its `details.verifyUrl` is Google's page that verifies the account, when known: only in structured
 * fields and links, never in the error's words, which reach logs and a bot's next prompt.
 */
export const VERIFICATION_REQUIRED_CODE = 'provider_verification_required'

/** Google's account pages, the only place a verify link may lead. */
const GOOGLE_ACCOUNTS_ORIGIN = 'https://accounts.google.com'

/** `value` when it is an https link to Google's account pages, normalized; undefined for anything else. */
export function googleAccountsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || /\s/.test(value)) return undefined
  try {
    const url = new URL(value)
    // `blob:https://accounts.google.com/…` has that origin too: only an https address is a page to open.
    return url.protocol === 'https:' && url.origin === GOOGLE_ACCOUNTS_ORIGIN && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
}
