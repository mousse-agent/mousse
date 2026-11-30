import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { terminalAuthState } from '../src/mms/harness/vendors/codex/terminalCredentials'

/**
 * What counts as the terminal sign-in changing for a warm Codex app-server. A change retires the process (or, under a
 * turn, replaces it after the turn); anything else must leave it alone, since the Codex app and CLI rewrite these files
 * at any time.
 */

const jwt = (claims: Record<string, unknown>, signature = 'sig') =>
  'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + signature

const chatgptAuth = (options: { workspace?: string; user?: string; signature?: string; refreshedAt?: string } = {}) => {
  const claims = {
    'https://api.openai.com/auth': { chatgpt_account_id: options.workspace ?? 'ws-1', chatgpt_user_id: options.user ?? 'user-1' }
  }
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt(claims, options.signature),
      access_token: jwt(claims, options.signature),
      refresh_token: `refresh-${options.signature ?? 'sig'}`,
      account_id: options.workspace ?? 'ws-1'
    },
    last_refresh: options.refreshedAt ?? '2026-11-01T00:00:00Z'
  })
}

const BASE_CONFIG = 'model = "gpt-x"\nmodel_provider = "openai"\n\n[projects.\'C:\\\\work\']\ntrust_level = "trusted"\n'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-codex-credentials-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function fingerprint(auth: string | null, config: string | null): string {
  rmSync(join(home, 'auth.json'), { force: true })
  rmSync(join(home, 'config.toml'), { force: true })
  if (auth !== null) writeFileSync(join(home, 'auth.json'), auth)
  if (config !== null) writeFileSync(join(home, 'config.toml'), config)
  return terminalAuthState(home).fingerprint
}

describe('terminalAuthState fingerprint', () => {
  const unchanged: Array<[string, string | null, string | null]> = [
    ['Codex refreshes the token of the same account', chatgptAuth({ signature: 'refreshed', refreshedAt: '2026-11-29T20:15:08Z' }), BASE_CONFIG],
    ['the Codex app trusts another project', chatgptAuth(), BASE_CONFIG + '\n[projects.\'C:\\\\other\']\ntrust_level = "trusted"\n'],
    ['the Codex app saves its appearance and skills', chatgptAuth(), BASE_CONFIG + '\n[desktop.appearance]\ntheme = "dark"\n\n[[skills.config]]\nname = "x"\nenabled = true\n'],
    ['the person adds an MCP server or changes the default model', chatgptAuth(), BASE_CONFIG.replace('gpt-x', 'gpt-y') + '\n[mcp_servers.docs]\ncommand = "docs"\n']  ]
  it.each(unchanged)('stays the same when %s', (_name, auth, config) => {
    const before = fingerprint(chatgptAuth(), BASE_CONFIG)
    expect(fingerprint(auth, config)).toBe(before)
  })

  const changed: Array<[string, string | null, string | null]> = [
    ['another user signs in to the same workspace', chatgptAuth({ user: 'user-2' }), BASE_CONFIG],
    ['the sign-in moves to another workspace', chatgptAuth({ workspace: 'ws-2' }), BASE_CONFIG],
    ['an API key replaces the ChatGPT sign-in', JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-1' }), BASE_CONFIG],
    ['the person signs out (no auth.json)', null, BASE_CONFIG],
    ['auth.json is not JSON', '{not json', BASE_CONFIG],
    ['the credential store changes', chatgptAuth(), 'cli_auth_credentials_store = "keyring"\n' + BASE_CONFIG],
    ['the model provider changes', chatgptAuth(), BASE_CONFIG.replace('model_provider = "openai"', 'model_provider = "proxy"')],
    ['a provider table changes its address', chatgptAuth(), BASE_CONFIG + '\n[model_providers.proxy]\nbase_url = "http://127.0.0.1:9"\n'],
    ['a login is forced to a workspace', chatgptAuth(), 'forced_chatgpt_workspace_id = "ws-9"\n' + BASE_CONFIG],
    ['config.toml is not TOML', chatgptAuth(), BASE_CONFIG + '\n[[[broken\n']
  ]
  it.each(changed)('changes when %s', (_name, auth, config) => {
    const before = fingerprint(chatgptAuth(), BASE_CONFIG)
    expect(fingerprint(auth, config)).not.toBe(before)
  })

  it('reads no config.toml as one that sets none of the credential keys', () => {
    expect(fingerprint(chatgptAuth(), '[desktop.appearance]\ntheme = "dark"\n')).toBe(fingerprint(chatgptAuth(), null))
  })

  it('counts tokens that name no user by their value, so a new token there still counts as a change', () => {
    const anonymous = (signature: string) => JSON.stringify({ tokens: { account_id: 'ws-1', access_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-1' } }, signature) } })
    expect(fingerprint(anonymous('b'), BASE_CONFIG)).not.toBe(fingerprint(anonymous('a'), BASE_CONFIG))
  })

  it('a second API key is another account, the same key rewritten is not', () => {
    const apiKey = (key: string, extra: Record<string, unknown> = {}) => JSON.stringify({ OPENAI_API_KEY: key, ...extra })
    const first = fingerprint(apiKey('sk-test-1'), null)
    expect(fingerprint(apiKey('sk-test-1', { last_refresh: 'now' }), null)).toBe(first)
    expect(fingerprint(apiKey('sk-test-2'), null)).not.toBe(first)
  })
})
