import * as fs from 'node:fs'
import { dirname } from 'node:path'
import type { ComputerGroupMethod } from '../../shared/bridge/computerGroups'
import type { RoutedReply } from '../../shared/bridge/routed'
import type { BotRights, JoinableBot } from '../../shared/groupPermissions'
import type {
  GroupAccountComputer,
  GroupComputerAddRequest,
  GroupComputerAddResult,
  GroupComputerBotsResult,
  GroupComputerWireAddRequest,
  PendingComputerAdd,
  RecentComputerAddOutcome
} from '../../shared/groupsComputerPersonal'
import type { NodeId } from '../../shared/net'
import { atomicWriteFileSync, fsyncDirectorySync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { DomainRpcError } from '../protocol/domainRegistry'
import { validComputerProposal } from './validation'

const DEFAULT_LIST_TIMEOUT_MS = 10_000
const DEFAULT_ADD_TIMEOUT_MS = 20_000
const DEFAULT_OFFER_TIMEOUT_MS = 5_000
const MAX_RECENT_OUTCOMES = 50

const HEX32 = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const OFFLINE_CODES = new Set([
  'computer_offline',
  'computer_connecting',
  'computer_slow',
  'deadline_exceeded',
  'peer_offline',
  'route_unreachable'
])
const TERMINAL_REFUSAL_CODES = new Set([
  'stale_revision',
  'id_conflict',
  'earlier_access',
  'limit',
  'invalid_params'
])

/** Persisted record for a remote bot add submitted from this computer. */
export interface PendingComputerAddRecord {
  v: 1
  profileId: string
  account: string
  node: string
  device: string
  pairing: string
  spaceId: string
  request: GroupComputerAddRequest
  createdAt: number
  state: 'pending' | 'unknown'
}

export interface PendingComputerAddStore {
  load(): PendingComputerAddRecord[]
  save(records: PendingComputerAddRecord[]): void
}

export interface ComputerPersonalClientDeps {
  profileId: string
  /** Current signed-in Mousse ID hash (32-char hex); undefined when signed out or unknown. */
  account(): string | undefined
  /** Whether account state is definitively known (`active` or `signed_out`), vs still starting up. */
  accountKnown(): boolean
  /** Verified same-account computer pairing (`NetEngineService.accountComputerPairing`). */
  computerPeer(node: NodeId): { device: string; pairing: string } | undefined
  /** Candidate paired computers from `PeerDirectory.computers()`. */
  computers(): Array<{ node: NodeId; name: string }> | undefined
  /** Whether `node` can be reached right now (`PeerDirectory.online`). */
  online(node: NodeId): boolean
  /** Checks whether online `node` offers `groups.computer.personal.list` v1 (`RoutedClient.computerGroupVersion`). */
  listVersion(node: NodeId, signal: AbortSignal): Promise<number | undefined>
  /** Calls one of `COMPUTER_GROUP_METHODS` on `node` (`RoutedClient.callComputerGroup`). */
  call(
    node: NodeId,
    method: ComputerGroupMethod,
    params: Record<string, unknown>,
    options: { deadlineMs?: number; signal?: AbortSignal }
  ): Promise<RoutedReply>
  store: PendingComputerAddStore
  onPeers(listener: () => void): () => void
  onStatus(listener: (node: NodeId) => void): () => void
  onAccount(listener: () => void): () => void
  onLink(listener: (linked: boolean, account?: string) => void): () => void
  emitChanged(): void
  listTimeoutMs?: number
  addTimeoutMs?: number
  offerTimeoutMs?: number
  now?: () => number
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isJoining = (error: { code: string; details?: unknown }): boolean =>
  error.code === 'not_in_group' && (error.details as { joining?: unknown } | undefined)?.joining === true
const samePeer = (
  a: { device: string; pairing: string } | undefined,
  b: { device: string; pairing: string } | undefined
): boolean => !!a && !!b && a.device === b.device && a.pairing === b.pairing

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const entry = value[key]
    if (entry !== undefined) out[key] = canonical(entry)
  }
  return out
}

const sameRequest = (a: GroupComputerAddRequest, b: GroupComputerAddRequest): boolean =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

/** Builds the cross-device wire add request using `spaceId` (never A's per-device `groupId`). */
const toWireAdd = (request: GroupComputerAddRequest, spaceId: string): GroupComputerWireAddRequest => {
  const { groupId: _localGroupId, ...rest } = request
  return { ...rest, spaceId }
}

function isValidRecord(value: unknown): value is PendingComputerAddRecord {
  if (!isRecord(value)) return false
  if (
    value.v !== 1 ||
    typeof value.profileId !== 'string' ||
    !value.profileId.length ||
    typeof value.account !== 'string' ||
    !value.account.length ||
    typeof value.node !== 'string' ||
    !value.node.length ||
    typeof value.device !== 'string' ||
    !value.device.length ||
    typeof value.pairing !== 'string' ||
    !value.pairing.length ||
    typeof value.spaceId !== 'string' ||
    !HEX32.test(value.spaceId) ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    (value.state !== 'pending' && value.state !== 'unknown') ||
    !isRecord(value.request) ||
    typeof value.request.groupId !== 'string' ||
    !HEX32.test(value.request.groupId)
  ) {
    return false
  }
  return validComputerProposal('groups.computer.personal.add', toWireAdd(value.request as unknown as GroupComputerAddRequest, value.spaceId))
}

/** Durable JSON file store using atomic temp-write + fsync + rename with private permissions. */
export function filePendingComputerAddStore(filePath: string): PendingComputerAddStore {
  return {
    load(): PendingComputerAddRecord[] {
      try {
        const raw = fs.readFileSync(filePath, 'utf8')
        const parsed = JSON.parse(raw) as unknown
        return Array.isArray(parsed) ? parsed.filter(isValidRecord) : []
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
        throw error
      }
    },
    save(records: PendingComputerAddRecord[]): void {
      const dir = dirname(filePath)
      ensurePrivateDirectory(dir)
      atomicWriteFileSync(filePath, JSON.stringify(records), { mode: 0o600 })
      fsyncDirectorySync(dir)
    }
  }
}

/**
 * Asking-computer (A) coordinator for `groups.computer.personal.*`:
 * - Lists verified same-Mousse-ID computers offering v1 (with offline state, no polling).
 * - Proxies per-computer bot list reads with bounded timeouts and account-scoped in-memory caching.
 * - Durably saves exact add requests before sending; resends the same request once on restart/reconnect;
 *   never moves an add to another computer; clears on terminal answer, sign-out, account switch, or unlink.
 */
export class ComputerPersonalClient {
  private readonly disposers: Array<() => void> = []
  private readonly listCache = new Map<string, GroupComputerBotsResult>()
  private readonly offerCache = new Map<string, { pairing: string; state: 'yes' | 'no' }>()
  /** A probe on its way, by account and node, with the pairing it was started under. */
  private readonly inFlightProbes = new Map<string, string>()
  private readonly probeGenerations = new Map<string, number>()
  /** Never reused, so a probe's generation can't come back after its node was cleared. */
  private probeSeq = 0
  private readonly recentOutcomes = new Map<string, RecentComputerAddOutcome>()
  private readonly nodeEpochs = new Map<string, number>()
  private readonly inFlightAdds = new Map<string, { request: GroupComputerAddRequest; work: Promise<GroupComputerAddResult> }>()
  private readonly peerOnline = new Map<string, boolean>()
  private readonly wasOnline = new Map<string, boolean>()
  private readonly resentOnline = new Set<string>()
  private pending: PendingComputerAddRecord[] = []
  private loaded = false
  private lastAccount: string | undefined
  private accountEpoch = 0
  private closed = false

  constructor(private readonly deps: ComputerPersonalClientDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  start(): void {
    if (this.closed) return
    this.disposers.push(
      this.deps.onPeers(() => this.handleEvent()),
      this.deps.onStatus(() => this.handleEvent()),
      this.deps.onAccount(() => this.handleEvent()),
      this.deps.onLink((linked) => this.handleEvent(linked))
    )
    this.handleEvent()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    this.listCache.clear()
    this.offerCache.clear()
    this.inFlightProbes.clear()
    this.probeGenerations.clear()
    this.recentOutcomes.clear()
    this.inFlightAdds.clear()
    this.resentOnline.clear()
    this.peerOnline.clear()
    this.wasOnline.clear()
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    try {
      this.pending = this.deps.store.load()
      this.loaded = true
    } catch {
      // Never treat an unreadable pending file as empty: leave loaded=false so new adds refuse to overwrite it.
    }
  }

  private savePending(next: PendingComputerAddRecord[]): void {
    if (!this.loaded) {
      throw new DomainRpcError('storage_unavailable', 'Could not read saved remote bot requests.')
    }
    // Throw on failure so callers never send an unsaved request.
    this.deps.store.save(next)
    this.pending = next
  }

  private trySavePending(next: PendingComputerAddRecord[]): void {
    if (!this.loaded) return
    this.pending = next
    try {
      this.deps.store.save(next)
    } catch {
      // In-memory state is already cleared; best-effort disk cleanup retries next reconcile.
    }
  }

  private bumpNode(node: string): void {
    this.nodeEpochs.set(node, (this.nodeEpochs.get(node) ?? 0) + 1)
  }

  private clearNodeData(node: string): boolean {
    let changed = false
    this.bumpNode(node)
    for (const key of [...this.listCache.keys()]) {
      if (key.endsWith(`\n${node}`)) {
        this.listCache.delete(key)
        changed = true
      }
    }
    for (const key of [...this.offerCache.keys()]) {
      if (key.endsWith(`\n${node}`)) {
        this.offerCache.delete(key)
        changed = true
      }
    }
    for (const key of [...this.inFlightProbes.keys()]) {
      if (key.endsWith(`\n${node}`)) this.inFlightProbes.delete(key)
    }
    for (const key of [...this.probeGenerations.keys()]) {
      if (key.endsWith(`\n${node}`)) this.probeGenerations.delete(key)
    }
    for (const [key, outcome] of [...this.recentOutcomes.entries()]) {
      if (outcome.node === node) {
        this.recentOutcomes.delete(key)
        changed = true
      }
    }
    for (const key of [...this.resentOnline]) {
      if (key.includes(`\n${node}\n`)) this.resentOnline.delete(key)
    }
    this.peerOnline.delete(node)
    this.wasOnline.delete(node)
    return changed
  }

  private clearAllAccountData(dropSaved: boolean): boolean {
    let changed = this.listCache.size > 0 || this.offerCache.size > 0 || this.recentOutcomes.size > 0
    this.accountEpoch++
    this.listCache.clear()
    this.offerCache.clear()
    this.inFlightProbes.clear()
    this.probeGenerations.clear()
    this.recentOutcomes.clear()
    this.inFlightAdds.clear()
    this.resentOnline.clear()
    this.peerOnline.clear()
    this.wasOnline.clear()
    if (dropSaved) {
      this.ensureLoaded()
      if (this.loaded && this.pending.length > 0) {
        changed = true
        this.trySavePending([])
      }
    }
    return changed
  }

  /** Reconciles account scope, unlink cleanup, and one-shot reconnect retries. */
  handleEvent(explicitLinked?: boolean): void {
    if (this.closed) return
    this.ensureLoaded()
    const currentAccount = this.deps.account()
    const known = this.deps.accountKnown()
    let changed = false

    // Sign-out: clear cached rows and saved requests immediately.
    if (explicitLinked === false || (known && !currentAccount && this.lastAccount !== undefined)) {
      this.lastAccount = undefined
      changed = this.clearAllAccountData(true) || changed
      if (changed) this.deps.emitChanged()
      return
    }

    // Account switch: drop previous account's caches and saved requests.
    if (currentAccount && this.lastAccount !== undefined && currentAccount !== this.lastAccount) {
      this.lastAccount = currentAccount
      changed = this.clearAllAccountData(true) || changed
      if (changed) this.deps.emitChanged()
      this.retryReconnected(currentAccount)
      return
    }

    // Startup: once account is known, purge any saved requests belonging to another profile or account.
    if (currentAccount && this.lastAccount === undefined) {
      this.lastAccount = currentAccount
      const kept = this.pending.filter((r) => r.profileId === this.deps.profileId && r.account === currentAccount)
      if (kept.length !== this.pending.length) {
        this.trySavePending(kept)
        changed = true
      }
    }

    // Unlink / removed from account / pairing changed: drop caches and saved requests for that node.
    if (currentAccount && known) {
      const kept: PendingComputerAddRecord[] = []
      const droppedNodes = new Set<string>()
      for (const record of this.pending) {
        const peer = this.deps.computerPeer(record.node as NodeId)
        if (
          record.profileId !== this.deps.profileId ||
          record.account !== currentAccount ||
          !peer ||
          peer.device !== record.device ||
          peer.pairing !== record.pairing
        ) {
          droppedNodes.add(record.node)
          continue
        }
        kept.push(record)
      }
      if (kept.length !== this.pending.length) {
        this.trySavePending(kept)
        changed = true
      }
      for (const key of [...this.listCache.keys()]) {
        const node = key.slice(key.lastIndexOf('\n') + 1)
        if (!this.deps.computerPeer(node as NodeId)) droppedNodes.add(node)
      }
      for (const [key, offer] of [...this.offerCache.entries()]) {
        const node = key.slice(key.lastIndexOf('\n') + 1)
        const peer = this.deps.computerPeer(node as NodeId)
        if (!peer || peer.pairing !== offer.pairing) droppedNodes.add(node)
      }
      for (const outcome of this.recentOutcomes.values()) {
        if (!this.deps.computerPeer(outcome.node as NodeId)) droppedNodes.add(outcome.node)
      }
      // A probe started under a pairing that was since replaced answers for that old pairing only.
      for (const [key, pairing] of [...this.inFlightProbes.entries()]) {
        const node = key.slice(key.lastIndexOf('\n') + 1)
        const peer = this.deps.computerPeer(node as NodeId)
        if (!peer || peer.pairing !== pairing) droppedNodes.add(node)
      }
      for (const node of droppedNodes) changed = this.clearNodeData(node) || changed
    }

    // Invalidate cached capability probes whenever a computer reconnects (offline -> online).
    if (currentAccount) {
      for (const ref of this.deps.computers() ?? []) {
        if (!this.deps.computerPeer(ref.node)) continue
        const isOnline = this.deps.online(ref.node)
        const prev = this.peerOnline.get(ref.node)
        this.peerOnline.set(ref.node, isOnline)
        if (prev === false && isOnline) {
          const offerKey = `${currentAccount}\n${ref.node}`
          this.offerCache.delete(offerKey)
          this.inFlightProbes.delete(offerKey)
          this.probeGenerations.set(offerKey, ++this.probeSeq)
        }
      }
    }

    // Notify windows on peer/status/account changes so UI updates without polling.
    this.deps.emitChanged()

    if (currentAccount) this.retryReconnected(currentAccount)
  }

  private retryReconnected(account: string): void {
    const accountEpoch = this.accountEpoch
    const transitions = new Map<string, boolean>()
    const onlineNow = new Map<string, boolean>()
    for (const record of [...this.pending]) {
      if (record.profileId !== this.deps.profileId || record.account !== account) continue
      const node = record.node as NodeId
      const peer = this.deps.computerPeer(node)
      if (!peer || peer.device !== record.device || peer.pairing !== record.pairing) continue
      // Compute the offline->online transition once per computer so every saved request for it retries.
      if (!transitions.has(node)) {
        const isOnline = this.deps.online(node)
        const prevOnline = this.wasOnline.get(node)
        this.wasOnline.set(node, isOnline)
        onlineNow.set(node, isOnline)
        transitions.set(node, isOnline && prevOnline !== true)
      }
      const resendKey = `${account}\n${node}\n${record.request.opId}`
      if (!onlineNow.get(node)) {
        this.resentOnline.delete(resendKey)
        continue
      }
      // On startup (prevOnline === undefined) or offline->online transition, resend every saved request once.
      if (!transitions.get(node) || this.resentOnline.has(resendKey)) continue
      if (this.inFlightAdds.has(resendKey)) continue
      this.resentOnline.add(resendKey)
      if (this.accountEpoch !== accountEpoch) return
      void this.dispatchAdd(record, peer, true).catch(() => undefined)
    }
  }

  private computerName(node: NodeId): string {
    return this.deps.computers()?.find((c) => c.node === node)?.name ?? 'Another computer'
  }

  private sameBinding(
    account: string,
    accountEpoch: number,
    node: NodeId,
    peer: { device: string; pairing: string },
    nodeEpoch: number
  ): boolean {
    return (
      !this.closed &&
      this.accountEpoch === accountEpoch &&
      this.deps.account() === account &&
      (this.nodeEpochs.get(node) ?? 0) === nodeEpoch &&
      samePeer(this.deps.computerPeer(node), peer)
    )
  }

  /**
   * Lists same-Mousse-ID computers immediately without blocking on slow capability probes. Online computers whose
   * probe is still pending carry `probing: true` and push an update via `emitChanged()` as each probe finishes.
   */
  async listComputers(): Promise<{ account: string | null; computers: GroupAccountComputer[] }> {
    const account = this.deps.account()
    if (!account) return { account: null, computers: [] }
    const candidates = (this.deps.computers() ?? []).flatMap((ref) => {
      const peer = this.deps.computerPeer(ref.node)
      return peer ? [{ ...ref, peer }] : []
    })
    const accountEpoch = this.accountEpoch
    const computers: GroupAccountComputer[] = []
    for (const entry of candidates) {
      const offerKey = `${account}\n${entry.node}`
      const cached = this.offerCache.get(offerKey)
      const online = this.deps.online(entry.node)
      if (!online) {
        if (cached && cached.pairing === entry.peer.pairing && cached.state === 'no') continue
        computers.push({ node: entry.node, device: entry.peer.device, name: entry.name, offline: true })
        continue
      }
      if (cached && cached.pairing === entry.peer.pairing) {
        if (cached.state === 'yes') {
          computers.push({ node: entry.node, device: entry.peer.device, name: entry.name, offline: false })
        }
        continue
      }
      computers.push({ node: entry.node, device: entry.peer.device, name: entry.name, offline: false, probing: true })
      this.startProbe(account, accountEpoch, entry.node, entry.peer)
    }
    return { account, computers }
  }

  private startProbe(
    account: string,
    accountEpoch: number,
    node: NodeId,
    peer: { device: string; pairing: string }
  ): void {
    const offerKey = `${account}\n${node}`
    if (this.inFlightProbes.has(offerKey)) return
    const gen = ++this.probeSeq
    this.probeGenerations.set(offerKey, gen)
    this.inFlightProbes.set(offerKey, peer.pairing)
    const nodeEpoch = this.nodeEpochs.get(node) ?? 0
    const timeoutMs = this.deps.offerTimeoutMs ?? DEFAULT_OFFER_TIMEOUT_MS
    const isCurrent = () =>
      this.probeGenerations.get(offerKey) === gen &&
      this.sameBinding(account, accountEpoch, node, peer, nodeEpoch)
    void this.deps
      .listVersion(node, AbortSignal.timeout(timeoutMs))
      .then(
        (version) => {
          if (!isCurrent()) return
          const offers = typeof version === 'number' && version >= 1
          this.offerCache.set(offerKey, { pairing: peer.pairing, state: offers ? 'yes' : 'no' })
          this.deps.emitChanged()
        },
        (error) => {
          if (!isCurrent()) return
          const code = error instanceof DomainRpcError ? error.code : ''
          // Leave offerCache unset on transient/offline failures so the next reconnect or refresh probes again.
          if (OFFLINE_CODES.has(code)) this.deps.emitChanged()
        }
      )
      .finally(() => {
        if (this.probeGenerations.get(offerKey) === gen) this.inFlightProbes.delete(offerKey)
      })
  }

  /** Lists one computer's bots for a Space. Never blocks on an offline computer or sends A's local groupId. */
  async listBots(groupId: string, nodeId: string, spaceId: string): Promise<GroupComputerBotsResult> {
    const node = nodeId as NodeId
    const computer = this.computerName(node)
    const account = this.deps.account()
    const peer = this.deps.computerPeer(node)
    if (!account || !peer || !HEX32.test(spaceId)) {
      return { node, computer, groupId, spaceId, state: 'not_available', ...(account ? { account } : {}) }
    }
    if (!this.deps.online(node)) {
      return { node, computer, groupId, spaceId, state: 'offline', account }
    }
    const accountEpoch = this.accountEpoch
    const nodeEpoch = this.nodeEpochs.get(node) ?? 0
    const timeoutMs = this.deps.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS
    const cacheKey = `${account}\n${spaceId}\n${node}`
    try {
      const reply = await this.deps.call(
        node,
        'groups.computer.personal.list',
        { spaceId },
        { deadlineMs: timeoutMs, signal: AbortSignal.timeout(timeoutMs) }
      )
      if (!this.sameBinding(account, accountEpoch, node, peer, nodeEpoch)) {
        return { node, computer, groupId, spaceId, state: 'not_available' }
      }
      if (!reply.ok) {
        this.listCache.delete(cacheKey)
        if (reply.error.code === 'not_in_group') {
          return { node, computer, groupId, spaceId, state: 'not_in_group', joining: isJoining(reply.error), account }
        }
        return { node, computer, groupId, spaceId, state: 'not_available', account }
      }
      const parsed = parseListResult(reply.result)
      if (!parsed) {
        this.listCache.delete(cacheKey)
        return { node, computer, groupId, spaceId, state: 'not_available', account }
      }
      const result: GroupComputerBotsResult = {
        node,
        computer,
        groupId,
        spaceId,
        state: 'ok',
        account,
        ...parsed
      }
      this.offerCache.set(`${account}\n${node}`, { pairing: peer.pairing, state: 'yes' })
      this.listCache.set(cacheKey, result)
      return result
    } catch (error) {
      if (!this.sameBinding(account, accountEpoch, node, peer, nodeEpoch)) {
        return { node, computer, groupId, spaceId, state: 'not_available' }
      }
      const code = error instanceof DomainRpcError ? error.code : ''
      if (OFFLINE_CODES.has(code)) {
        return { node, computer, groupId, spaceId, state: 'offline', account }
      }
      this.listCache.delete(cacheKey)
      return { node, computer, groupId, spaceId, state: 'not_available', account }
    }
  }

  /** Lists saved pending remote adds and recently finished terminal outcomes for the current profile + Mousse ID. */
  listPending(groupId?: string): { account: string | null; pending: PendingComputerAdd[]; outcomes: RecentComputerAddOutcome[] } {
    this.ensureLoaded()
    const account = this.deps.account()
    if (!account) return { account: null, pending: [], outcomes: [] }
    const rows = this.pending
      .filter((r) => r.profileId === this.deps.profileId && r.account === account && (!groupId || r.request.groupId === groupId))
      .map((r): PendingComputerAdd => ({
        node: r.node,
        computer: this.computerName(r.node as NodeId),
        spaceId: r.spaceId,
        request: structuredClone(r.request),
        createdAt: r.createdAt,
        state: r.state
      }))
    const prefix = `${account}\n`
    const outcomes: RecentComputerAddOutcome[] = []
    for (const [key, outcome] of this.recentOutcomes) {
      if (!key.startsWith(prefix)) continue
      if (groupId && outcome.groupId !== groupId) continue
      outcomes.push(outcome)
    }
    return { account, pending: rows, outcomes }
  }

  private recordOutcome(record: PendingComputerAddRecord, computer: string, outcome: Omit<RecentComputerAddOutcome, 'node' | 'computer' | 'groupId' | 'spaceId' | 'opId' | 'mousseBotId'>): void {
    const key = `${record.account}\n${record.request.opId}`
    this.recentOutcomes.delete(key)
    this.recentOutcomes.set(key, {
      node: record.node,
      computer,
      groupId: record.request.groupId,
      spaceId: record.spaceId,
      opId: record.request.opId,
      mousseBotId: record.request.mousseBotId,
      ...outcome
    })
    while (this.recentOutcomes.size > MAX_RECENT_OUTCOMES) {
      const oldest = this.recentOutcomes.keys().next().value
      if (oldest === undefined) break
      this.recentOutcomes.delete(oldest)
    }
  }

  /** Durably saves the exact request and `spaceId` before sending to `node`. Sends nothing if saving fails. */
  async addBot(nodeId: string, request: GroupComputerAddRequest, spaceId: string): Promise<GroupComputerAddResult> {
    if (!HEX32.test(spaceId) || !HEX32.test(request.groupId) || !validComputerProposal('groups.computer.personal.add', toWireAdd(request, spaceId))) {
      throw new DomainRpcError('invalid_params', 'Invalid Group request')
    }
    const node = nodeId as NodeId
    const computer = this.computerName(node)
    const account = this.deps.account()
    const peer = this.deps.computerPeer(node)
    if (!account || !peer) {
      return { state: 'not_available', opId: request.opId, node, computer }
    }

    this.ensureLoaded()
    if (!this.loaded) {
      throw new DomainRpcError('storage_unavailable', 'Could not read saved remote bot requests.')
    }
    const existing = this.pending.find(
      (r) => r.profileId === this.deps.profileId && r.account === account && r.request.opId === request.opId
    )
    let record: PendingComputerAddRecord
    if (existing) {
      if (existing.node !== node || existing.spaceId !== spaceId || !sameRequest(existing.request, request)) {
        throw new DomainRpcError('id_conflict', 'Another request has this ID.')
      }
      record = existing
    } else {
      record = {
        v: 1,
        profileId: this.deps.profileId,
        account,
        node,
        device: peer.device,
        pairing: peer.pairing,
        spaceId,
        request: structuredClone(request),
        createdAt: this.now(),
        state: 'pending'
      }
      // Save BEFORE sending anything. If this throws, nothing is sent.
      this.savePending([...this.pending, record])
    }

    if (!this.deps.online(node)) {
      this.updatePendingState(record, 'unknown')
      return { state: 'offline', opId: record.request.opId, node, computer }
    }

    return this.dispatchAdd(record, peer, false)
  }

  private dispatchAdd(
    record: PendingComputerAddRecord,
    peer: { device: string; pairing: string },
    fromRecovery: boolean
  ): Promise<GroupComputerAddResult> {
    const node = record.node as NodeId
    const computer = this.computerName(node)
    const flightKey = `${record.account}\n${node}\n${record.request.opId}`
    const running = this.inFlightAdds.get(flightKey)
    if (running) {
      if (!sameRequest(running.request, record.request)) {
        return Promise.reject(new DomainRpcError('id_conflict', 'Another request has this ID.'))
      }
      return running.work
    }
    const accountEpoch = this.accountEpoch
    const nodeEpoch = this.nodeEpochs.get(node) ?? 0
    const timeoutMs = this.deps.addTimeoutMs ?? DEFAULT_ADD_TIMEOUT_MS
    // Read in its own `finally`. The first await makes that run only after the assignment and the map entry below,
    // even when the call throws at once.
    let work: Promise<GroupComputerAddResult> | undefined = undefined
    work = (async (): Promise<GroupComputerAddResult> => {
      await undefined
      try {
        const reply = await this.deps.call(
          node,
          'groups.computer.personal.add',
          toWireAdd(structuredClone(record.request), record.spaceId) as unknown as Record<string, unknown>,
          { deadlineMs: timeoutMs, signal: AbortSignal.timeout(timeoutMs) }
        )
        if (!this.sameBinding(record.account, accountEpoch, node, peer, nodeEpoch)) {
          return { state: 'not_available', opId: record.request.opId, node, computer }
        }
        if (!reply.ok) {
          const code = reply.error.code
          if (code === 'not_in_group') {
            const joining = isJoining(reply.error)
            this.removePending(record)
            this.recordOutcome(record, computer, { state: 'not_in_group', joining })
            return { state: 'not_in_group', opId: record.request.opId, node, computer, joining }
          }
          if (TERMINAL_REFUSAL_CODES.has(code)) {
            this.removePending(record)
            this.recordOutcome(record, computer, { state: 'refused', reason: code })
            return { state: 'refused', reason: code, opId: record.request.opId, node, computer }
          }
          this.removePending(record)
          this.recordOutcome(record, computer, { state: 'not_available' })
          return { state: 'not_available', opId: record.request.opId, node, computer }
        }
        const outcome = parseAddResult(reply.result)
        if (outcome.state === 'added') {
          this.removePending(record)
          this.recordOutcome(record, computer, { state: 'added', botId: outcome.botId })
          return { state: 'added', botId: outcome.botId, opId: record.request.opId, node, computer }
        }
        if (outcome.state === 'refused') {
          this.removePending(record)
          this.recordOutcome(record, computer, { state: 'refused', reason: outcome.reason })
          return { state: 'refused', reason: outcome.reason, opId: record.request.opId, node, computer }
        }
        this.updatePendingState(record, 'unknown')
        return { state: 'unknown', opId: record.request.opId, node, computer }
      } catch (error) {
        if (!this.sameBinding(record.account, accountEpoch, node, peer, nodeEpoch)) {
          return { state: 'not_available', opId: record.request.opId, node, computer }
        }
        const code = error instanceof DomainRpcError ? error.code : ''
        if (code === 'computer_forbidden') {
          this.removePending(record)
          this.clearNodeData(node)
          this.recordOutcome(record, computer, { state: 'not_available' })
          return { state: 'not_available', opId: record.request.opId, node, computer }
        }
        if (code === 'computer_offline' || code === 'computer_connecting') {
          this.updatePendingState(record, 'unknown')
          return { state: 'offline', opId: record.request.opId, node, computer }
        }
        this.updatePendingState(record, 'unknown')
        return { state: 'unknown', opId: record.request.opId, node, computer }
      } finally {
        if (this.inFlightAdds.get(flightKey)?.work === work) this.inFlightAdds.delete(flightKey)
        if (fromRecovery && !this.closed) this.deps.emitChanged()
      }
    })()
    this.inFlightAdds.set(flightKey, { request: record.request, work })
    return work
  }

  private removePending(target: PendingComputerAddRecord): void {
    const next = this.pending.filter(
      (r) => !(r.profileId === target.profileId && r.account === target.account && r.request.opId === target.request.opId)
    )
    if (next.length === this.pending.length) return
    this.trySavePending(next)
  }

  private updatePendingState(target: PendingComputerAddRecord, state: 'pending' | 'unknown'): void {
    let changed = false
    const next = this.pending.map((r) => {
      if (r.profileId === target.profileId && r.account === target.account && r.request.opId === target.request.opId && r.state !== state) {
        changed = true
        return { ...r, state }
      }
      return r
    })
    if (changed) this.trySavePending(next)
  }
}

function parseListResult(raw: unknown): {
  snapshotId: string
  rolesVersion: number
  bots: JoinableBot[]
  template: Omit<BotRights, 'groupId' | 'botId' | 'version'>
} | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.snapshotId !== 'string' || !HEX64.test(raw.snapshotId)) return undefined
  if (typeof raw.rolesVersion !== 'number' || !Number.isSafeInteger(raw.rolesVersion) || raw.rolesVersion < 0) return undefined
  if (!Array.isArray(raw.bots) || !isRecord(raw.template)) return undefined
  // Never keep B's per-device `template.groupId`.
  const { groupId: _remoteGroupId, ...template } = raw.template
  return {
    snapshotId: raw.snapshotId,
    rolesVersion: raw.rolesVersion,
    bots: raw.bots as JoinableBot[],
    template: template as Omit<BotRights, 'groupId' | 'botId' | 'version'>
  }
}

function parseAddResult(raw: unknown):
  | { state: 'added'; botId: string }
  | { state: 'refused'; reason: string }
  | { state: 'unknown' } {
  if (!isRecord(raw)) return { state: 'unknown' }
  if (raw.state === 'added' && typeof raw.botId === 'string' && raw.botId.length > 0) {
    return { state: 'added', botId: raw.botId }
  }
  if (raw.state === 'refused' && typeof raw.reason === 'string' && raw.reason.length > 0) {
    return { state: 'refused', reason: raw.reason }
  }
  return { state: 'unknown' }
}
