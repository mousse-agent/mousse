import { createHash, randomUUID, randomBytes } from 'node:crypto'
import type { FileKeyStore } from '../identity/FileKeyStore'
import { NetError, type Signed, type NodeId, type UserId } from '../../../shared/net'
import {
  DEFAULT_DIRECT_PATH,
  parseDirectPathConfig,
  type DirectPathConfig
} from '../transports/phoneWebRtc'
import { canonicalJson } from '../sync/codec'
import { canonicalAudience } from './wire/protocol'
import type {
  PlusConfiguration,
  PlusStatus,
  ChallengeStatement,
  RegistrationResult
} from './contracts'
const SECRET = 'plus/connector'
/** Set when Mousse ID folded this computer's devices list into the account's one list. */
const MERGED_SECRET = 'plus/list-merged'
/**
 * Mousse ID keeps one devices list per account (its `account_network` refusal): the account already
 * has a list on another computer, or this computer's list was folded into it.
 */
export const ACCOUNT_NETWORK = 'account_network'
/** The account has one devices list and this computer can't join it without leaving its own. */
export const ACCOUNT_NETWORK_KEPT = 'account_network_kept'
const ACCOUNT_NETWORK_MESSAGE = 'Your Mousse ID already has a devices list on another computer.'
/** Whether Mousse ID refused because the account keeps another devices list. */
export function isAccountNetwork(error: unknown): boolean {
  return (
    error instanceof NetError &&
    error.code === 'conflict' &&
    (error.details as { reason?: unknown } | undefined)?.reason === ACCOUNT_NETWORK
  )
}
/** The refusal for a computer that keeps its own devices list (it has other devices or Spaces). */
export function accountNetworkKept(): NetError {
  return new NetError(
    'conflict',
    'Your Mousse ID already has a devices list on another computer. This computer has its own devices or Spaces, so it can’t join that list without leaving them. It keeps working on its own.',
    { details: { reason: ACCOUNT_NETWORK_KEPT } }
  )
}
/** Only the hosted endpoint's transactional rejection releases a durable original. */
class RejectedRendezvous extends NetError {
  constructor() {
    super('bad_request')
  }
}
/**
 * Mousse ID answered with an error of its own (a 4xx other than 429, with its error body). It runs
 * each control request in one transaction, so a request answered this way changed nothing.
 */
class RefusedRequest extends NetError {
  constructor(
    code: ConstructorParameters<typeof NetError>[0],
    readonly status: number,
    message?: string,
    details?: unknown
  ) {
    super(code, message, details === undefined ? undefined : { details })
  }
}
interface Stored {
  configuration: PlusConfiguration
  registration?: RegistrationResult['registration']
  connectorToken?: string
  deferredRoute?: Stored['pending']
  managedSpaceRoutes?: Record<string, { user: UserId; expiresAt: number }>
  /** Display-only account details from the sign-in grant. Never used for authorization. */
  account?: { email?: string; plan?: string; devices?: { used: number; limit: number } }
  /**
   * Mousse ID refused this computer's credential on a fresh renewal (the computer was removed, or
   * the credential ran out). Until a renewal succeeds, only signing in again reconnects it.
   */
  refused?: true
  pending?: {
    ticket?: string
    purpose: ChallengeStatement['purpose']
    intent: unknown
    body: Record<string, unknown>
  }
}
/** A pending phone enrollment request targeting this node (contract §3). */
export interface PlusEnrollmentRequest {
  id: string
  deviceName: string
  kind: 'phone' | 'computer'
  boxPublicKey: string
  transportFingerprint: string
  createdAt: number
  expiresAt: number
}
/** `devices` of Mousse ID's inventory: whole numbers, with room for a plan's limit. */
function checkedDeviceCount(value: unknown): { used: number; limit: number } {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const count = (item: unknown) => (Number.isSafeInteger(item) && (item as number) >= 0 && (item as number) <= 100000 ? (item as number) : undefined)
  const used = count(row.used)
  const limit = count(row.limit)
  if (used === undefined || limit === undefined) throw new NetError('bad_request')
  return { used, limit }
}
const MAILBOX_ID = /^[A-Za-z0-9_-]{1,128}$/
function checkedEnrollmentRequest(value: unknown, now: number): PlusEnrollmentRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const row = value as Record<string, unknown>
  if (
    typeof row.id !== 'string' ||
    !MAILBOX_ID.test(row.id) ||
    typeof row.deviceName !== 'string' ||
    !row.deviceName.trim() ||
    Array.from(row.deviceName).length > 64 ||
    /[\u0000-\u001f\u007f]/.test(row.deviceName) ||
    (row.kind !== 'phone' && row.kind !== 'computer') ||
    typeof row.boxPublicKey !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(row.boxPublicKey) ||
    Buffer.from(row.boxPublicKey, 'base64url').length !== 32 ||
    typeof row.transportFingerprint !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(row.transportFingerprint) ||
    Buffer.from(row.transportFingerprint, 'base64url').length !== 32 ||
    !Number.isSafeInteger(row.createdAt) ||
    !Number.isSafeInteger(row.expiresAt) ||
    (row.expiresAt as number) <= now
  )
    return
  return {
    id: row.id,
    deviceName: row.deviceName,
    kind: row.kind,
    boxPublicKey: row.boxPublicKey,
    transportFingerprint: row.transportFingerprint,
    createdAt: row.createdAt as number,
    expiresAt: row.expiresAt as number
  }
}
function displayText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' &&
    value.trim() &&
    Array.from(value).length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined
}
export interface HostedProfileOptions {
  keys: FileKeyStore
  identity(): {
    user: UserId
    node: NodeId
    isAuthority: boolean
    rootKey: string
    roster: Signed
    delegation: Signed
  }
  /**
   * Merges a root-signed roster Mousse ID holds for this network. Returns whether it was newer.
   * Invalid or older rosters are ignored or refused by the identity service.
   */
  adoptRoster?(roster: Signed): boolean
  /**
   * Mousse ID folded this computer's devices list into the account's one list: the sign-in is
   * already dropped here, and the module stops what used it.
   */
  listMerged?(): void
  signal: AbortSignal
  fetch?: typeof fetch
  now?(): number
}
export function checkedPlusConfiguration(input: PlusConfiguration): PlusConfiguration {
  let api: URL
  try {
    api = new URL(input.apiOrigin)
  } catch {
    throw new NetError('bad_request')
  }
  if (
    api.pathname !== '/' ||
    api.search ||
    api.hash ||
    api.username ||
    api.password ||
    !['http:', 'https:'].includes(api.protocol) ||
    (api.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname))
  )
    throw new NetError('bad_request')
  if (
    Object.keys(input).sort().join(',') !==
      'accountId,apiOrigin,audience,gatewayId,installationId' ||
    ['accountId', 'gatewayId', 'installationId'].some(
      (key) =>
        typeof input[key as keyof PlusConfiguration] !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(input[key as keyof PlusConfiguration])
    )
  )
    throw new NetError('bad_request')
  const audience = canonicalAudience(input.audience)
  const relay = new URL(audience)
  if (api.protocol === 'https:' && relay.protocol !== 'wss:')
    throw new NetError('bad_request', 'Hosted production relay requires outer TLS.')
  return { ...input, apiOrigin: api.origin, audience }
}
/** All secrets stay in a protected profile keystore. Account bearer is one-shot input only. */
export class HostedProfileService {
  constructor(private readonly options: HostedProfileOptions) {
    options.signal.addEventListener(
      'abort',
      () => {
        this.login = undefined
      },
      { once: true }
    )
  }
  private login?: {
    id: string
    pollToken: string
    verifier: string
    codeChallenge: string
    configuration: Omit<PlusConfiguration, 'accountId'>
    approvalOrigin: string
    expiresAt: number
    bindRoot: boolean
  }
  private async loginHttp<T>(
    configuration: Omit<PlusConfiguration, 'accountId'>,
    path: string,
    body?: unknown,
    pollToken?: string
  ): Promise<T> {
    this.guard()
    let response: Response
    try {
      response = await (this.options.fetch ?? fetch)(configuration.apiOrigin + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(pollToken ? { 'x-net-poll': pollToken } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.any([this.options.signal, AbortSignal.timeout(10000)])
      })
    } catch {
      throw new NetError(this.options.signal.aborted ? 'cancelled' : 'route_unreachable')
    }
    const reader = response.body?.getReader(),
      parts: Uint8Array[] = []
    let size = 0
    if (reader)
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          if (size > 128 * 1024) {
            await reader.cancel()
            throw new NetError('too_large')
          }
          parts.push(value)
        }
      } finally {
        reader.releaseLock()
      }
    this.guard()
    if (!response.ok) throw new NetError('forbidden')
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8')) as T
    } catch {
      throw new NetError('bad_request')
    }
  }
  async discover(apiOrigin: string): Promise<Omit<PlusConfiguration, 'accountId'>> {
    const api = new URL(apiOrigin),
      relay = new URL('/v1/net/relay', api)
    relay.protocol = api.protocol === 'https:' ? 'wss:' : 'ws:'
    const initial = checkedPlusConfiguration({
      apiOrigin,
      audience: relay.toString(),
      installationId: 'discovery',
      gatewayId: 'discovery',
      accountId: '00000000-0000-0000-0000-000000000000'
    })
    const config = await this.loginHttp<{
      installationId: string
      gatewayId: string
      relayAudience: string
    }>(initial, '/v1/net/config')
    const { accountId: _account, ...selected } = checkedPlusConfiguration({
      ...initial,
      installationId: config.installationId,
      gatewayId: config.gatewayId,
      audience: config.relayAudience
    })
    return selected
  }
  async beginLogin(
    configuration: Omit<PlusConfiguration, 'accountId'>,
    deviceName: string,
    bindRoot: boolean
  ): Promise<{
    id: string
    userCode: string
    verificationUri: string
    expiresAt: number
    pollIntervalMs: number
  }> {
    this.guard()
    configuration = (({ accountId: _account, ...rest }) => rest)(
      checkedPlusConfiguration({
        ...configuration,
        accountId: '00000000-0000-0000-0000-000000000000'
      })
    )
    const identity = this.options.identity()
    if (bindRoot && (!identity.isAuthority || this.options.keys.rootKey() !== identity.rootKey))
      throw new NetError('forbidden')
    if (this.login && this.login.expiresAt > this.now()) throw new NetError('conflict')
    const config = await this.loginHttp<{
      installationId: string
      gatewayId: string
      relayAudience: string
      approvalOrigin?: string
    }>(configuration, '/v1/net/config')
    if (
      config.installationId !== configuration.installationId ||
      config.gatewayId !== configuration.gatewayId ||
      config.relayAudience !== configuration.audience
    )
      throw new NetError('forbidden')
    const verifier = randomBytes(32).toString('base64url'),
      codeChallenge = createHash('sha256').update(verifier).digest('base64url')
    const claims = {
      audience: configuration.audience,
      installationId: configuration.installationId,
      userId: identity.user,
      rootKey: identity.rootKey,
      nodeId: identity.node,
      signKey: this.options.keys.nodeKeys().sign,
      deviceName,
      codeChallenge,
      nonce: randomBytes(32).toString('base64url')
    }
    const proof = Buffer.from(
      this.options.keys.signAsNode(
        canonicalJson({ domain: 'mousse-plus/native-login/v1', ...claims })
      )
    ).toString('base64url')
    const transaction = await this.loginHttp<{
      id: string
      pollToken: string
      userCode: string
      verificationUri: string
      expiresAt: number
      pollIntervalMs: number
    }>(configuration, '/v1/net/login', { ...claims, proof })
    const uri = new URL(transaction.verificationUri)
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(transaction.id) ||
      typeof transaction.pollToken !== 'string' ||
      transaction.pollToken.length < 32 ||
      transaction.pollToken.length > 1024 ||
      !Number.isSafeInteger(transaction.expiresAt) ||
      transaction.expiresAt <= this.now() ||
      transaction.expiresAt > this.now() + 15 * 60000 ||
      uri.origin !== (config.approvalOrigin ?? configuration.apiOrigin) ||
      uri.username ||
      uri.password ||
      uri.hash ||
      !['http:', 'https:'].includes(uri.protocol) ||
      (uri.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(uri.hostname)) ||
      !Number.isSafeInteger(transaction.pollIntervalMs) ||
      transaction.pollIntervalMs < 1000 ||
      transaction.pollIntervalMs > 30000
    )
      throw new NetError('forbidden')
    this.login = {
      id: transaction.id,
      pollToken: transaction.pollToken,
      verifier,
      codeChallenge,
      configuration,
      approvalOrigin: config.approvalOrigin ?? configuration.apiOrigin,
      expiresAt: transaction.expiresAt,
      bindRoot
    }
    return {
      id: transaction.id,
      userCode: transaction.userCode,
      verificationUri: transaction.verificationUri,
      expiresAt: transaction.expiresAt,
      pollIntervalMs: transaction.pollIntervalMs
    }
  }
  async finishLogin(id: string): Promise<PlusStatus> {
    const transaction = this.login
    if (!transaction || transaction.id !== id || transaction.expiresAt <= this.now())
      throw new NetError('forbidden')
    this.guard()
    const polled = await this.loginHttp<{ status: string }>(
      transaction.configuration,
      `/v1/net/login/${id}`,
      undefined,
      transaction.pollToken
    )
    if (polled.status === 'pending')
      throw new NetError('peer_offline', 'Approve the sign-in in your browser first.')
    if (!['approved', 'exchanged'].includes(polled.status)) {
      this.login = undefined
      throw new NetError('forbidden')
    }
    const proof = Buffer.from(
      this.options.keys.signAsNode(
        canonicalJson({
          domain: 'mousse-plus/native-exchange/v1',
          id,
          audience: transaction.configuration.audience,
          installationId: transaction.configuration.installationId,
          codeChallenge: transaction.codeChallenge
        })
      )
    ).toString('base64url')
    const grant = await this.loginHttp<{
      accessToken: string
      accountId: string
      expiresAt: number
      email?: unknown
      plan?: unknown
      monetization?: unknown
    }>(transaction.configuration, `/v1/net/login/${id}/exchange`, {
      pollToken: transaction.pollToken,
      codeVerifier: transaction.verifier,
      proof
    })
    this.login = undefined
    if (
      typeof grant.accessToken !== 'string' ||
      !grant.accessToken.startsWith('nl_') ||
      grant.accessToken.length > 16384 ||
      !Number.isSafeInteger(grant.expiresAt) ||
      grant.expiresAt <= this.now()
    )
      throw new NetError('forbidden')
    return this.useGrant(
      { ...transaction.configuration, accountId: grant.accountId },
      grant.accessToken,
      transaction.bindRoot,
      {
        email: displayText(grant.email, 320),
        // No paid plans yet: a plan name is kept only when the service says monetization is on.
        plan: grant.monetization === true ? displayText(grant.plan, 64) : undefined
      }
    )
  }
  /** Binds (as the root authority) or selects the account, then registers this computer. */
  async useGrant(
    selected: PlusConfiguration,
    accessToken: string,
    bindRoot: boolean,
    account: { email?: string; plan?: string } = {}
  ): Promise<PlusStatus> {
    if (bindRoot) await this.bind(selected, accessToken)
    else {
      this.configure(selected)
      await this.catchUpRoster(selected, accessToken)
    }
    const { email, plan } = account,
      stored = this.read()
    if (stored && (email || plan)) {
      stored.account = { ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
      this.save(stored)
    }
    return this.connect(accessToken)
  }
  /**
   * Adopts the newest roster Mousse ID holds for this network before registering. A computer
   * that was away while its delegation was renewed (for example, off for a week) only has the
   * lapsed one, which Mousse ID refuses; the renewed roster is already stored there, uploaded by
   * the authority. Best effort: without it, registration reports the lapsed delegation.
   */
  private async catchUpRoster(configuration: PlusConfiguration, accountToken: string): Promise<void> {
    if (!this.options.adoptRoster) return
    let bindings: unknown
    try {
      bindings = (
        await this.request<{ bindings?: unknown }>(
          'GET',
          configuration,
          '/v1/net/inventory',
          accountToken
        )
      )?.bindings
    } catch {
      return
    }
    const identity = this.options.identity(),
      binding = (Array.isArray(bindings) ? bindings : []).find(
        (row: { userId?: unknown; rootKey?: unknown; revokedAt?: unknown }) =>
          row?.userId === identity.user &&
          row.rootKey === identity.rootKey &&
          row.revokedAt === null
      ) as { roster?: unknown } | undefined
    const roster = binding?.roster as Signed | undefined
    if (!roster || typeof roster !== 'object') return
    try {
      this.options.adoptRoster(roster)
    } catch {
      // A roster that does not verify against the pinned root is ignored.
    }
  }
  /** Drops the pending sign-in so a cancelled attempt does not block a new one. */
  cancelLogin(): void {
    this.login = undefined
  }
  private guard(): void {
    if (this.options.signal.aborted) throw new NetError('cancelled')
    if (this.options.keys.state() !== 'unlocked' || !this.options.keys.protectedAtRest())
      throw new NetError('keystore_locked')
  }
  private read(): Stored | undefined {
    this.guard()
    const bytes = this.options.keys.getSecret(SECRET)
    if (!bytes) return
    try {
      return JSON.parse(Buffer.from(bytes).toString()) as Stored
    } catch {
      throw new NetError('storage_corrupt')
    }
  }
  private save(stored: Stored): void {
    this.guard()
    this.options.keys.putSecret(SECRET, canonicalJson(stored))
  }
  status(): PlusStatus {
    const stored = this.read()
    const connected = !!stored?.registration && stored.registration.expiresAt > this.now()
    return stored
      ? {
          configured: true,
          connected,
          // The registration lapsed (the computer slept, or was offline) but its credential still
          // renews it: the account stays signed in while the next renewal reconnects it.
          ...(!connected && stored.registration && stored.connectorToken && !stored.refused
            ? { reconnecting: true }
            : {}),
          accountId: stored.configuration.accountId,
          audience: stored.configuration.audience,
          ...(stored.account?.email ? { email: stored.account.email } : {}),
          ...(stored.account?.plan ? { plan: stored.account.plan } : {}),
          ...(stored.account?.devices ? { devices: stored.account.devices } : {}),
          ...(stored.registration
            ? {
                registrationId: stored.registration.id,
                generation: stored.registration.generation,
                expiresAt: stored.registration.expiresAt
              }
            : {})
        }
      : {
          configured: false,
          connected: false,
          ...(this.options.keys.getSecret(MERGED_SECRET) ? { reason: 'list_merged' as const } : {})
        }
  }
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
  private post<T>(
    configuration: PlusConfiguration,
    path: string,
    token: string,
    body: unknown
  ): Promise<T> {
    return this.request<T>('POST', configuration, path, token, body)
  }
  private async request<T>(
    method: 'GET' | 'POST',
    configuration: PlusConfiguration,
    path: string,
    token: string,
    body?: unknown
  ): Promise<T> {
    this.guard()
    if (!token || token.length > 16384 || /[\r\n]/.test(token)) throw new NetError('bad_request')
    let response: Response
    try {
      response = await (this.options.fetch ?? fetch)(configuration.apiOrigin + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {})
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: AbortSignal.any([this.options.signal, AbortSignal.timeout(10000)]),
        redirect: 'error'
      })
    } catch {
      throw new NetError(this.options.signal.aborted ? 'cancelled' : 'outcome_uncertain')
    }
    this.guard()
    const reader = response.body?.getReader(),
      parts: Uint8Array[] = []
    let size = 0
    if (reader)
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          if (size > 128 * 1024) {
            await reader.cancel()
            throw new NetError('too_large')
          }
          parts.push(value)
        }
      } finally {
        reader.releaseLock()
      }
    this.guard()
    const text = Buffer.concat(parts).toString('utf8')
    if (path === '/v1/net/rendezvous' && response.status === 400) {
      let rejected = false
      try {
        rejected = JSON.parse(text)?.error?.code === 'bad_request'
      } catch {
        // A malformed response does not establish whether the mutation committed.
      }
      if (rejected) throw new RejectedRendezvous()
    }
    if (!response.ok) {
      // Enrollment mailbox (contract §3): 404 unknown, 410 expired, 409 already decided,
      // 429 too many active offers.
      if (path.includes('/enrollment-')) {
        if (response.status === 404 || response.status === 410)
          throw new NetError('invite_invalid', 'This phone request is no longer pending.')
        if (response.status === 429)
          throw new NetError('quota_exceeded', 'Too many phone codes are active. Wait for one to expire.')
      }
      const code =
        response.status === 401 || response.status === 403
          ? 'forbidden'
          : response.status === 409
            ? 'conflict'
            : response.status === 429
              ? 'rate_limited'
              : 'route_unreachable'
      let refusal: unknown
      try {
        refusal = JSON.parse(text)?.error?.code
      } catch {
        // A body that is not Mousse ID's error may come from a proxy in front of it.
      }
      if (response.status === 409 && refusal === ACCOUNT_NETWORK) {
        this.accountNetwork(token)
        throw new RefusedRequest('conflict', 409, ACCOUNT_NETWORK_MESSAGE, { reason: ACCOUNT_NETWORK })
      }
      const refused =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429 &&
        typeof refusal === 'string'
      throw refused ? new RefusedRequest(code, response.status) : new NetError(code)
    }
    if (response.status === 204) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new NetError('bad_request')
    }
  }
  /**
   * Mousse ID keeps another devices list for this account, so nothing of this sign-in is kept: it
   * is dropped as when signed out. Refused with this computer's own credential, its list was folded
   * into the account's one list, which status() then says until the next sign-in.
   */
  private accountNetwork(token: string): void {
    const stored = this.read()
    if (!stored) return
    const folded = token === stored.connectorToken
    this.clear()
    if (!folded) return
    this.options.keys.putSecret(MERGED_SECRET, canonicalJson({ at: this.now() }))
    this.options.listMerged?.()
  }
  private async signed(
    configuration: PlusConfiguration,
    purpose: ChallengeStatement['purpose'],
    intent: unknown,
    token: string
  ): Promise<Record<string, unknown>> {
    const identity = this.options.identity(),
      operationId = randomUUID()
    if (
      purpose === 'bind' &&
      (!identity.isAuthority || this.options.keys.rootKey() !== identity.rootKey)
    )
      throw new NetError(
        'forbidden',
        'Account binding requires this profile’s unlocked root authority.'
      )
    const statement = await this.post<ChallengeStatement>(
      configuration,
      '/v1/net/challenges',
      token,
      {
        operationId,
        purpose,
        userId: identity.user,
        rootKey: identity.rootKey,
        ...(purpose === 'bind' ? {} : { nodeId: identity.node }),
        intent,
        ...(['renew', 'route', 'rendezvous'].includes(purpose) && this.read()?.registration
          ? { registrationId: this.read()!.registration!.id }
          : {})
      }
    )
    const keys = [
      'v',
      'domain',
      'installationId',
      'audience',
      'challengeId',
      'nonce',
      'accountId',
      'userId',
      'rootKey',
      'nodeId',
      'purpose',
      'operationId',
      'intentHash',
      'issuedAt',
      'expiresAt'
    ]
    if (
      Object.keys(statement).some((key) => !keys.includes(key)) ||
      keys.some((key) => !Object.hasOwn(statement, key)) ||
      statement.v !== 1 ||
      statement.domain !== 'mousse-plus/net-control/v1' ||
      statement.installationId !== configuration.installationId ||
      statement.audience !== configuration.audience ||
      statement.accountId !== configuration.accountId ||
      statement.userId !== identity.user ||
      statement.rootKey !== identity.rootKey ||
      statement.nodeId !== (purpose === 'bind' ? null : identity.node) ||
      statement.purpose !== purpose ||
      statement.operationId !== operationId ||
      statement.intentHash !==
        createHash('sha256').update(canonicalJson(intent)).digest('base64url') ||
      !Number.isSafeInteger(statement.issuedAt) ||
      !Number.isSafeInteger(statement.expiresAt) ||
      statement.issuedAt > this.now() + 30000 ||
      statement.expiresAt <= this.now() ||
      statement.expiresAt - statement.issuedAt > 5 * 60000 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(statement.challengeId) ||
      !/^[A-Za-z0-9_-]{43}$/.test(statement.nonce)
    )
      throw new NetError(
        'forbidden',
        'The hosted challenge does not match the selected account, service, identity and intent.'
      )
    this.guard()
    const proof = Buffer.from(
      purpose === 'bind'
        ? this.options.keys.signAsRoot(canonicalJson(statement))
        : this.options.keys.signAsNode(canonicalJson(statement))
    ).toString('base64url')
    return {
      operationId,
      challengeId: statement.challengeId,
      proof,
      ...(intent as Record<string, unknown>)
    }
  }
  async bind(configuration: PlusConfiguration, accountToken: string): Promise<PlusStatus> {
    configuration = checkedPlusConfiguration(configuration)
    const prior = this.read()
    if (
      prior &&
      !Buffer.from(canonicalJson(prior.configuration)).equals(canonicalJson(configuration))
    )
      throw new NetError('conflict', 'Disconnect the selected hosted account before changing it.')
    const intent = { roster: this.options.identity().roster }
    const stored: Stored = prior ?? { configuration }
    const body =
      stored.pending?.purpose === 'bind'
        ? stored.pending.body
        : await this.signed(configuration, 'bind', intent, accountToken)
    if (stored.pending && stored.pending.purpose !== 'bind') throw new NetError('outcome_uncertain')
    stored.pending = { purpose: 'bind', intent, body }
    this.save(stored)
    await this.post(configuration, '/v1/net/bindings', accountToken, body)
    delete stored.pending
    this.save(stored)
    return this.status()
  }
  async connect(accountToken: string): Promise<PlusStatus> {
    const stored = this.read()
    if (!stored) throw new NetError('not_enrolled')
    if (stored.pending?.purpose === 'bind') throw new NetError('outcome_uncertain')
    // A saved renewal, route or rendezvous belongs to the registration this sign-in replaces, which
    // Mousse ID revokes when it registers this computer again, so its outcome no longer matters.
    if (stored.pending && stored.pending.purpose !== 'register') {
      delete stored.pending
      delete stored.deferredRoute
    }
    const identity = this.options.identity(),
      intent = {
        roster: identity.roster,
        delegation: identity.delegation,
        connectorId: randomUUID(),
        gatewayId: stored.configuration.gatewayId
      }
    const body =
      stored.pending?.body ??
      (await this.signed(stored.configuration, 'register', intent, accountToken))
    stored.pending = { purpose: 'register', intent, body }
    this.save(stored)
    const result = await this.post<RegistrationResult>(
      stored.configuration,
      '/v1/net/registrations',
      accountToken,
      body
    )
    if (
      result.relayAudience !== stored.configuration.audience ||
      result.registration.accountId !== stored.configuration.accountId ||
      result.registration.userId !== identity.user ||
      result.registration.nodeId !== identity.node ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(result.registration.id) ||
      !Number.isSafeInteger(result.registration.generation) ||
      result.registration.generation < 1 ||
      !Number.isSafeInteger(result.registration.expiresAt) ||
      result.registration.expiresAt <= this.now() ||
      typeof result.connectorToken !== 'string' ||
      result.connectorToken.length < 32 ||
      result.connectorToken.length > 16384
    )
      throw new NetError('forbidden')
    stored.registration = result.registration
    stored.connectorToken = result.connectorToken
    delete stored.pending
    delete stored.refused
    this.save(stored)
    if (this.options.keys.getSecret(MERGED_SECRET)) this.options.keys.deleteSecret(MERGED_SECRET)
    await this.recordDevices(stored, accountToken)
    return this.status()
  }
  /**
   * Reads how many computers and phones the account has, once, while the account token is at hand
   * (only an account actor may read Mousse ID's inventory). The count is display-only, so a failure
   * never fails sign-in: the count is dropped and the line is left out.
   */
  private async recordDevices(stored: Stored, accountToken: string): Promise<void> {
    let devices: { used: number; limit: number } | undefined
    try {
      const result = await this.request<{ devices?: unknown }>(
        'GET',
        stored.configuration,
        '/v1/net/inventory',
        accountToken
      )
      devices = checkedDeviceCount(result?.devices)
    } catch {
      devices = undefined
    }
    if (!devices && !stored.account?.devices) return
    try {
      const { devices: _previous, ...rest } = stored.account ?? {}
      const account = { ...rest, ...(devices ? { devices } : {}) }
      if (Object.keys(account).length) stored.account = account
      else delete stored.account
      this.save(stored)
    } catch {
      // The registration is already saved; only the display line is lost.
    }
  }
  async renew(): Promise<PlusStatus> {
    const replayed = this.read()?.pending
    let status: PlusStatus
    try {
      status = await this.renewOnce()
    } catch (error) {
      // Mousse ID refused a saved renewal, typically because its challenge expired while the
      // computer slept or was offline. renewOnce dropped it, so sign a fresh one right away.
      if (!(error instanceof RefusedRequest) || replayed?.purpose !== 'renew' || isAccountNetwork(error))
        throw error
      return this.renewOnce()
    }
    // A replayed request carries the roster inside its signed body, which is what the server
    // received (the saved intent can disagree with it). When the roster changed since (a revoked
    // device), send the current one now instead of at the next scheduled renewal.
    const replayedRoster = replayed?.body.roster
    if (
      replayed?.purpose === 'renew' &&
      replayedRoster !== undefined &&
      !Buffer.from(canonicalJson(replayedRoster)).equals(
        canonicalJson(this.options.identity().roster)
      )
    )
      return this.renewOnce()
    return status
  }
  private async renewOnce(): Promise<PlusStatus> {
    const stored = this.read()
    if (!stored?.registration || !stored.connectorToken) throw new NetError('not_enrolled')
    if (stored.pending?.purpose === 'route') {
      stored.deferredRoute ??= stored.pending
      delete stored.pending
      this.save(stored)
    }
    // Once its ticket has expired, nobody can redeem a rendezvous, so whether it was ever stored no
    // longer matters. Holding on to it would block every renewal from then on.
    if (
      stored.pending?.purpose === 'rendezvous' &&
      (stored.pending.intent as { recoveryUntil: number }).recoveryUntil <= this.now()
    ) {
      delete stored.pending
      this.save(stored)
    }
    if (stored.pending && stored.pending.purpose !== 'renew')
      throw new NetError('outcome_uncertain')
    const identity = this.options.identity(),
      intent = {
        registrationId: stored.registration.id,
        generation: stored.registration.generation,
        roster: identity.roster,
        delegation: identity.delegation
      },
      replaying = !!stored.pending
    let registration: RegistrationResult['registration']
    try {
      // A replayed body keeps the intent it was signed with, so a failed retry cannot make the
      // saved roster look newer than the request that will eventually be sent.
      if (!stored.pending)
        stored.pending = {
          purpose: 'renew',
          intent,
          body: await this.signed(stored.configuration, 'renew', intent, stored.connectorToken)
        }
      const body = stored.pending.body
      this.save(stored)
      registration = await this.post<RegistrationResult['registration']>(
        stored.configuration,
        `/v1/net/registrations/${stored.registration.id}/renew`,
        stored.connectorToken,
        { ...body, connectorToken: stored.connectorToken }
      )
    } catch (error) {
      if (error instanceof RefusedRequest) this.renewalRefused(stored.pending, replaying, error)
      throw error
    }
    if (
      registration.id !== stored.registration.id ||
      !Number.isSafeInteger(registration.generation) ||
      registration.generation < stored.registration.generation ||
      registration.generation > stored.registration.generation + 1 ||
      registration.accountId !== stored.configuration.accountId ||
      registration.userId !== identity.user ||
      registration.nodeId !== identity.node ||
      !Number.isSafeInteger(registration.expiresAt) ||
      registration.expiresAt <= this.now()
    )
      throw new NetError('forbidden')
    stored.registration = registration
    delete stored.pending
    delete stored.refused
    if (
      stored.deferredRoute &&
      (stored.deferredRoute.intent as { generation: number; expiresAt: number }).generation ===
        registration.generation &&
      (stored.deferredRoute.intent as { expiresAt: number }).expiresAt > this.now()
    )
      stored.pending = stored.deferredRoute
    delete stored.deferredRoute
    this.save(stored)
    return this.status()
  }
  /**
   * Mousse ID answered a renewal with an error, so nothing was renewed. The saved body is dropped:
   * replayed, it can never succeed (its challenge expires within minutes), and the next renewal
   * signs a fresh one. A fresh renewal refused as unauthorized means the credential itself is gone.
   */
  private renewalRefused(
    sent: Stored['pending'],
    replayed: boolean,
    error: RefusedRequest
  ): void {
    const current = this.read()
    if (!current) return
    if (
      sent &&
      current.pending &&
      Buffer.from(canonicalJson(current.pending)).equals(canonicalJson(sent))
    )
      delete current.pending
    if (!replayed && (error.status === 401 || error.status === 403)) current.refused = true
    this.save(current)
  }
  private connector(): { stored: Stored; registrationId: string; token: string } {
    const stored = this.read()
    if (!stored?.registration || !stored.connectorToken) throw new NetError('not_enrolled')
    return { stored, registrationId: stored.registration.id, token: stored.connectorToken }
  }
  /** Pending phone requests targeting this node (contract §3). Malformed rows are dropped. */
  async enrollmentRequests(): Promise<PlusEnrollmentRequest[]> {
    const { stored, registrationId, token } = this.connector()
    const result = await this.request<{ requests?: unknown }>(
      'GET',
      stored.configuration,
      `/v1/net/registrations/${registrationId}/enrollment-requests`,
      token
    )
    if (!result || !Array.isArray(result.requests)) throw new NetError('bad_request')
    const now = this.now()
    return result.requests
      .slice(0, 32)
      .map((row) => checkedEnrollmentRequest(row, now))
      .filter((row): row is PlusEnrollmentRequest => !!row)
  }
  async approveEnrollmentRequest(id: string, sealedInvite: string): Promise<void> {
    if (!MAILBOX_ID.test(id)) throw new NetError('bad_request')
    const { stored, registrationId, token } = this.connector()
    await this.post(
      stored.configuration,
      `/v1/net/registrations/${registrationId}/enrollment-requests/${id}/approve`,
      token,
      { sealedInvite }
    )
  }
  async denyEnrollmentRequest(id: string): Promise<void> {
    if (!MAILBOX_ID.test(id)) throw new NetError('bad_request')
    const { stored, registrationId, token } = this.connector()
    await this.post(
      stored.configuration,
      `/v1/net/registrations/${registrationId}/enrollment-requests/${id}/deny`,
      token,
      {}
    )
  }
  /** Posts an offer sealed with the QR-code key (contract §4). */
  async enrollmentOffer(sealedInvite: string): Promise<{ id: string; expiresAt: number; apiOrigin: string }> {
    const { stored, registrationId, token } = this.connector()
    const offer = await this.post<{ id?: unknown; expiresAt?: unknown }>(
      stored.configuration,
      `/v1/net/registrations/${registrationId}/enrollment-offers`,
      token,
      { sealedInvite }
    )
    if (
      !offer ||
      typeof offer.id !== 'string' ||
      !MAILBOX_ID.test(offer.id) ||
      !Number.isSafeInteger(offer.expiresAt) ||
      (offer.expiresAt as number) <= this.now() ||
      (offer.expiresAt as number) > this.now() + 15 * 60000
    )
      throw new NetError('forbidden')
    return { id: offer.id, expiresAt: offer.expiresAt as number, apiOrigin: stored.configuration.apiOrigin }
  }
  configure(configuration: PlusConfiguration): PlusStatus {
    configuration = checkedPlusConfiguration(configuration)
    const prior = this.read()
    if (
      prior &&
      !Buffer.from(canonicalJson(prior.configuration)).equals(canonicalJson(configuration))
    )
      throw new NetError('conflict')
    if (!prior) this.save({ configuration })
    return this.status()
  }
  async rendezvous(
    expiresAt: number,
    purpose: 'enrollment' | 'space'
  ): Promise<{ transport: 'plus-relay'; relay: string; ticket: string; expiresAt: number }> {
    const stored = this.read()
    if (!stored?.registration || !stored.connectorToken) throw new NetError('not_enrolled')
    if (stored.pending && stored.pending.purpose !== 'rendezvous')
      throw new NetError('outcome_uncertain')
    if (stored.pending && (stored.pending.intent as { purpose?: string }).purpose !== purpose)
      throw new NetError('outcome_uncertain')
    const ticket = stored.pending?.ticket ?? randomBytes(32).toString('base64url'),
      intent = stored.pending?.intent ?? {
        registrationId: stored.registration.id,
        generation: stored.registration.generation,
                ticketHash: createHash('sha256')
          .update(Buffer.from(ticket, 'base64url'))
          .digest('base64url'),
        expiresAt,
        recoveryUntil: expiresAt,
        purpose
      }
    const body =
      stored.pending?.body ??
      (await this.signed(stored.configuration, 'rendezvous', intent, stored.connectorToken))
    stored.pending = { purpose: 'rendezvous', intent, body, ticket }
    this.save(stored)
    try {
      await this.post(stored.configuration, '/v1/net/rendezvous', stored.connectorToken, {
        ...body,
        connectorToken: stored.connectorToken
      })
    } catch (error) {
      if (error instanceof RejectedRendezvous) {
        const current = this.read()
        if (
          current?.pending?.purpose === 'rendezvous' &&
          Buffer.from(canonicalJson(current.pending)).equals(canonicalJson(stored.pending))
        ) {
          delete current.pending
          this.save(current)
        }
      }
      throw error
    }
    delete stored.pending
    this.save(stored)
    return {
      transport: 'plus-relay',
      relay: stored.configuration.audience,
      ticket,
      expiresAt: Number((intent as { expiresAt: number }).expiresAt)
    }
  }
  async allow(source: NodeId, ttlMs: number, revoke = false): Promise<void> {
    const stored = this.read()
    if (!stored?.registration || !stored.connectorToken) throw new NetError('not_enrolled')
    if (stored.pending && stored.pending.purpose !== 'route')
      throw new NetError('outcome_uncertain')
    const intent = stored.pending?.intent ?? {
      registrationId: stored.registration.id,
      generation: stored.registration.generation,
      source,
      expiresAt: this.now() + ttlMs,
      revoke
    }
    const body =
      stored.pending?.body ??
      (await this.signed(stored.configuration, 'route', intent, stored.connectorToken))
    stored.pending = { purpose: 'route', intent, body }
    this.save(stored)
    await this.post(stored.configuration, '/v1/net/routes', stored.connectorToken, {
      ...body,
      connectorToken: stored.connectorToken
    })
    delete stored.pending
    this.save(stored)
  }
  managedSpaceRoutes(): Array<{ node: NodeId; user: UserId; expiresAt: number }> {
    const stored = this.read()
    return Object.entries(stored?.managedSpaceRoutes ?? {}).map(([node, row]) => ({
      node: node as NodeId,
      ...row
    }))
  }
  rememberSpaceRoute(node: NodeId, user: UserId): void {
    const stored = this.read()
    if (!stored?.registration) throw new NetError('not_enrolled')
    stored.managedSpaceRoutes ??= {}
    if (!stored.managedSpaceRoutes[node] && Object.keys(stored.managedSpaceRoutes).length >= 128)
      throw new NetError('too_large')
    stored.managedSpaceRoutes[node] ??= { user, expiresAt: 0 }
    if (stored.managedSpaceRoutes[node].user !== user) throw new NetError('conflict')
    this.save(stored)
  }
  async reconcileSpaceRoutes(authorized: (user: UserId, node: NodeId) => boolean): Promise<void> {
    const pending = this.read()?.pending
    if (pending?.purpose === 'route') {
      const original = pending.intent as { source: NodeId; expiresAt: number; revoke: boolean }
      await this.allow(
        original.source,
        Math.max(1, original.expiresAt - this.now()),
        original.revoke
      )
    }
    for (const row of this.managedSpaceRoutes()) {
      const allowed = authorized(row.user, row.node)
      if (allowed && row.expiresAt > this.now() + 60000) continue
      await this.allow(row.node, 120000, !allowed)
      const stored = this.read()!
      if (allowed) stored.managedSpaceRoutes![row.node].expiresAt = this.now() + 120000
      else delete stored.managedSpaceRoutes![row.node]
      this.save(stored)
    }
  }
  async revoke(): Promise<void> {
    const stored = this.read()
    if (!stored?.registration || !stored.connectorToken) return
    try {
      await this.post(
        stored.configuration,
        `/v1/net/registrations/${stored.registration.id}/revoke`,
        stored.connectorToken,
        { generation: stored.registration.generation }
      )
    } finally {
      // Signing out is local first: a server that no longer knows this
      // registration (e.g. a replaced backend) must not keep stale credentials here.
      this.clear()
    }
  }
  registration(audience: string): { registrationId: string; generation: number } {
    const stored = this.read()
    if (!stored?.registration || stored.configuration.audience !== canonicalAudience(audience))
      throw new NetError('forbidden')
    if (stored.registration.expiresAt <= this.now()) {
      // The lease lapsed while offline or asleep, but the connector credential can still renew it:
      // surface a temporary route outage so dials back off and retry instead of blocking permanently.
      // A pending sign-in (bind or register) blocks renewal until the user signs in again, so it stays
      // forbidden. A pending renew or route replays on renewal, and a rendezvous clears once it expires.
      const renewable =
        !stored.pending || ['renew', 'route', 'rendezvous'].includes(stored.pending.purpose)
      if (stored.connectorToken && !stored.refused && renewable)
        throw new NetError('route_unreachable', 'Mousse ID registration is reconnecting.')
      throw new NetError('forbidden')
    }
    return { registrationId: stored.registration.id, generation: stored.registration.generation }
  }
  configuration(): PlusConfiguration | undefined {
    return this.read()?.configuration
  }
  /** The direct-path fields (`directWebrtc`, `stun`) of the signed-in service's configuration. */
  async directPath(): Promise<DirectPathConfig> {
    const configuration = this.configuration()
    if (!configuration) return DEFAULT_DIRECT_PATH
    return parseDirectPathConfig(await this.loginHttp<unknown>(configuration, '/v1/net/config'))
  }
  clear(): void {
    this.guard()
    this.options.keys.deleteSecret(SECRET)
  }
}
