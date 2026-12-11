/**
 * An extension's `accounts` setting: the people's accounts it may use, kept as one JSON profile secret
 * (`ext.<extensionId>.<key>`, `ExtensionAccountsSecret`) that the extension reads through `${secret:<key>}`.
 *
 * Google accounts sign in with the installed-app loopback flow (RFC 8252): each account brings its own Desktop app key
 * (a Personal-mode OAuth client the person made), Mousse listens on 127.0.0.1 on a free port, opens Google's consent
 * page (the window opens the address this returns), and trades the code for a refresh token with PKCE. Tokens, client
 * secrets and app passwords never leave this module except into the secret store: not in answers, logs or errors.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { checkGoogleKey, normalizeAccountEmail, normalizeAppPassword } from '../../shared/extensions/accountKeys'
import { extensionSecretName } from '../../shared/extensions/manifest'
import type {
  ExtensionAccountRow,
  ExtensionAccountsSecret,
  ExtensionAccountsSpec,
  ExtensionAccountsView,
  ExtensionGoogleSignInStartRequest,
  ExtensionSettingContribution,
  ExtensionStoredAccount,
  InstalledExtensionRecord
} from '../../shared/extensions/types'
import type { ExtensionSecrets } from './extensionSecrets'

export class ExtensionAccountError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ExtensionAccountError'
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The stored JSON
// ---------------------------------------------------------------------------------------------------------------------

const empty = (): ExtensionAccountsSecret => ({ v: 1, accounts: [] })

const isText = (value: unknown, max = 8192): value is string => typeof value === 'string' && value.length > 0 && value.length <= max

function storedAccount(value: unknown): ExtensionStoredAccount | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  const email = typeof row.email === 'string' ? normalizeAccountEmail(row.email) : undefined
  const addedAt = isText(row.addedAt, 64) ? row.addedAt : new Date(0).toISOString()
  if (!email) return undefined
  if (row.method === 'google' && isText(row.clientId) && isText(row.clientSecret) && isText(row.refreshToken)) {
    const scopes = Array.isArray(row.scopes) ? row.scopes.filter((scope): scope is string => isText(scope, 512)) : []
    return { email, method: 'google', clientId: row.clientId, clientSecret: row.clientSecret, refreshToken: row.refreshToken, scopes, addedAt }
  }
  if (row.method === 'app-password' && isText(row.appPassword, 64)) return { email, method: 'app-password', appPassword: row.appPassword, addedAt }
  return undefined
}

/** Reads a stored value; anything unreadable counts as no accounts. Emails end up unique and `default` valid. */
export function parseAccountsSecret(raw: string | undefined): ExtensionAccountsSecret {
  if (!raw) return empty()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return empty()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty()
  const value = parsed as Record<string, unknown>
  const accounts: ExtensionStoredAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    const account = storedAccount(item)
    if (account && !accounts.some((existing) => existing.email === account.email)) accounts.push(account)
  }
  return withValidDefault({ v: 1, ...(typeof value.default === 'string' ? { default: value.default.toLowerCase() } : {}), accounts })
}

function withValidDefault(secret: ExtensionAccountsSecret): ExtensionAccountsSecret {
  const { default: current, ...rest } = secret
  const fallback = secret.accounts[0]?.email
  const next = current && secret.accounts.some((account) => account.email === current) ? current : fallback
  return next ? { v: 1, default: next, accounts: rest.accounts } : { v: 1, accounts: rest.accounts }
}

/** Adds an account, or replaces the one with the same email (keeping when it was first added). The first is default. */
export function upsertAccount(secret: ExtensionAccountsSecret, account: ExtensionStoredAccount): ExtensionAccountsSecret {
  const existing = secret.accounts.find((row) => row.email === account.email)
  const next = existing ? { ...account, addedAt: existing.addedAt } : account
  const accounts = existing ? secret.accounts.map((row) => (row.email === account.email ? next : row)) : [...secret.accounts, next]
  return withValidDefault({ ...secret, accounts })
}

/** Removes an account; when it was the default, the first remaining account becomes the default. */
export function removeAccount(secret: ExtensionAccountsSecret, email: string): ExtensionAccountsSecret {
  return withValidDefault({ ...secret, accounts: secret.accounts.filter((row) => row.email !== email) })
}

export function setDefaultAccount(secret: ExtensionAccountsSecret, email: string): ExtensionAccountsSecret {
  if (!secret.accounts.some((row) => row.email === email)) throw new ExtensionAccountError('account_not_found', `${email} isn't connected.`)
  return { ...secret, default: email }
}

// ---------------------------------------------------------------------------------------------------------------------
// Google's answers, in plain words
// ---------------------------------------------------------------------------------------------------------------------

export const GOOGLE_ENDPOINTS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke'
} as const

export type GoogleEndpoints = { auth: string; token: string; revoke: string }

export const NO_ANSWER_MESSAGE = 'No answer from Google. Make sure you signed in with the same Google account that made the key: a Personal key works only for that account.'

/** A Google OAuth error code (from the redirect or the token endpoint) as a sentence a person can act on. */
export function googleErrorMessage(code: string): string {
  switch (code) {
    case 'access_denied':
      return 'Sign-in was cancelled.'
    case 'invalid_client':
    case 'unauthorized_client':
    case 'deleted_client':
      return 'Google didn\'t accept this client ID or secret. Check you copied both from the same key.'
    case 'redirect_uri_mismatch':
      return 'This key isn\'t a Desktop app key.'
    case 'org_internal':
    case 'admin_policy_enforced':
      return 'Your Google Workspace admin blocks this app. Use an app password instead, or ask your admin.'
    case 'invalid_grant':
      return 'Google no longer accepts this sign-in. Sign in again.'
    default:
      return `Google didn't complete the sign-in (${code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'unknown error'}).`
  }
}

/** The `email` claim of an ID token straight from Google's token endpoint (over TLS, so its signature isn't checked). */
export function emailFromIdToken(idToken: unknown): string | undefined {
  if (typeof idToken !== 'string') return undefined
  const payload = idToken.split('.')[1]
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: unknown }
    return typeof claims.email === 'string' ? normalizeAccountEmail(claims.email) : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------------------------------

export type GoogleAccountStatus = NonNullable<ExtensionAccountRow['status']>

interface SignInAttempt {
  attemptId: string
  extensionId: string
  controller: AbortController
  result: Promise<{ email: string }>
}

export interface ExtensionAccountsOptions {
  secrets: ExtensionSecrets
  /** The current installed record, read again before each write (the extension may be gone by then). */
  getRecord: (extensionId: string) => InstalledExtensionRecord | undefined
  /** Restarts the extension's servers and tells windows (`changed('settings', [extensionId])`). */
  changed: (extensionId: string) => Promise<void>
  endpoints?: GoogleEndpoints
  fetch?: typeof fetch
  /** How long a sign-in waits for the browser to come back. */
  signInTimeoutMs?: number
  /** How long one status check is reused. */
  statusCacheMs?: number
  now?: () => number
}

const SIGN_IN_TIMEOUT_MS = 5 * 60_000
const STATUS_CACHE_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000

/** The `accounts` setting `key` of `record`, or an error naming why it can't be used. */
export function accountsSetting(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, key: string): ExtensionSettingContribution & { accounts: ExtensionAccountsSpec } {
  const setting = (record.manifest.contributes?.settings ?? []).find((item) => item.key === key)
  if (!setting || setting.kind !== 'accounts' || !setting.accounts) throw new ExtensionAccountError('not_accounts_setting', `${record.extensionId} has no accounts setting named '${key}'.`)
  return setting as ExtensionSettingContribution & { accounts: ExtensionAccountsSpec }
}

export class ExtensionAccounts {
  private readonly endpoints: GoogleEndpoints
  private readonly fetch: typeof fetch
  private readonly attempts = new Map<string, SignInAttempt>()
  private readonly statusCache = new Map<string, { at: number; statuses: Record<string, GoogleAccountStatus> }>()

  constructor(private readonly options: ExtensionAccountsOptions) {
    this.endpoints = options.endpoints ?? GOOGLE_ENDPOINTS
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init))
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private read(record: Pick<InstalledExtensionRecord, 'extensionId'>, key: string): ExtensionAccountsSecret {
    return parseAccountsSecret(this.options.secrets.read(extensionSecretName(record.extensionId, key)))
  }

  private async write(extensionId: string, key: string, update: (current: ExtensionAccountsSecret) => ExtensionAccountsSecret): Promise<void> {
    const record = this.options.getRecord(extensionId)
    if (!record) throw new ExtensionAccountError('not_installed', `${extensionId} is not installed.`)
    accountsSetting(record, key)
    const next = update(this.read(record, key))
    if (next.accounts.length === 0) this.options.secrets.delete(record, key)
    else this.options.secrets.set(record, key, JSON.stringify(next))
    await this.options.changed(extensionId)
  }

  /** Updates one account's cached status after a sign-in (`ok`) or a sign-out (gone). */
  private markStatus(extensionId: string, key: string, email: string, status: GoogleAccountStatus | undefined): void {
    const cached = this.statusCache.get(`${extensionId}\u0000${key}`)
    if (!cached) return
    const { [email]: _previous, ...rest } = cached.statuses
    cached.statuses = status ? { ...rest, [email]: status } : rest
  }

  /** The accounts without anything secret, with the last status check when one is fresh. */
  view(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, key: string): ExtensionAccountsView {
    accountsSetting(record, key)
    const secret = this.read(record, key)
    const cached = this.statusCache.get(`${record.extensionId}\u0000${key}`)
    const statuses = cached && this.now() - cached.at < (this.options.statusCacheMs ?? STATUS_CACHE_MS) ? cached.statuses : {}
    return {
      extensionId: record.extensionId,
      key,
      accounts: secret.accounts.map((account) => ({
        email: account.email,
        method: account.method,
        isDefault: account.email === secret.default,
        addedAt: account.addedAt,
        // A status is Google's answer about a Google sign-in: an account now on an app password has none.
        ...(account.method === 'google' && statuses[account.email] ? { status: statuses[account.email] } : {})
      }))
    }
  }

  /** Tries a token refresh for each Google account (reused for a minute) and returns the view with each status. */
  async checkStatus(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, key: string): Promise<ExtensionAccountsView> {
    accountsSetting(record, key)
    const cacheKey = `${record.extensionId}\u0000${key}`
    const cached = this.statusCache.get(cacheKey)
    if (!cached || this.now() - cached.at >= (this.options.statusCacheMs ?? STATUS_CACHE_MS)) {
      const secret = this.read(record, key)
      const entries = await Promise.all(secret.accounts.flatMap((account) => (account.method === 'google' ? [this.refreshStatus(account).then((status) => [account.email, status] as const)] : [])))
      this.statusCache.set(cacheKey, { at: this.now(), statuses: Object.fromEntries(entries) })
    }
    return this.view(record, key)
  }

  private async refreshStatus(account: Extract<ExtensionStoredAccount, { method: 'google' }>): Promise<GoogleAccountStatus> {
    try {
      const response = await this.post(this.endpoints.token, {
        grant_type: 'refresh_token',
        refresh_token: account.refreshToken,
        client_id: account.clientId,
        client_secret: account.clientSecret
      })
      if (response.ok) return 'ok'
      const error = await googleErrorCode(response)
      if (['invalid_grant', 'invalid_client', 'unauthorized_client', 'deleted_client'].includes(error ?? '')) return 'needs_sign_in'
      return 'unreachable'
    } catch {
      return 'unreachable'
    }
  }

  async addAppPassword(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, key: string, rawEmail: string, rawPassword: string): Promise<ExtensionAccountsView> {
    if (!accountsSetting(record, key).accounts.appPassword) throw new ExtensionAccountError('not_supported', 'This extension doesn\'t take app passwords.')
    const email = normalizeAccountEmail(rawEmail)
    if (!email) throw new ExtensionAccountError('invalid_email', 'Enter the email address of the Google account.')
    const appPassword = normalizeAppPassword(rawPassword)
    if (!appPassword) throw new ExtensionAccountError('invalid_app_password', 'An app password is 16 letters.')
    await this.write(record.extensionId, key, (current) => upsertAccount(current, { email, method: 'app-password', appPassword, addedAt: new Date(this.now()).toISOString() }))
    return this.view(record, key)
  }

  async setDefault(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, key: string, rawEmail: string): Promise<ExtensionAccountsView> {
    const email = rawEmail.trim().toLowerCase()
    await this.write(record.extensionId, key, (current) => setDefaultAccount(current, email))
    return this.view(record, key)
  }

  /** Signs an account out: removes it, then asks Google to revoke its refresh token (best effort). */
  async remove(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, key: string, rawEmail: string): Promise<ExtensionAccountsView> {
    const email = rawEmail.trim().toLowerCase()
    const removed = this.read(record, key).accounts.find((account) => account.email === email)
    if (!removed) throw new ExtensionAccountError('account_not_found', `${email} isn't connected.`)
    await this.write(record.extensionId, key, (current) => removeAccount(current, email))
    this.markStatus(record.extensionId, key, email, undefined)
    if (removed.method === 'google') await this.post(this.endpoints.revoke, { token: removed.refreshToken }).catch(() => undefined)
    return this.view(record, key)
  }

  /**
   * Starts Sign in with Google: checks the key, listens on 127.0.0.1, and returns Google's consent page address for
   * the window to open. A new start for the same extension cancels the one before it. `finishGoogleSignIn` waits.
   */
  async startGoogleSignIn(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, request: ExtensionGoogleSignInStartRequest): Promise<{ attemptId: string; authUrl: string }> {
    const spec = accountsSetting(record, request.key).accounts.google
    if (!spec) throw new ExtensionAccountError('not_supported', 'This extension doesn\'t sign in with Google.')
    let clientId: string
    let clientSecret: string
    let expectedEmail: string | undefined
    if (request.email !== undefined) {
      expectedEmail = request.email.trim().toLowerCase()
      const account = this.read(record, request.key).accounts.find((row) => row.email === expectedEmail)
      if (!account || account.method !== 'google') throw new ExtensionAccountError('account_not_found', `${expectedEmail} isn't connected with Google.`)
      clientId = account.clientId
      clientSecret = account.clientSecret
    } else {
      const key = checkGoogleKey({ keyJson: request.keyJson, clientId: request.clientId, clientSecret: request.clientSecret })
      if (!key.ok) throw new ExtensionAccountError('invalid_key', key.message)
      clientId = key.clientId
      clientSecret = key.clientSecret
    }

    this.cancelGoogleSignIn(record.extensionId)
    const controller = new AbortController()
    const scopes = [...new Set([...spec.scopes, 'openid', 'email'])]
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const callback = await listenForCallback(state, controller.signal)
    const redirectUri = `http://127.0.0.1:${callback.port}`
    const authUrl = new URL(this.endpoints.auth)
    authUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      ...(expectedEmail ? { login_hint: expectedEmail } : {})
    }).toString()

    const timer = setTimeout(() => controller.abort(new ExtensionAccountError('timed_out', NO_ANSWER_MESSAGE)), this.options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS)
    const attempt: SignInAttempt = {
      attemptId: randomUUID(),
      extensionId: record.extensionId,
      controller,
      result: (async () => {
        try {
          const code = await callback.code
          const tokens = await this.exchange({ code, clientId, clientSecret, redirectUri, verifier }, controller.signal)
          const email = emailFromIdToken(tokens.id_token)
          if (!email) throw new ExtensionAccountError('no_email', 'Google didn\'t say which account signed in. Try again.')
          if (expectedEmail && email !== expectedEmail) throw new ExtensionAccountError('wrong_account', `You signed in as ${email}. Sign in as ${expectedEmail} instead.`)
          if (controller.signal.aborted) throw abortReason(controller.signal)
          const granted = typeof tokens.scope === 'string' && tokens.scope.trim() ? tokens.scope.trim().split(/\s+/) : scopes
          await this.write(record.extensionId, request.key, (current) => upsertAccount(current, {
            email,
            method: 'google',
            clientId,
            clientSecret,
            refreshToken: tokens.refresh_token,
            scopes: granted,
            addedAt: new Date(this.now()).toISOString()
          }))
          this.markStatus(record.extensionId, request.key, email, 'ok')
          return { email }
        } finally {
          clearTimeout(timer)
          callback.close()
        }
      })()
    }
    void attempt.result.catch(() => undefined)
    this.attempts.set(record.extensionId, attempt)
    return { attemptId: attempt.attemptId, authUrl: authUrl.toString() }
  }

  /** Waits for the sign-in `startGoogleSignIn` began and returns the account it added. */
  async finishGoogleSignIn(extensionId: string, attemptId: string): Promise<{ email: string }> {
    const attempt = this.attempts.get(extensionId)
    if (!attempt || attempt.attemptId !== attemptId) throw new ExtensionAccountError('sign_in_not_running', 'This sign-in has ended. Start it again.')
    // Kept until read, so an answer that came back before this call is not lost.
    try {
      return await attempt.result
    } finally {
      if (this.attempts.get(extensionId) === attempt) this.attempts.delete(extensionId)
    }
  }

  cancelGoogleSignIn(extensionId: string): boolean {
    const attempt = this.attempts.get(extensionId)
    if (!attempt) return false
    attempt.controller.abort(new ExtensionAccountError('cancelled', 'Sign-in was cancelled.'))
    this.attempts.delete(extensionId)
    return true
  }

  /** Ends every sign-in (the daemon is stopping). */
  dispose(): void {
    for (const extensionId of [...this.attempts.keys()]) this.cancelGoogleSignIn(extensionId)
  }

  private async exchange(input: { code: string; clientId: string; clientSecret: string; redirectUri: string; verifier: string }, signal: AbortSignal): Promise<{ refresh_token: string; id_token?: unknown; scope?: unknown }> {
    let response: Response
    try {
      response = await this.post(this.endpoints.token, {
        grant_type: 'authorization_code',
        code: input.code,
        client_id: input.clientId,
        client_secret: input.clientSecret,
        redirect_uri: input.redirectUri,
        code_verifier: input.verifier
      }, signal)
    } catch (error) {
      if (signal.aborted) throw abortReason(signal)
      if (error instanceof ExtensionAccountError) throw error
      throw new ExtensionAccountError('unreachable', 'Couldn\'t reach Google. Check your connection and try again.')
    }
    if (!response.ok) {
      const code = await googleErrorCode(response)
      throw new ExtensionAccountError(code ?? 'token_failed', googleErrorMessage(code ?? `http_${response.status}`))
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (typeof body.refresh_token !== 'string' || !body.refresh_token) {
      throw new ExtensionAccountError('no_refresh_token', 'Google didn\'t give Mousse a lasting sign-in. Try again.')
    }
    return body as { refresh_token: string; id_token?: unknown; scope?: unknown }
  }

  private async post(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    return this.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
  }
}

async function googleErrorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined
  const error = body?.error
  if (typeof error === 'string') return error
  // Some endpoints answer `{ error: { status, message } }`.
  if (error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'string') return String((error as { status: string }).status).toLowerCase()
  return undefined
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof ExtensionAccountError ? signal.reason : new ExtensionAccountError('cancelled', 'Sign-in was cancelled.')
}

const page = (text: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Mousse</title></head><body style="font-family:system-ui,sans-serif;margin:48px"><p>${text}</p></body></html>`

/**
 * Listens on 127.0.0.1 at a free port for Google's redirect. Only a request carrying this sign-in's `state` settles it;
 * anything else (an old tab, another app) gets an error page and the sign-in keeps waiting.
 */
async function listenForCallback(state: string, signal: AbortSignal): Promise<{ port: number; code: Promise<string>; close: () => void }> {
  let settle!: { resolve: (code: string) => void; reject: (error: Error) => void }
  const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
  void code.catch(() => undefined)
  let done = false
  const finish = (outcome: { code: string } | { error: Error }): void => {
    if (done) return
    done = true
    if ('code' in outcome) settle.resolve(outcome.code)
    else settle.reject(outcome.error)
  }
  const server: Server = createServer((req, res) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      // Any local program can reach this port: a request target `new URL` can't read gets 400, never a thrown error.
      res.writeHead(400).end()
      return
    }
    if (req.method !== 'GET' || url.pathname !== '/') {
      res.writeHead(404).end()
      return
    }
    if (done || url.searchParams.get('state') !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('This sign-in link is out of date. Go back to Mousse and start the sign-in again.'))
      return
    }
    const error = url.searchParams.get('error')
    const received = url.searchParams.get('code')
    if (error || !received) {
      const message = googleErrorMessage(error ?? 'no_code')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page(`${message} You can close this tab.`))
      finish({ error: new ExtensionAccountError(error ?? 'no_code', message) })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Signed in. You can close this tab and go back to Mousse.'))
    finish({ code: received })
  })
  const close = (): void => {
    server.closeAllConnections?.()
    server.close()
  }
  const onAbort = (): void => {
    finish({ error: abortReason(signal) })
    close()
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  return {
    port: (server.address() as AddressInfo).port,
    code,
    close: () => {
      signal.removeEventListener('abort', onAbort)
      close()
    }
  }
}
