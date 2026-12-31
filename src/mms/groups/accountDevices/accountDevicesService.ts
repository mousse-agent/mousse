/**
 * Production MMS service owning self-hosted account-devices joining for one profile.
 *
 * Registered alongside `GroupService` and `ManagedHosted` in `MmsProfileServices`. Event-driven only
 * (zero timers, zero polling). Remains completely inert whenever `isAccountDevicesEnabled()` is
 * `false` (production defaults and all packaged builds).
 *
 * Gate: `canUseAccountDevices(serverFeatures, net.helperFeatures(), enabled())` where helper
 * features come from `HelperConnection.features()` (filtered through `ENGINE_FEATURES`) and server
 * features come from the Group's server-echoed capabilities.
 */

import type { EngineFeature } from '../../../shared/netEngine/local'
import type { GroupService } from '../GroupService'
import type { SecretCodec } from '../../providers/secretCodec'
import { AccountDeviceJoinCoordinator, type FirstLinkAttemptResult } from './coordinator'
import { TicketChallengeStore } from './firstLinkGate'
import {
  createGroupsAccountClientPort,
  type GroupsAccountClientPortContext
} from './groupsAccountClient'
import {
  PendingTicketOutbox,
  type ClearReason,
  type OutboxStoragePort,
  type PendingTicketInput,
  type RedactedPendingTicket,
  type RetryTrigger
} from './pendingOutbox'
import {
  ACCOUNT_DEVICES_CAPABILITY,
  GROUPS_SLOTS_HELPER_FEATURE,
  canUseAccountDevices,
  isAccountDevicesEnabled,
  isCurrentHelperScope,
  type AccountDevicesClientPort,
  type AccountDevicesHelperPort,
  type HelperAccountDevicesEvent,
  type HelperBindReply,
  type HelperFreshListReply,
  type HelperPublishSlotsReply,
  type HelperReadSlotsReply,
  type HelperRefreshListReply,
  type HelperScope
} from './ports'

export interface AccountDevicesNetSource {
  /** Filtered helper hello features from `HelperConnection.features()`. */
  helperFeatures(): readonly EngineFeature[]
  /** Active `(account, link)` scope, or `undefined` when unlinked or unknown. */
  currentScope(): HelperScope | undefined
  /** Notifies on helper `hello` / reconnect / close. */
  onHelperStateChange(listener: () => void): () => void
  /** Notifies on helper events (`plus.link`, `account.groups.list`, `groups.slots.changed`). */
  onHelperEvent(listener: (event: Record<string, unknown>) => void): () => void
  /** Sends a request to the currently attached helper (optional when `helperPort` is injected). */
  request?(op: string, fields: Record<string, unknown>): Promise<Record<string, unknown>>
}

export interface AccountDevicesGroupSource {
  /** Server-echoed feature/capability strings for one Group (must include `'account-devices'` to run). */
  groupFeatures(groupId: string): Promise<readonly string[]>
  /** Runs `groups.account` and other managed ops. */
  managed: GroupService['managed']
  /** Notifies when Group list or capabilities change. */
  onChanged?(listener: (reason: string) => void): () => void
}

export interface AccountDevicesServiceOptions {
  readonly profileId: string
  readonly net: AccountDevicesNetSource
  readonly groups: AccountDevicesGroupSource
  readonly storage: OutboxStoragePort
  readonly getCodec: () => SecretCodec
  readonly resolveTarget?: GroupsAccountClientPortContext['resolveTarget']
  /** Injectable for tests; defaults to `isAccountDevicesEnabled()`. */
  readonly desktopEnabled?: () => boolean
  /** Injectable for tests; defaults to adapting `net.request` / `net.onHelperEvent`. */
  readonly helperPort?: AccountDevicesHelperPort
  /** Injectable for tests; defaults to `createGroupsAccountClientPort(groups, ...)`. */
  readonly clientPort?: (still: () => boolean) => AccountDevicesClientPort
  readonly now?: () => number
  readonly onAttemptResult?: (groupId: string, memberId: string, result: FirstLinkAttemptResult) => void
}

const sameScope = (a: HelperScope | undefined, b: HelperScope | undefined): boolean =>
  a !== undefined && b !== undefined && a.account === b.account && a.link === b.link

const ticketKey = (groupId: string, memberId: string): string => `${groupId}:${memberId}`

const HELPER_SECOND_FIELDS = ['not_after', 'issued_at', 'list_issued_at', 'verified_online_at'] as const

/** `mousse-helper` reports list timestamps in Unix seconds; desktop gate compares against `Date.now()` ms. */
function normalizeHelperListReply<T>(reply: T): T {
  if (!reply || typeof reply !== 'object' || (reply as { state?: unknown }).state !== 'ok') return reply
  const out: Record<string, unknown> = { ...(reply as Record<string, unknown>) }
  for (const key of HELPER_SECOND_FIELDS) {
    const value = out[key]
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value * 1000
  }
  return out as T
}

function createDefaultHelperPort(
  net: AccountDevicesNetSource,
  subscribeEvent: (listener: (event: HelperAccountDevicesEvent) => void) => () => void
): AccountDevicesHelperPort {
  const send = async <T>(op: string, fields: Record<string, unknown>): Promise<T> => {
    if (!net.request) {
      const scope = net.currentScope() ?? { account: '0'.repeat(32), link: 0 }
      return { state: 'unavailable', ...scope } as unknown as T
    }
    return (await net.request(op, fields)) as unknown as T
  }
  return {
    listFresh: async ({ fresh }) => normalizeHelperListReply(await send<HelperFreshListReply>('account.groups.list', { fresh })),
    listRefresh: async () => normalizeHelperListReply(await send<HelperRefreshListReply>('account.groups.list', {})),
    bind: ({ group, device_key }) => send<HelperBindReply>('account.groups.bind', { group, device_key }),
    publishSlots: ({ entries, issued }) => send<HelperPublishSlotsReply>('groups.slots.publish', { entries, issued }),
    readSlots: () => send<HelperReadSlotsReply>('groups.slots.read', {}),
    subscribe: subscribeEvent
  }
}

export class AccountDevicesService {
  private readonly enabled: () => boolean
  private readonly now: () => number
  private readonly unsubscribers: Array<() => void> = []
  private readonly eventListeners = new Set<(event: HelperAccountDevicesEvent) => void>()
  private readonly inFlight = new Set<string>()
  private readonly serverFeatures = new Map<string, readonly string[]>()
  private outbox?: PendingTicketOutbox
  private coordinator?: AccountDeviceJoinCoordinator
  private activeScope?: HelperScope
  private gateEpoch = 0
  private started = false
  private disposed = false

  constructor(private readonly options: AccountDevicesServiceOptions) {
    this.enabled = options.desktopEnabled ?? isAccountDevicesEnabled
    this.now = options.now ?? Date.now
  }

  /** Subscribes to helper, account, and Group capability events and runs one `'start'` pass if enabled. */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.unsubscribers.push(
      this.options.net.onHelperStateChange(() => this.handleHelperStateChange()),
      this.options.net.onHelperEvent((event) => this.handleHelperEvent(event))
    )
    if (this.options.groups.onChanged) {
      this.unsubscribers.push(
        this.options.groups.onChanged((reason) => this.handleGroupChanged(reason))
      )
    }
    if (!this.enabled()) return
    void this.runTrigger('start')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.gateEpoch++
    this.outbox?.invalidateInFlight()
    for (const off of this.unsubscribers.splice(0)) off()
    this.eventListeners.clear()
    this.inFlight.clear()
    this.serverFeatures.clear()
  }

  /** Enqueues a pending ticket for the active scope (persisted only via OS-protected `SecretCodec`). */
  enqueuePending(input: PendingTicketInput): { readonly added: boolean; readonly key: string } {
    const scope = this.options.net.currentScope()
    if (!this.enabled() || !scope) return { added: false, key: ticketKey(input.groupId, input.memberId) }
    const { outbox } = this.ensureCoordinator(scope)
    const result = outbox.enqueue(input)
    return { added: result.added, key: result.key }
  }

  /** Returns redacted pending tickets for the active scope (never secrets). */
  listPending(): readonly RedactedPendingTicket[] {
    return this.outbox?.listPending() ?? []
  }

  /** Current filtered helper features from `HelperConnection.features()`. */
  helperFeatures(): readonly EngineFeature[] {
    return this.options.net.helperFeatures()
  }

  /** Explicit account change or sign-out/unlink hook. */
  onAccountChange(nextScope: HelperScope | undefined, reason: ClearReason = 'account_switch'): void {
    if (this.disposed) return
    if (!nextScope) {
      this.forceUnlink(reason)
      return
    }
    if (sameScope(this.activeScope, nextScope)) return
    this.gateEpoch++
    this.serverFeatures.clear()
    if (this.coordinator) {
      this.coordinator.switchScope({ profileId: this.options.profileId, ...nextScope }, reason)
    }
    this.activeScope = { ...nextScope }
    if (!this.enabled()) return
    void this.runTrigger('account_changed')
  }

  /** Explicit Group capability change notification (invalidates in-flight attempts whose echo changed). */
  handleGroupChanged(reason: string): void {
    if (this.disposed) return
    if (reason === 'permissions' || reason === 'features' || reason === 'capabilities') {
      // Invalidate any reply tied to an earlier capability read without discarding pending tickets.
      this.gateEpoch++
      this.outbox?.invalidateInFlight()
      this.serverFeatures.clear()
    }
    if (!this.enabled()) return
    if (reason === 'list' || reason === 'permissions' || reason === 'features' || reason === 'capabilities') {
      void this.runTrigger('list_changed')
    }
  }

  /** Manually triggers one event-driven pass (exposed for tests and bench). */
  async runTrigger(trigger: RetryTrigger): Promise<void> {
    if (this.disposed || !this.enabled()) return

    if (!this.options.net.helperFeatures().includes(GROUPS_SLOTS_HELPER_FEATURE)) {
      this.gateEpoch++
      this.outbox?.invalidateInFlight()
      return
    }

    const scope = this.options.net.currentScope()
    if (!scope) {
      this.forceUnlink('unlink')
      return
    }

    if (!sameScope(this.activeScope, scope)) {
      this.onAccountChange(scope, 'account_switch')
      return
    }

    const { outbox, coordinator } = this.ensureCoordinator(scope)
    const eligible = outbox.dispatchTrigger(trigger)
    await Promise.all(
      eligible.map((ticket) => this.attemptOne(coordinator, outbox, scope, ticket.groupId, ticket.memberId))
    )
  }

  private async attemptOne(
    coordinator: AccountDeviceJoinCoordinator,
    outbox: PendingTicketOutbox,
    startScope: HelperScope,
    groupId: string,
    memberId: string
  ): Promise<void> {
    const key = ticketKey(groupId, memberId)
    if (this.inFlight.has(key)) return
    this.inFlight.add(key)

    const startEpoch = this.gateEpoch
    try {
      const features = await this.options.groups.groupFeatures(groupId)
      if (!this.isStillLive(startEpoch, startScope, features)) {
        // Server does not echo `account-devices` or gate changed mid-read: keep ticket pending, run nothing.
        return
      }
      this.serverFeatures.set(groupId, features)

      if (!canUseAccountDevices(features, this.options.net.helperFeatures(), this.enabled())) {
        return
      }

      const result = await coordinator.attemptFirstLink(groupId, memberId)
      if (this.disposed || startEpoch !== this.gateEpoch || !sameScope(this.options.net.currentScope(), startScope)) {
        return
      }
      this.options.onAttemptResult?.(groupId, memberId, result)
    } catch {
      // Fail closed; pending ticket stays in outbox for the next event trigger.
      void outbox
    } finally {
      this.inFlight.delete(key)
    }
  }

  private isStillLive(startEpoch: number, startScope: HelperScope, features: readonly string[]): boolean {
    if (this.disposed || !this.enabled()) return false
    if (this.gateEpoch !== startEpoch) return false
    if (!sameScope(this.options.net.currentScope(), startScope)) return false
    if (!features.includes(ACCOUNT_DEVICES_CAPABILITY)) return false
    return canUseAccountDevices(features, this.options.net.helperFeatures(), this.enabled())
  }

  private handleHelperStateChange(): void {
    if (this.disposed) return
    if (!this.options.net.helperFeatures().includes(GROUPS_SLOTS_HELPER_FEATURE)) {
      // Helper closed or dropped `groups-slots` (e.g. account trust turned off): cancel in-flight attempts.
      this.gateEpoch++
      this.outbox?.invalidateInFlight()
      return
    }
    if (!this.enabled()) return
    void this.runTrigger('reconnect')
  }

  private handleHelperEvent(event: Record<string, unknown>): void {
    if (this.disposed) return
    if (event.ev === 'plus.link' && event.state === 'unlinked') {
      this.forceUnlink('unlink')
      return
    }
    if (event.ev === 'account.groups.list') {
      const scope = this.options.net.currentScope()
      if (event.state === 'key_changed') {
        if (!scope || isCurrentHelperScope(event as Partial<HelperScope>, scope)) {
          this.forceUnlink('key_changed')
        }
        return
      }
      if (!scope || !isCurrentHelperScope(event as Partial<HelperScope>, scope)) return
      if (event.state === 'changed') {
        for (const listener of this.eventListeners) {
          listener({ kind: 'account.groups.list', state: 'changed', account: scope.account, link: scope.link })
        }
        if (this.enabled()) void this.runTrigger('list_changed')
      }
      return
    }
    if (event.ev === 'groups.slots.changed') {
      const scope = this.options.net.currentScope()
      if (!scope || !isCurrentHelperScope(event as Partial<HelperScope>, scope)) return
      const writer = typeof event.writer === 'string' ? event.writer : ''
      const seq = typeof event.seq === 'number' || event.seq === null ? event.seq : null
      for (const listener of this.eventListeners) {
        listener({ kind: 'groups.slots.changed', writer, seq, account: scope.account, link: scope.link })
      }
      if (this.enabled()) void this.runTrigger('groups.slots.changed')
    }
  }

  private forceUnlink(reason: ClearReason): void {
    this.gateEpoch++
    this.serverFeatures.clear()
    this.activeScope = undefined
    this.coordinator?.cancel(reason)
  }

  private ensureCoordinator(scope: HelperScope): {
    outbox: PendingTicketOutbox
    coordinator: AccountDeviceJoinCoordinator
  } {
    if (this.outbox && this.coordinator && sameScope(this.activeScope, scope)) {
      return { outbox: this.outbox, coordinator: this.coordinator }
    }
    if (this.outbox && this.coordinator) {
      this.coordinator.switchScope({ profileId: this.options.profileId, ...scope }, 'account_switch')
      this.activeScope = { ...scope }
      return { outbox: this.outbox, coordinator: this.coordinator }
    }

    const outbox = new PendingTicketOutbox(
      { profileId: this.options.profileId, ...scope },
      this.options.storage,
      this.options.getCodec
    )
    outbox.load()
    const challenges = new TicketChallengeStore()

    const rawHelper =
      this.options.helperPort ??
      createDefaultHelperPort(this.options.net, (listener) => {
        this.eventListeners.add(listener)
        return () => this.eventListeners.delete(listener)
      })

    const stillFor = (groupId: string): boolean => {
      const current = this.options.net.currentScope()
      if (this.disposed || !this.enabled() || !current || !sameScope(current, this.activeScope)) return false
      if (!this.options.net.helperFeatures().includes(GROUPS_SLOTS_HELPER_FEATURE)) return false
      const features = this.serverFeatures.get(groupId)
      if (!features || !canUseAccountDevices(features, this.options.net.helperFeatures(), this.enabled())) return false
      return true
    }

    const gatedClient = (groupIdRef: { current: string }): AccountDevicesClientPort => {
      const still = () => stillFor(groupIdRef.current)
      const base = this.options.clientPort
        ? this.options.clientPort(still)
        : createGroupsAccountClientPort(this.options.groups, {
            resolveTarget:
              this.options.resolveTarget ??
              (({ groupId, memberId, ticketId }) => ({
                operationId: `acct-${ticketId}`,
                group: groupId,
                server: memberId
              })),
            still
          })
      return {
        requestTicketChallenge: async (input) => {
          groupIdRef.current = input.groupId
          if (!still()) throw new Error('account-devices gate closed')
          return base.requestTicketChallenge(input)
        },
        redeemDeviceTicket: async (input) => {
          groupIdRef.current = input.groupId
          if (!still()) return { ok: false, error: 'stale_scope' }
          const reply = await base.redeemDeviceTicket(input)
          if (!still()) return { ok: false, error: 'stale_scope' }
          return reply
        },
        refreshAccountDevice: base.refreshAccountDevice,
        openAccountDevice: base.openAccountDevice,
        readMemberRights: base.readMemberRights
      }
    }

    const groupIdRef = { current: '' }
    const coordinator = new AccountDeviceJoinCoordinator(
      outbox,
      challenges,
      rawHelper,
      gatedClient(groupIdRef),
      this.now,
      { desktopEnabled: true }
    )
    this.outbox = outbox
    this.coordinator = coordinator
    this.activeScope = { ...scope }
    return { outbox, coordinator }
  }
}
