import type { BotChatMessage } from '../../shared/bots/personal/chat'
import { BOT_TELLING_CAPABILITY } from '../../shared/bots/personal/telling'
import { ACTIVE_RUNS_EVENT, KEEP_AWAKE_CAPABILITY, type SleepBlocker } from '../../shared/keepAwake'
import { KeepAwakeService, serviceSleepBlocker } from '../power/KeepAwakeService'
import { onSettingsSaved } from '../settings/SettingsStore'
import { AgentDefinitionError } from '../../shared/agents/errors'
import { ERROR_INFO_CAPABILITY, errorDiagnostic, knownAppError, normalizeAppError, serializeAppError } from '../../shared/errors'
/**
 * Local framed duplex protocol server (named pipe / Unix socket).
 * No Electron imports.
 */

import { createServer, type Server, type Socket } from 'net'
import { chmodSync } from 'fs'
import { randomBytes, timingSafeEqual } from 'crypto'
import type { MousseMainService } from '../MousseMainService'
import type { MmsProfileServices } from '../MmsProfileServices'
import { FrameDecoder, encodeFrame, FrameDecodeError, FrameTooLargeError } from './framing'
import { EventSequenceRing } from './eventRing'
import { cleanupStaleUnixSocket, resolveLocalEndpoint, unlinkUnixSocketIfExists } from './endpoint'
import { dispatchMethod } from './handlers'
import { isQualifiedId } from '../../shared/threadRef'
import { projectEventFor } from './threadVisibility'
import type { RemoteListsPort } from './remoteListsPort'
import { parseEnvelope, validateHello, validateRequest, asAfterSequence, isObject } from './validators'
import {
  MMS_PROTOCOL_CHUNK_CAPABILITY,
  MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY,
  MMS_PROTOCOL_CHUNK_BYTES,
  MMS_PROTOCOL_MAX_ENVELOPE_BYTES,
  MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES,
  MMS_PROTOCOL_MAX_INBOUND_IN_FLIGHT_BYTES,
  MMS_PROTOCOL_MAX_FRAME_BYTES,
  MMS_PROTOCOL_MAX_OUTBOUND_QUEUED_BYTES,
  MMS_PROTOCOL_MAX_PENDING_REQUESTS,
  MMS_PROTOCOL_VERSION,
  GIT_OPERATIONS_CAPABILITY,
  FIRST_SEND_BINDING_CAPABILITY,
  THREAD_ROWS_CAPABILITY,
  PARTIAL_MESSAGES_CAPABILITY,
  PROTOCOL_CAPABILITIES,
  type ProtocolConnectionEventType,
  type DaemonProtocolEvent,
  type ProtocolEventType,
  type ProtocolClientType,
  type ProtocolHelloOk,
  type ProtocolResponse,
  type ThreadRowEventData
} from './types'
import type { TurnState } from '../../shared/types'
import { PROCESS_INSTANCE_ID } from '../queue/processLiveness'
import { DomainRpcError, type TrustedProfileBinding } from './domainRegistry'
import type { ProtocolEventRequest } from '../events'
import { PROFILES_V1_CAPABILITY } from '../../shared/profiles/types'
import { BROWSER_ATTACHED_V1_CAPABILITY } from '../../shared/browser/connectionCommands'
import { ProfileError } from '../../shared/profiles/errors'
import type { ConnectionCommandRouter } from './connectionCommands'
import { INTEGRATION_CAPABILITY } from '../../shared/integrationPlatform'
import { NET_LOCAL_CAPABILITY } from '../../shared/net/local'
import { OutboundWriter } from './outboundWriter'
import {
  MMS_PROTOCOL_MAX_COMPLETED_REQUEST_IDS,
  MMS_PROTOCOL_MAX_COMPLETED_RESPONSE_BYTES,
  alreadyCompleted,
  keepsResponseForReplay,
  MMS_PROTOCOL_MAX_REPLAYED_RESPONSE_BYTES
} from './replayCache'
import { EnvelopeAssembler, envelopeBudget, envelopeFrames } from './envelopeChunks'
import { newestByCount, withImageBudget } from './transcriptPaging'
import { cachedUsage, onUsageKept } from './usageReads'
import { maxConnectionEventBytes, MMS_TRANSCRIPT_NEWEST_MESSAGES, PROTOCOL_CONNECTION_EVENT_TYPES } from './types'
import { APPEND_TRACKED_MESSAGES, appendBetween, appendKey, keyInThread, MESSAGE_APPEND_CAPABILITY, MESSAGE_APPENDED_EVENT, RecentMap, streamedText, type StreamedText } from './messageAppend'
import { BOTS_BROWSER_STREAM_CAPABILITY } from '../../shared/bots/personal/browser'
import { BROWSER_VIEW_CAPABILITY } from '../../shared/browser/threadView'
import { subagentAncestorsOf, subagentParentsOfEvent } from '../run/delegation/subagentEvents'
import type { ThreadEvent } from '../run/types'

/** `threads.touched`: at most one per thread in this long, and touches due together wait this long to share an event. */
export const TOUCH_INTERVAL_MS = 3_000
const TOUCH_COALESCE_MS = 250


export interface ProtocolServerOptions {
  mms: MousseMainService
  ownerToken: string
  version?: string
  build?: string
  /**
   * Optional reverse-command router. Root injects this and later composes it
   * with the attached browser backend. Absence means browser-attached-v1 is
   * neither advertised nor granted.
   */
  commandRouter?: ConnectionCommandRouter
  /**
   * What the service holds the computer awake with while runs work and no app is attached. Absent: Electron's power
   * save blocker when the service runs in Electron, none under plain Node. Null: none.
   */
  sleepBlocker?: SleepBlocker | null
}

/** Constant-time comparison so hello auth cannot be probed via timing. */
export function ownerTokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf-8')
  const b = Buffer.from(expected, 'utf-8')
  if (a.length !== b.length) {
    // Still burn a comparison to keep the fast path indistinguishable.
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

interface ClientSession {
  id: string
  socket: Socket
  decoder: FrameDecoder
  authenticated: boolean
  clientType?: ProtocolClientType
  pending: number
  binding?: TrustedProfileBinding
  capabilities: Set<string>
  /**
   * For a client that takes appends (`MESSAGE_APPEND_CAPABILITY`): the sequence of the last update of each streamed
   * message it was sent. An append goes only on top of that one; otherwise the whole row goes.
   */
  appendBase: RecentMap<number>
  /** Explicit subscription handshake: buffer live events until response is sent. */
  subscribeState: 'none' | 'buffering' | 'active'
  eventBuffer: DaemonProtocolEvent[]
  lastSeq: number
  closed: boolean
  /**
   * Serializes frame decode + request *admission* (wire order).
   * Independent handlers run concurrently after admission; responses may complete out of order by id.
   */
  chain: Promise<void>
  /**
   * Serializes events.subscribe boundary mutation (buffering/replay/activate) so it stays atomic
   * even while other handlers run concurrently.
   */
  subscribeChain: Promise<void>
  /** Serializes trusted profile-binding mutations in wire order. */
  bindingChain: Promise<void>
  /** In-flight request ids (same frame must not execute twice). */
  inFlightIds: Set<string>
  /** Answers of completed changes, bounded, so a repeated id is not run twice (`replayCache.ts`). */
  completedResponses: Map<string, ProtocolResponse>
  completedResponseSizes: Map<string, number>
  completedResponseBytes: number
  /**
   * Ids of every completed change on this connection, kept after its answer is dropped so a repeated
   * id is refused instead of run again. Ids carry no order, so they stay until the connection closes.
   */
  completedIds: Set<string>
  writer: OutboundWriter
  connectionEventPending: number
  connectionEventLifetime: AbortController
  /**
   * A request larger than one frame, arriving in chunks (`MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY`): one transfer at a
   * time, its chunks in order and nothing else between them, at most `MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES`, within
   * what all connections may hold at once (`MMS_PROTOCOL_MAX_INBOUND_IN_FLIGHT_BYTES`).
   */
  inbound: EnvelopeAssembler
}

export class MmsProtocolServer {
  /** What chunked requests in flight hold across every connection (`MMS_PROTOCOL_MAX_INBOUND_IN_FLIGHT_BYTES`). */
  private readonly inboundBudget = envelopeBudget(MMS_PROTOCOL_MAX_INBOUND_IN_FLIGHT_BYTES)
  private server: Server | null = null
  private readonly clients = new Map<string, ClientSession>()
  /**
   * Event cursors are scoped to the profile audience. A single installation-wide
   * cursor would expose another profile's activity as sequence gaps and force
   * otherwise healthy clients to resnapshot.
   */
  private readonly audienceRings = new Map<string, EventSequenceRing>()
  /**
   * Numbers every event before it reaches its audience ring. Nothing replays from it (subscribers replay from
   * `audienceRings`), so it keeps no events.
   */
  private readonly ring = new EventSequenceRing(0)
  private readonly profileEventDisposers = new Map<string, Array<() => void>>()
  private readonly servicesByProfile = new Map<string, MmsProfileServices>()
  /** Each profile's `threads.updated` sender: changes in one turn of the event loop go out as one event. */
  private readonly threadListPushers = new Map<string, (threadId?: string) => void>()
  private profileLifecycleUnsubscribe: (() => void) | null = null
  /** Counts working runs for the app's sleep blocker, and holds one itself while no app is attached. */
  private keepAwake: KeepAwakeService | null = null
  private keepAwakeSettingsUnsubscribe: (() => void) | null = null
  private accepting = false
  private endpointPath: string | null = null
  private stopping = false
  private stopped = false
  /** The start in progress; `stop()` waits for it so a late listen cannot outlive the stop. */
  private startTask: Promise<string> | null = null
  private readonly instanceId = PROCESS_INSTANCE_ID

  constructor(private readonly opts: ProtocolServerOptions) {}

  get endpoint(): string | null {
    return this.endpointPath
  }

  get globalSequence(): number {
    return this.ringFor(this.opts.mms.profileId).currentSequence
  }

  /** The replay buffers' retained events, across profiles (the memory monitor's count). */
  replayEventCount(): number {
    let events = 0
    for (const ring of this.audienceRings.values()) events += ring.size
    return events
  }

  /** Sends an event every profile's clients receive, such as the memory monitor's notice. */
  emitInstallationEvent(type: ProtocolEventType, data: unknown): void {
    this.emitToSubscribers(this.ring.push(type, data), null)
  }

  /** The replay buffers' approximate size in bytes, each object several events share counted once. */
  replayBytes(): number {
    let bytes = 0
    for (const ring of this.audienceRings.values()) bytes += ring.approximateBytes()
    return bytes
  }

  private ringFor(profileId: string): EventSequenceRing {
    let ring = this.audienceRings.get(profileId)
    if (!ring) {
      ring = new EventSequenceRing()
      this.audienceRings.set(profileId, ring)
    }
    return ring
  }

  async start(): Promise<string> {
    this.opts.mms.domains?.seal()
    if (this.server) {
      if (!this.endpointPath) throw new Error('Server started without endpoint')
      return this.endpointPath
    }
    if (this.startTask) return this.startTask
    const task = this.startListening().finally(() => {
      if (this.startTask === task) this.startTask = null
    })
    this.startTask = task
    return task
  }

  private async startListening(): Promise<string> {
    const home = this.opts.mms.getHomeDir()
    const { path, platform } = resolveLocalEndpoint(home)
    // Cleared before the first await so a stop from here on is seen below.
    this.stopped = false
    if (platform === 'unix') {
      // Only remove sockets proven stale; never unlink a live peer's active socket.
      await cleanupStaleUnixSocket(home, this.opts.ownerToken)
    }
    if (this.stopping) throw new Error('Protocol server stopped while starting')

    this.keepAwake ??= new KeepAwakeService({
      emit: (active) => this.emitInstallationEvent(ACTIVE_RUNS_EVENT, { active }),
      blocker: this.opts.sleepBlocker !== undefined ? this.opts.sleepBlocker : serviceSleepBlocker()
    })
    this.keepAwakeSettingsUnsubscribe ??= onSettingsSaved(() => this.keepAwake?.settingsChanged())
    this.wireOrchestratorEvents(this.opts.mms)
    const host = this.opts.mms.getInstallationHost()
    if (host) {
      for (const record of host.manager.list()) {
        const services = host.getLive(record.id)
        if (services) this.wireOrchestratorEvents(services)
      }
      this.profileLifecycleUnsubscribe = this.opts.mms.domains?.onProfileDisposed((profileId) => {
        this.opts.commandRouter?.revokeProfile(profileId)
        for (const client of this.clients.values()) {
          if (client.binding?.profileId === profileId) client.connectionEventLifetime.abort()
        }
        this.disposeProfileEvents(profileId)
      }) ?? null
    }
    this.accepting = true

    try {
      await new Promise<void>((resolve, reject) => {
        const server = createServer((socket) => this.onConnection(socket))
        const onError = (err: Error): void => {
          reject(err)
        }
        server.once('error', onError)
        server.listen(path, () => {
          server.off('error', onError)
          if (this.stopping || this.stopped) {
            server.close()
            reject(new Error('Protocol server stopped while starting'))
            return
          }
          // Keep error handler for post-listen failures.
          server.on('error', (err) => {
            // Unexpected post-listen errors: stop accepting new clients.
            this.accepting = false
            void err
          })
          this.server = server
          this.endpointPath = path
          if (platform === 'unix') {
            try {
              chmodSync(path, 0o600)
            } catch {
              /* chmod not supported or racing */
            }
          }
          resolve()
        })
      })
    } catch (err) {
      // Dispose listeners, reset accepting/server; leave endpoint/socket untouched.
      this.accepting = false
      this.disposeOrchestratorEvents()
      this.server = null
      // Do not clear a pre-existing endpoint path we never owned.
      this.endpointPath = null
      throw err
    }

    return this.endpointPath!
  }

  /**
   * Idempotent stop. Shutdown event delivery is best-effort and must not hang
   * waiting for slow clients.
   */
  async stop(): Promise<void> {
    if (this.stopped || this.stopping) return
    this.stopping = true
    this.accepting = false
    // Let a start in progress finish (or give up) first, so its listener is closed below.
    await this.startTask?.catch(() => undefined)

    // Best-effort shutdown notice — never await drain.
    try {
      const shutdown = this.ring.push('server.shutdown', { reason: 'stop' })
      for (const client of this.clients.values()) {
        this.trySendRaw(client, shutdown)
      }
    } catch {
      /* ignore */
    }

    for (const client of this.clients.values()) {
      this.closeClient(client)
    }
    this.clients.clear()

    this.disposeOrchestratorEvents()
    this.keepAwakeSettingsUnsubscribe?.()
    this.keepAwakeSettingsUnsubscribe = null
    this.keepAwake?.dispose()
    this.keepAwake = null

    if (this.server) {
      const server = this.server
      this.server = null
      await new Promise<void>((resolve) => {
        // Bound close wait so a stuck handle cannot hang shutdown forever.
        const timer = setTimeout(() => resolve(), 2_000)
        try {
          server.close(() => {
            clearTimeout(timer)
            resolve()
          })
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }

    if (this.endpointPath && process.platform !== 'win32') {
      unlinkUnixSocketIfExists(this.opts.mms.getHomeDir())
    }
    this.endpointPath = null
    this.stopping = false
    this.stopped = true
  }

  private disposeOrchestratorEvents(): void {
    this.profileLifecycleUnsubscribe?.()
    this.profileLifecycleUnsubscribe = null
    for (const profileId of [...this.profileEventDisposers.keys()]) {
      this.disposeProfileEvents(profileId)
    }
  }

  private disposeProfileEvents(profileId: string): void {
    const disposers = this.profileEventDisposers.get(profileId)
    if (!disposers) return
    this.profileEventDisposers.delete(profileId)
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }

  private wireLiveProfileEvents(): void {
    const host = this.opts.mms.getInstallationHost()
    if (!host) return
    for (const record of host.manager.list()) {
      const services = host.getLive(record.id)
      if (services) this.wireOrchestratorEvents(services)
    }
  }

  /**
   * Pushes an event a request handler raised to every subscriber, with a sequence from this daemon's ring.
   * Also reached by a routed call, which has no window of its own to emit through (`protocol:event`).
   */
  private pushRequestEvent(
    services: MmsProfileServices,
    installationScoped: boolean,
    type: ProtocolEventType,
    data: unknown,
    threadId?: string
  ): void {
    const profileId = installationScoped ? undefined : services.profileId
    // A request that changes the thread list raises `threads.updated`, and the store's own event for the same
    // change raises another: both go out as one, with the list as it is once the change is done.
    const threadList = profileId && type === 'threads.updated' ? this.threadListPushers.get(profileId) : undefined
    if (threadList) threadList(threadId)
    else this.emitToSubscribers(this.ring.push(type, data, threadId, profileId), profileId ?? null)
    // In-daemon watchers (the phone's live lists) learn of project and thread list
    // changes made through requests, which reach no service event of their own.
    if (profileId && type === 'projects.updated') services.events.emit({ channel: 'projects:updated', data })
    else if (profileId && type === 'threads.updated') services.events.emit({ channel: 'threads:updated', data })
    else if (profileId && threadId) services.events.emit({ channel: 'thread:event', data: { type, data, threadId } })
  }

  private wireOrchestratorEvents(services: MmsProfileServices): void {
    if (this.profileEventDisposers.has(services.profileId)) return
    const disposers: Array<() => void> = []
    this.profileEventDisposers.set(services.profileId, disposers)
    // The merged lists of the other computers are added to a window's events as they are delivered.
    this.servicesByProfile.set(services.profileId, services)
    disposers.push(() => {
      if (this.servicesByProfile.get(services.profileId) === services) this.servicesByProfile.delete(services.profileId)
    })
    const emitToSubscribers = (event: DaemonProtocolEvent): void => {
      this.emitToSubscribers(event, services.profileId)
    }
    // Events a routed call raised, and the sequence it reports for this daemon's ring.
    const requested = (request: ProtocolEventRequest): void =>
      this.pushRequestEvent(services, false, request.type, request.data, request.threadId)
    services.events.on('protocol:event', requested as (data: unknown) => void)
    disposers.push(() => services.events.off('protocol:event', requested as (data: unknown) => void))
    services.protocolSequence = () => this.ringFor(services.profileId).currentSequence
    disposers.push(() => { services.protocolSequence = () => 0 })
    // Every run of the profile (threads, subagents, bots) counts toward keeping the computer awake.
    const runStore = services.runEngine?.store
    if (runStore && this.keepAwake) {
      disposers.push(this.keepAwake.attach(services.profileId, runStore, () => services.settings.get().runs.keepAwake))
    }
    const orch = services.orchestrator
    const onOrch = (event: string, handler: (...args: any[]) => void): void => {
      orch.on(event, handler)
      disposers.push(() => orch.off(event, handler))
    }
    const onEmitter = (
      target: { on: Function; off: Function },
      event: string,
      handler: (...args: any[]) => void
    ): void => {
      target.on(event, handler)
      disposers.push(() => target.off(event, handler))
    }

    // Personal bots' threads (`Thread.botOwned`): no window lists them, counts their activity or is sent their rows.
    // Read from the list the first time it is needed, then kept from the store's events (a thread never stops being a
    // bot's), so an activity event does not look at every thread.
    let botThreads: Set<string> | undefined
    const botThreadIds = (): Set<string> =>
      (botThreads ??= new Set(services.threads.listAllThreads().filter((thread) => thread.botOwned).map((thread) => thread.id)))
    const noteBotRow = (thread: { id?: string; botOwned?: boolean } | undefined): void => {
      if (botThreads && thread?.id && thread.botOwned) botThreads.add(thread.id)
    }
    onEmitter(services.threads, 'created', noteBotRow)
    onEmitter(services.threads, 'updated', noteBotRow)
    // Threads that windows listed until they became a bot's: the next push tells windows to drop the row.
    const leftForBots = new Set<string>()
    onEmitter(services.threads, 'bot-owned', (change: { id: string }) => {
      botThreads?.add(change.id)
      leftForBots.add(change.id)
    })

    // One push per change. Creating, renaming or archiving a thread fires the store's event and the request's own,
    // often several of them; they are sent once, after the turn of the event loop that made them, with the list as it
    // is then. A change to one thread is sent as that thread's row (`threads.row`, or its removal), with the version
    // of the list it was read from, so a turn's end costs one row, not every thread; a session that cannot apply rows
    // is sent the whole list instead (`eventForSession`). Changes to several threads, or to the list as a whole (a
    // reorder, a trash that takes owned threads along), send the whole list (`threads.updated`).
    let threadListPending: { threadId?: string } | undefined
    let threadListTimer: ReturnType<typeof setImmediate> | undefined
    const pushThreadsUpdated = (threadId?: string): void => {
      if (threadListPending) {
        if (threadListPending.threadId !== threadId) threadListPending.threadId = undefined
        return
      }
      threadListPending = { threadId }
      threadListTimer = setImmediate(() => {
        const pending = threadListPending
        threadListPending = undefined
        threadListTimer = undefined
        const id = pending?.threadId
        if (!id) {
          // The snapshot's version lets a window drop a list it receives after a newer one (`ThreadListVersion`).
          emitToSubscribers(this.ring.push('threads.updated', services.threads.listAllThreadsVersioned(), undefined))
          return
        }
        const { thread, version } = services.threads.listedThreadVersioned(id)
        if (thread?.botOwned) {
          // A bot's thread: nothing, unless windows still list it from before it became the bot's.
          if (!leftForBots.delete(id)) return
          const removed: ThreadRowEventData = { removed: id, version }
          emitToSubscribers(this.ring.push('threads.row', removed, id))
          return
        }
        const row: ThreadRowEventData = thread ? { thread, version } : { removed: id, version }
        emitToSubscribers(this.ring.push('threads.row', row, id))
      })
    }
    this.threadListPushers.set(services.profileId, pushThreadsUpdated)
    // Changes no request or store event above announces reach the windows too, each as part of the same one push:
    // - the store's other list writes (pin, archive, reorder, trash, restore, purge, a first message);
    // - the service bus's `threads:updated`, which in-daemon producers raise (an expiry deletion, a routed pin,
    //   archive, reorder or delete through the phone's backend, agent executions, chats). A request's own
    //   `threads.updated` also reaches the bus (`pushRequestEvent`); joined to the pending push, it makes it the
    //   whole list, as the request's own did.
    onEmitter(services.threads, 'list-changed', (change: { id?: string; wholeList?: boolean } | undefined) =>
      pushThreadsUpdated(change?.wholeList ? undefined : change?.id))
    // A save that moved only a thread's time: windows hear it as `threads.touched` ({ touches: [{ id, updatedAt }] }),
    // at most once every TOUCH_INTERVAL_MS per thread, and every thread due at that moment in one event. A turn that
    // starts or ends, and an approval that waits or is answered, send the thread's held time at once.
    const touchPending = new Map<string, string>()
    const touchSentAt = new Map<string, number>()
    let touchTimer: ReturnType<typeof setTimeout> | undefined
    const flushTouches = (now = Date.now(), force?: string): void => {
      touchTimer = undefined
      const touches: Array<{ id: string; updatedAt: string }> = []
      let next: number | undefined
      for (const [id, updatedAt] of touchPending) {
        const due = (touchSentAt.get(id) ?? 0) + TOUCH_INTERVAL_MS
        if (id === force || due <= now) {
          touches.push({ id, updatedAt })
          touchPending.delete(id)
          touchSentAt.set(id, now)
        } else if (next === undefined || due < next) next = due
      }
      if (touches.length) emitToSubscribers(this.ring.push('threads.touched', { touches }, touches.length === 1 ? touches[0].id : undefined))
      if (next !== undefined) touchTimer = setTimeout(() => flushTouches(), Math.max(TOUCH_COALESCE_MS, next - now))
    }
    const touched = (touch: { id: string; updatedAt: string }): void => {
      touchPending.set(touch.id, touch.updatedAt)
      if (!touchTimer) {
        const due = (touchSentAt.get(touch.id) ?? 0) + TOUCH_INTERVAL_MS
        touchTimer = setTimeout(() => flushTouches(), Math.max(TOUCH_COALESCE_MS, due - Date.now()))
      }
    }
    const touchNow = (threadId?: string): void => {
      if (!threadId || !touchPending.has(threadId)) return
      if (touchTimer) clearTimeout(touchTimer)
      flushTouches(Date.now(), threadId)
    }
    onEmitter(services.threads, 'touched', touched)
    for (const event of ['turn-started', 'turn-completed', 'turn-interrupted', 'turn-failed', 'turn-paused', 'turn-aborted'])
      onOrch(event, (payload: { threadId?: string }) => touchNow(payload?.threadId))
    if (services.questions) {
      onEmitter(services.questions as unknown as { on: Function; off: Function }, 'pending', (payload: { threadId?: string }) => touchNow(payload?.threadId))
      onEmitter(services.questions as unknown as { on: Function; off: Function }, 'cleared', (payload: { threadId?: string }) => touchNow(payload?.threadId))
    }
    disposers.push(() => {
      if (touchTimer) clearTimeout(touchTimer)
      touchTimer = undefined
      touchPending.clear()
    })
    onEmitter(services.events, 'threads:updated', () => pushThreadsUpdated())
    disposers.push(() => {
      if (this.threadListPushers.get(services.profileId) === pushThreadsUpdated) this.threadListPushers.delete(services.profileId)
      if (threadListTimer) clearImmediate(threadListTimer)
      threadListPending = undefined
      threadListTimer = undefined
    })
    // A chat was created, sent to, answered or settled. Windows read the chats again when told, instead of
    // listing them every second; several changes in one turn of the event loop are one event.
    const chats = services.platform?.chats
    if (chats) {
      let chatsTimer: ReturnType<typeof setImmediate> | undefined
      disposers.push(chats.onChange(() => {
        chatsTimer ??= setImmediate(() => {
          chatsTimer = undefined
          emitToSubscribers(this.ring.push('chats.changed', {}, undefined))
        })
      }))
      disposers.push(() => { if (chatsTimer) clearImmediate(chatsTimer) })
    }
    onEmitter(services.events, 'net:updated', (status: import('../../shared/net').NetStatus) => {
      emitToSubscribers(this.ring.push('net.updated', status))
    })
    // Install progress that happens outside a request (a download).
    onEmitter(services.events, 'providers:install', (event: import('../../shared/providerAuth').CliInstallEvent) => {
      emitToSubscribers(this.ring.push('providers.install-event', { event }))
    })
    // Harness snapshot changes and operation progress, whichever request or background check caused them.
    if (services.harness) {
      disposers.push(services.harness.instances.subscribe((event) => {
        if (event.type === 'snapshots') emitToSubscribers(this.ring.push('providers.snapshots', event.data))
        // A sign-in started from another computer is that computer's: its links, codes and outcome go there only
        // (`ProviderEventRelay`), never to this computer's windows or the replay they read.
        else if (event.data.remoteSignIn !== true) emitToSubscribers(this.ring.push('providers.operation', { event: event.data }))
      }))
    }
    // Each usage reading kept, whichever read made it, reaches every window (bot headers' usage rings). The sign-ins
    // of a proxy are kept one by one: those kept in one turn of the event loop go as one event per provider.
    {
      const pending = new Set<string>()
      let usageTimer: ReturnType<typeof setImmediate> | undefined
      disposers.push(onUsageKept(services, (providerId) => {
        pending.add(providerId)
        usageTimer ??= setImmediate(() => {
          usageTimer = undefined
          for (const id of pending) {
            const usage = cachedUsage(services, id)
            if (usage) emitToSubscribers(this.ring.push('providers.usage', { usage }))
          }
          pending.clear()
        })
      }))
      disposers.push(() => { if (usageTimer) clearImmediate(usageTimer); pending.clear() })
    }
    // Some daemon-owned producers (Telegram/Discord/webhooks and scheduled jobs)
    // create threads directly rather than through a protocol request. Fan those
    // creations out through the same sequenced event consumed by the GUI.
    onEmitter(
      services.threads,
      'created',
      (thread: { id: string }) => pushThreadsUpdated(thread.id)
    )
    onEmitter(
      services.threads,
      'updated',
      (thread: { id: string }) => pushThreadsUpdated(thread.id)
    )
    // An unused thread was discarded after `created` announced it (a creation that did not finish).
    onEmitter(
      services.threads,
      'discarded',
      (thread: { id: string }) => pushThreadsUpdated(thread.id)
    )
    // First-send and title rename both need a full list push so the sidebar
    // can show/hide and rename without a rescan.
    onOrch('thread-started', (payload: { threadId: string }) => {
      pushThreadsUpdated(payload.threadId)
    })
    onOrch('thread-title-updated', (payload: { threadId: string }) => {
      pushThreadsUpdated(payload.threadId)
    })
    onOrch(
      'thread-title-generation-failed',
      (payload: { threadId: string; error?: string }) => {
        const message = payload?.error ?? 'Title generation failed'
        console.error(`[title] generation failed for ${payload?.threadId}: ${message}`)
        emitToSubscribers(
          this.ring.push('thread.title-generation-failed', payload, payload.threadId)
        )
      }
    )

    // A message's images go to windows within one update's image budget; the rest by name, fetched as they are shown.
    onOrch('thread-message', (payload: { threadId: string; message: unknown }) => {
      emitToSubscribers(
        this.ring.push('thread.message', { message: liveMessage(payload.message) }, payload.threadId)
      )
    })

    onOrch('thread-message-updated', (payload: { threadId: string; message: unknown }) => {
      emitToSubscribers(
        this.ring.push(
          'thread.message-updated',
          { message: liveMessage(payload.message) },
          payload.threadId
        )
      )
    })

    // A turn's end sends the rows it changed (`partial`), merged into what a window holds. A whole transcript (an undo,
    // a redo, a branch switch) goes out as its newest page, with `earlier` naming the older messages: a window keeps the
    // page it shows and the older pages it loaded, never every message of a long thread.
    onOrch('thread-messages', (payload: { threadId: string; messages: unknown; replace?: boolean; partial?: boolean }) => {
      if (!Array.isArray(payload.messages)) return
      const all = payload.messages as Array<{ id: string; images?: never }>
      const page = payload.partial ? { messages: all } : newestByCount(all, MMS_TRANSCRIPT_NEWEST_MESSAGES)
      const data = {
        messages: withImageBudget(page.messages),
        ...(payload.replace ? { replace: true } : {}),
        ...(payload.partial ? { partial: true } : {}),
        ...(page.earlier ? { earlier: page.earlier } : {})
      }
      emitToSubscribers(this.ring.push('thread.messages', data, payload.threadId))
    })

    onOrch('queue-updated', (payload: { threadId: string; items: unknown }) => {
      emitToSubscribers(
        this.ring.push('queue.updated', { items: payload.items }, payload.threadId)
      )
    })

    onOrch('turn-started', (payload: { threadId?: string }) => {
      if (payload.threadId) {
        services.threadRuntimes.setActivity(payload.threadId, 'processing')
      }
      emitToSubscribers(this.ring.push('turn.started', payload, payload.threadId))
    })

    onOrch('turn-completed', (payload: { threadId?: string }) => {
      if (payload.threadId) {
        services.threadRuntimes.setActivity(payload.threadId, 'completed')
      }
      emitToSubscribers(this.ring.push('turn.completed', payload, payload.threadId))
    })

    onOrch('turn-interrupted', (payload: { threadId?: string }) => {
      if (payload.threadId) {
        services.threadRuntimes.setActivity(payload.threadId, 'idle')
      }
      emitToSubscribers(this.ring.push('turn.interrupted', payload, payload.threadId))
    })

    onOrch('turn-failed', (payload: { threadId?: string }) => {
      if (payload.threadId) {
        services.threadRuntimes.setActivity(payload.threadId, 'idle')
      }
    })

    // A run that hit a usage limit is not running and not finished: the thread rests, shown as Paused,
    // until the limit resets (`turn.state` carries the pause).
    onOrch('turn-paused', (payload: { threadId?: string }) => {
      if (payload.threadId) {
        services.threadRuntimes.setActivity(payload.threadId, 'paused')
      }
      emitToSubscribers(this.ring.push('turn.paused', payload, payload.threadId))
    })

    onOrch('turn-aborted', (payload: { threadId?: string }) => {
      if (payload.threadId) {
        services.threadRuntimes.setActivity(payload.threadId, 'idle')
      }
      emitToSubscribers(this.ring.push('turn.aborted', payload, payload.threadId))
    })

    onOrch('turn-state', (state: TurnState) => {
      emitToSubscribers(this.ring.push('turn.state', state, state.threadId))
    })

    // What a thread runs in the background changed (issue #1605): its monitors, background commands and holds, and its
    // provider's own background work. The event carries the whole picture, so the composer's status row never refetches.
    onOrch('background-work', ({ threadId }: { threadId: string }) => {
      try {
        emitToSubscribers(this.ring.push('thread.backgroundWork', services.orchestrator.backgroundWork(threadId), threadId))
      } catch (error) {
        console.warn('thread.backgroundWork could not be sent', { threadId, error: error instanceof Error ? error.message : String(error) })
      }
    })

    // Run Engine (SPEC §6): durable thread events and command acknowledgements.
    onOrch('run-event', (event: { threadId: string }) => {
      emitToSubscribers(this.ring.push('run.event', event, event.threadId))
    })
    // A parent's subagent list changes with its delegations, its children's runs, inbox rows and
    // questions, and their titles. A change on a nested subagent also changes the rows of every
    // ancestor above it (activity, `waitingOn`), so each is named. Clients refetch `subagents.list`
    // for the named parent.
    const pushSubagentsUpdated = (parentThreadIds: readonly string[]): void => {
      for (const parentThreadId of new Set(parentThreadIds))
        emitToSubscribers(this.ring.push('subagents.updated', { parentThreadId }, parentThreadId))
    }
    onOrch('run-event', (event: ThreadEvent) => {
      try {
        pushSubagentsUpdated(subagentParentsOfEvent(services.runEngine.delegations, event))
      } catch (error) {
        console.warn('subagents.updated could not be derived from a run event', { error: error instanceof Error ? error.message : String(error) })
      }
    })
    // A remote subagent's row changes with its computer (offline, a question waiting there) as well as its runs.
    onOrch('subagent-changed', (payload: { threadId: string }) => {
      pushSubagentsUpdated(subagentAncestorsOf(services.runEngine.delegations, payload.threadId))
    })
    for (const name of ['pending', 'cleared'] as const)
      onEmitter(services.questions, name, (payload: { threadId: string }) => {
        pushSubagentsUpdated(subagentAncestorsOf(services.runEngine.delegations, payload.threadId))
      })
    // Any update to a subagent thread (not only a rename) refreshes the lists above it; the
    // clients' 150 ms debounce keeps that cheap.
    onEmitter(services.threads, 'updated', (thread: { id?: string; lineage?: { parentThreadId: string; relationship: string } }) => {
      if (thread.lineage?.relationship !== 'subagent') return
      pushSubagentsUpdated([thread.lineage.parentThreadId, ...(thread.id ? subagentAncestorsOf(services.runEngine.delegations, thread.id) : [])])
    })
    onOrch('stop-requested', (payload: { threadId: string; runId: string }) => {
      emitToSubscribers(this.ring.push('run.stop-requested', payload, payload.threadId))
    })
    onOrch('steer-accepted', (payload: { threadId: string; runId: string }) => {
      emitToSubscribers(this.ring.push('run.steer-accepted', payload, payload.threadId))
    })
    onOrch('run-interrupted-on-boot', (payload: { threadId?: string; runId: string }) => {
      emitToSubscribers(this.ring.push('run.interrupted-on-boot', payload, payload.threadId))
    })

    // A Send now request's outcome: the held steer went in (`applied`), or the click matched nothing (`stale`).
    onOrch('steer-now', (payload: { threadId: string; requestId: string; outcome: 'applied' | 'stale' }) => {
      emitToSubscribers(this.ring.push('steer.now', { requestId: payload.requestId, outcome: payload.outcome }, payload.threadId))
    })

    onOrch('turn-steered', (payload: { threadId: string; text: string }) => {
      emitToSubscribers(
        this.ring.push('turn.steered', { text: payload.text }, payload.threadId)
      )
    })

    onOrch('connection-failed', (payload: { threadId: string }) => {
      services.threadRuntimes.getOrHydrate(payload.threadId).setConnectionFailed(true)
      emitToSubscribers(
        this.ring.push('connection.failed', payload, payload.threadId)
      )
    })

    // UI capability intents (Electron decides focus/open/notify)
    onOrch('quick-action-created', (payload: unknown) => {
      emitToSubscribers(this.ring.push('ui.quick-action-created', payload, undefined))
    })
    // An agent added one of the profile's actions for every project: every window reads them again.
    onOrch('quick-actions-changed', (payload: unknown) => {
      this.pushRequestEvent(services, false, 'quickActions.updated', payload)
    })
    // An agent saved a quick action to its thread's project: the project list says so, as a `projects.setSettings`
    // request would, so this computer's windows and the computers that show the project read its actions again.
    onOrch('project-quick-actions-changed', () => {
      this.pushRequestEvent(services, false, 'projects.updated', { projects: services.projects.listProjects() })
    })

    // Questions (daemon-owned)
    const questions = services.questions
    onEmitter(questions, 'pending', (payload: { requestId: string; threadId: string; wait?: false }) => {
      // A question asked without waiting leaves the thread working: the agent carries on and does not await input.
      if (payload.wait !== false) {
        services.threadRuntimes
          .getOrHydrate(payload.threadId)
          .pendingQuestionIds.add(payload.requestId)
        services.orchestrator.setAwaitingInput(payload.threadId)
      }
      // A request the bot that started the thread answers (`supervisorOf`): clients ping no one for it.
      const supervised = services.orchestrator.supervisorOf(payload.threadId, payload.requestId) !== undefined
      emitToSubscribers(
        this.ring.push('questions.pending', supervised ? { ...payload, supervised: true } : payload, payload.threadId)
      )
    })
    onEmitter(
      questions,
      'cleared',
      (payload: { requestId: string; threadId: string }) => {
        const runtime = services.threadRuntimes.getOrHydrate(payload.threadId)
        runtime.pendingQuestionIds.delete(payload.requestId)
        // The last open question answered: a turn that still runs reads as working again (and a steer steers).
        if (!runtime.pendingQuestionIds.size && !questions.listPendingForThread(payload.threadId).length && !services.secretRequests?.waiting(payload.threadId)) {
          services.orchestrator.inputAnswered(payload.threadId)
        }
        emitToSubscribers(
          this.ring.push('questions.cleared', payload, payload.threadId)
        )
      }
    )

    // Secret requests (#595): only the thread id travels; a window reads the thread's open cards itself.
    const secretRequests = services.secretRequests
    if (secretRequests) {
      onEmitter(secretRequests, 'changed', (payload: { threadId: string; opened?: unknown }) => {
        if (secretRequests.waiting(payload.threadId)) services.orchestrator.setAwaitingInput(payload.threadId)
        // The last secret typed in, with no question left: the thread stops waiting, as after an answer.
        else if (!questions.listPendingForThread(payload.threadId).length) services.orchestrator.inputAnswered(payload.threadId)
        // `opened`: a new request, which windows announce as they do a question. Its label and value never travel.
        emitToSubscribers(this.ring.push('secrets.requests.changed', { threadId: payload.threadId, ...(payload.opened ? { opened: true } : {}) }, payload.threadId))
        // The thread's row carries its open cards (`Thread.openSecretRequests`): windows are sent it again.
        this.threadListPushers.get(services.profileId)?.(payload.threadId)
      })
    }
    // Secrets shared with /secform: only the thread id travels; a window reads the thread's chips itself.
    const secretShares = services.secretShares
    if (secretShares) {
      onEmitter(secretShares, 'changed', (payload: { threadId: string }) => {
        emitToSubscribers(this.ring.push('secrets.shares.changed', { threadId: payload.threadId }, payload.threadId))
      })
    }
    // Computer use setup cards: only the thread id travels; a window of this computer reads the card itself. Nothing
    // waits on one, so the thread's state stays as it is.
    const computerSetup = typeof services.orchestrator.computerUseSetup === 'function' ? services.orchestrator.computerUseSetup() : undefined
    if (computerSetup) {
      onEmitter(computerSetup, 'changed', (payload: { threadId: string }) => {
        emitToSubscribers(this.ring.push('computerUse.setupRequest.changed', { threadId: payload.threadId }, payload.threadId))
      })
    }
    if (services.secretsChanged) {
      onEmitter(services.secretsChanged, 'changed', () => {
        emitToSubscribers(this.ring.push('secrets.changed', {}, undefined))
      })
    }

    // PTY streaming with per-PTY sequence
    const pty = services.ptyManager
    onEmitter(
      pty,
      'data',
      (payload: {
        ptyId: string
        data: string
        sequence: number
        threadId: string
        agentId: string
      }) => {
        emitToSubscribers(
          this.ring.push('pty.data', payload, payload.threadId)
        )
      }
    )
    onEmitter(
      pty,
      'exit',
      (payload: { ptyId: string; agentId: string; threadId: string }) => {
        emitToSubscribers(this.ring.push('pty.exit', payload, payload.threadId))
      }
    )
    onEmitter(
      pty,
      'created',
      (payload: { ptyId: string; agentId: string; threadId: string }) => {
        emitToSubscribers(this.ring.push('pty.created', payload, payload.threadId))
      }
    )
    onEmitter(pty, 'focus-intent', () => {
      emitToSubscribers(this.ring.push('ui.focus-intent', {}, undefined))
    })

    // Activity + agent/task registry fan-out from multi-tenant runtimes
    const runtimes = services.threadRuntimes
    // A personal bot's threads are its chat (`Thread.botOwned`): their work is told by `bots.*`
    // events, so no window counts them, toasts them or notifies about them as threads.
    onEmitter(
      runtimes,
      'activity',
      (payload: {
        threadId: string
        state: string
        activity?: Record<string, string>
      }) => {
        const bots = botThreadIds()
        // A scheduled occurrence's turn: its end is announced by `scheduled.runEnded` as the job's Tell me says, so
        // clients do not also announce the thread finishing.
        const scheduled = services.orchestrator.isScheduledTurn(payload.threadId)
        // A turn a person stopped: they did it, so clients do not announce it as stopped.
        const stoppedByPerson = payload.state === 'idle' && services.orchestrator.stoppedByPerson(payload.threadId)
        // A wait the bot that started the thread answers (`waitSupervised`): clients ping no one for it.
        const supervised = payload.state === 'awaiting_input' && services.orchestrator.waitSupervised(payload.threadId, services.secretRequests?.waiting(payload.threadId) ?? false)
        const marks = { ...(scheduled ? { scheduled: true } : {}), ...(stoppedByPerson ? { stoppedByPerson: true } : {}), ...(supervised ? { supervised: true } : {}) }
        if (!bots.has(payload.threadId)) emitToSubscribers(this.ring.push('activity', scheduled || stoppedByPerson || supervised ? { ...payload, ...marks } : payload, payload.threadId))
        if (payload.activity) {
          const activity = bots.size ? Object.fromEntries(Object.entries(payload.activity).filter(([threadId]) => !bots.has(threadId))) : payload.activity
          emitToSubscribers(
            this.ring.push('activity.snapshot', { activity }, undefined)
          )
        }
      }
    )
    onEmitter(
      runtimes,
      'agents.updated',
      (payload: { threadId: string; agents: unknown }) => {
        emitToSubscribers(
          this.ring.push('agents.updated', payload, payload.threadId)
        )
      }
    )
    onEmitter(
      runtimes,
      'tasks.updated',
      (payload: { threadId: string; tasks: unknown }) => {
        emitToSubscribers(
          this.ring.push('tasks.updated', payload, payload.threadId)
        )
      }
    )

    // Orchestrator agent lifecycle → sequenced protocol events
    onOrch(
      'agent-spawned',
      (payload: { agent?: unknown; threadId?: string } | { id?: string }) => {
        const threadId =
          (payload as { threadId?: string }).threadId ??
          services.orchestrator.getBoundThreadId() ??
          undefined
        const agent =
          (payload as { agent?: unknown }).agent !== undefined
            ? (payload as { agent: unknown }).agent
            : payload
        emitToSubscribers(
          this.ring.push('agent.spawned', { agent, threadId }, threadId)
        )
      }
    )
    onOrch(
      'terminal-activated',
      (payload: { ptyId: string; threadId?: string }) => {
        const threadId =
          payload.threadId ?? services.orchestrator.getBoundThreadId() ?? undefined
        emitToSubscribers(
          this.ring.push('terminal.activated', payload, threadId)
        )
      }
    )

    // Scheduler (daemon-owned)
    onEmitter(services.lineEditStats, 'updated', (snapshot: unknown) => {
      emitToSubscribers(this.ring.push('stats.lineEdits.updated', { snapshot }, undefined))
    })
    onEmitter(services.scheduled, 'updated', (jobs: unknown) => {
      emitToSubscribers(this.ring.push('scheduled.updated', { jobs }, undefined))
    })
    onEmitter(services.scheduled, 'status', (status: unknown) => {
      emitToSubscribers(this.ring.push('scheduled.status', { status }, undefined))
    })
    // How an automation's run ended and whether its Tell me lets it notify; the GUI shows the notification.
    onEmitter(services.scheduled, 'runEnded', (event: { threadId?: string }) => {
      emitToSubscribers(this.ring.push('scheduled.runEnded', event, event.threadId))
    })
    // A watched pull request changed (checks finished, a review arrived, the watch ended): clients refresh that thread's detail.
    onEmitter(services.pullRequestWatch, 'updated', (payload: { threadId: string }) => {
      emitToSubscribers(this.ring.push('pullRequests.updated', payload, payload.threadId))
    })
    if (services.personalBots) onEmitter(services.personalBots.events, 'changed', (event: unknown) => {
      emitToSubscribers(this.ring.push('bots.changed', event, undefined))
    })
    // A new or changed chat row (run reports, asks and errors notify), and a working bot's live chip.
    // Each goes once the pictures it shows are described (their sizes, for the window to give them their place), in order.
    if (services.personalBots) {
      const described = services.personalBots.service?.describedMessages?.()
      onEmitter(services.personalBots.events, 'message', (event: { botId: string; message: BotChatMessage }) => {
        const push = (shown: unknown) => emitToSubscribers(this.ring.push('bots.message', shown, undefined))
        if (described && event?.message) described(event, push)
        else push(event)
      })
    }
    if (services.personalBots) onEmitter(services.personalBots.events, 'tell', (event: unknown) => {
      emitToSubscribers(this.ring.push('bots.tell', event, undefined))
    })
    if (services.personalBots) onEmitter(services.personalBots.events, 'activity', (event: unknown) => {
      emitToSubscribers(this.ring.push('bots.activity', event, undefined))
    })
  }

  private onConnection(socket: Socket): void {
    if (!this.accepting || this.stopping || this.stopped) {
      socket.destroy()
      return
    }
    const session: ClientSession = {
      id: randomBytes(8).toString('hex'),
      socket,
      decoder: new FrameDecoder(),
      authenticated: false,
      pending: 0,
      capabilities: new Set(),
      appendBase: new RecentMap<number>(APPEND_TRACKED_MESSAGES),
      subscribeState: 'none',
      eventBuffer: [],
      lastSeq: 0,
      closed: false,
      chain: Promise.resolve(),
      subscribeChain: Promise.resolve(),
      bindingChain: Promise.resolve(),
      inFlightIds: new Set(),
      completedResponses: new Map(),
      completedResponseSizes: new Map(),
      completedResponseBytes: 0,
      completedIds: new Set(),
      writer: undefined as unknown as OutboundWriter,
      connectionEventPending: 0,
      connectionEventLifetime: new AbortController(),
      inbound: undefined as unknown as EnvelopeAssembler
    }
    session.writer = new OutboundWriter(socket, () => this.closeClient(session))
    // A transfer that stalls is a broken client: its connection closes, which drops what arrived.
    session.inbound = new EnvelopeAssembler(() => this.closeClient(session), undefined, MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES, this.inboundBudget)
    this.clients.set(session.id, session)

    // Serialize decode + admission only. Disconnect cancels remaining chain work.
    socket.on('data', (chunk) => {
      session.chain = session.chain
        .then(() => this.onData(session, chunk))
        .catch(() => {
          /* errors handled inside onData / closeClient */
        })
    })
    socket.on('error', () => this.closeClient(session))
    socket.on('close', () => this.closeClient(session))
  }

  private async onData(session: ClientSession, chunk: Buffer): Promise<void> {
    if (session.closed) return
    try {
      session.decoder.push(chunk)
      for (const frame of session.decoder.shiftAll()) {
        if (session.closed) return
        // Admit in wire order; independent handlers continue concurrently after admission.
        await this.admitFrame(session, frame)
      }
    } catch (err) {
      if (session.closed) return
      if (err instanceof FrameTooLargeError || err instanceof FrameDecodeError) {
        this.trySendRaw(session, {
          kind: 'error',
          code: err.name,
          message: err.message
        })
      }
      this.closeClient(session)
    }
  }

  /**
   * Admit one frame in stream order:
   * - Hello is synchronous
   * - Request admission (duplicate id / pending cap) is synchronous
   * - events.subscribe boundary mutation is awaited (serialized atomic)
   * - Other handlers start concurrently; responses complete out-of-order by id
   */
  private async admitFrame(session: ClientSession, frame: unknown): Promise<void> {
    if (session.closed) return
    let raw = frame

    if (!session.authenticated) {
      const v = validateHello(raw)
      if (!v.ok) {
        this.trySendRaw(session, { kind: 'hello_err', code: v.code, message: v.message })
        this.closeClient(session)
        return
      }
      if (!ownerTokensMatch(v.hello.ownerToken, this.opts.ownerToken)) {
        this.trySendRaw(session, {
          kind: 'hello_err',
          code: 'auth',
          message: 'Invalid owner fencing token'
        })
        this.closeClient(session)
        return
      }
      session.authenticated = true
      session.clientType = v.hello.clientType
      const advertised = [...PROTOCOL_CAPABILITIES, ...(this.opts.mms.domains?.capabilities() ?? [])].filter(
        (capability) => capability !== BROWSER_ATTACHED_V1_CAPABILITY || Boolean(this.opts.commandRouter)
      )
      if (
        this.opts.commandRouter &&
        !advertised.includes(BROWSER_ATTACHED_V1_CAPABILITY)
      ) {
        advertised.push(BROWSER_ATTACHED_V1_CAPABILITY)
      }
      const requested = new Set(v.hello.requestedCapabilities ?? [])
      session.capabilities = new Set(
        advertised.filter(
          (capability) =>
            capability !== MMS_PROTOCOL_CHUNK_CAPABILITY &&
            capability !== MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY &&
            capability !== PROFILES_V1_CAPABILITY &&
            capability !== ERROR_INFO_CAPABILITY &&
            capability !== BOT_TELLING_CAPABILITY &&
            capability !== KEEP_AWAKE_CAPABILITY &&
            capability !== BROWSER_ATTACHED_V1_CAPABILITY
        )
      )
      if (requested.has(MMS_PROTOCOL_CHUNK_CAPABILITY) && advertised.includes(MMS_PROTOCOL_CHUNK_CAPABILITY)) session.capabilities.add(MMS_PROTOCOL_CHUNK_CAPABILITY)
      if (requested.has(MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY) && advertised.includes(MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY)) session.capabilities.add(MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY)
      if (v.hello.clientType === 'gui' && requested.has(BOT_TELLING_CAPABILITY)) session.capabilities.add(BOT_TELLING_CAPABILITY)
      // The app holds the sleep blocker while it is attached (`refreshKeepAwakeHolders`).
      if (v.hello.clientType === 'gui' && requested.has(KEEP_AWAKE_CAPABILITY)) session.capabilities.add(KEEP_AWAKE_CAPABILITY)
      if (requested.has(ERROR_INFO_CAPABILITY)) session.capabilities.add(ERROR_INFO_CAPABILITY)
      // A window says it binds a chat's first message; nothing else may claim it.
      if (v.hello.clientType === 'gui' && requested.has(FIRST_SEND_BINDING_CAPABILITY)) session.capabilities.add(FIRST_SEND_BINDING_CAPABILITY)
      // A window applies one thread's row; every other session keeps getting the whole list.
      if (v.hello.clientType === 'gui' && requested.has(THREAD_ROWS_CAPABILITY)) session.capabilities.add(THREAD_ROWS_CAPABILITY)
      // A client that rebuilds appends is sent streamed text as appends; every other one gets whole messages.
      if (requested.has(MESSAGE_APPEND_CAPABILITY)) session.capabilities.add(MESSAGE_APPEND_CAPABILITY)
      // A client that merges a turn's changed rows is sent them as they are; every other one the newest page whole.
      if (requested.has(PARTIAL_MESSAGES_CAPABILITY)) session.capabilities.add(PARTIAL_MESSAGES_CAPABILITY)
      if (requested.has(PROFILES_V1_CAPABILITY) && advertised.includes(PROFILES_V1_CAPABILITY)) {
        session.capabilities.add(PROFILES_V1_CAPABILITY)
      }
      if (
        this.opts.commandRouter &&
        v.hello.clientType === 'gui' &&
        requested.has(BROWSER_ATTACHED_V1_CAPABILITY) &&
        advertised.includes(BROWSER_ATTACHED_V1_CAPABILITY)
      ) {
        session.capabilities.add(BROWSER_ATTACHED_V1_CAPABILITY)
      }
      const ok: ProtocolHelloOk = {
        kind: 'hello_ok',
        protocolVersion: MMS_PROTOCOL_VERSION,
        serverVersion: this.opts.version,
        serverBuild: this.opts.build,
        instanceId: this.instanceId,
        capabilities: advertised,
        // The numbering an unbound client's events carry: the default profile's audience. The installation-wide
        // counter (`this.ring`) also counts other profiles' events, so a cursor taken from it ran ahead of the events
        // this client is sent and made them look stale (#1042).
        globalSequence: this.globalSequence
      }
      this.attachCommandConnection(session)
      this.sendRaw(session, ok)
      return
    }

    // A request larger than one frame comes in chunks, only from a client this connection allowed to send them. A
    // broken sequence (out of order, another transfer, another frame between, a wrong size) closes the connection.
    if (isObject(raw) && raw.kind === 'envelope_chunk') {
      if (!session.capabilities.has(MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY)) throw new FrameDecodeError('Unnegotiated envelope chunk')
      const chunk = parseEnvelope(raw)
      if (chunk?.kind !== 'envelope_chunk') throw new FrameDecodeError('Malformed envelope chunk')
      const complete = session.inbound.accept(chunk)
      if (complete === null) return
      if (!isObject(complete) || complete.kind !== 'req') throw new FrameDecodeError('Invalid assembled envelope')
      raw = complete
    } else if (session.inbound.active) {
      throw new FrameDecodeError('Interrupted envelope transfer')
    }

    const env = parseEnvelope(raw)
    if (!env) {
      this.sendRaw(session, {
        kind: 'error',
        code: 'invalid_envelope',
        message: 'Invalid envelope'
      })
      return
    }

    if (env.kind === 'client_res') {
      if (!this.opts.commandRouter) {
        this.sendRaw(session, {
          kind: 'error',
          code: 'unexpected',
          message: 'Unexpected kind after auth: client_res'
        })
        return
      }
      this.opts.commandRouter.acceptClientResponse(session.id, env)
      return
    }

    if (env.kind !== 'req') {
      this.sendRaw(session, {
        kind: 'error',
        code: 'unexpected',
        message: `Unexpected kind after auth: ${env.kind}`
      })
      return
    }

    const v = validateRequest(env, this.opts.mms.domains?.methods())
    if (!v.ok) {
      this.sendRaw(session, {
        kind: 'res',
        id: typeof (env as { id?: string }).id === 'string' ? (env as { id: string }).id : 'unknown',
        ok: false,
        error: { code: v.code, message: v.message }
      })
      return
    }

    // Duplicate ids: replay a completed change, reject one in flight; a completed read runs again.
    const cached = session.completedResponses.get(v.req.id)
    if (cached) {
      this.sendRaw(session, cached)
      return
    }
    if (session.completedIds.has(v.req.id)) {
      this.sendRaw(session, alreadyCompleted(v.req.id))
      return
    }
    if (session.inFlightIds.has(v.req.id)) {
      const dup: ProtocolResponse = {
        kind: 'res',
        id: v.req.id,
        ok: false,
        error: {
          code: 'duplicate_request',
          message: 'Request id is already in flight'
        }
      }
      this.sendRaw(session, dup)
      return
    }

    if (session.pending >= MMS_PROTOCOL_MAX_PENDING_REQUESTS) {
      const res: ProtocolResponse = {
        kind: 'res',
        id: v.req.id,
        ok: false,
        error: { code: 'backpressure', message: 'Too many pending requests' }
      }
      this.sendRaw(session, res)
      this.cacheCompleted(session, res, v.req.method)
      return
    }

    // Admitted — count against backpressure before execution starts.
    session.pending += 1
    session.inFlightIds.add(v.req.id)

    if (v.req.method === 'events.subscribe') {
      // Atomic subscribe boundary: serialize against other subscribe mutations on this client.
      const run = session.subscribeChain.then(() => {
        if (session.closed) return
        let response: ProtocolResponse | null = null
        try {
          response = this.handleSubscribe(session, v.req.id, v.req.params)
        } catch (err) {
          if (session.closed) return
          const message = err instanceof Error ? err.message : String(err)
          response = {
            kind: 'res',
            id: v.req.id,
            ok: false,
            error: serializeAppError(normalizeAppError(err, 'handler_error', 'events.subscribe'))
          }
          this.sendRaw(session, response)
        } finally {
          session.inFlightIds.delete(v.req.id)
          session.pending = Math.max(0, session.pending - 1)
          if (response && !session.closed) {
            this.cacheCompleted(session, response, v.req.method)
          }
        }
      })
      session.subscribeChain = run.catch(() => {})
      // Await so admission of subsequent frames cannot interleave with boundary mutation.
      await run
      return
    }

    if (v.req.method === 'profiles.bind') {
      const admittedBinding = session.binding ? { ...session.binding } : undefined
      const admittedCapabilities = new Set(session.capabilities)
      const run = session.bindingChain.then(() =>
        this.executeAdmittedRequest(
          session,
          v.req.id,
          v.req.method,
          v.req.params,
          admittedBinding,
          admittedCapabilities
        )
      )
      session.bindingChain = run.catch(() => {})
      // Later frames must observe the result of this binding mutation.
      await run
      return
    }

    // Capture binding at admission so a later profiles.bind cannot steal this request.
    const admittedBinding = session.binding ? { ...session.binding } : undefined
    const admittedCapabilities = new Set(session.capabilities)
    void this.executeAdmittedRequest(
      session,
      v.req.id,
      v.req.method,
      v.req.params,
      admittedBinding,
      admittedCapabilities
    )
  }

  private async executeAdmittedRequest(
    session: ClientSession,
    reqId: string,
    method: string,
    params: unknown,
    admittedBinding?: TrustedProfileBinding,
    admittedCapabilities?: Set<string>
  ): Promise<void> {
    let response: ProtocolResponse | null = null
    // A client reads a thread again after a gap, or after an append it could not apply: what it held of that thread's
    // streamed messages is replaced by what it reads, so their next updates go whole.
    if (method === 'thread.snapshot' && isObject(params) && typeof params.threadId === 'string') {
      const threadId = params.threadId
      session.appendBase.deleteWhere((key) => keyInThread(key, threadId))
    }
    try {
      const { isInstallationMethod, resolveBoundServices } = await import('../profiles/admission')
      const resolved = await resolveBoundServices({
        installation: this.opts.mms,
        method,
        binding: admittedBinding,
        capabilities: admittedCapabilities ?? session.capabilities
      })
      this.wireOrchestratorEvents(resolved.services)
      const connectionEventLifetime = session.connectionEventLifetime
      const connection = {
        id: session.id,
        clientType: session.clientType,
        binding: resolved.binding,
        capabilities: admittedCapabilities ?? session.capabilities,
        lifetime: connectionEventLifetime.signal,
        emitConnectionEvent: (type: ProtocolConnectionEventType, data: unknown, signal?: AbortSignal) =>
          this.emitConnectionEvent(
            session,
            resolved.binding,
            connectionEventLifetime,
            type,
            data,
            signal
          ),
        bind: (value: TrustedProfileBinding) => {
          if (
            session.binding &&
            (session.binding.profileId !== value.profileId || session.binding.epoch !== value.epoch)
          ) {
            // Cancel in-flight reverse commands for the old binding before
            // domain listeners observe the close, then before new work.
            this.opts.commandRouter?.revoke(session.id, 'rebind')
            session.connectionEventLifetime.abort()
            session.connectionEventLifetime = new AbortController()
            // Give profile-owned integrations a chance to close the old
            // connection before its binding is replaced.
            this.opts.mms.domains?.notifyConnectionClosed(session.id)
          }
          session.binding = value
          // A profile switch changes the event cursor namespace. Pause delivery
          // until the client establishes a fresh replay boundary for that profile.
          session.subscribeState = 'none'
          this.refreshTellingWindows()
          session.eventBuffer = []
          session.lastSeq = 0
        }
      }
      const result = await dispatchMethod(
        {
          mms: resolved.services,
          connection,
          ownerToken: this.opts.ownerToken,
          globalSequence: () => this.ringFor(resolved.services.profileId).currentSequence,
          emitEvent: (type, data, threadId) =>
            this.pushRequestEvent(resolved.services, isInstallationMethod(method), type, data, threadId)
        },
        method,
        params
      )
      // Profile creation/restore starts a new service while dispatch is in
      // flight. Attach its producers before acknowledging the lifecycle call.
      if (isInstallationMethod(method)) this.wireLiveProfileEvents()
      if (session.closed) return
      response = { kind: 'res', id: reqId, ok: true, result }
      this.sendRaw(session, response)
    } catch (err) {
      if (session.closed) return
      const message = err instanceof Error ? err.message : String(err)
      response = {
        kind: 'res',
        id: reqId,
        ok: false,
        error: serializeAppError(err instanceof DomainRpcError
          ? knownAppError({ code: err.code, message, details: err.details })
          : err instanceof AgentDefinitionError
            ? knownAppError({ code: err.code, message, details: { ...err.details, ...(err.pointer ? { pointer: err.pointer } : {}) } }, { category: err.code === 'SETTINGS_UNSUPPORTED' ? 'unsupported' : 'invalid', retryable: err.retryable })
          : err instanceof ProfileError
            ? knownAppError({ code: err.code.toLowerCase(), message, details: err.details }, { category: 'invalid', retryable: false })
            : normalizeAppError(err, 'handler_error', method))
      }
      if (response.error) console.error('MMS request failed', errorDiagnostic(response.error, method))
      this.sendRaw(session, response)
    } finally {
      session.inFlightIds.delete(reqId)
      session.pending = Math.max(0, session.pending - 1)
      if (response && !session.closed) {
        this.cacheCompleted(session, response, method)
      }
    }
  }

  /**
   * Subscribe handshake with no-gap ordering:
   * 1. Enter buffering so live events during the boundary are held.
   * 2. Capture sequence boundary + ring replay.
   * 3. Send response (replay in body).
   * 4. Activate subscription and flush buffered live events with seq > boundary.
   */
  private handleSubscribe(
    session: ClientSession,
    reqId: string,
    params: unknown
  ): ProtocolResponse {
    const p = isObject(params) ? params : {}
    let after = 0
    try {
      after = asAfterSequence(p.afterSequence)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const res: ProtocolResponse = {
        kind: 'res',
        id: reqId,
        ok: false,
        error: { code: 'invalid_params', message }
      }
      this.sendRaw(session, res)
      return res
    }

    session.subscribeState = 'buffering'
    session.eventBuffer = []

    const audience = session.binding?.profileId ?? this.opts.mms.profileId
    const ring = this.ringFor(audience)
    const currentSeq = ring.currentSequence
    const replay = ring.replayAfter(after)
    const res: ProtocolResponse = {
      kind: 'res',
      id: reqId,
      ok: true,
      result: {
        sequence: currentSeq,
        gap: replay.gap,
        replay: [] as DaemonProtocolEvent[]
      }
    }
    // The ring holds up to 8 MiB, and a valid event can contain a large
    // thread update. Keep replay below both wire limits and reserve half the
    // outbound budget for live events around this boundary. Oversized history
    // requires a snapshot, rather than disconnecting every newly opened GUI.
    const result = res.result as { sequence: number; gap: boolean; replay: DaemonProtocolEvent[] }
    const replayBudget = Math.min(MMS_PROTOCOL_MAX_FRAME_BYTES, MMS_PROTOCOL_MAX_OUTBOUND_QUEUED_BYTES / 2)
    let replayBytes = 4 + Buffer.byteLength(JSON.stringify(res), 'utf8')
    // A session that cannot apply rows is sent the whole list once, at the last row change, not once per row.
    let lastRow = -1
    if (!session.capabilities.has(THREAD_ROWS_CAPABILITY)) replay.events.forEach((event, index) => { if (event.type === 'threads.row') lastRow = index })
    const inView = this.inViewFor(session)
    for (const [index, stored] of replay.events.entries()) {
      if (!windowsOnlyAllowed(session, stored, inView)) continue
      // Project for this client first, so the budget counts what is actually sent.
      if (stored.type === 'bots.tell') continue // A telling is shown live once; durable rows supply catch-up.
      if (stored.type === 'threads.row' && lastRow >= 0 && index !== lastRow) continue
      const event = projectEventFor(session.clientType, this.eventForSession(session, stored), this.remoteListsFor(session))
      replayBytes += Buffer.byteLength(JSON.stringify(event), 'utf8') + (result.replay.length ? 1 : 0)
      if (replayBytes > replayBudget) {
        result.gap = true
        result.replay = []
        break
      }
      result.replay.push(event)
    }
    this.sendRaw(session, res)

    session.subscribeState = 'active'
    session.lastSeq = currentSeq
    this.refreshTellingWindows()

    // Flush events that landed during buffering with sequence after the boundary.
    const buffered = session.eventBuffer
    session.eventBuffer = []
    for (const ev of buffered) {
      if (session.closed) break
      if (ev.sequence <= currentSeq) continue
      this.deliverEventToClient(session, ev)
    }

    this.refreshKeepAwakeHolders()
    // The app that just attached learns how many runs work now, after the events it was owed, so the numbering stays in
    // order; it holds the blocker from here on.
    if (session.capabilities.has(KEEP_AWAKE_CAPABILITY) && !session.closed) this.keepAwake?.announce()

    return res
  }

  /**
   * Keep the answer of a completed change so the same id sent again gets it instead of a second run.
   * Reads are not kept (sent again, they run again); see `replayCache.ts`.
   */
  private cacheCompleted(session: ClientSession, res: ProtocolResponse, method: string): void {
    if (!keepsResponseForReplay(method)) return
    session.completedIds.add(res.id)
    session.completedResponseBytes -= session.completedResponseSizes.get(res.id) ?? 0
    session.completedResponses.delete(res.id)
    session.completedResponseSizes.delete(res.id)
    const bytes = Buffer.byteLength(JSON.stringify(res), 'utf8')
    if (bytes > MMS_PROTOCOL_MAX_REPLAYED_RESPONSE_BYTES) return
    session.completedResponses.set(res.id, res)
    session.completedResponseSizes.set(res.id, bytes)
    session.completedResponseBytes += bytes
    while (session.completedResponses.size > MMS_PROTOCOL_MAX_COMPLETED_REQUEST_IDS ||
           session.completedResponseBytes > MMS_PROTOCOL_MAX_COMPLETED_RESPONSE_BYTES) {
      const first = session.completedResponses.keys().next().value
      if (first === undefined) break
      session.completedResponses.delete(first)
      session.completedResponseBytes -= session.completedResponseSizes.get(first) ?? 0
      session.completedResponseSizes.delete(first)
    }
  }

  private emitToSubscribers(
    event: DaemonProtocolEvent,
    sourceProfileId: string | null = this.opts.mms.profileId
  ): void {
    if (sourceProfileId) {
      const scoped = this.ringFor(sourceProfileId).push(
        event.type,
        event.data,
        event.threadId,
        sourceProfileId
      )
      this.noteStreamedMessage(scoped)
      this.broadcastEvent(scoped)
      return
    }

    // Installation events are safe shared data, but each profile receives its
    // own cursor so private traffic in another profile cannot create gaps.
    const audiences = new Set<string>([this.opts.mms.profileId])
    for (const client of this.clients.values()) {
      if (client.binding?.profileId) audiences.add(client.binding.profileId)
    }
    const host = this.opts.mms.getInstallationHost()
    if (host) {
      for (const record of host.manager.list()) {
        if (record.status === 'active') audiences.add(record.id)
      }
    }
    for (const audience of audiences) {
      const scoped = this.ringFor(audience).push(event.type, event.data, event.threadId)
      this.broadcastEvent(scoped, audience)
    }
  }

  /** The last message event of each streamed message, by `appendKey`: what the next update's append is made from. */
  private readonly streamedMessages = new RecentMap<{ sequence: number; text: StreamedText }>(APPEND_TRACKED_MESSAGES)
  /**
   * The key of each message event, and whether the message is still being written (only those are followed: its last
   * update ends it, on both ends), and the append form of an update that only added text.
   */
  private readonly messageEventKeys = new WeakMap<DaemonProtocolEvent, { key: string; writing: boolean }>()
  private readonly appendForms = new WeakMap<DaemonProtocolEvent, DaemonProtocolEvent & { data: { base: number } }>()

  /**
   * A message added or updated: an update that only added text to the one before it also gets its append form, with
   * the same sequence, for the clients that hold that one (`messageFormFor`). The ring keeps the whole row.
   */
  private noteStreamedMessage(event: DaemonProtocolEvent): void {
    if (event.type !== 'thread.message' && event.type !== 'thread.message-updated') return
    const message = (event.data as { message?: { id?: unknown } } | null)?.message
    if (typeof message?.id !== 'string') return
    const key = appendKey(event.profileId, event.threadId, message.id)
    const text = streamedText(message)
    this.messageEventKeys.set(event, { key, writing: text !== undefined })
    const before = this.streamedMessages.get(key)
    if (before && event.type === 'thread.message-updated') {
      const append = appendBetween(before.text, message, before.sequence)
      if (append) this.appendForms.set(event, { ...event, type: MESSAGE_APPENDED_EVENT, data: append })
    }
    if (text) this.streamedMessages.set(key, { sequence: event.sequence, text })
    else this.streamedMessages.delete(key)
  }

  /**
   * The form of a message event this client is sent: the append when it takes appends and holds the update the append
   * follows, else the event itself. Either way the client then holds this event's message.
   */
  private messageFormFor(session: ClientSession, event: DaemonProtocolEvent): DaemonProtocolEvent {
    const noted = this.messageEventKeys.get(event)
    if (noted === undefined || !session.capabilities.has(MESSAGE_APPEND_CAPABILITY)) return event
    const append = this.appendForms.get(event)
    const form = append && session.appendBase.get(noted.key) === append.data.base ? append : event
    // The client follows the message while it is being written, as this does (`LocalMmsClient`).
    if (noted.writing) session.appendBase.set(noted.key, event.sequence)
    else session.appendBase.delete(noted.key)
    return form
  }

  private broadcastEvent(event: DaemonProtocolEvent, audienceProfileId?: string): void {
    for (const client of this.clients.values()) {
      if (!client.authenticated || client.closed) continue
      if (audienceProfileId) {
        const boundId = client.binding?.profileId ?? this.opts.mms.profileId
        if (boundId !== audienceProfileId) continue
      }
      if (!this.clientAcceptsEvent(client, event)) continue
      // The ring holds the complete thread list; each client gets its own projection of it,
      // whether the event is sent now or held for the end of a subscribe handshake.
      const projected = projectEventFor(client.clientType, this.eventForSession(client, event), this.remoteListsFor(client))
      if (client.subscribeState === 'buffering') {
        client.eventBuffer.push(projected)
        continue
      }
      if (client.subscribeState !== 'active') continue
      this.deliverEventToClient(client, projected)
    }
  }

  /** The whole-page form of a `partial` `thread.messages`, made once for the sessions that cannot merge one. */
  private readonly wholePageForms = new WeakMap<DaemonProtocolEvent, DaemonProtocolEvent>()

  /**
   * A turn's changed rows (`partial`) as this session can take them. One that did not ask for them (an older app) reads
   * every list as the whole transcript, and would keep only those rows (its warm start file did): it is sent the
   * thread's newest page as it is now instead, as a plain list, with the same sequence.
   */
  private messagesFormFor(session: ClientSession, event: DaemonProtocolEvent): DaemonProtocolEvent {
    if ((event.data as { partial?: unknown } | null)?.partial !== true || session.capabilities.has(PARTIAL_MESSAGES_CAPABILITY)) return event
    let whole = this.wholePageForms.get(event)
    if (!whole) {
      const services = this.servicesByProfile.get(event.profileId ?? this.opts.mms.profileId)
      if (!services || !event.threadId) return event
      const page = newestByCount(services.orchestrator.getMessages(event.threadId), MMS_TRANSCRIPT_NEWEST_MESSAGES).messages
      services.orchestrator.maskThreadMessages(event.threadId, page)
      whole = { ...event, data: { messages: withImageBudget(page as Array<{ id: string; images?: never }>) } }
      this.wholePageForms.set(event, whole)
    }
    return whole
  }

  /** The whole-list form of a `threads.row` event, made once for all the sessions that need it. */
  private readonly wholeListForms = new WeakMap<DaemonProtocolEvent, DaemonProtocolEvent>()

  /**
   * The event as this session can take it: a `threads.row` for a session that did not ask for rows
   * (`THREAD_ROWS_CAPABILITY`) becomes the whole list as it is now (`threads.updated`), with the same sequence.
   */
  private eventForSession(session: ClientSession, event: DaemonProtocolEvent): DaemonProtocolEvent {
    if (event.type === 'thread.messages') return this.messagesFormFor(session, event)
    if (event.type !== 'threads.row' || session.capabilities.has(THREAD_ROWS_CAPABILITY)) return event
    let whole = this.wholeListForms.get(event)
    if (!whole) {
      const services = this.servicesByProfile.get(event.profileId ?? this.opts.mms.profileId)
      if (!services) return event
      whole = { ...event, type: 'threads.updated', data: services.threads.listAllThreadsVersioned() }
      this.wholeListForms.set(event, whole)
    }
    return whole
  }

  /** The merged lists of other computers for the profile a client is bound to; only windows are given them. */
  private remoteListsFor(session: ClientSession): RemoteListsPort | undefined {
    if (session.clientType !== 'gui') return undefined
    const profileId = session.binding?.profileId ?? this.opts.mms.profileId
    return this.servicesByProfile.get(profileId)?.remoteLists
  }

  /** Whether the session holds a thread of another computer in view (`ThreadRouterPort.inViewOf`). */
  private inViewFor(session: ClientSession): (threadId: string) => boolean {
    return (threadId) =>
      this.servicesByProfile.get(session.binding?.profileId ?? this.opts.mms.profileId)?.threadRouter?.inViewOf?.(session.id, threadId) ?? false
  }

  private clientAcceptsEvent(session: ClientSession, event: DaemonProtocolEvent): boolean {
    if (!windowsOnlyAllowed(session, event, this.inViewFor(session))) return false
    if (!event.profileId || event.type === 'server.shutdown') return true
    const boundId = session.binding?.profileId ?? this.opts.mms.profileId
    return event.profileId === boundId
  }

  private deliverEventToClient(session: ClientSession, event: DaemonProtocolEvent): void {
    if (event.type === 'bots.tell' && !session.capabilities.has(BOT_TELLING_CAPABILITY)) return
    if (!this.sendRaw(session, this.messageFormFor(session, event))) return
    if (event.type === 'bots.message' && session.clientType === 'gui' && !session.capabilities.has(BOT_TELLING_CAPABILITY) && !isQualifiedId((event.data as { botId?: unknown } | null)?.botId)) {
      const services = this.servicesByProfile.get(session.binding?.profileId ?? this.opts.mms.profileId)
      try { services?.personalBots?.noteLegacyTelling(event.data) } catch { /* A best-effort receipt cannot undo a sent frame. */ }
    }
    session.lastSeq = event.sequence
  }

  /**
   * Write a frame. Returns false if the client was closed (including slow-client
   * disconnect under outbound backpressure). Does not block on drain.
   */
  private sendRaw(session: ClientSession, value: unknown): boolean {
    if (!session.capabilities.has(ERROR_INFO_CAPABILITY)) value = this.withoutErrorInfo(value)
    return this.writeFrame(session, value, true)
  }

  /**
   * An event without `errorInfo`, made once for all the sessions that did not ask for it, and its JSON
   * (`encodedBody`). Both are kept only until the current task ends: an event goes to every connection in one pass,
   * and keeping them longer would hold a second copy of everything the replay ring holds.
   */
  private readonly strippedEvents = new Map<object, unknown>()
  private readonly encodedEvents = new Map<object, Buffer>()
  private encodingsHeld = false
  private holdEncodingsForThisTask(): void {
    if (this.encodingsHeld) return
    this.encodingsHeld = true
    queueMicrotask(() => {
      this.encodingsHeld = false
      this.strippedEvents.clear()
      this.encodedEvents.clear()
    })
  }
  private withoutErrorInfo(value: unknown): unknown {
    if (!isObject(value) || value.kind !== 'event') return stripErrorInfo(value)
    let stripped = this.strippedEvents.get(value)
    if (stripped === undefined) {
      stripped = stripErrorInfo(value)
      this.strippedEvents.set(value, stripped)
      this.holdEncodingsForThisTask()
    }
    return stripped
  }

  /**
   * The JSON of each event as sent: an event goes to every subscribed window, the CLI and agents, and is encoded once
   * for all of them instead of once per connection.
   */
  private encodedBody(value: unknown): Buffer {
    if (!isObject(value) || value.kind !== 'event') return Buffer.from(JSON.stringify(value), 'utf8')
    let body = this.encodedEvents.get(value)
    if (!body) {
      body = Buffer.from(JSON.stringify(value), 'utf8')
      this.encodedEvents.set(value, body)
      this.holdEncodingsForThisTask()
    }
    return body
  }

  private emitConnectionEvent(
    session: ClientSession,
    binding: TrustedProfileBinding | undefined,
    lifetime: AbortController,
    type: ProtocolConnectionEventType,
    data: unknown,
    signal?: AbortSignal
  ): Promise<void> {
    const valid = (): boolean =>
      !session.closed &&
      session.authenticated &&
      session.capabilities.has(type === 'mcp.auth-url' ? INTEGRATION_CAPABILITY : type === 'git.operation' ? GIT_OPERATIONS_CAPABILITY : type === 'bots.browser.frame' ? BOTS_BROWSER_STREAM_CAPABILITY : type === 'browser.view.frame' ? BROWSER_VIEW_CAPABILITY : NET_LOCAL_CAPABILITY) &&
      !!binding &&
      session.binding?.profileId === binding.profileId &&
      session.binding.epoch === binding.epoch &&
      session.connectionEventLifetime === lifetime &&
      !lifetime.signal.aborted &&
      !signal?.aborted
    if (!valid()) {
      return Promise.reject(
        new DomainRpcError(
          'connection_closed',
          'Display requires the current authenticated profile binding'
        )
      )
    }
    if (!PROTOCOL_CONNECTION_EVENT_TYPES.includes(type)) {
      return Promise.reject(new DomainRpcError('invalid_params', 'Unsupported connection event'))
    }
    if (session.connectionEventPending >= 8) {
      return Promise.reject(
        new DomainRpcError('resource_limit', 'Too many pending display frames')
      )
    }
    let frame: Buffer
    try {
      frame = encodeFrame(
        {
          kind: 'connection_event',
          type,
          profileId: binding!.profileId,
          profileEpoch: binding!.epoch,
          data
        },
        maxConnectionEventBytes(type)
      )
    } catch (error) {
      return Promise.reject(error)
    }
    session.connectionEventPending++
    const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
    const operation = session.writer.enqueue(frame.length, () => [frame], combined, () => {
      if (!valid()) throw new DomainRpcError('connection_closed', 'Display profile binding changed')
    }, { flush: true })
    if (!operation) {
      session.connectionEventPending--
      return Promise.reject(new DomainRpcError('connection_closed', 'Display write backlog exceeded'))
    }
    return operation.finally(() => { session.connectionEventPending-- })
  }

  /** Best-effort write that never disconnects solely for backpressure (shutdown path). */
  private trySendRaw(session: ClientSession, value: unknown): void {
    this.writeFrame(session, value, false)
  }

  private writeFrame(
    session: ClientSession,
    value: unknown,
    enforceBackpressure: boolean
  ): boolean {
    if (session.closed || session.socket.destroyed) return false
    try {
      // Rejected handshakes and shutdown notifications are written immediately
      // before the caller closes the socket; they never carry large payloads.
      if (!session.authenticated || !enforceBackpressure) {
        session.socket.write(encodeFrame(value))
        return true
      }
      let body = this.encodedBody(value)
      let chunked = session.authenticated && session.capabilities.has(MMS_PROTOCOL_CHUNK_CAPABILITY) &&
        isObject(value) && (value.kind === 'res' || value.kind === 'event') && body.length > MMS_PROTOCOL_CHUNK_BYTES
      const limit = chunked ? MMS_PROTOCOL_MAX_ENVELOPE_BYTES : Math.min(MMS_PROTOCOL_MAX_FRAME_BYTES, MMS_PROTOCOL_MAX_OUTBOUND_QUEUED_BYTES - 4)
      // A client that takes appends is sent every update of a message in order: an append applies only on top of the
      // update before it, so none may be replaced in the queue.
      let supersedes = session.capabilities.has(MESSAGE_APPEND_CAPABILITY) && isObject(value) && value.type === 'thread.message-updated'
        ? undefined
        : supersedingKey(value)
      if (body.length > limit) {
        supersedes = undefined
        if (isObject(value) && value.kind === 'res') {
          body = Buffer.from(JSON.stringify({ kind: 'res', id: value.id, ok: false,
            error: { code: 'response_too_large', message: chunked ? 'Response exceeds the supported transfer limit.' : 'Response exceeds this client’s transport limit. Update Mousse to receive large threads.',
              ...(session.capabilities.has(ERROR_INFO_CAPABILITY) ? { errorInfo: { category: 'unsupported', retryable: false } } : {}) } }))
        } else if (isObject(value) && value.kind === 'event') {
          body = Buffer.from(JSON.stringify({ kind: 'error', code: 'event_too_large',
            message: chunked ? 'Thread update exceeds the supported transfer limit.' : 'Thread update exceeds this client’s transport limit. Update Mousse to receive large threads.' }))
        } else throw new FrameTooLargeError(body.length, limit)
        chunked = false
      }
      const operation = session.writer.enqueue(body.length, () => envelopeFrames(body, chunked), undefined, undefined, { supersedes })
      operation?.catch(() => {})
      return operation !== null
    } catch {
      if (enforceBackpressure) this.closeClient(session)
      return false
    }
  }

  private attachCommandConnection(session: ClientSession): void {
    const router = this.opts.commandRouter
    if (!router) return
    const connectionId = session.id
    router.attach({
      connectionId,
      clientType: session.clientType ?? 'unknown',
      capabilities: new Set(session.capabilities),
      currentBinding: () =>
        session.binding
          ? Object.freeze({ profileId: session.binding.profileId, epoch: session.binding.epoch })
          : undefined,
      send: (envelope) => {
        if (session.closed || session.id !== connectionId) return false
        return this.sendRaw(session, envelope)
      }
    })
  }

  /** How many attached app connections hold the sleep blocker; while none does, the service holds its own. */
  private refreshKeepAwakeHolders(): void {
    const count = [...this.clients.values()].filter(c => !c.closed && c.authenticated && c.clientType === 'gui' &&
      c.subscribeState === 'active' && c.capabilities.has(KEEP_AWAKE_CAPABILITY)).length
    this.keepAwake?.setAppHolders(count)
  }

  private refreshTellingWindows(): void {
    for (const [profileId, services] of this.servicesByProfile) {
      const count = [...this.clients.values()].filter(c => !c.closed && c.authenticated && c.clientType === 'gui' &&
        c.subscribeState === 'active' && c.capabilities.has(BOT_TELLING_CAPABILITY) && (c.binding?.profileId ?? this.opts.mms.profileId) === profileId).length
      services.setTellingWindows?.(count)
    }
  }

  private closeClient(session: ClientSession): void {
    if (session.closed) return
    session.closed = true
    session.writer.close()
    session.connectionEventLifetime.abort()
    session.subscribeState = 'none'
    session.eventBuffer = []
    session.inFlightIds.clear()
    session.completedResponses.clear()
    session.completedResponseSizes.clear()
    session.completedResponseBytes = 0
    session.completedIds.clear()
    // A request still arriving in chunks is dropped with its connection.
    session.inbound.reset()
    this.clients.delete(session.id)
    this.refreshTellingWindows()
    this.refreshKeepAwakeHolders()
    this.opts.commandRouter?.revoke(session.id, 'close')
    this.opts.mms.domains?.notifyConnectionClosed(session.id)
    try {
      session.socket.removeAllListeners('data')
      session.socket.destroy()
    } catch {
      /* ignore */
    }
  }
}

/**
 * Whether a session may be given an event about another computer, live or on replay: a thread of another computer
 * (its transcript, its questions) and a chat with a bot of another computer are for windows. The command line gets a
 * thread of another computer's events only while it holds that thread in view (`threads.focus`, as the interactive
 * chat does for the thread it shows; `inView`). Other clients and bots of another computer never reach them.
 */
function windowsOnlyAllowed(
  session: Pick<ClientSession, 'clientType'>,
  event: DaemonProtocolEvent,
  inView?: (threadId: string) => boolean
): boolean {
  if (session.clientType === 'gui') return true
  if (isQualifiedId(event.threadId))
    return session.clientType === 'cli' && !event.type.startsWith('bots.') && !!inView?.(event.threadId)
  return !(event.type.startsWith('bots.') && isQualifiedId((event.data as { botId?: unknown } | null)?.botId))
}

/**
 * What an event carries the whole current state of, for the outbound queue to replace an older
 * one still waiting: a message's latest content, the thread list, the activity of every thread.
 * The client then sees a gap in sequences and refreshes its open thread, as after any gap.
 */
export function supersedingKey(value: unknown): string | undefined {
  if (!isObject(value) || value.kind !== 'event') return undefined
  const event = value as unknown as DaemonProtocolEvent
  const scope = `${event.profileId ?? ''}\u0000${event.threadId ?? ''}`
  if (event.type === 'threads.updated' || event.type === 'activity.snapshot') return `${event.type}\u0000${event.profileId ?? ''}`
  if (event.type !== 'thread.message-updated') return undefined
  const id = (event.data as { message?: { id?: unknown } } | null)?.message?.id
  return typeof id === 'string' && event.threadId ? `${event.type}\u0000${scope}\u0000${id}` : undefined
}

/** Additive classification is sent only to peers requesting errors.v1. */
function stripErrorInfo(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth >= 64) return value
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value
  let changed = false
  if (Array.isArray(value)) {
    const result = value.map((item) => { const next = stripErrorInfo(item, depth + 1); changed ||= next !== item; return next })
    return changed ? result : value
  }
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'errorInfo' && 'code' in value && 'message' in value) { changed = true; continue }
    const next = stripErrorInfo(item, depth + 1)
    changed ||= next !== item
    result[key] = next
  }
  return changed ? result : value
}

/** A message as windows are sent it as it is written: its images within one update's budget (`withImageBudget`). */
function liveMessage(message: unknown): unknown {
  const images = (message as { images?: unknown } | null)?.images
  return Array.isArray(images) && images.length ? withImageBudget([message as { images?: never }])[0] : message
}
