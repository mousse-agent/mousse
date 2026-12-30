/**
 * An extension's `accounts` setting: the people's accounts it may use, kept as one JSON profile secret
 * (`ext.<extensionId>.<key>`, `ExtensionAccountsSecret`) that the extension reads through `${secret:<key>}`.
 *
 * Google accounts sign in with the installed-app loopback flow (RFC 8252): each account brings its own Desktop app key
 * (a Personal-mode OAuth client the person made), Mousse listens on 127.0.0.1 on a free port, opens Google's consent
 * page (the window opens the address this returns), and trades the code for a refresh token with PKCE. An app password
 * is tried by the extension itself before it is saved. Tokens, client secrets and app passwords leave this module only
 * for the secret store, Google and that extension: never in answers, logs or errors.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { checkGoogleKey, normalizeAccountEmail, normalizeAppPassword } from '../../shared/extensions/accountKeys'
import { extensionSecretName, serverReadingSecret } from '../../shared/extensions/manifest'
import type {
  ExtensionAccountCheck,
  ExtensionAccountRow,
  ExtensionAccountsSecret,
  ExtensionAccountsSpec,
  ExtensionAccountsView,
  ExtensionAppPasswordRequest,
  ExtensionGoogleSignInStartRequest,
  ExtensionSettingContribution,
  ExtensionStoredAccount,
  InstalledExtensionRecord
} from '../../shared/extensions/types'
import { logWarn } from '../log/diag'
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

/** The stored value with only the accounts `emails` names; the first that is left is the default when the default isn't. */
export function onlyAccounts(raw: string | undefined, emails: readonly string[]): string | undefined {
  const secret = parseAccountsSecret(raw)
  const accounts = secret.accounts.filter((row) => emails.includes(row.email))
  return accounts.length ? JSON.stringify(withValidDefault({ ...secret, accounts })) : undefined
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

export const NO_ANSWER_MESSAGE = 'No answer from Google. Sign in with the account that made the key. If Google says the app is blocked, ask your company\'s IT to allow it.'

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
      return 'This key only works inside the company that made it. Make the key with the account you want to connect.'
    case 'admin_policy_enforced':
      return 'Your company\'s IT blocks this app. Ask them to allow it.'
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

export type AccountStatus = NonNullable<ExtensionAccountRow['status']>
type GoogleAccount = Extract<ExtensionStoredAccount, { method: 'google' }>
type Installed = Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>

/** One try at connecting an account: a Google sign-in or an app-password check. At most one runs per extension. */
interface ConnectAttempt {
  attemptId: string
  extensionId: string
  controller: AbortController
  /** Google only: settles once the browser came back and the account is saved. */
  result?: Promise<{ email: string }>
  /** Google only, with the browser on another computer: takes the code that came back there. */
  answer?: (code: string) => void
}

/** A person signs in from another computer: that one listens for its browser, on this port of its own loopback, for this state. */
export interface GoogleSignInCallback {
  port: number
  state: string
}

export interface ExtensionAccountsOptions {
  secrets: ExtensionSecrets
  /** The current installed record, read again before each write (the extension may be gone by then). */
  getRecord: (extensionId: string) => InstalledExtensionRecord | undefined
  /** Whether the extension runs now. Accounts are added only while it does, so none is written back during an uninstall. */
  isActive?: (record: InstalledExtensionRecord) => boolean
  /** Sends `EXTENSION_ACCOUNT_CHECK_METHOD` to one of the extension's own servers and returns its answer. */
  askExtension: (extensionId: string, serverId: string, params: { key: string; account: ExtensionStoredAccount }, signal: AbortSignal) => Promise<unknown>
  /** Restarts the extension's servers and tells windows (`changed('settings', [extensionId])`). */
  changed: (extensionId: string) => Promise<void>
  /** Takes a disconnected account from everyone it was chosen for, so connecting it again gives it to nobody. */
  forgetChoice?: (extensionId: string, email: string) => Promise<void>
  /** Tells windows that an account stopped working, or works again. */
  statusChanged?: (extensionId: string) => void
  endpoints?: GoogleEndpoints
  fetch?: typeof fetch
  /** How long a sign-in waits for the browser to come back. */
  signInTimeoutMs?: number
  /** How long one status check is reused. */
  statusCacheMs?: number
  now?: () => number
}

export const SIGN_IN_TIMEOUT_MS = 5 * 60_000
const STATUS_CACHE_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000
/** One account check, with the time the extension's server may take to start. */
const CHECK_TIMEOUT_MS = 45_000
const REFUSED_MESSAGE = 'This email and app password were not accepted.'
const NOT_CHECKED_MESSAGE = 'Couldn\'t check this account. Try again.'

/** The `accounts` setting `key` of `record`, or an error naming why it can't be used. */
export function accountsSetting(record: Installed, key: string): ExtensionSettingContribution & { accounts: ExtensionAccountsSpec } {
  const setting = (record.manifest.contributes?.settings ?? []).find((item) => item.key === key)
  if (!setting || setting.kind !== 'accounts' || !setting.accounts) throw new ExtensionAccountError('not_accounts_setting', `${record.extensionId} has no accounts setting named '${key}'.`)
  return setting as ExtensionSettingContribution & { accounts: ExtensionAccountsSpec }
}

export class ExtensionAccounts {
  private readonly endpoints: GoogleEndpoints
  private readonly fetch: typeof fetch
  private readonly attempts = new Map<string, ConnectAttempt>()
  /** The last answer about each account, and when that check began. */
  private readonly statuses = new Map<string, { at: number; status: AccountStatus }>()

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

  /** The installed record while accounts can be added to it. */
  private runningRecord(extensionId: string): InstalledExtensionRecord {
    const record = this.options.getRecord(extensionId)
    if (!record) throw new ExtensionAccountError('not_installed', `${extensionId} is not installed.`)
    if (this.options.isActive?.(record) === false) throw new ExtensionAccountError('not_running', `Turn ${record.manifest.name} on first.`)
    return record
  }

  private async write(record: Installed, key: string, update: (current: ExtensionAccountsSecret) => ExtensionAccountsSecret): Promise<void> {
    accountsSetting(record, key)
    const before = this.read(record, key)
    const next = update(before)
    if (next.accounts.length === 0) this.options.secrets.delete(record, key)
    else this.options.secrets.set(record, key, JSON.stringify(next))
    // The change is saved: a server that wouldn't restart must not read as a failed change, nor skip the revoke below.
    await this.options.changed(record.extensionId).catch(() => logWarn('ExtensionAccounts', `${record.extensionId} could not be restarted after its accounts changed`))
    for (const account of before.accounts) if (account.method === 'google') await this.revokeUnlessUsed(record, key, account)
  }

  /** Asks Google to end a sign-in Mousse dropped (best effort), unless a saved account still uses it or its grant. */
  private async revokeUnlessUsed(record: Installed, key: string, dropped: Pick<GoogleAccount, 'clientId' | 'refreshToken'> & { email?: string }): Promise<void> {
    // Google ends the whole grant of an account and a key, not one token: another token of the same pair keeps it.
    const used = this.read(record, key).accounts.some((account) =>
      account.method === 'google' && account.clientId === dropped.clientId && (dropped.email === undefined || account.email === dropped.email))
    if (!used) await this.revoke(dropped.refreshToken)
  }

  /** The extension is uninstalled with its data: deletes all it stored and asks Google to end its sign-ins, waiting for neither answer. */
  forget(extensionId: string): void {
    for (const value of this.options.secrets.takeAll(extensionId)) {
      for (const account of parseAccountsSecret(value).accounts) if (account.method === 'google') void this.revoke(account.refreshToken)
    }
  }

  private async revoke(token: string): Promise<void> {
    await this.post(this.endpoints.revoke, { token }).catch(() => undefined)
  }

  private statusKey(extensionId: string, key: string, email: string): string {
    return [extensionId, key, email].join('\u0000')
  }

  /** Keeps a check's answer, unless the account was connected again after that check began. */
  private setStatus(id: string, status: AccountStatus, at: number): void {
    const known = this.statuses.get(id)
    if (known && known.at > at) return
    // Not reaching Google says nothing new about the account.
    this.statuses.set(id, { at, status: status === 'unreachable' && known ? known.status : status })
  }

  /** The accounts without anything secret, each with the last answer about it. */
  view(record: Installed, key: string): ExtensionAccountsView {
    accountsSetting(record, key)
    const secret = this.read(record, key)
    return {
      extensionId: record.extensionId,
      key,
      accounts: secret.accounts.map((account) => {
        const status = this.statuses.get(this.statusKey(record.extensionId, key, account.email))?.status
        return { email: account.email, method: account.method, isDefault: account.email === secret.default, addedAt: account.addedAt, ...(status ? { status } : {}) }
      })
    }
  }

  /** Asks whether each account still works (an answer is reused for a minute) and returns the view with each status. */
  async checkStatus(record: Installed, key: string): Promise<ExtensionAccountsView> {
    accountsSetting(record, key)
    const at = this.now()
    const stopped = () => this.view(record, key).accounts.filter((account) => account.status === 'needs_sign_in').map((account) => account.email).join()
    const before = stopped()
    await Promise.all(this.read(record, key).accounts.map(async (account) => {
      const id = this.statusKey(record.extensionId, key, account.email)
      const known = this.statuses.get(id)
      if (known && at - known.at < (this.options.statusCacheMs ?? STATUS_CACHE_MS)) return
      const status = account.method === 'google' ? await this.refreshStatus(account) : (await this.checkAccount(record, key, account)).status
      this.setStatus(id, status === 'refused' ? 'needs_sign_in' : status, at)
    }))
    if (stopped() !== before) this.options.statusChanged?.(record.extensionId)
    return this.view(record, key)
  }

  private async refreshStatus(account: GoogleAccount): Promise<AccountStatus> {
    try {
      const response = await this.post(this.endpoints.token, {
        grant_type: 'refresh_token',
        refresh_token: account.refreshToken,
        client_id: account.clientId,
        client_secret: account.clientSecret
      })
      if (response.ok) return 'ok'
      const error = await googleErrorCode(response)
      if (['invalid_grant', 'invalid_client', 'unauthorized_client', 'deleted_client', 'admin_policy_enforced'].includes(error ?? '')) return 'needs_sign_in'
      return 'unreachable'
    } catch {
      return 'unreachable'
    }
  }

  /** Has the extension try an app-password account. Only it knows the mail service, so its one line is what people read. */
  private async checkAccount(record: Installed, key: string, account: Extract<ExtensionStoredAccount, { method: 'app-password' }>, signal?: AbortSignal): Promise<ExtensionAccountCheck> {
    const serverId = serverReadingSecret(record.manifest.contributes?.mcpServers, key)
    const limit = AbortSignal.timeout(CHECK_TIMEOUT_MS)
    let answer: Partial<ExtensionAccountCheck> | undefined
    try {
      if (serverId) answer = await this.options.askExtension(record.extensionId, serverId, { key, account }, signal ? AbortSignal.any([signal, limit]) : limit) as typeof answer
    } catch {
      // The server didn't start, didn't answer or doesn't know the request; its error may quote it, so it goes nowhere.
    }
    if (answer?.status === 'ok') return { status: 'ok' }
    const said = typeof answer?.message === 'string' ? answer.message.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
    const message = said && !said.includes(account.appPassword) ? said : undefined
    return answer?.status === 'refused' ? { status: 'refused', message: message ?? REFUSED_MESSAGE } : { status: 'unreachable', message: message ?? NOT_CHECKED_MESSAGE }
  }

  /** Connects an account by app password: the extension tries it first, and only a working one is saved. */
  async connectAppPassword(request: ExtensionAppPasswordRequest): Promise<ExtensionAccountsView> {
    const record = this.runningRecord(request.extensionId)
    const { key } = request
    if (!accountsSetting(record, key).accounts.appPassword) throw new ExtensionAccountError('not_supported', 'This extension doesn\'t take app passwords.')
    const email = normalizeAccountEmail(request.email)
    if (!email) throw new ExtensionAccountError('invalid_email', 'Enter the whole email address.')
    const appPassword = normalizeAppPassword(request.appPassword)
    if (!appPassword) throw new ExtensionAccountError('invalid_app_password', 'An app password is 16 letters. It isn\'t your Google password.')
    const attempt = this.begin(record.extensionId, request.attemptId)
    const { signal } = attempt.controller
    try {
      const account = { email, method: 'app-password' as const, appPassword, addedAt: new Date(this.now()).toISOString() }
      const checked = await this.checkAccount(record, key, account, signal)
      if (signal.aborted) throw abortReason(signal)
      if (checked.status !== 'ok') throw new ExtensionAccountError(`account_${checked.status}`, checked.message ?? NOT_CHECKED_MESSAGE)
      await this.save(record.extensionId, key, account)
      return this.view(record, key)
    } finally {
      this.end(attempt)
    }
  }

  /** Saves an account that was just shown to work. */
  private async save(extensionId: string, key: string, account: ExtensionStoredAccount): Promise<void> {
    const record = this.runningRecord(extensionId)
    this.statuses.set(this.statusKey(extensionId, key, account.email), { at: this.now(), status: 'ok' })
    await this.write(record, key, (current) => upsertAccount(current, account))
  }

  async setDefault(record: Installed, key: string, rawEmail: string): Promise<ExtensionAccountsView> {
    const email = rawEmail.trim().toLowerCase()
    await this.write(record, key, (current) => setDefaultAccount(current, email))
    return this.view(record, key)
  }

  /** Disconnects an account; a Google sign-in is revoked with it. */
  async remove(record: Installed, key: string, rawEmail: string): Promise<ExtensionAccountsView> {
    const email = rawEmail.trim().toLowerCase()
    if (!this.read(record, key).accounts.some((account) => account.email === email)) throw new ExtensionAccountError('account_not_found', `${email} isn't connected.`)
    this.statuses.delete(this.statusKey(record.extensionId, key, email))
    await this.options.forgetChoice?.(record.extensionId, email)
    await this.write(record, key, (current) => removeAccount(current, email))
    return this.view(record, key)
  }

  /**
   * Starts Sign in with Google: checks the key, listens on 127.0.0.1, and returns Google's consent page address for
   * the window to open. A new start for the same extension cancels the one before it. `finishGoogleSignIn` waits.
   * With `elsewhere`, another computer listens instead and brings the code (`answerGoogleSignIn`).
   */
  async startGoogleSignIn(request: ExtensionGoogleSignInStartRequest, elsewhere?: GoogleSignInCallback): Promise<{ authUrl: string }> {
    const record = this.runningRecord(request.extensionId)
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

    // Known from here on, so a cancel or a second start that comes before the listener is up still ends this one.
    const attempt = this.begin(record.extensionId, request.attemptId)
    const { controller } = attempt
    const scopes = [...new Set([...spec.scopes, 'openid', 'email'])]
    const state = elsewhere?.state ?? randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    let callback: Awaited<ReturnType<typeof listenForGoogle>>
    try {
      callback = elsewhere ? answeredElsewhere(elsewhere.port, attempt) : await listenForGoogle(state, controller.signal)
    } catch (error) {
      this.end(attempt)
      throw error
    }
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
    attempt.result = (async () => {
      try {
        const code = await callback.code
        const tokens = await this.exchange({ code, clientId, clientSecret, redirectUri, verifier }, controller.signal)
        const email = emailFromIdToken(tokens.id_token)
        let saved = false
        try {
          if (!email) throw new ExtensionAccountError('no_email', 'Google didn\'t say which account signed in. Try again.')
          if (expectedEmail && email !== expectedEmail) throw new ExtensionAccountError('wrong_account', `You signed in as ${email}. Sign in as ${expectedEmail} instead.`)
          const granted = typeof tokens.scope === 'string' && tokens.scope.trim() ? tokens.scope.trim().split(/\s+/) : scopes
          if (spec.scopes.some((scope) => !granted.includes(scope))) throw new ExtensionAccountError('missing_access', 'Google didn\'t give all the access this needs. Sign in again and allow everything it asks for.')
          if (controller.signal.aborted) throw abortReason(controller.signal)
          await this.save(record.extensionId, request.key, { email, method: 'google', clientId, clientSecret, refreshToken: tokens.refresh_token, scopes: granted, addedAt: new Date(this.now()).toISOString() })
          saved = true
          return { email }
        } finally {
          if (!saved) await this.revokeUnlessUsed(record, request.key, { clientId, refreshToken: tokens.refresh_token, ...(email ? { email } : {}) })
        }
      } finally {
        clearTimeout(timer)
        callback.close()
      }
    })()
    void attempt.result.catch(() => undefined)
    return { authUrl: authUrl.toString() }
  }

  /** The code Google gave the browser on the other computer that listens for this sign-in. */
  answerGoogleSignIn(extensionId: string, attemptId: string, code: string): void {
    const attempt = this.attempts.get(extensionId)
    if (!attempt?.answer || attempt.attemptId !== attemptId) throw new ExtensionAccountError('sign_in_not_running', 'This sign-in has ended. Start it again.')
    attempt.answer(code)
  }

  /** Waits for the sign-in `startGoogleSignIn` began and returns the account it added. */
  async finishGoogleSignIn(extensionId: string, attemptId: string): Promise<{ email: string }> {
    const attempt = this.attempts.get(extensionId)
    if (!attempt?.result || attempt.attemptId !== attemptId) throw new ExtensionAccountError('sign_in_not_running', 'This sign-in has ended. Start it again.')
    // Kept until read, so an answer that came back before this call is not lost.
    try {
      return await attempt.result
    } finally {
      this.end(attempt)
    }
  }

  private begin(extensionId: string, attemptId: string): ConnectAttempt {
    this.cancelConnect(extensionId)
    const attempt: ConnectAttempt = { attemptId, extensionId, controller: new AbortController() }
    this.attempts.set(extensionId, attempt)
    return attempt
  }

  private end(attempt: ConnectAttempt): void {
    if (this.attempts.get(attempt.extensionId) === attempt) this.attempts.delete(attempt.extensionId)
  }

  /** Ends the running attempt to connect an account, or only the one named: nothing of it is saved. */
  cancelConnect(extensionId: string, attemptId?: string): boolean {
    const attempt = this.attempts.get(extensionId)
    if (!attempt || (attemptId !== undefined && attempt.attemptId !== attemptId)) return false
    this.end(attempt)
    attempt.controller.abort(new ExtensionAccountError('cancelled', 'Sign-in was cancelled.'))
    return true
  }

  /** Ends every attempt (the daemon is stopping). */
  dispose(): void {
    for (const extensionId of [...this.attempts.keys()]) this.cancelConnect(extensionId)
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

/** The answer of a browser on another computer, which listens at `port` there. */
function answeredElsewhere(port: number, attempt: ConnectAttempt): { port: number; code: Promise<string>; close: () => void } {
  const { signal } = attempt.controller
  let onAbort!: () => void
  const code = new Promise<string>((resolve, reject) => {
    attempt.answer = resolve
    onAbort = () => reject(abortReason(signal))
  })
  void code.catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })
  return { port, code, close: () => signal.removeEventListener('abort', onAbort) }
}

/**
 * Listens on 127.0.0.1 at a free port for Google's redirect. Only a request carrying this sign-in's `state` settles it;
 * anything else (an old tab, another app) gets an error page and the sign-in keeps waiting.
 */
export async function listenForGoogle(state: string, signal: AbortSignal): Promise<{ port: number; code: Promise<string>; close: () => void }> {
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
  if (signal.aborted) {
    onAbort()
    throw abortReason(signal)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return {
    port: (server.address() as AddressInfo).port,
    code,
    close: () => {
      signal.removeEventListener('abort', onAbort)
      close()
    }
  }
}
