import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { checkGoogleKey, normalizeAccountEmail } from '../../../shared/extensions/accountKeys'
import type { InstalledExtensionRecord } from '../../../shared/extensions/types'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ExtensionAccounts, GOOGLE_ENDPOINTS, parseAccountsSecret } from '../../extensions/extensionAccounts'
import { ExtensionSecrets } from '../../extensions/extensionSecrets'
import { revisionFromValue } from '../../integrations/revision'
import { canonicalPathSync, pathsOverlap } from '../../lifecycle/canonicalPath'
import type { SecretCodec } from '../../providers/secretCodec'
import type { CalendarIdentity } from './calendarSettings'

/** Trusted host only. The signed offer, dedicated Desktop project (never shared
 * with personal grants), consent and calendar selection must remain current.
 * End the lifetime on any change. Supply a private, pre-created Group root. */
export interface GoogleCalendarGrantScope {
  identity: CalendarIdentity
  record: InstalledExtensionRecord
  installationId: string
  isolatedProfileId: string
  isolatedProfileRoot: string
  profileRoot: string
  consentId: string
  groupDesktopKeyJson: string
  scopes: string[]
  codec: SecretCodec
  lifetime: AbortSignal
  current(): boolean
  openExternal(url: string): Promise<void>
  fetch: typeof fetch
}

export interface GoogleCalendarSession {
  installationId: string
  generation: string
  lifetime: AbortSignal
  current(): boolean
  matchesPrimary(email: string): boolean
  fetch(url: string, init: RequestInit, assertDispatchActive?: () => void): Promise<Response>
}

const extensionId = 'mousse.google-calendar'
const busy = 'https://www.googleapis.com/auth/calendar.freebusy'
const events = 'https://www.googleapis.com/auth/calendar.events'
const api = 'https://www.googleapis.com/calendar/v3/'
const pending = new Map<string, AbortController>()
const sessions = new Map<string, AbortController>()

function unavailable(): never { throw new Error('Group Calendar grant unavailable') }
function requireGrant(value: unknown): asserts value {
  if (!value) unavailable()
}

// ExtensionAccounts owns PKCE and the loopback listener. Its only store here
// lives for one attempt. Never ask the installed extension for an account.
class Attempt extends ExtensionSecrets {
  value?: string
  override read() { return this.value }
  override set(_record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, _slot: string, value: string) { this.value = value }
  override delete() { unavailable() }
  override takeAll(): string[] { return unavailable() }
}

type Saved = { binding: string; generation: string; token: string; email: string }

export function googleCalendarGrant(scope: GoogleCalendarGrantScope) {
  const { identity, installationId, isolatedProfileId, codec, consentId, lifetime } = scope
  const record = structuredClone(scope.record)
  const scopes = [...scope.scopes].sort()
  const { profileId, groupId, nativeProfile, owner, epoch, memberId, stay } = identity
  requireGrant([profileId, groupId, nativeProfile, owner, epoch, memberId, stay, installationId,
    isolatedProfileId, consentId].every(v => typeof v === 'string' && v.trim()) && isolatedProfileId !== profileId)
  requireGrant(record.extensionId === extensionId && record.manifest.id === extensionId &&
    record.version === '1.0.1' && record.manifest.version === record.version && record.status === 'ready' &&
    record.trustTier === 'official' && !record.revocation && /^[a-f0-9]{64}$/.test(record.sha256) &&
    Number.isSafeInteger(record.generation) && record.generation > 0)
  requireGrant(scopes.length && new Set(scopes).size === scopes.length &&
    scopes.every(s => s === busy || s === events))
  // The verified package establishes installation identity only. Adapt the
  // owner's explicit Group scopes to the loopback helper's settings interface.
  // This private copy never reaches the extension registry or its secret slots.
  const slot = 'groupCalendar'
  const adapter: InstalledExtensionRecord = {
    ...record,
    manifest: { ...record.manifest, contributes: { settings: [
      { kind: 'accounts', key: slot, label: 'Group Calendar', accounts: { google: { scopes } } }
    ] } }
  }
  const key = checkGoogleKey({ keyJson: scope.groupDesktopKeyJson })
  requireGrant(key.ok)
  const { clientId, clientSecret } = key
  requireGrant(isAbsolute(scope.isolatedProfileRoot) && isAbsolute(scope.profileRoot))
  const root = canonicalPathSync(scope.isolatedProfileRoot)
  const personal = canonicalPathSync(scope.profileRoot)
  const binding = revisionFromValue([identity, isolatedProfileId, installationId, record.sha256, record.generation,
    extensionId, record.version, consentId, scopes, clientId])
  const path = join(root, 'google-calendar-' + binding + '.sealed')

  function check(signal: AbortSignal) {
    const info = lstatSync(root)
    requireGrant(!signal.aborted && !lifetime.aborted && scope.current() === true &&
      codec.osProtected?.() === true && !codec.plainAtRest && codec.canEncrypt() &&
      info.isDirectory() && (process.platform === 'win32' || !(info.mode & 0o077)) &&
      canonicalPathSync(root) === root && !pathsOverlap(root, personal))
  }
  function stored(): Saved | undefined {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    requireGrant(stat.isFile() && stat.nlink === 1 && stat.size <= 65536)
    requireGrant(codec.osProtected?.() === true && !codec.plainAtRest && codec.canEncrypt())
    const plain = codec.decrypt(readFileSync(path))
    requireGrant(plain)
    const saved: Saved = JSON.parse(plain)
    requireGrant(saved.binding === binding && typeof saved.generation === 'string' && saved.generation &&
      typeof saved.email === 'string' && normalizeAccountEmail(saved.email) === saved.email &&
      typeof saved.token === 'string' && saved.token && saved.token.length <= 8192)
    return saved
  }
  function read(): { generation: string } | undefined {
    try {
      check(lifetime)
      if (pending.has(path)) return
      const saved = stored()
      check(lifetime)
      if (saved && !pending.has(path)) return { generation: saved.generation }
    } catch {
      return undefined
    }
  }
  const post = (url: string, fields: Record<string, string>, signal: AbortSignal) =>
    scope.fetch(url, { method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      body: new URLSearchParams(fields), signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })

  async function remove() {
    sessions.get(path)?.abort()
    sessions.delete(path)
    let saved: Saved | undefined
    try {
      saved = stored()
    } finally {
      // Even a damaged grant or unavailable keyring must not restore access later.
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
        unlinkSync(path)
        fsyncDirectorySync(root)
      }
    }
    if (!saved) return
    // Local revocation is final even if Google cannot confirm remote revocation.
    const response = await post(GOOGLE_ENDPOINTS.revoke, { token: saved.token }, AbortSignal.timeout(15000))
    requireGrant(response.ok)
  }

  async function connect(signal: AbortSignal) {
    requireGrant(!pending.has(path))
    const owner = new AbortController()
    pending.set(path, owner)
    const live = AbortSignal.any([owner.signal, lifetime, signal, AbortSignal.timeout(300000)])
    const attempt = new Attempt(root)
    const accounts = new ExtensionAccounts({
      secrets: attempt,
      getRecord: id => id === extensionId ? adapter : undefined,
      isActive: () => { check(live); return true },
      askExtension: async () => unavailable(),
      changed: async () => undefined,
      fetch: async (url, init) => {
        requireGrant(url === GOOGLE_ENDPOINTS.token || url === GOOGLE_ENDPOINTS.revoke)
        if (url === GOOGLE_ENDPOINTS.token) check(live)
        return scope.fetch(url, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' })
      }
    })
    const stop = () => accounts.dispose()
    live.addEventListener('abort', stop, { once: true })
    try {
      check(live)
      await remove()
      check(live)
      const attemptId = randomUUID()
      const { authUrl } = await accounts.startGoogleSignIn({ extensionId, key: slot, attemptId, clientId, clientSecret })
      check(live)
      await scope.openExternal(authUrl)
      check(live)
      const { email } = await accounts.finishGoogleSignIn(extensionId, attemptId)
      check(live)
      const [account] = parseAccountsSecret(attempt.value).accounts
      requireGrant(account?.method === 'google' && account.email === email && account.clientId === clientId &&
        scopes.every(s => account.scopes.includes(s)) &&
        account.scopes.every(s => scopes.includes(s) || ['openid', 'email', 'https://www.googleapis.com/auth/userinfo.email'].includes(s)))
      const generation = randomUUID()
      const plain = JSON.stringify({ binding, generation, token: account.refreshToken, email })
      const encrypted = codec.encrypt(plain)
      requireGrant(encrypted && encrypted.length && !encrypted.equals(Buffer.from(plain)) && codec.decrypt(encrypted) === plain)
      check(live)
      atomicWriteFileSync(path, encrypted, { mode: 0o600 })
      return { generation, email }
    } catch {
      const [unused] = parseAccountsSecret(attempt.value).accounts
      if (unused?.method === 'google')
        await post(GOOGLE_ENDPOINTS.revoke, { token: unused.refreshToken }, AbortSignal.timeout(15000)).catch(() => undefined)
      return unavailable()
    } finally {
      live.removeEventListener('abort', stop)
      stop()
      attempt.value = undefined
      pending.delete(path)
    }
  }

  async function revoke() {
    const active = pending.get(path)
    if (active) {
      active.abort()
      return
    }
    pending.set(path, new AbortController())
    try {
      requireGrant(lstatSync(root).isDirectory() && canonicalPathSync(root) === root && !pathsOverlap(root, personal))
      await remove()
    } catch {
      return unavailable()
    } finally {
      pending.delete(path)
    }
  }

  function session(generation: string): GoogleCalendarSession {
    const controller = sessions.get(path) ?? new AbortController()
    const live = AbortSignal.any([controller.signal, lifetime])
    function credential(signal: AbortSignal) {
      check(signal)
      const saved = stored()
      requireGrant(saved && saved.generation === generation && !pending.has(path))
      return saved
    }
    function current() {
      try {
        credential(live)
        return true
      } catch {
        return false
      }
    }
    requireGrant(current())
    if (!sessions.has(path)) {
      sessions.set(path, controller)
      lifetime.addEventListener('abort', () => {
        controller.abort()
        if (sessions.get(path) === controller) sessions.delete(path)
      }, { once: true, signal: controller.signal })
    }
    return {
      generation, installationId, lifetime: live, current,
      matchesPrimary(email) {
        try {
          return typeof email === 'string' && credential(live).email === email.toLowerCase()
        } catch {
          return false
        }
      },
      async fetch(url, init, assertDispatchActive) {
        try {
          const signal = AbortSignal.any([live, ...(init.signal ? [init.signal] : []), AbortSignal.timeout(30000)])
          const body = init.body
          requireGrant(typeof url === 'string' && init.method === 'POST' && typeof body === 'string')
          if (url === api + 'freeBusy') requireGrant(scopes.includes(busy))
          else {
            const id = new URL(url).pathname.split('/')[4]
            requireGrant(id && scopes.includes(events) && url === api + 'calendars/' +
              encodeURIComponent(decodeURIComponent(id)) + '/events?sendUpdates=none')
          }
          const { token } = credential(signal)
          const reply = await post(GOOGLE_ENDPOINTS.token, {
            grant_type: 'refresh_token', refresh_token: token, client_id: clientId, client_secret: clientSecret
          }, signal)
          requireGrant(reply.ok)
          const access = await reply.json() as Record<string, unknown>
          requireGrant(typeof access.access_token === 'string' && /^[A-Za-z0-9._~+/-]+=*$/.test(access.access_token) &&
            typeof access.token_type === 'string' && access.token_type.toLowerCase() === 'bearer')
          requireGrant(credential(signal).token === token)
          assertDispatchActive?.()
          const response = await scope.fetch(url, { method: 'POST', body, signal, redirect: 'error',
            credentials: 'omit', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access.access_token } })
          requireGrant(credential(signal).token === token)
          return response
        } catch {
          return unavailable()
        }
      }
    }
  }
  return { connect, revoke, session, read }
}
