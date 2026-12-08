/**
 * What agy 1.5 sends over ACP when Google refuses a prompt until the account is verified (403 `VALIDATION_REQUIRED`,
 * seen on a real session in December 2026): this line as the prompt's whole reply, with a normal `end_turn`.
 */
export const AGY_VERIFICATION_REPLY = '⚠ Verification Required'

/** The error's words (`verificationRequiredError`). */
export const VERIFICATION_MESSAGE = "Google asks you to verify the Google account Antigravity uses. Open Antigravity or sign in to that account in your browser, complete Google's check, then retry."
