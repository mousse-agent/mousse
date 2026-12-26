/**
 * The `accounts` setting kind: manifest rules, the stored JSON the extension reads through `${secret:<key>}`, and Sign
 * in with Google's loopback flow against a fake Google (a local HTTP server standing in for the token and revoke
 * endpoints; the "browser" is this test following the consent address), and app passwords checked by a stand-in for the
 * extension. Every change goes through the registered `extensions.accounts.*` handlers, as a window calls them.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkGoogleKey, normalizeAppPassword } from '../../src/shared/extensions/accountKeys'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import type { ExtensionAccountsView, InstalledExtensionRecord } from '../../src/shared/extensions/types'
import { ExtensionAccounts, googleErrorMessage, NO_ANSWER_MESSAGE } from '../../src/mms/extensions/extensionAccounts'
import { declaredSecretSlots, ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { writeProfileSecret } from '../../src/mms/profiles/secrets'
import { registerExtensionMethods, type ExtensionDomainServices } from '../../src/mms/extensions/registerMethods'
import { resolveExtensionServerEnv } from '../../src/mms/integrations/mcp/extensionTransport'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'

const EXT = 'mousse.gmail'
const CLIENT_ID = '1234567890-abcdef123.apps.googleusercontent.com'
const CLIENT_SECRET = 'GOCSPX-sEcReT_value'
/** The app password the stand-in extension accepts. */
const GOOD = 'abcdefghijklmnop'
const SCOPES = ['https://www.googleapis.com/auth/gmail.modify']

function gmailManifest(overrides: { settings?: unknown[]; permissions?: string[] } = {}): Record<string, any> {
  return {
    schemaVersion: 1,
    id: EXT,
    name: 'Gmail',
    version: '1.0.0',
    publisher: 'mousse',
    engines: { mousse: '*' },
    permissions: overrides.permissions ?? ['mcp:local-process', 'secrets'],
    contributes: {
      mcpServers: [{ id: 'gmail', transport: 'stdio', command: '${extensionRoot}/bin/gmail', env: { GMAIL_ACCOUNTS: '${secret:accounts}' } }],
      settings: overrides.settings ?? [{
        key: 'accounts',
        label: 'Accounts',
        kind: 'accounts',
        accounts: {
          google: { scopes: SCOPES, setupUrl: 'https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop' },
          appPassword: { createUrl: 'https://myaccount.google.com/apppasswords' }
        }
      }]
    }
  }
}

function idToken(email: string): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256' })}.${part({ email, email_verified: true })}.signature`
}

describe('the accounts setting in a manifest', () => {
  const errorsOf = (manifest: Record<string, any>) => {
    const result = validateExtensionManifest(manifest)
    return result.ok ? [] : result.errors
  }
  const accounts = (spec: unknown, extra: Record<string, unknown> = {}) => gmailManifest({ settings: [{ key: 'accounts', label: 'Accounts', kind: 'accounts', accounts: spec, ...extra }] })

  it.each([
    ['google and app passwords', accounts({ google: { scopes: SCOPES }, appPassword: {} }), null],
    ['full Gmail scope', accounts({ google: { scopes: ['https://mail.google.com/'] } }), null],
    ['app passwords only', accounts({ appPassword: { note: 'Personal accounts only.' } }), null],
    ['no way in', accounts({}), /needs accounts.google or accounts.appPassword/],
    ['no accounts object', accounts(undefined), /needs accounts.google or accounts.appPassword/],
    ['a scope that is not Google', accounts({ google: { scopes: ['https://evil.example/auth/x'] } }), /is not a Google API scope/],
    ['a bare scope name', accounts({ google: { scopes: ['gmail.modify'] } }), /is not a Google API scope/],
    ['an http setup link', accounts({ google: { scopes: SCOPES, setupUrl: 'http://console.cloud.google.com/' } }), /must use https/],
    ['an http link to make an app password', accounts({ appPassword: { createUrl: 'http://myaccount.google.com/apppasswords' } }), /must use https/],
    ['an http note link', accounts({ appPassword: { note: 'Needs 2-Step Verification', noteUrl: 'http://myaccount.google.com/' } }), /must use https/],
    ['app passwords no server could check', { ...accounts({ appPassword: {} }), contributes: { settings: accounts({ appPassword: {} }).contributes.settings } }, /needs an MCP server that reads this setting/],
    ['a default value', accounts({ appPassword: {} }, { default: 'x' }), /cannot have a default/],
    ['without the secrets permission', gmailManifest({ permissions: ['mcp:local-process'] }), /needs the 'secrets' permission/],
    ['two accounts settings', gmailManifest({ settings: [
      { key: 'accounts', label: 'A', kind: 'accounts', accounts: { appPassword: {} } },
      { key: 'more', label: 'B', kind: 'accounts', accounts: { appPassword: {} } }
    ] }), /at most one 'accounts' setting/],
    ['accounts on another kind', gmailManifest({ settings: [{ key: 'accounts', label: 'A', kind: 'secret', accounts: { appPassword: {} } }] }), /only 'accounts' settings take accounts/]
  ])('%s', (_name, manifest, problem) => {
    const errors = errorsOf(manifest)
    if (problem === null) expect(errors).toEqual([])
    else expect(errors.join('\n')).toMatch(problem)
  })

  it('counts the accounts key as a secret slot the install approves, and lets the server env read it', () => {
    const result = validateExtensionManifest(gmailManifest())
    expect(result.ok && result.authority.secretSlots).toEqual(['accounts'])
    // A manifest that reads an undeclared slot still fails.
    const bad = gmailManifest()
    bad.contributes.mcpServers[0].env = { GMAIL_ACCOUNTS: '${secret:tokens}' }
    expect(errorsOf(bad).join('\n')).toMatch(/does not name a declared secret setting/)
  })

  it('keeps older manifests with a plain secret setting working', () => {
    const old = gmailManifest({ settings: [{ key: 'refreshToken', label: 'Refresh token', kind: 'secret' }] })
    old.contributes.mcpServers[0].env = { GMAIL_REFRESH_TOKEN: '${secret:refreshToken}' }
    expect(errorsOf(old)).toEqual([])
  })
})

describe('checking a pasted Google key', () => {
  const installed = (id: string, secret: string) => JSON.stringify({ installed: { client_id: id, client_secret: secret, redirect_uris: ['http://localhost'] } })
  it.each([
    ['the downloaded Desktop JSON', { keyJson: installed(CLIENT_ID, CLIENT_SECRET) }, { ok: true }],
    ['JSON with surrounding whitespace', { keyJson: `\n  ${installed(CLIENT_ID, CLIENT_SECRET)}  \n` }, { ok: true }],
    ['a Web application key', { keyJson: JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }) }, { ok: false, message: 'This is a Web application key. Make a Desktop app key instead.' }],
    ['not JSON', { keyJson: '{"installed":' }, { ok: false }],
    ['JSON of something else', { keyJson: '{"type":"service_account"}' }, { ok: false }],
    ['the two values', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, { ok: true }],
    ['values in quotes with spaces', { clientId: ` "${CLIENT_ID}" `, clientSecret: `'${CLIENT_SECRET}'\n` }, { ok: true }],
    ['a value copied with its comma', { clientId: `"${CLIENT_ID}",`, clientSecret: CLIENT_SECRET }, { ok: true }],
    ['a client ID from another kind of key', { clientId: 'my-app.example.com', clientSecret: CLIENT_SECRET }, { ok: false }],
    ['an upper-case client ID', { clientId: CLIENT_ID.toUpperCase(), clientSecret: CLIENT_SECRET }, { ok: false }],
    ['a secret without GOCSPX-', { clientId: CLIENT_ID, clientSecret: 'abc123' }, { ok: false }],
    ['a missing secret', { clientId: CLIENT_ID, clientSecret: '' }, { ok: false }]
  ])('%s', (_name, input, expected) => {
    const result = checkGoogleKey(input)
    expect(result).toMatchObject(expected)
    if (result.ok) expect(result).toEqual({ ok: true, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
  })

  it.each([
    ['abcd efgh ijkl mnop', 'abcdefghijklmnop'],
    ['ABCDEFGHIJKLMNOP', 'abcdefghijklmnop'],
    ['abcd efgh ijkl mno', undefined],
    ['abcd efgh ijkl mn0p', undefined]
  ])('app password %j', (input, expected) => expect(normalizeAppPassword(input)).toBe(expected))
})

describe("Google's answers in plain words", () => {
  it.each([
    ['access_denied', 'Sign-in was cancelled.'],
    ['invalid_client', 'Google didn\'t accept this client ID or secret. Check you copied both from the same key.'],
    ['unauthorized_client', 'Google didn\'t accept this client ID or secret. Check you copied both from the same key.'],
    ['redirect_uri_mismatch', 'This key isn\'t a Desktop app key.'],
    ['org_internal', 'This key only works inside the company that made it. Make the key with the account you want to connect.'],
    ['admin_policy_enforced', 'Your company\'s IT blocks this app. Ask them to allow it.']
  ])('%s', (code, message) => expect(googleErrorMessage(code)).toBe(message))
})

// ---------------------------------------------------------------------------------------------------------------------

interface TokenRequest { path: string; form: URLSearchParams }

/** A fake Google: `/token` and `/revoke` answer what the test sets, and every request is recorded. */
class FakeGoogle {
  server!: Server
  requests: TokenRequest[] = []
  tokenAnswer: (form: URLSearchParams) => { status: number; body: unknown } = () => ({ status: 200, body: { access_token: 'at', refresh_token: 'rt-1', id_token: idToken('Me@Gmail.com'), scope: `${SCOPES[0]} openid https://www.googleapis.com/auth/userinfo.email` } })
  base = ''

  async start(): Promise<void> {
    this.server = createServer((req: IncomingMessage, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        const form = new URLSearchParams(body)
        const path = new URL(req.url ?? '/', 'http://x').pathname
        this.requests.push({ path, form })
        const answer = path === '/token' ? this.tokenAnswer(form) : { status: 200, body: {} }
        res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()))
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  tokenRequests(grant: string): URLSearchParams[] {
    return this.requests.filter((r) => r.path === '/token' && r.form.get('grant_type') === grant).map((r) => r.form)
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }
}

/** The person's browser: follows Google's consent address back to Mousse's loopback with a code (or an error). */
async function browserReturns(authUrl: string, query: Record<string, string>): Promise<Response> {
  const url = new URL(authUrl)
  const back = new URL(url.searchParams.get('redirect_uri')!)
  back.search = new URLSearchParams({ state: url.searchParams.get('state')!, ...query }).toString()
  return fetch(back)
}

describe('accounts through the extensions.accounts methods', () => {
  let root: string
  let google: FakeGoogle
  let secrets: ExtensionSecrets
  let accounts: ExtensionAccounts
  let record: InstalledExtensionRecord
  let changed: ReturnType<typeof vi.fn>
  const statusChanged = vi.fn()
  let running: boolean
  let settings: Record<string, unknown>
  /** The extension's own check: what it answers for an email and password. Every question is recorded. */
  let mail: (email: string, appPassword: string, signal: AbortSignal) => unknown
  let asked: Array<{ extensionId: string; serverId: string; key: string; email: string }>
  let attempts = 0
  let now: number
  let call: (method: string, params: Record<string, unknown>, clientType?: string) => Promise<any>

  const stored = () => {
    const refs = JSON.parse(readFileSync(join(root, 'secrets', 'refs.json'), 'utf8')) as Record<string, string>
    return refs[`ext.${EXT}.accounts`] === undefined ? undefined : JSON.parse(refs[`ext.${EXT}.accounts`]!)
  }
  const NEW_KEY = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }
  const start = async (extra: Record<string, unknown> = NEW_KEY) => {
    const attemptId = `attempt-${++attempts}`
    const answer = (await call('extensions.accounts.startGoogleSignIn', { extensionId: EXT, key: 'accounts', attemptId, ...extra })) as { authUrl: string }
    return { attemptId, ...answer }
  }
  const connectApp = (email: string, appPassword = GOOD, attemptId = `attempt-${++attempts}`): Promise<ExtensionAccountsView> =>
    call('extensions.accounts.connectAppPassword', { extensionId: EXT, key: 'accounts', attemptId, email, appPassword })
  const cancel = (attemptId: string) => call('extensions.accounts.cancelConnect', { extensionId: EXT, attemptId })
  const statuses = async () => ((await call('extensions.accounts.checkStatus', { extensionId: EXT, key: 'accounts' })) as ExtensionAccountsView).accounts.map((row) => [row.email, row.status])
  const revoked = () => google.requests.filter((r) => r.path === '/revoke').map((r) => r.form.get('token'))
  const finish = (attemptId: string) => call('extensions.accounts.finishGoogleSignIn', { extensionId: EXT, key: 'accounts', attemptId })
  const signIn = async (extra: Record<string, unknown> = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }) => {
    const { attemptId, authUrl } = await start(extra)
    const back = await browserReturns(authUrl, { code: 'code-1' })
    expect(back.status).toBe(200)
    return finish(attemptId)
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-accounts-'))
    google = new FakeGoogle()
    await google.start()
    const validated = validateExtensionManifest(gmailManifest())
    if (!validated.ok) throw new Error(validated.errors.join('\n'))
    record = { extensionId: EXT, manifest: validated.manifest } as unknown as InstalledExtensionRecord
    secrets = new ExtensionSecrets(root)
    changed = vi.fn(async () => undefined)
    running = true
    settings = {}
    statusChanged.mockClear()
    asked = []
    mail = (_email, appPassword) => (appPassword === GOOD ? { status: 'ok' } : { status: 'refused', message: 'Gmail didn\'t accept this.' })
    now = Date.parse('2026-12-27T10:00:00Z')
    accounts = new ExtensionAccounts({
      secrets,
      getRecord: (id) => (id === EXT ? record : undefined),
      isActive: () => running,
      askExtension: async (extensionId, serverId, { key, account }, signal) => {
        if (account.method !== 'app-password') throw new Error('Only app passwords are checked by the extension.')
        asked.push({ extensionId, serverId, key, email: account.email })
        return mail(account.email, account.appPassword, signal)
      },
      now: () => now,
      changed: (id) => changed('settings', [id]),
      statusChanged,
      endpoints: { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: `${google.base}/token`, revoke: `${google.base}/revoke` }
    })
    const services = {
      store: { getInstalled: (id: string) => (id === EXT ? record : undefined), listInstalled: () => [record], readSettings: async () => settings },
      catalog: { listRegistries: async () => [], getCached: async () => ({ catalog: { extensions: [], publishers: [{ id: 'mousse', displayName: 'Mousse' }] } }), iconDataUrl: async () => undefined },
      secrets,
      accounts,
      changed
    } as unknown as ExtensionDomainServices
    const domains = new DomainHandlerRegistry()
    registerExtensionMethods(domains, async () => services)
    call = (method, params, clientType = 'gui') => domains.dispatch({
      connection: { id: 'conn-1', binding: { profileId: 'prf_1', epoch: 1 }, capabilities: new Set(), clientType, emitConnectionEvent: async () => undefined }
    } as unknown as HandlerContext, method, { profileId: 'prf_1', ...params })
  })

  afterEach(async () => {
    accounts.dispose()
    await google.stop()
    rmSync(root, { recursive: true, force: true })
  })

  it('signs in with a pasted key: PKCE, state and offline consent, then stores the account the extension reads', async () => {
    const { attemptId, authUrl } = await start({ keyJson: JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }) })
    const consent = new URL(authUrl)
    expect(consent.origin + consent.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(consent.searchParams)).toMatchObject({ client_id: CLIENT_ID, response_type: 'code', access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256' })
    expect(consent.searchParams.get('scope')!.split(' ')).toEqual([...SCOPES, 'openid', 'email'])
    expect(consent.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(authUrl).not.toContain(CLIENT_SECRET)

    await browserReturns(authUrl, { code: 'code-1' })
    const result = await finish(attemptId)
    expect(result.email).toBe('me@gmail.com')

    const [exchange] = google.tokenRequests('authorization_code')
    expect(exchange!.get('code')).toBe('code-1')
    expect(exchange!.get('redirect_uri')).toBe(consent.searchParams.get('redirect_uri'))
    expect(createHash('sha256').update(exchange!.get('code_verifier')!).digest('base64url')).toBe(consent.searchParams.get('code_challenge'))

    expect(stored()).toEqual({
      v: 1,
      default: 'me@gmail.com',
      accounts: [{ email: 'me@gmail.com', method: 'google', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: 'rt-1', scopes: [SCOPES[0], 'openid', 'https://www.googleapis.com/auth/userinfo.email'], addedAt: expect.any(String) }]
    })
    expect(changed).toHaveBeenCalledWith('settings', [EXT])
    // The port it listened on is closed again.
    await expect(browserReturns(authUrl, { code: 'late' })).rejects.toThrow()

    // What the window gets back names the account and nothing secret.
    const answer = JSON.stringify(result)
    for (const secret of [CLIENT_SECRET, 'rt-1']) expect(answer).not.toContain(secret)
    expect(result.view.accounts).toEqual([{ email: 'me@gmail.com', method: 'google', isDefault: true, addedAt: expect.any(String), status: 'ok' }])
  })

  it('ignores a callback with another state and keeps waiting for the real one', async () => {
    const { attemptId, authUrl } = await start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
    const redirect = new URL(authUrl).searchParams.get('redirect_uri')!
    const forged = await fetch(`${redirect}/?state=forged&code=evil`)
    expect(forged.status).toBe(400)
    expect(google.tokenRequests('authorization_code')).toEqual([])
    await browserReturns(authUrl, { code: 'code-1' })
    await expect(finish(attemptId)).resolves.toMatchObject({ email: 'me@gmail.com' })
    expect(google.tokenRequests('authorization_code').map((form) => form.get('code'))).toEqual(['code-1'])
  })

  it('answers a request target it cannot read with 400 and keeps waiting (any local program can reach the port)', async () => {
    const { attemptId, authUrl } = await start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
    const port = Number(new URL(new URL(authUrl).searchParams.get('redirect_uri')!).port)
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => socket.write('GET http://[bad/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'))
      let data = ''
      socket.on('data', (chunk) => { data += chunk })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })
    expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
    await browserReturns(authUrl, { code: 'code-1' })
    await expect(finish(attemptId)).resolves.toMatchObject({ email: 'me@gmail.com' })
  })

  it.each([
    ['Google sends no refresh token', { status: 200, body: { access_token: 'at', id_token: idToken('me@gmail.com') } }, 'Google didn\'t give Mousse a lasting sign-in. Try again.'],
    ['Google refuses the client', { status: 401, body: { error: 'invalid_client' } }, 'Google didn\'t accept this client ID or secret. Check you copied both from the same key.'],
    ['Google answers without an email', { status: 200, body: { refresh_token: 'rt', id_token: 'x.e30.y' } }, 'Google didn\'t say which account signed in. Try again.'],
    ['the person left the Gmail access unticked', { status: 200, body: { refresh_token: 'rt', id_token: idToken('me@gmail.com'), scope: 'openid email' } }, 'Google didn\'t give all the access this needs. Sign in again and allow everything it asks for.']
  ])('refuses the sign-in when %s, and stores nothing', async (_name, answer, message) => {
    google.tokenAnswer = () => answer
    await expect(signIn()).rejects.toMatchObject({ message })
    expect(existsRefs()).toBe(false)
    // A token Google did give is not left alive.
    expect(revoked()).toEqual('refresh_token' in answer.body ? ['rt'] : [])
  })

  it.each([
    ['access_denied', 'Sign-in was cancelled.'],
    ['admin_policy_enforced', 'Your company\'s IT blocks this app. Ask them to allow it.']
  ])('reports an error Google sends back to the browser (%s)', async (error, message) => {
    const { attemptId, authUrl } = await start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
    await browserReturns(authUrl, { error })
    await expect(finish(attemptId)).rejects.toMatchObject({ message })
    expect(google.tokenRequests('authorization_code')).toEqual([])
  })

  it('refuses a badly formed key before opening Google', async () => {
    await expect(start({ keyJson: JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }) })).rejects.toMatchObject({ code: 'invalid_key', message: 'This is a Web application key. Make a Desktop app key instead.' })
    await expect(start({ clientId: CLIENT_ID, clientSecret: 'nope' })).rejects.toMatchObject({ code: 'invalid_key' })
  })

  it.each(['startGoogleSignIn', 'finishGoogleSignIn', 'connectAppPassword', 'cancelConnect', 'setDefault', 'remove'])('only a Mousse window may call %s', async (method) => {
    const params: Record<string, Record<string, unknown>> = {
      startGoogleSignIn: { key: 'accounts', attemptId: 'a', ...NEW_KEY },
      finishGoogleSignIn: { key: 'accounts', attemptId: 'a' },
      connectAppPassword: { key: 'accounts', attemptId: 'a', email: 'me@gmail.com', appPassword: GOOD },
      cancelConnect: { attemptId: 'a' },
      setDefault: { key: 'accounts', email: 'me@gmail.com' },
      remove: { key: 'accounts', email: 'me@gmail.com' }
    }
    await expect(call(`extensions.accounts.${method}`, { extensionId: EXT, ...params[method] }, 'cli')).rejects.toMatchObject({ code: 'forbidden' })
    expect(asked).toEqual([])
  })

  it('cancel ends the wait and closes the loopback port; a second start replaces the first', async () => {
    const first = await start()
    const waiting = finish(first.attemptId)
    const second = await start()
    await expect(waiting).rejects.toMatchObject({ message: 'Sign-in was cancelled.' })
    await expect(browserReturns(first.authUrl, { code: 'late' })).rejects.toThrow()

    // A late cancel of the first leaves the second alone.
    await expect(cancel(first.attemptId)).resolves.toEqual({ cancelled: false })
    const secondWait = finish(second.attemptId)
    await expect(cancel(second.attemptId)).resolves.toEqual({ cancelled: true })
    await expect(secondWait).rejects.toMatchObject({ message: 'Sign-in was cancelled.' })
    await expect(browserReturns(second.authUrl, { code: 'late' })).rejects.toThrow()
    expect(google.tokenRequests('authorization_code')).toEqual([])
  })

  it('two starts in the same moment leave one sign-in, and a cancel before the first answer leaves none', async () => {
    const [first, second] = await Promise.allSettled([start(), start()])
    expect(first).toMatchObject({ status: 'rejected', reason: { message: 'Sign-in was cancelled.' } })
    if (second.status !== 'fulfilled') throw second.reason
    const early = start()
    // Named by the window, so it can be cancelled although no answer came yet.
    await expect(cancel(`attempt-${attempts}`)).resolves.toEqual({ cancelled: true })
    await expect(early).rejects.toMatchObject({ message: 'Sign-in was cancelled.' })
    await expect(browserReturns(second.value.authUrl, { code: 'late' })).rejects.toThrow()
  })

  it('cancelled while Google answers: nothing is saved', async () => {
    const { attemptId, authUrl } = await start()
    google.tokenAnswer = () => {
      accounts.cancelConnect(EXT, attemptId)
      return { status: 200, body: { refresh_token: 'rt-late', id_token: idToken('me@gmail.com') } }
    }
    const waiting = finish(attemptId)
    await browserReturns(authUrl, { code: 'code-1' }).catch(() => undefined)
    await expect(waiting).rejects.toMatchObject({ message: 'Sign-in was cancelled.' })
    expect(existsRefs()).toBe(false)
  })

  it('gives up when the browser never comes back', async () => {
    const quick = new ExtensionAccounts({ secrets, getRecord: () => record, askExtension: async () => undefined, changed: async () => undefined, endpoints: { auth: 'https://a.example/auth', token: `${google.base}/token`, revoke: `${google.base}/revoke` }, signInTimeoutMs: 50 })
    await quick.startGoogleSignIn({ extensionId: EXT, key: 'accounts', attemptId: 'a', ...NEW_KEY })
    await expect(quick.finishGoogleSignIn(EXT, 'a')).rejects.toMatchObject({ message: NO_ANSWER_MESSAGE })
  })

  it('an app-password account is saved only after the extension that will use it says it works', async () => {
    let savedDuringCheck: boolean | undefined
    mail = () => { savedDuringCheck = existsRefs(); return { status: 'ok' } }
    const view = await connectApp(' Work@Example.com ', 'ABCD efgh ijkl mnop')
    expect(savedDuringCheck).toBe(false)
    // Asked of the server that reads the setting, about the account as it will be saved.
    expect(asked).toEqual([{ extensionId: EXT, serverId: 'gmail', key: 'accounts', email: 'work@example.com' }])
    expect(stored()).toEqual({ v: 1, default: 'work@example.com', accounts: [{ email: 'work@example.com', method: 'app-password', appPassword: GOOD, addedAt: expect.any(String) }] })
    expect(view.accounts).toEqual([{ email: 'work@example.com', method: 'app-password', isDefault: true, addedAt: expect.any(String), status: 'ok' }])
  })

  const BAD = 'wrongwrongwrongw'
  it.each<[string, string, string, () => unknown, string]>([
    ['a wrong password', 'x@example.com', BAD, () => ({ status: 'refused', message: 'Gmail didn\'t accept this.' }), 'Gmail didn\'t accept this.'],
    ['no network', 'x@example.com', BAD, () => ({ status: 'unreachable', message: 'Couldn\'t reach Gmail.' }), 'Couldn\'t reach Gmail.'],
    ['a refusal without a reason', 'x@example.com', BAD, () => ({ status: 'refused' }), 'This email and app password were not accepted.'],
    ['an answer that quotes the password', 'x@example.com', BAD, () => ({ status: 'refused', message: `LOGIN x ${BAD} failed` }), 'This email and app password were not accepted.'],
    ['an answer nobody can read', 'x@example.com', BAD, () => ({ ok: true }), 'Couldn\'t check this account. Try again.'],
    ['a server that fails, quoting the password', 'x@example.com', BAD, () => { throw new Error(`Method not found (${BAD})`) }, 'Couldn\'t check this account. Try again.'],
    ['the Google password instead', 'x@example.com', 'hunter2', () => { throw new Error('never asked') }, 'An app password is 16 letters. It isn\'t your Google password.'],
    ['half an address', 'x@', GOOD, () => { throw new Error('never asked') }, 'Enter the whole email address.']
  ])('stores nothing after %s', async (_name, email, password, answer, message) => {
    mail = answer
    const error = await connectApp(email, password).then(() => undefined, (cause: Error) => cause)
    expect(error).toMatchObject({ message })
    expect(String(error)).not.toContain(password)
    expect(existsRefs()).toBe(false)
    expect(changed).not.toHaveBeenCalled()
  })

  it('closing the dialog while an account is checked saves nothing, even when the account works', async () => {
    let answer!: (value: unknown) => void
    let stopped: AbortSignal | undefined
    mail = (_email, _password, signal) => { stopped = signal; return new Promise((resolve) => { answer = resolve }) }
    const connecting = connectApp('me@gmail.com', GOOD, 'closing')
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await expect(cancel('closing')).resolves.toEqual({ cancelled: true })
    expect(stopped!.aborted).toBe(true)
    answer({ status: 'ok' })
    await expect(connecting).rejects.toMatchObject({ code: 'cancelled' })
    expect(existsRefs()).toBe(false)
  })

  it('nothing is written back once the extension stopped: an uninstall during a check, or a start after it', async () => {
    mail = () => { running = false; return { status: 'ok' } }
    await expect(connectApp('me@gmail.com')).rejects.toMatchObject({ code: 'not_running' })
    await expect(start()).rejects.toMatchObject({ code: 'not_running', message: 'Turn Gmail on first.' })
    expect(existsRefs()).toBe(false)
  })

  it('keeps emails unique and a default: a second account, make default, disconnect', async () => {
    await signIn()
    await connectApp('work@example.com')
    expect(stored().accounts.map((row: any) => [row.email, row.method])).toEqual([['me@gmail.com', 'google'], ['work@example.com', 'app-password']])
    expect(stored().default).toBe('me@gmail.com')

    // The same email again replaces the account; it is never listed twice.
    google.tokenAnswer = () => ({ status: 200, body: { refresh_token: 'rt-2', id_token: idToken('me@gmail.com') } })
    await signIn()
    expect(stored().accounts.filter((row: any) => row.email === 'me@gmail.com')).toEqual([expect.objectContaining({ refreshToken: 'rt-2' })])
    // Google ends the whole grant of an account and a key: revoking the replaced token would end the new one too.
    expect(revoked()).toEqual([])

    let view: ExtensionAccountsView = await call('extensions.accounts.setDefault', { extensionId: EXT, key: 'accounts', email: 'work@example.com' })
    expect(view.accounts.filter((row) => row.isDefault).map((row) => row.email)).toEqual(['work@example.com'])
    await expect(call('extensions.accounts.setDefault', { extensionId: EXT, key: 'accounts', email: 'nobody@example.com' })).rejects.toMatchObject({ code: 'account_not_found' })

    // Disconnecting the default hands the default to the account left.
    view = await call('extensions.accounts.remove', { extensionId: EXT, key: 'accounts', email: 'work@example.com' })
    expect(stored().default).toBe('me@gmail.com')
    expect(view.accounts).toEqual([expect.objectContaining({ email: 'me@gmail.com', isDefault: true })])

    // The list never carries a token, client secret or app password.
    await connectApp('work@example.com')
    const listed = JSON.stringify(await call('extensions.accounts.list', { extensionId: EXT, key: 'accounts' }))
    for (const secret of [CLIENT_SECRET, 'rt-2', GOOD, CLIENT_ID]) expect(listed).not.toContain(secret)
  })

  it('disconnecting a Google account revokes its token although the servers could not be restarted; the last one removes the secret', async () => {
    await signIn()
    changed.mockRejectedValue(new Error('a server is stuck'))
    const view: ExtensionAccountsView = await call('extensions.accounts.remove', { extensionId: EXT, key: 'accounts', email: 'me@gmail.com' })
    expect(view.accounts).toEqual([])
    expect(revoked()).toEqual(['rt-1'])
    expect(stored()).toBeUndefined()
  })

  it.each([['Google answers', true], ['the computer is offline', false]])('an uninstall with its data deletes all it ever stored, and nothing of an extension with a longer id, when %s', async (_name, online) => {
    await signIn()
    // A slot of an earlier version, and one of an extension whose id begins with this one's.
    writeProfileSecret(root, `ext.${EXT}.refreshToken`, 'old')
    writeProfileSecret(root, `ext.${EXT}.pro.apiKey`, 'theirs')
    if (!online) await google.stop()
    accounts.forget(EXT)
    expect(JSON.parse(readFileSync(join(root, 'secrets', 'refs.json'), 'utf8'))).toEqual({ [`ext.${EXT}.pro.apiKey`]: 'theirs' })
    if (online) await vi.waitFor(() => expect(revoked()).toEqual(['rt-1']))
    else await google.start()
  })

  it.each([
    ['another key', async () => { google.tokenAnswer = () => ({ status: 200, body: { refresh_token: 'rt-2', id_token: idToken('me@gmail.com') } }); await signIn({ ...NEW_KEY, clientId: CLIENT_ID.replace('1234567890', '999') }) }],
    ['an app password', async () => { await connectApp('me@gmail.com') }]
  ])('revokes a Google sign-in that %s replaced', async (_name, replace) => {
    await signIn()
    await replace()
    expect(revoked()).toEqual(['rt-1'])
  })

  it('an app-password account that stopped working asks to be reconnected, and is fine again after a new app password', async () => {
    await connectApp('me@gmail.com')
    await connectApp('work@example.com')
    expect(await statuses()).toEqual([['me@gmail.com', 'ok'], ['work@example.com', 'ok']])
    expect(asked).toHaveLength(2) // both just connected: not asked again within a minute

    // The person changed their Google password: Google cancelled that account's app password.
    mail = (email) => (email === 'me@gmail.com' ? { status: 'refused', message: 'no' } : { status: 'ok' })
    now += 61_000
    expect(await statuses()).toEqual([['me@gmail.com', 'needs_sign_in'], ['work@example.com', 'ok']])

    // Offline says nothing new: it stays marked. So does a plain list, however old the last check is.
    mail = () => { throw new Error('offline') }
    now += 61_000
    expect(await statuses()).toEqual([['me@gmail.com', 'needs_sign_in'], ['work@example.com', 'ok']])
    now += 3_600_000
    expect(((await call('extensions.accounts.list', { extensionId: EXT, key: 'accounts' })) as ExtensionAccountsView).accounts[0]!.status).toBe('needs_sign_in')

    mail = (_email, password) => ({ status: password === 'qrstqrstqrstqrst' ? 'ok' : 'refused' })
    const view = await connectApp('me@gmail.com', 'qrstqrstqrstqrst')
    expect(view.accounts[0]).toMatchObject({ email: 'me@gmail.com', status: 'ok', isDefault: true })
    expect(stored().accounts.map((row: any) => [row.email, row.appPassword])).toEqual([['me@gmail.com', 'qrstqrstqrstqrst'], ['work@example.com', GOOD]])
  })

  it('the installed list says what is still missing, which accounts it has and who made it, and windows hear when an account stops or works again', async () => {
    const validated = validateExtensionManifest(gmailManifest({ settings: [
      { ...(gmailManifest().contributes.settings[0]), required: true },
      { key: 'apiKey', label: 'Key', kind: 'secret', required: true },
      { key: 'region', label: 'Region', kind: 'string', required: true },
      { key: 'size', label: 'Size', kind: 'number', required: true, default: 1 },
      { key: 'loud', label: 'Loud', kind: 'boolean', required: true },
      { key: 'note', label: 'Note', kind: 'string' }
    ] }))
    if (!validated.ok) throw new Error(validated.errors.join('\n'))
    record = { ...record, manifest: validated.manifest, source: { kind: 'registry', registryId: 'official' } } as InstalledExtensionRecord
    const listed = async () => (await call('extensions.list', {})).extensions[0]
    expect(await listed()).toMatchObject({ missingSettings: ['accounts', 'apiKey', 'region'], accounts: [], publisherName: 'Mousse' })

    settings = { region: 'eu' }
    await secrets.set(record, 'apiKey', 'k')
    await connectApp('me@gmail.com')
    expect(await listed()).toMatchObject({ missingSettings: [], accounts: [{ email: 'me@gmail.com', status: 'ok' }] })

    now += 61_000
    await statuses()
    expect(statusChanged).not.toHaveBeenCalled()
    mail = () => ({ status: 'refused' })
    now += 61_000
    await statuses()
    expect(statusChanged.mock.calls).toEqual([[EXT]])
    expect((await listed()).accounts[0].status).toBe('needs_sign_in')
    mail = () => ({ status: 'ok' })
    now += 61_000
    await statuses()
    expect(statusChanged).toHaveBeenCalledTimes(2)
  })

  it('a check that began before a reconnect does not mark the account as stopped', async () => {
    await connectApp('me@gmail.com')
    now += 61_000
    let answer!: (value: unknown) => void
    mail = () => new Promise((resolve) => { answer = resolve })
    const checking = statuses()
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    now += 1_000
    mail = () => ({ status: 'ok' })
    await connectApp('me@gmail.com', 'qrstqrstqrstqrst')
    answer({ status: 'refused' })
    expect(await checking).toEqual([['me@gmail.com', 'ok']])
  })

  it.each<[string, { status: number; body: unknown }, string]>([
    ['works', { status: 200, body: { access_token: 'at' } }, 'ok'],
    ['was signed out by Google', { status: 400, body: { error: 'invalid_grant' } }, 'needs_sign_in'],
    ['lost its key', { status: 401, body: { error: 'deleted_client' } }, 'needs_sign_in'],
    ['is blocked by the company', { status: 400, body: { error: 'admin_policy_enforced' } }, 'needs_sign_in'],
    ['could not be asked about', { status: 503, body: {} }, 'ok']
  ])('a Google account that %s', async (_name, answer, status) => {
    await signIn()
    google.tokenAnswer = () => answer
    now += 61_000
    expect(await statuses()).toEqual([['me@gmail.com', status]])
    expect(google.tokenRequests('refresh_token').map((form) => form.get('refresh_token'))).toEqual(['rt-1'])
    // Asked again within the minute: the answer is reused.
    await statuses()
    expect(google.tokenRequests('refresh_token')).toHaveLength(1)
  })

  it('reconnects a Google account with its saved key, only as the same account', async () => {
    await signIn()
    google.tokenAnswer = () => ({ status: 200, body: { refresh_token: 'rt-other', id_token: idToken('other@gmail.com') } })
    const again = await start({ email: 'me@gmail.com' })
    expect(new URL(again.authUrl).searchParams.get('login_hint')).toBe('me@gmail.com')
    expect(new URL(again.authUrl).searchParams.get('client_id')).toBe(CLIENT_ID)
    await browserReturns(again.authUrl, { code: 'c' })
    await expect(finish(again.attemptId)).rejects.toMatchObject({ code: 'wrong_account' })
    expect(stored().accounts[0].refreshToken).toBe('rt-1')
    expect(revoked()).toEqual(['rt-other'])

    google.tokenAnswer = () => ({ status: 200, body: { refresh_token: 'rt-new', id_token: idToken('me@gmail.com') } })
    await signIn({ email: 'me@gmail.com' })
    expect(google.tokenRequests('authorization_code').at(-1)!.get('client_secret')).toBe(CLIENT_SECRET)
    expect(stored().accounts[0]).toMatchObject({ email: 'me@gmail.com', refreshToken: 'rt-new' })
    expect(revoked()).toEqual(['rt-other'])
  })

  it('keeps the accounts value away from plain secret writes', async () => {
    await expect(call('extensions.setSecret', { extensionId: EXT, slot: 'accounts', value: '{"v":1}' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('extensions.deleteSecret', { extensionId: EXT, slot: 'accounts' })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it("expands ${secret:accounts} in the extension server's env to the stored JSON", async () => {
    await signIn()
    const server = record.manifest.contributes!.mcpServers![0]! as { env?: Record<string, string> }
    const { env, missingSecrets } = resolveExtensionServerEnv(server.env, {
      extensionId: EXT,
      extensionRoot: '/ext',
      declaredSecretSlots: declaredSecretSlots(record),
      resolveSecret: (name) => secrets.read(name)
    })
    expect(missingSecrets).toEqual([])
    expect(JSON.parse(env.GMAIL_ACCOUNTS!)).toEqual(stored())
    expect(JSON.parse(env.GMAIL_ACCOUNTS!).accounts[0].refreshToken).toBe('rt-1')
  })

  function existsRefs(): boolean {
    try { return stored() !== undefined } catch { return false }
  }
})
