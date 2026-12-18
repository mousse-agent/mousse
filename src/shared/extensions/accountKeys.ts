/**
 * Checks what a person types or pastes into an `accounts` setting before anything is sent to Google: a Google OAuth
 * key (the downloaded JSON, or the client ID and secret), an email, an app password. Browser-safe: the settings page
 * checks as the person types, and MMS checks again before it uses a value.
 */

export const GOOGLE_CLIENT_ID_PATTERN = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/
export const GOOGLE_CLIENT_SECRET_PREFIX = 'GOCSPX-'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type GoogleKeyCheck = { ok: true; clientId: string; clientSecret: string } | { ok: false; message: string }

/** Drops surrounding whitespace, a trailing comma and one pair of quotes (a value copied out of a JSON file). */
export function cleanPastedValue(value: string): string {
  let text = value.trim().replace(/,$/, '').trim()
  if (text.length >= 2 && /^["'`].*["'`]$/s.test(text) && text[0] === text[text.length - 1]) text = text.slice(1, -1).trim()
  return text
}

/** A Google OAuth key from the downloaded JSON file or the two pasted values. */
export function checkGoogleKey(input: { keyJson?: string; clientId?: string; clientSecret?: string }): GoogleKeyCheck {
  if (input.keyJson !== undefined && input.keyJson.trim() !== '') return checkGoogleKeyJson(input.keyJson)
  return checkGoogleKeyParts(input.clientId ?? '', input.clientSecret ?? '')
}

function checkGoogleKeyJson(raw: string): GoogleKeyCheck {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    return { ok: false, message: 'This isn\'t the key file Google gave you. Paste the whole downloaded JSON file.' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, message: 'This isn\'t the key file Google gave you. Paste the whole downloaded JSON file.' }
  const file = parsed as Record<string, unknown>
  if (file.web !== undefined && file.installed === undefined) return { ok: false, message: 'This is a Web application key. Make a Desktop app key instead.' }
  const installed = file.installed
  if (!installed || typeof installed !== 'object' || Array.isArray(installed)) return { ok: false, message: 'This isn\'t a Desktop app key file. Make a Desktop app key and paste its JSON file.' }
  const key = installed as Record<string, unknown>
  return checkGoogleKeyParts(typeof key.client_id === 'string' ? key.client_id : '', typeof key.client_secret === 'string' ? key.client_secret : '')
}

function checkGoogleKeyParts(rawId: string, rawSecret: string): GoogleKeyCheck {
  const clientId = cleanPastedValue(rawId)
  const clientSecret = cleanPastedValue(rawSecret)
  if (!clientId) return { ok: false, message: 'Paste the client ID.' }
  if (!GOOGLE_CLIENT_ID_PATTERN.test(clientId)) return { ok: false, message: 'This client ID doesn\'t look right. It ends in .apps.googleusercontent.com.' }
  if (!clientSecret) return { ok: false, message: 'Paste the client secret.' }
  if (!clientSecret.startsWith(GOOGLE_CLIENT_SECRET_PREFIX) || clientSecret.length > 256 || /\s/.test(clientSecret)) {
    return { ok: false, message: `This client secret doesn't look right. It starts with ${GOOGLE_CLIENT_SECRET_PREFIX}.` }
  }
  return { ok: true, clientId, clientSecret }
}

/** A lower-case email address, or `undefined` when it does not look like one. */
export function normalizeAccountEmail(value: string): string | undefined {
  const email = cleanPastedValue(value).toLowerCase()
  return email.length <= 320 && EMAIL_PATTERN.test(email) ? email : undefined
}

/** A Google app password without its spaces (16 letters, lower case), or `undefined`. */
export function normalizeAppPassword(value: string): string | undefined {
  const password = value.replace(/\s+/g, '').toLowerCase()
  return /^[a-z]{16}$/.test(password) ? password : undefined
}
