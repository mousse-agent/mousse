/**
 * A turn a provider refused until the account it runs on is verified (Google's 403 `VALIDATION_REQUIRED`, which
 * Antigravity reports as "⚠ Verification Required"). Browser-safe: the harness makes the error, a bot's chat and the
 * transcript read its code.
 */

/** The error's code. */
export const VERIFICATION_REQUIRED_CODE = 'provider_verification_required'
