import { generateKeyPairSync, randomBytes } from 'node:crypto'
import type { NodeId, UserId } from '../../../shared/net'
import { NetError } from '../../../shared/net'
import type { NetLocalMethod, PlusConfiguration, PlusStatus } from '../../../shared/net/local'
import type { HostedNet, HostedNetHost, HostedNetModule, HostedRelayTransports } from '../hosted'
import { hostedNotConfigured } from '../hosted'
import type { RelayRendezvous } from '../relay/protocol'
import {
  accountNetworkKept,
  HostedProfileService,
  isAccountNetwork,
  type PlusEnrollmentRequest
} from './HostedProfileService'
import {
  enrollmentJoinUrl,
  enrollmentMatchCode,
  openRequestSeal,
  sealInviteForOffer,
  sealInviteForRequest
} from './enrollmentSeal'
import { joinTarget, MousseIdJoin, type JoinGrant } from './MousseIdJoin'
import { rawPublicKey } from '../identity/crypto'
import { createHostedRelayTransports } from './relayTransports'
import { DEFAULT_DIRECT_PATH, type DirectPathConfig } from '../transports/phoneWebRtc'

/**
 * The longest wait between registration renewals. A registration lasts 10 minutes (60 seconds on
 * older Mousse ID) and is renewed at a third of the time left, so it always outlasts the relay's
 * next admission renewal.
 */
const RENEW_MAX_MS = 5 * 60_000

/**
 * Timers stop counting while the computer sleeps, so a renewal wait is taken in steps of at most
 * this long against the wall clock: after a night asleep the lapsed registration is renewed within
 * seconds of waking, not up to RENEW_MAX_MS later.
 */
const RENEW_WAKE_CHECK_MS = 15_000

/** The shortest wait a Space-peer route can impose between renewal passes, so a failing pass cannot spin. */
const RENEW_MIN_MS = 20_000

/**
 * Space-peer route approvals last 2 minutes and are refreshed once less than a minute is left, but
 * only by the renewal pass. This is how long before an approval gets that low the next pass must run.
 */
const ROUTE_REFRESH_LEAD_MS = 60_000

/**
 * How long to wait before the next renewal pass: a third of the registration lease (at most
 * RENEW_MAX_MS), or sooner when a Space-peer route approval needs refreshing first. A computer
 * without a lease passes every 20 seconds.
 */
export function renewalDelayMs(
  leaseExpiresAt: number | undefined,
  routes: ReadonlyArray<{ expiresAt: number }>,
  now: number
): number {
  let delay =
    leaseExpiresAt === undefined
      ? RENEW_MIN_MS
      : Math.min(RENEW_MAX_MS, Math.max(1000, (leaseExpiresAt - now) / 3))
  for (const route of routes)
    delay = Math.min(delay, Math.max(RENEW_MIN_MS, route.expiresAt - ROUTE_REFRESH_LEAD_MS - now))
  return delay
}

/** How often a signed-in authority checks Mousse ID for phones asking to join. */
const PLUS_ENROLLMENT_POLL_MS = 15000
/** How often a joining computer asks Mousse ID whether its request was approved. */
const JOIN_POLL_MS = 2000
/** How often a signed-in computer reads Mousse ID's direct-path configuration again. */
const DIRECT_PATH_REFRESH_MS = 10 * 60_000

/** The Mousse ID module: account sign-in, the hosted relay lease and phone enrollment. */
export const mousseIdNetModule: HostedNetModule = {
  create: (host) => new HostedNetController(host)
}

interface JoinRun {
  id: string
  settled: boolean
  status?: PlusStatus
  error?: unknown
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new NetError('cancelled'))
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = () => {
      clearTimeout(timer)
      reject(new NetError('cancelled'))
    }
    signal.addEventListener('abort', stop, { once: true })
  })
}

export class HostedNetController implements HostedNet {
  readonly transports: HostedRelayTransports
  private hostedProfile?: HostedProfileService
  private hostedConsentFenced = false
  private plusAbortBound = false
  private plusRenewal?: ReturnType<typeof setTimeout>
  private plusRenewalDueAt = 0
  private enrollmentList: PlusEnrollmentRequest[] = []
  private enrollmentPoll?: ReturnType<typeof setTimeout>
  private enrollmentAbortBound = false
  /** Requests approved (or tried) once on their own; a failed one is not retried every poll. */
  private requestsTried = new Set<string>()
  private requestsApproved = new Set<string>()
  private direct: DirectPathConfig = DEFAULT_DIRECT_PATH
  private directReadAt?: number
  private joinClient?: MousseIdJoin
  /** The join sign-in whose approval arrived: joining runs in the background while `finish` is polled. */
  private joining?: JoinRun

  constructor(private readonly host: HostedNetHost) {
    this.transports = createHostedRelayTransports(() => this.service())
  }

  status(): PlusStatus {
    const state = this.host.loadedRuntime()
    return !this.host.signal.aborted &&
      state &&
      state.identity.self() &&
      state.keys.state() === 'unlocked' &&
      state.keys.protectedAtRest()
      ? this.service().status()
      : hostedNotConfigured()
  }

  connected(): boolean {
    return this.service().status().connected
  }

  directPath(): DirectPathConfig {
    return this.direct
  }

  /**
   * Reads Mousse ID's direct-path configuration (the WebRTC kill switch and STUN servers) when
   * it is older than ten minutes or `force` is set. An unreachable service keeps the last value.
   */
  private async refreshDirectPath(force = false): Promise<void> {
    const now = this.host.clock.monotonic()
    if (
      !force &&
      this.directReadAt !== undefined &&
      now - this.directReadAt < DIRECT_PATH_REFRESH_MS
    )
      return
    let next: DirectPathConfig
    try {
      next = await this.service().directPath()
    } catch {
      return
    }
    this.directReadAt = now
    if (next.webrtc === this.direct.webrtc && next.stun.join(' ') === this.direct.stun.join(' '))
      return
    this.direct = next
    this.host.directPathChanged()
  }

  consentFenced(): boolean {
    return this.hostedConsentFenced
  }

  cancelLogin(): { cancelled: true } {
    this.hostedProfile?.cancelLogin()
    this.joinClient?.cancel()
    return { cancelled: true }
  }

  private join(): MousseIdJoin {
    return (this.joinClient ??= new MousseIdJoin({
      signal: this.host.signal,
      now: () => this.host.clock.now()
    }))
  }

  handlesJoin(id: string): boolean {
    return this.joining?.id === id || !!this.joinClient?.pending(id)
  }

  /**
   * Sign-in on a computer with no network identity. Approval in the browser is the only step:
   * the computer then joins the account's existing network (its owner adds it without a code),
   * or, on an account with no computers yet, creates the network.
   */
  async joinSignIn(method: NetLocalMethod, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'net.plus.discover':
        return this.join().discover(String(params.apiOrigin))
      case 'net.plus.login.begin':
        this.joining = undefined
        return this.join().begin(
          params.configuration as Omit<PlusConfiguration, 'accountId'>,
          String(params.deviceName)
        )
      case 'net.plus.login.finish': {
        const id = String(params.id),
          running = this.joining
        if (running?.id !== id) {
          const entry: JoinRun = { id, settled: false }
          const grant = await this.join().finish(id)
          this.joining = entry
          void this.completeJoin(grant)
            .then(
              (status) => {
                entry.status = status
              },
              (error) => {
                entry.error = error
              }
            )
            .finally(() => {
              entry.settled = true
              this.host.emit()
            })
        } else if (running.settled) {
          this.joining = undefined
          if (running.error) throw running.error
          return running.status
        }
        throw new NetError('peer_offline', 'Adding this computer to your devices.')
      }
      default:
        throw new NetError('bad_request')
    }
  }

  private async completeJoin(grant: JoinGrant): Promise<PlusStatus> {
    const client = this.join(),
      deviceName = grant.deviceName,
      found = joinTarget(await client.inventory(grant)),
      account = grant.email ? { email: grant.email } : {},
      own = this.host.ownNode(),
      // A computer alone on its own network that the account already lists keeps it.
      target = found && found.node !== own ? found : undefined
    if (target) {
      if (!target.online) throw new NetError('authority_offline')
      // A computer alone on its own network leaves it to join the account's devices.
      if (own) await this.host.leaveLoneNetwork()
      const { transportFingerprint } = await this.host.serial(() => this.host.prepareJoin())
      try {
        await this.joinTarget(grant, target.node, deviceName, transportFingerprint)
      } catch (error) {
        // Keys made for a request that never left this computer are not kept.
        await this.host.dropUnsentJoin().catch(() => {})
        throw error
      }
    } else if (!own) await this.host.serial(() => this.host.createIdentity(deviceName))
    return this.host.serial(async () => {
      this.assertTransportCapacity()
      let status: PlusStatus
      try {
        status = await this.service().useGrant(grant.configuration, grant.accessToken, !target, account)
      } catch (error) {
        // The account keeps a devices list whose owner computer isn't signed in to Mousse ID right
        // now, so there was nothing to join. That computer adds this one once it is open.
        if (!target && isAccountNetwork(error)) throw new NetError('authority_offline')
        throw error
      }
      await this.useHostedRelay()
      return status
    })
  }

  /** Asks the account's owner computer for an invitation pinned to these keys, then joins with it. */
  private async joinTarget(
    grant: JoinGrant,
    target: NodeId,
    deviceName: string,
    transportFingerprint: string
  ): Promise<void> {
    const client = this.join(),
      box = generateKeyPairSync('x25519').privateKey,
      request = await client.requestToJoin(grant, {
        target,
        deviceName,
        boxPublicKey: rawPublicKey(box),
        transportFingerprint
      })
    let sealed: string | undefined
    while (!(sealed = await client.readRequest(grant, request.id))) {
      if (this.host.clock.now() + JOIN_POLL_MS >= Math.min(request.expiresAt, grant.expiresAt))
        throw new NetError('authority_offline')
      await abortableDelay(JOIN_POLL_MS, this.host.signal)
    }
    const invite = openRequestSeal(
      sealed,
      box.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
      request.id
    )
    await this.host.joinWithInvite(invite, deviceName)
  }

  async request(method: NetLocalMethod, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'net.plus.discover':
        return this.service().discover(String(params.apiOrigin))
      case 'net.plus.login.begin':
        return this.service().beginLogin(
          params.configuration as Omit<PlusConfiguration, 'accountId'>,
          String(params.deviceName),
          params.bindRoot === true
        )
      case 'net.plus.configure':
        return this.service().configure(params.configuration as PlusConfiguration)
      case 'net.plus.login.finish': {
        this.assertTransportCapacity()
        let status: PlusStatus
        try {
          status = await this.service().finishLogin(String(params.id))
        } catch (error) {
          // Signed in with its own identity, this computer was refused a second devices list. One
          // that can leave its network joins the account's list at its next sign-in; one that
          // can't keeps working on its own.
          if (isAccountNetwork(error) && !this.host.mayJoinAccount()) throw accountNetworkKept()
          throw error
        }
        await this.useHostedRelay()
        return status
      }
      case 'net.plus.renew': {
        await this.fenceUnauthorizedSpaceRoutes()
        const status = await this.service().renew()
        await this.reconcileSpaceRoutes()
        await this.host.restartTransports()
        this.armRenewal()
        return status
      }
      case 'net.plus.allow':
        await this.service().allow(
          params.node as NodeId,
          Number(params.ttlMs),
          params.revoke === true
        )
        return { approved: params.revoke !== true }
      case 'net.plus.bind':
        return this.service().bind(
          params.configuration as PlusConfiguration,
          String(params.accountToken)
        )
      case 'net.plus.connect': {
        this.assertTransportCapacity()
        const status = await this.service().connect(String(params.accountToken))
        await this.useHostedRelay()
        return status
      }
      case 'net.plus.disconnect': {
        this.host.saveHostedTransport(undefined)
        await this.host.activate()
        if (this.plusRenewal) clearTimeout(this.plusRenewal)
        this.plusRenewal = undefined
        this.stopEnrollmentPoll()
        // The relay lease expires on its own; a backend that no longer knows it
        // must not stop this computer from signing out.
        await this.service()
          .revoke()
          .catch(() => undefined)
        this.service().clear()
        return hostedNotConfigured()
      }
      case 'net.plus.enrollment.approve': {
        const id = String(params.id),
          request =
            this.enrollmentList.find((row) => row.id === id) ??
            (await this.refreshEnrollmentRequests()).find((row) => row.id === id)
        if (!request || request.expiresAt <= this.host.clock.now())
          throw new NetError('invite_invalid', 'This phone request has expired or was withdrawn.')
        const invite = await this.approveRequest(request)
        this.setEnrollmentRequests(this.enrollmentList.filter((row) => row.id !== id))
        return { approved: true, ...invite }
      }
      case 'net.plus.enrollment.deny': {
        const id = String(params.id)
        await this.service().denyEnrollmentRequest(id)
        this.setEnrollmentRequests(this.enrollmentList.filter((row) => row.id !== id))
        return { denied: true }
      }
      case 'net.plus.enrollment.offer': {
        if (!this.service().status().connected) throw new NetError('not_enrolled')
        // The QR code is for a phone ("Add phone"), so the authority records the device as one.
        const invite = await this.host.issueRendezvousInvite({
            kind: 'phone',
            ...(params.name === undefined ? {} : { name: String(params.name) })
          }),
          key = randomBytes(32)
        try {
          const offer = await this.service().enrollmentOffer(sealInviteForOffer(invite.text, key))
          return {
            offerId: offer.id,
            url: enrollmentJoinUrl(offer.apiOrigin, offer.id, key),
            inviteId: invite.invite,
            expiresAt: Math.min(offer.expiresAt, invite.expiresAt)
          }
        } catch (error) {
          this.host.revokeUnsentInvite(invite.invite, error)
          throw error
        } finally {
          key.fill(0)
        }
      }
      default:
        throw new NetError('bad_request')
    }
  }

  /** After sign-in: the hosted relay replaces any earlier one and the transports restart. */
  private async useHostedRelay(): Promise<void> {
    this.host.saveHostedTransport(
      this.host.validateTransport({
        id: 'plus-relay',
        enabled: true,
        settings: { address: this.service().configuration()!.audience }
      })
    )
    await this.host.restartTransports()
    this.armRenewal()
    await this.refreshDirectPath(true)
  }

  private assertTransportCapacity(): void {
    if (this.host.transportRows().filter((row) => row.id !== 'plus-relay').length >= 8)
      throw new NetError('too_large')
  }

  private hostedRelayEnabled(): boolean {
    return this.host.transportRows().some((row) => row.id === 'plus-relay' && row.enabled)
  }

  async recoverLease(): Promise<void> {
    const state = this.host.loadedRuntime()
    if (
      !this.hostedRelayEnabled() ||
      state?.keys.state() !== 'unlocked' ||
      !state.keys.protectedAtRest()
    )
      return
    try {
      const wasConnected = this.service().status().connected
      await this.fenceUnauthorizedSpaceRoutes()
      await this.service().renew()
      await this.reconcileSpaceRoutes()
      if (!wasConnected && this.service().status().connected) this.host.hostedRecovered?.()
    } catch (error) {
      this.failed(error)
    }
    await this.refreshDirectPath(true)
  }

  private async fenceUnauthorizedSpaceRoutes(): Promise<void> {
    if (
      this.service()
        .managedSpaceRoutes()
        .some(
          (row) =>
            !this.host.featureEnabled('netSpaces') ||
            !this.host.hostedSpacePeerAuthorized(row.user, row.node)
        )
    ) {
      this.hostedConsentFenced = true
      await this.host.suspendHostedTransport()
    }
  }

  private async reconcileSpaceRoutes(): Promise<void> {
    const hosted = this.service(),
      authorized = (user: UserId, node: NodeId) =>
        this.host.featureEnabled('netSpaces') && this.host.hostedSpacePeerAuthorized(user, node)
    try {
      await this.fenceUnauthorizedSpaceRoutes()
      await hosted.reconcileSpaceRoutes(authorized)
      if (this.hostedConsentFenced) {
        this.hostedConsentFenced = false
        await this.host.reactivateIfRunning()
      }
    } finally {
      this.rescheduleRenewal()
    }
  }

  /**
   * A pending renewal timer was timed from the routes that existed when it was armed. A route added
   * or refreshed since then (a peer joining a Space, say) may need its approval refreshed sooner, so
   * time the wait again, but never later than the time already set: repeated reconciliation must
   * not keep postponing the registration renewal. Does nothing while no timer is pending, such as
   * during a renewal pass.
   */
  private rescheduleRenewal(): void {
    if (!this.plusRenewal) return
    const dueAt = this.plusRenewalDueAt
    clearTimeout(this.plusRenewal)
    this.plusRenewal = undefined
    this.armRenewal(dueAt)
  }

  membershipChanged(): void {
    const state = this.host.loadedRuntime()
    if (
      this.host.signal.aborted ||
      !this.host.enabled() ||
      !state?.identity.self() ||
      state.keys.state() !== 'unlocked' ||
      !state.keys.protectedAtRest()
    )
      return
    void this.host
      .serial(async () => {
        if (!this.service().status().connected) return
        await this.reconcileSpaceRoutes()
      })
      .catch((error) => {
        this.failed(error)
        this.armRenewal()
      })
  }

  async spaceJoined(node: NodeId, user: UserId): Promise<void> {
    if (!this.host.hostedListening()) return
    await this.host.serial(async () => {
      this.service().rememberSpaceRoute(node, user)
      await this.reconcileSpaceRoutes()
    })
  }

  async prepareSpaceRendezvous(
    expiresAt: number,
    uses: number
  ): Promise<RelayRendezvous | undefined> {
    if (!this.host.hostedListening()) return
    if (uses !== 1)
      throw new NetError(
        'bad_request',
        'Hosted Space invitations admit one exact source device; create separate invitations for each participant.'
      )
    return this.host.serial(() =>
      this.service().rendezvous(Math.min(expiresAt, Date.now() + 599000), 'space')
    )
  }

  /**
   * Records a failure of background Mousse ID work for `net.status`. A folded devices list is not
   * a failure: the account row says it (PlusStatus `reason`), and the link is already dropped.
   */
  private failed(error: unknown): void {
    if (!isAccountNetwork(error)) this.host.fail(error)
    this.host.emit()
  }

  /**
   * Mousse ID folded this computer's devices list into the account's one list and refuses its
   * registration for good. The sign-in is already dropped; the hosted relay goes too, as when
   * signed out, so nothing retries it. Signing in again joins the account's list.
   */
  private listMerged(): void {
    if (this.plusRenewal) clearTimeout(this.plusRenewal)
    this.plusRenewal = undefined
    this.stopEnrollmentPoll()
    this.host.saveHostedTransport(undefined)
    void this.host
      .serial(() => this.host.restartTransports())
      .catch((error) => this.failed(error))
      .finally(() => this.host.emit())
    this.host.emit()
  }

  identityReset(): void {
    if (this.plusRenewal) clearTimeout(this.plusRenewal)
    this.plusRenewal = undefined
    this.stopEnrollmentPoll()
    this.hostedProfile?.cancelLogin()
    this.hostedProfile = undefined
    this.hostedConsentFenced = false
    this.requestsTried.clear()
    this.requestsApproved.clear()
    this.direct = DEFAULT_DIRECT_PATH
    this.directReadAt = undefined
  }

  resumeRenewal(): void {
    if (!this.hostedRelayEnabled()) return
    this.armRenewal()
  }

  rosterChanged(): void {
    if (this.host.signal.aborted || !this.hostedRelayEnabled()) return
    try {
      if (!this.service().status().registrationId) return
    } catch {
      // Locked or not enrolled: the next renewal after unlock carries the roster.
      return
    }
    if (this.plusRenewal) clearTimeout(this.plusRenewal)
    this.plusRenewal = undefined
    this.armRenewal(this.host.clock.now())
  }

  private armRenewal(notAfter?: number): void {
    if (this.host.signal.aborted) return
    this.armEnrollmentPoll(1000)
    if (this.plusRenewal) return
    const status = this.service().status()
    if (!status.configured || !status.registrationId) return
    const now = this.host.clock.now(),
      delay = Math.max(
        0,
        Math.min(
          renewalDelayMs(
            status.connected ? status.expiresAt! : undefined,
            this.service().managedSpaceRoutes(),
            now
          ),
          notAfter === undefined ? Infinity : notAfter - now
        )
      )
    this.plusRenewalDueAt = now + delay
    this.waitForRenewal()
    if (!this.plusAbortBound) {
      this.plusAbortBound = true
      this.host.signal.addEventListener(
        'abort',
        () => {
          if (this.plusRenewal) clearTimeout(this.plusRenewal)
          this.plusRenewal = undefined
        },
        { once: true }
      )
    }
  }

  /** Runs the renewal pass once the wall clock reaches plusRenewalDueAt, checking in short steps. */
  private waitForRenewal(): void {
    const left = Math.max(0, this.plusRenewalDueAt - this.host.clock.now())
    this.plusRenewal = setTimeout(() => {
      this.plusRenewal = undefined
      if (this.host.signal.aborted) return
      if (this.host.clock.now() < this.plusRenewalDueAt) return this.waitForRenewal()
      void this.host
        .serial(async () => {
          try {
            const wasConnected = this.service().status().connected
            await this.fenceUnauthorizedSpaceRoutes()
            await this.service().renew()
            await this.reconcileSpaceRoutes()
            await this.refreshDirectPath()
            if (!wasConnected && this.service().status().connected) this.host.hostedRecovered?.()
          } finally {
            this.armRenewal()
          }
        })
        .catch((error) => this.failed(error))
    }, Math.min(left, RENEW_WAKE_CHECK_MS))
    this.plusRenewal.unref?.()
  }

  private enrollmentEligible(): boolean {
    try {
      const state = this.host.loadedRuntime()
      return (
        !this.host.closed() &&
        !this.host.signal.aborted &&
        !!state?.identity.self()?.isAuthority &&
        state.keys.state() === 'unlocked' &&
        state.keys.protectedAtRest() &&
        this.service().status().connected
      )
    } catch {
      return false
    }
  }

  private setEnrollmentRequests(next: PlusEnrollmentRequest[]): void {
    const changed =
      next.length !== this.enrollmentList.length ||
      next.some((row, index) => row.id !== this.enrollmentList[index]?.id)
    this.enrollmentList = next
    if (changed) this.host.emit()
  }

  /** With `approveDevices` (the poll, outside the serial queue) requests are approved. */
  private async refreshEnrollmentRequests(approveDevices = false): Promise<PlusEnrollmentRequest[]> {
    if (!this.enrollmentEligible()) {
      this.setEnrollmentRequests([])
      return []
    }
    const requests = await this.service().enrollmentRequests()
    // A device asks only after signing in to this same Mousse ID account, which is the consent: a
    // computer or a phone is added without a question. A request whose approval failed stays listed,
    // so the person can approve or deny it by hand.
    for (const request of requests)
      if (approveDevices && !this.requestsTried.has(request.id)) {
        this.requestsTried.add(request.id)
        await this.host
          .serial(() => this.approveRequest(request))
          .then(() => this.requestsApproved.add(request.id))
          .catch((error) => this.failed(error))
      }
    this.setEnrollmentRequests(requests.filter((row) => !this.requestsApproved.has(row.id)))
    return this.enrollmentList
  }

  /** Sends the device an invite sealed to its key, pinned to the transport key it asked with. */
  private async approveRequest(
    request: PlusEnrollmentRequest
  ): Promise<{ inviteId: string; expiresAt: number }> {
    const invite = await this.host.issueRendezvousInvite({
      name: request.deviceName,
      joinerTransportFingerprint: request.transportFingerprint,
      kind: request.kind
    })
    try {
      await this.service().approveEnrollmentRequest(
        request.id,
        sealInviteForRequest(invite.text, request.boxPublicKey, request.id)
      )
    } catch (error) {
      this.host.revokeUnsentInvite(invite.invite, error)
      throw error
    }
    return { inviteId: invite.invite, expiresAt: invite.expiresAt }
  }

  private armEnrollmentPoll(delayMs = PLUS_ENROLLMENT_POLL_MS): void {
    if (this.enrollmentPoll || !this.enrollmentEligible()) return
    this.enrollmentPoll = setTimeout(() => {
      this.enrollmentPoll = undefined
      void this.refreshEnrollmentRequests(true)
        .catch(() => {
          // Mousse ID may be unreachable or predate the mailbox; keep the last list and retry.
        })
        .finally(() => this.armEnrollmentPoll())
    }, delayMs)
    this.enrollmentPoll.unref?.()
    if (!this.enrollmentAbortBound) {
      this.enrollmentAbortBound = true
      this.host.signal.addEventListener('abort', () => this.stopEnrollmentPoll(), {
        once: true
      })
    }
  }

  private stopEnrollmentPoll(): void {
    if (this.enrollmentPoll) clearTimeout(this.enrollmentPoll)
    this.enrollmentPoll = undefined
    this.enrollmentList = []
  }

  enrollmentRequests(): {
    requests: Array<PlusEnrollmentRequest & { matchCode: string }>
  } {
    if (!this.enrollmentEligible()) return { requests: [] }
    this.armEnrollmentPoll(0)
    const now = this.host.clock.now()
    return {
      requests: this.enrollmentList
        .filter((row) => row.expiresAt > now)
        .map((row) => ({
          ...row,
          matchCode: enrollmentMatchCode(row.boxPublicKey, row.transportFingerprint)
        }))
    }
  }

  private service(): HostedProfileService {
    const rt = this.host.requireEnrolled()
    return (this.hostedProfile ??= new HostedProfileService({
      keys: rt.keys,
      now: () => this.host.clock.now(),
      signal: this.host.signal,
      identity: () => {
        const self = rt.identity.self()!,
          // Sign-in must work after this computer's delegation lapsed: Mousse ID checks only its
          // keys to sign in, and the renewed roster is fetched before it registers.
          hello = rt.enrollment.localHello(true)
        return {
          ...self,
          rootKey: rt.identity.pinnedRootKey(self.user)!,
          roster: hello.roster!,
          delegation: hello.delegation!
        }
      },
      listMerged: () => this.listMerged(),
      adoptRoster: (roster) => {
        const self = rt.identity.self()
        const root = self && rt.identity.pinnedRootKey(self.user)
        if (!root) return false
        return rt.identity.acceptRoster(roster, root).changed
      }
    }))
  }
}
