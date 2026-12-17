/**
 * The key reader: a short run of Mousse localstaging's own binary that reads the normal Mousse's API keys for the
 * first-launch import (`src/mms/profiles/mousseImport/keys.ts` starts it, `src/main/mousseKeyReader.ts` is it). It
 * runs under the normal app's name and a throwaway Electron data folder, so Electron's safeStorage finds the normal
 * app's vault key, and it only decrypts: it never encrypts, so it never makes a vault entry.
 *
 * It takes the encrypted credential file's payload (base64) on stdin and answers one JSON line on stdout: the
 * `api_key` entries only (`{ keys }`), or `{ error }`. Sign-ins (OAuth) never leave it.
 */
export const MOUSSE_KEY_READER_SWITCH = '--mousse-read-api-keys'

/** The throwaway Electron data folder the reader uses. */
export const MOUSSE_KEY_READER_USER_DATA_ENV = 'MOUSSE_KEY_READER_USER_DATA'
/** The app name the reader runs under: the normal app's, which names its vault entry. */
export const MOUSSE_KEY_READER_APP_NAME_ENV = 'MOUSSE_KEY_READER_APP_NAME'
/** Linux: the keyring the normal app records (`password-store.json`), passed as `--password-store`. */
export const MOUSSE_KEY_READER_STORE_ENV = 'MOUSSE_KEY_READER_STORE'

export interface ImportedApiKey {
  key: string
  env?: Record<string, string>
}

export type KeyReaderAnswer = { keys: Record<string, ImportedApiKey> } | { error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The `api_key` entries of a credential file's contents, with their variables; everything else is left out. */
export function apiKeysOf(credentials: unknown): Record<string, ImportedApiKey> {
  const keys: Record<string, ImportedApiKey> = {}
  if (!isRecord(credentials)) return keys
  for (const [providerId, entry] of Object.entries(credentials)) {
    if (!isRecord(entry) || entry.type !== 'api_key' || typeof entry.key !== 'string' || !entry.key.trim()) continue
    if (providerId === '__proto__' || providerId === 'constructor' || providerId === 'prototype') continue
    const env = isRecord(entry.env) ? Object.fromEntries(Object.entries(entry.env).filter((pair): pair is [string, string] => typeof pair[1] === 'string')) : undefined
    keys[providerId] = { key: entry.key, ...(env && Object.keys(env).length ? { env } : {}) }
  }
  return keys
}
