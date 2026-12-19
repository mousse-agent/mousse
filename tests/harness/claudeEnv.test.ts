/**
 * The sign-in and route variables of the shipped Claude Code (PR 2 §6, `claude:api`): read from the
 * bundled binary, so a Claude Code that adds a credential or route variable fails here until it is
 * classified (dropped for API-key entries, or reviewed as harmless in the fixture).
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isClaudeSignInVariable } from '../../src/mms/harness/claude/apiKey'

/** Names that look like a credential or a route and were reviewed as neither (tuning, sessions, proxies, telemetry). */
const REVIEWED: string[] = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'claudeEnvReviewed.json'), 'utf8'))

/** What makes a name worth a look: anything about keys, auth, accounts, routes, hosts or providers. */
const SUSPICIOUS = /TOKEN|KEY|AUTH|CRED|SECRET|OAUTH|BASE_URL|_USE_|PROFILE|IDENTITY|FEDERATION|HEADER|SOCKET|HOST|PROXY|ENDPOINT|URL|ACCOUNT|ORG|WORKSPACE|REGION|PROJECT|PROVIDER|GATEWAY|LOGIN|SIGN_IN|SESSION|ROUTE/

/** The bundled Claude Code binary of this platform, when it is installed. */
function bundledClaude(): string | undefined {
  const scope = join(__dirname, '..', '..', 'node_modules', '@anthropic-ai')
  if (!existsSync(scope)) return undefined
  for (const name of readdirSync(scope)) {
    if (!name.startsWith('claude-agent-sdk-')) continue
    for (const binary of ['claude.exe', 'claude']) {
      const path = join(scope, name, binary)
      if (existsSync(path)) return path
    }
  }
  return undefined
}

/**
 * Every `ANTHROPIC_*` and `CLAUDE_CODE_*` name in a file, read in chunks. Builds keep names in a string
 * table, some with nothing between one string and the next (`..._SESSION_ORIGINCLAUDE_CODE_SESSION_OWNER`,
 * `ANTHROPIC_API_HOSTFAVICON_PROXY_HOST`), some as the name, one tag byte and a NUL
 * (`CLAUDE_CODE_MESSAGING_SOCKETP\0`). A run is split where a new name starts right after a letter or
 * digit (not after `_`: `..._USE_ANTHROPIC_GH` is part of another name). A piece `known` does not classify
 * is cut back to the longest name seen on its own or classified, when what follows starts a new word (not
 * `_`, which would make it a longer name). Anything else stays whole, to review.
 */
function variableNames(path: string, known: (name: string) => boolean): Set<string> {
  const pieces = new Set<string>()
  const alone = new Set<string>()
  const fd = openSync(path, 'r')
  const chunk = Buffer.alloc(16 * 1024 * 1024)
  let carry = ''
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null)
      const text = carry + (read ? chunk.toString('latin1', 0, read) : '')
      // Kept for the next chunk: a run that reaches this chunk's end, read whole there, or else the last 11
      // characters, too few to hold a whole name, where one may begin; each with the two before it.
      let keep = text.length - 13
      for (const match of text.matchAll(/(?<![A-Z0-9]_)(?:ANTHROPIC|CLAUDE_CODE)_[A-Z0-9_]+/g)) {
        if (read && match.index + match[0].length === text.length) { keep = match.index - 2; continue }
        let at = match.index
        for (const piece of match[0].split(/(?<=[A-Z0-9])(?=ANTHROPIC_|CLAUDE_CODE_)/)) {
          at += piece.length
          pieces.add(piece)
          if (!/[A-Za-z0-9_]/.test(text[at] ?? '')) alone.add(piece)
        }
      }
      if (!read) break
      carry = text.slice(Math.max(0, keep))
    }
  } finally {
    closeSync(fd)
  }
  const names = new Set<string>()
  for (const piece of pieces) {
    let cut = piece
    if (!known(piece)) {
      for (let length = piece.length - 1; length > 0; length--) {
        const head = piece.slice(0, length)
        if (/[A-Z0-9]$/.test(head) && piece[length] !== '_' && (alone.has(head) || known(head))) { cut = head; break }
      }
    }
    names.add(cut)
  }
  return names
}

const binary = bundledClaude()

/** The Agent SDK's bundle, when it is installed. */
const sdk = ((path) => existsSync(path) ? path : undefined)(join(__dirname, '..', '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'))

/**
 * The names in the Agent SDK's own tables of sign-in and route variables: its group of sign-in variables (the export map
 * that holds `ANTHROPIC_API_KEY`), and every endpoint with its selection and companions (`{endpoint, selection,
 * companions}`, a list spread into them read where it is defined). The binary does not always name these on their own.
 */
function sdkSignInAndRouteNames(path: string): string[] {
  const source = readFileSync(path, 'utf8')
  const quoted = (text: string) => [...text.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)].map((match) => match[1]!)
  const names = new Set<string>()
  const group = [...source.matchAll(/[\w$]+\([\w$]+,\{([^{}]*)\}\)/g)].find((match) => match[1]!.includes('ANTHROPIC_API_KEY:()=>'))
  for (const match of group?.[1]!.matchAll(/([A-Za-z_][A-Za-z0-9_]*):\(\)=>/g) ?? []) names.add(match[1]!)
  for (const entry of source.matchAll(/\{endpoint:"([A-Z0-9_]+)"(?:,selection:"([A-Z0-9_]+)")?,companions:\[([^\]]*)\]\}/g)) {
    for (const name of [entry[1]!, ...(entry[2] ? [entry[2]] : []), ...quoted(entry[3]!)]) names.add(name)
    for (const spread of entry[3]!.matchAll(/\.\.\.([\w$]+)/g)) {
      // Minified names repeat across modules: the list is the last one so named before the table.
      const list = [...source.slice(0, entry.index).matchAll(new RegExp(`(?<![\\w$])${spread[1]!.replace(/\$/g, '\\$')}=\\[([^\\]]*)\\]`, 'g'))].at(-1)
      expect(list, `the list ${spread[1]} spread into an endpoint's companions`).toBeDefined()
      for (const name of quoted(list![1]!)) names.add(name)
    }
  }
  return [...names].sort()
}

describe('Claude Code sign-in and route variables', () => {
  it('drops every way the shipped Claude Code signs in or is routed, and keeps tuning', () => {
    for (const name of [
      'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_UNIX_SOCKET',
      'ANTHROPIC_PROFILE', 'ANTHROPIC_CONFIG_DIR', 'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANTHROPIC_FEDERATION_RULE_ID',
      'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_SERVICE_ACCOUNT_ID', 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES',
      'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_GATEWAY_TOKEN', 'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
      'CLAUDE_CODE_HOST_AUTH_ENV_VAR', 'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'CLAUDE_CODE_API_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
      'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_SOMETHING_NEW', 'CLAUDE_CONFIG_DIR', 'anthropic_auth_token',
      'CLAUDE_CODE_RUNNER_MODEL_SOCKET', 'CLAUDE_CODE_HOST_ROUTES_TO_PROVIDER', 'CLAUDE_CODE_HOST_STARTED_TO_SIGN_IN', 'CLAUDE_CODE_USER_DELEGATED_SESSION_DIRECT_API',
      // The Agent SDK's companions of `ANTHROPIC_BASE_URL` (0.3.353); the binary never names the first on its own.
      'CLAUDE_CODE_HOST_GATEWAY', 'CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER', 'CLAUDE_CODE_USER_EMAIL', 'CLAUDE_CODE_SUBSCRIPTION_TYPE'
    ]) expect(isClaudeSignInVariable(name), name).toBe(true)
    for (const name of ['CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_USE_POWERSHELL_TOOL', 'CLAUDE_CODE_IDLE_TOKEN_THRESHOLD', 'ANTHROPIC_MODEL', 'HTTPS_PROXY', 'PATH', 'AWS_PROFILE', 'CLAUDE_CODE_HOST_HOLDS_MODEL',
      'CLAUDE_CODE_RETRY_WATCHDOG_SCOPE', 'CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS', 'CLAUDE_CODE_HOST_GATEWAY_LINEAGE'])
      expect(isClaudeSignInVariable(name), name).toBe(false)
  })

  it.skipIf(!binary)('classifies every credential-like variable the bundled Claude Code reads', () => {
    const names = variableNames(binary!, (name) => isClaudeSignInVariable(name) || REVIEWED.includes(name))
    // The scan found the variables (a format change would otherwise pass silently).
    expect(names.has('ANTHROPIC_API_KEY')).toBe(true)
    expect(names.has('CLAUDE_CODE_USE_BEDROCK')).toBe(true)
    const unreviewed = [...names].filter((name) => SUSPICIOUS.test(name) && !isClaudeSignInVariable(name) && !REVIEWED.includes(name)).sort()
    expect(unreviewed, 'classify these: drop them in isClaudeSignInVariable, or add them to fixtures/claudeEnvReviewed.json').toEqual([])
  }, 60_000)

  it.skipIf(!sdk)('classifies every sign-in and route variable the Agent SDK names', () => {
    const names = sdkSignInAndRouteNames(sdk!)
    // The tables were found (a format change would otherwise pass silently).
    expect(names).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL']))
    const unreviewed = names.filter((name) => /^_*(?:ANTHROPIC|CLAUDE_CODE)_/.test(name) && !isClaudeSignInVariable(name) && !REVIEWED.includes(name))
    expect(unreviewed, 'classify these: drop them in isClaudeSignInVariable, or add them to fixtures/claudeEnvReviewed.json').toEqual([])
  })
})
