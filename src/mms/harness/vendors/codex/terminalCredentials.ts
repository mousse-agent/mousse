import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'smol-toml'

/**
 * What a Codex home says about whose account a process started there runs as, so a warm app-server is not reused
 * after the person signs in as someone else (`CodexProviderService.assertTerminalCredentials`).
 *
 * `fingerprint` changes only with what decides the account: in `auth.json` the sign-in mode, the API key and the
 * account and user its tokens name; in `config.toml` the keys that pick the credential store, the login, the
 * ChatGPT address and the model provider. A token refresh (Codex rewrites `auth.json` with new tokens for the same
 * account) and every other setting (trusted projects, appearance, skills, MCP servers, which the Codex app and CLI
 * write at any time) leave it unchanged. Text that cannot be read as JSON or TOML counts whole, as before.
 */
export interface TerminalAuthState {
  fingerprint: string
  /** The file's ChatGPT bearer and workspace, to compare with the token the running process holds. */
  account: { tokenHash: string; workspace: string } | undefined
}

/** The `config.toml` keys that decide which credentials Codex uses and whom it signs in as. */
const CREDENTIAL_CONFIG_KEYS = [
  'cli_auth_credentials_store',
  'forced_login_method',
  'forced_chatgpt_workspace_id',
  'chatgpt_base_url',
  'preferred_auth_method',
  'openai_base_url',
  'model_provider',
  'model_providers',
  'profile',
  'profiles'
] as const

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

export function terminalAuthState(home: string): TerminalAuthState {
  const read = (name: string): string | null | undefined => {
    try {
      return readFileSync(join(home, name), 'utf8')
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
    }
  }
  const auth = read('auth.json')
  const config = read('config.toml')
  const fingerprint = sha256(JSON.stringify([authIdentity(auth), configIdentity(config)]))
  let account: TerminalAuthState['account']
  try {
    const stored = auth ? JSON.parse(auth) as { auth_mode?: unknown; tokens?: { account_id?: unknown; access_token?: unknown } } : undefined
    if (stored?.auth_mode === undefined || stored.auth_mode === 'chatgpt') {
      const { account_id, access_token } = stored?.tokens ?? {}
      if (typeof access_token === 'string' && access_token && typeof account_id === 'string' && account_id.trim())
        account = { tokenHash: sha256(access_token), workspace: account_id }
    }
  } catch {
    // Invalid or unavailable credentials cannot identify the terminal account.
  }
  return { fingerprint, account: config === undefined ? undefined : account }
}

/** `null`: no file; `undefined`: a file that could not be read. */
function authIdentity(raw: string | null | undefined): unknown {
  if (raw === undefined) return ['unreadable']
  if (raw === null) return null
  let stored: unknown
  try {
    stored = JSON.parse(raw)
  } catch {
    return ['text', sha256(raw)]
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return ['text', sha256(raw)]
  const { tokens, last_refresh: _refreshedAt, OPENAI_API_KEY: key, ...rest } = stored as Record<string, unknown>
  return {
    rest,
    key: typeof key === 'string' ? sha256(key) : key ?? null,
    tokens: tokens === undefined || tokens === null ? null : tokenIdentity(tokens)
  }
}

/**
 * The account and user ChatGPT tokens belong to, read from their claims. Tokens that name no user (or cannot be
 * read) count by their value, so a change of them still counts as a change of account.
 */
function tokenIdentity(tokens: unknown): unknown {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return ['value', sha256(JSON.stringify(tokens))]
  const { id_token: idToken, access_token: accessToken, account_id: accountId } = tokens as Record<string, unknown>
  for (const token of [idToken, accessToken]) {
    const claims = jwtClaims(token)
    if (!claims) continue
    const auth = record(claims['https://api.openai.com/auth'])
    const profile = record(claims['https://api.openai.com/profile'])
    const user = text(auth?.chatgpt_user_id) ?? text(auth?.user_id) ?? text(claims.sub)
    const email = (text(claims.email) ?? text(profile?.email))?.toLowerCase()
    if (!user && !email) continue
    return ['account', text(accountId) ?? null, text(auth?.chatgpt_account_id) ?? null, user ?? null, email ?? null]
  }
  return ['value', sha256(JSON.stringify([idToken ?? null, accessToken ?? null, accountId ?? null]))]
}

function jwtClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    return record(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')))
  } catch {
    return undefined
  }
}

function configIdentity(raw: string | null | undefined): unknown {
  if (raw === undefined) return ['unreadable']
  // No file reads as Codex's defaults, as a file that sets none of the keys does.
  if (raw === null) return {}
  let config: Record<string, unknown>
  try {
    config = parse(raw) as Record<string, unknown>
  } catch {
    return ['text', sha256(raw)]
  }
  return Object.fromEntries(CREDENTIAL_CONFIG_KEYS.filter((key) => key in config).map((key) => [key, config[key]]))
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}
