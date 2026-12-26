import { readOwnerRecord } from '../../mms/ownership/MmsOwnerLease'
import { LocalMmsClient } from '../../mms/protocol/client'
import type { ProtocolConnectionEvent } from '../../mms/protocol/types'
import {
  BROWSER_HOST_CAPABILITY,
  BROWSER_HOST_CONNECTION_EVENT,
  BROWSER_HOST_MAX_ERROR_MESSAGE_LENGTH,
  BROWSER_HOST_MAX_PENDING_REQUESTS,
  BROWSER_HOST_MAX_SEEN_REQUEST_IDS,
  BrowserHostTransportError,
  parseBrowserHostDownstreamMessage,
  type BrowserHostAttachResult,
  type BrowserHostCaptureFrameParams,
  type BrowserHostCloseTabParams,
  type BrowserHostNavigateParams,
  type BrowserHostPageSize,
  type BrowserHostPageSnapshot,
  type BrowserHostReadPageParams,
  type BrowserHostForgetSessionParams,
  type BrowserHostControlParams,
  type BrowserHostControlResult,
  type BrowserHostDownstreamMessage,
  type BrowserHostErrorPayload,
  type BrowserHostFrame,
  type BrowserHostLiveTab,
  type BrowserHostOpenTabParams,
  type BrowserHostRespondParams,
  type BrowserHostResult,
  type BrowserHostSendInputParams,
  type BrowserHostSendInputResult,
  type BrowserHostTabControl
} from '../../shared/browserHostTransport'
import { ERROR_INFO_CAPABILITY } from '../../shared/errors'
import { PROFILES_V1_CAPABILITY } from '../../shared/profiles/types'

export interface BrowserHostRequestContext {
  readonly profileId: string
  readonly requestId: string
  readonly signal: AbortSignal
}

/** A desktop control request as main sends it: the client adds its live host session. */
export type BrowserHostControlRequest =
  | { lease: string; op: 'take' | 'release'; threadId: string; tabId: string; epoch: number; documentVersion: number }
  | { lease: string; op: 'used'; threadId: string; tabId: string; documentVersion: number }
  | { lease: string; op: 'closed'; threadId: string; tabId: string }
  | { lease: string; op: 'open'; threadId: string }
  | { op: 'gone' }
  | { lease: string; op: 'end' }

export interface BrowserHostHandler {
  target?(profileId: string, threadId: string, tabId: string | null, homeThreadId?: string): void
  /** MMS says who controls a tab now. */
  control?(profileId: string, control: BrowserHostTabControl): void
  /** The host session ended: every control MMS reported for the profile is void. */
  controlsReset?(profileId: string): void
  listTabs(context: BrowserHostRequestContext): Promise<BrowserHostLiveTab[]> | BrowserHostLiveTab[]
  openTab(
    params: BrowserHostOpenTabParams,
    context: BrowserHostRequestContext
  ): Promise<BrowserHostLiveTab> | BrowserHostLiveTab
  captureFrame(
    params: BrowserHostCaptureFrameParams,
    context: BrowserHostRequestContext
  ): Promise<BrowserHostFrame> | BrowserHostFrame
  readPage?(
    params: BrowserHostReadPageParams,
    context: BrowserHostRequestContext
  ): Promise<BrowserHostPageSnapshot> | BrowserHostPageSnapshot
  sendInput(
    params: BrowserHostSendInputParams,
    context: BrowserHostRequestContext
  ): Promise<BrowserHostSendInputResult> | BrowserHostSendInputResult
  /** Closes one tab of the thread. */
  closeTab(params: BrowserHostCloseTabParams, context: BrowserHostRequestContext): Promise<void> | void
  /** Answers whether the tab left its page (false: the page objected). */
  navigate(params: BrowserHostNavigateParams, context: BrowserHostRequestContext): Promise<boolean>
  /** Lays a tab out at a holding phone's CSS size and scale, or restores the desktop layout (`page: null`). */
  setPageSize?(params: { threadId: string; tabId: string; page: BrowserHostPageSize | null }, context: BrowserHostRequestContext): Promise<void> | void
  /** Closes the tabs of a bot's or thread's session, and with `erase` erases its site data. Answers how many tabs closed. */
  forgetSession(params: BrowserHostForgetSessionParams, context: BrowserHostRequestContext): Promise<number> | number
}

export interface BrowserHostClientOptions {
  readonly homeDir: string
  /** Profile id or `'default'` to bind this host connection to. */
  readonly profileId: string
  /** Explicit owner token; defaults to reading the local MMS owner record in `homeDir`. */
  readonly ownerToken?: string
  /** Optional local socket/pipe override (tests). */
  readonly endpoint?: string
  /** Injected host implementation (wired to NativeBrowserHost in `src/main/index.ts`). */
  readonly handler: BrowserHostHandler
  /** Maximum concurrent requests executed by this host (default: BROWSER_HOST_MAX_PENDING_REQUESTS). */
  readonly maxConcurrentRequests?: number
  /** Optional client request timeout override. */
  readonly requestTimeoutMs?: number
  /** Called when an attached connection drops unexpectedly. */
  readonly onDisconnected?: (error: Error) => void
}

export interface BrowserHostBinding {
  readonly profileId: string
  readonly epoch: number
}

interface ActiveSession {
  readonly client: LocalMmsClient
  readonly binding: BrowserHostBinding
  hostSessionId: string | null
  readonly unsubEvent: () => void
  readonly unsubClose: () => void
  readonly preAttachBuffer: BrowserHostDownstreamMessage[]
  readonly inFlight: Map<string, AbortController>
  readonly seenRequestIds: Set<string>
}

const DETACH_TIMEOUT_MS = 2_000

function toErrorPayload(error: unknown): BrowserHostErrorPayload {
  if (error instanceof BrowserHostTransportError) {
    return {
      code: error.code,
      message: (error.message || 'Browser host request failed').slice(0, BROWSER_HOST_MAX_ERROR_MESSAGE_LENGTH)
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    code: 'host_error',
    message: (message || 'Browser host request failed').slice(0, BROWSER_HOST_MAX_ERROR_MESSAGE_LENGTH)
  }
}

/**
 * Local Electron main browser host transport client.
 *
 * Connects directly to the local MMS socket/pipe as an authenticated `gui` client with the
 * opt-in `browser.host.v1` capability, binds to one active profile, and dispatches MMS
 * `listTabs` / `openTab` / `cancel` messages to an injected handler. Independent of renderer
 * window lifetime and exposes no renderer IPC.
 */
export class BrowserHostClient {
  private readonly maxConcurrentRequests: number
  private session: ActiveSession | null = null
  private generation = 0

  constructor(private readonly opts: BrowserHostClientOptions) {
    this.maxConcurrentRequests = Math.max(
      1,
      Math.floor(opts.maxConcurrentRequests ?? BROWSER_HOST_MAX_PENDING_REQUESTS)
    )
  }

  get connected(): boolean {
    return this.session !== null && this.session.hostSessionId !== null && this.session.client.connected
  }

  get hostSessionId(): string | null {
    return this.connected ? this.session!.hostSessionId : null
  }

  get binding(): BrowserHostBinding | null {
    return this.session ? { ...this.session.binding } : null
  }

  get inFlightCount(): number {
    return this.session?.inFlight.size ?? 0
  }

  /** Connects to local MMS, binds `profileId`, and attaches as this profile's browser host. */
  async connect(): Promise<BrowserHostAttachResult> {
    await this.disconnect()
    const myGen = ++this.generation

    const ownerToken = this.opts.ownerToken ?? readOwnerRecord(this.opts.homeDir)?.token
    if (!ownerToken) {
      throw new BrowserHostTransportError('host_disconnected', 'MMS owner record is missing')
    }

    const client = new LocalMmsClient({
      homeDir: this.opts.homeDir,
      ownerToken,
      endpoint: this.opts.endpoint,
      clientType: 'gui',
      requestedCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY, ERROR_INFO_CAPABILITY],
      requestTimeoutMs: this.opts.requestTimeoutMs
    })

    let session: ActiveSession | null = null
    try {
      const hello = await client.connect()
      if (this.generation !== myGen) {
        await client.close().catch(() => undefined)
        throw new BrowserHostTransportError('cancelled', 'Browser host connect was cancelled')
      }
      if (!hello.capabilities.includes(BROWSER_HOST_CAPABILITY)) {
        await client.close().catch(() => undefined)
        throw new BrowserHostTransportError('host_error', 'MMS does not support browser host transport')
      }

      const bound = await client.request<{ profile?: { id?: string }; epoch?: number }>('profiles.bind', {
        profile: this.opts.profileId
      })
      if (this.generation !== myGen) {
        await client.close().catch(() => undefined)
        throw new BrowserHostTransportError('cancelled', 'Browser host connect was cancelled')
      }
      if (!bound?.profile?.id || typeof bound.epoch !== 'number' || !Number.isSafeInteger(bound.epoch) || bound.epoch < 1) {
        await client.close().catch(() => undefined)
        throw new BrowserHostTransportError('host_error', 'MMS returned an invalid profile binding')
      }

      const binding: BrowserHostBinding = { profileId: bound.profile.id, epoch: bound.epoch }
      const nextSession: ActiveSession = {
        client,
        binding,
        hostSessionId: null,
        unsubEvent: () => undefined,
        unsubClose: () => undefined,
        preAttachBuffer: [],
        inFlight: new Map(),
        seenRequestIds: new Set()
      }
      const unsubEvent = client.onConnectionEvent((event) => this.handleConnectionEvent(nextSession, event))
      const unsubClose = client.onConnectionClosed((error) => this.handleUnexpectedClose(nextSession, error))
      ;(nextSession as { unsubEvent: () => void }).unsubEvent = unsubEvent
      ;(nextSession as { unsubClose: () => void }).unsubClose = unsubClose
      session = nextSession
      this.session = nextSession

      const attached = await client.request<BrowserHostAttachResult>('browser.host.attach', {})
      if (this.generation !== myGen || this.session !== nextSession) {
        this.teardownSession(nextSession, 'disconnected')
        await client.close().catch(() => undefined)
        throw new BrowserHostTransportError('cancelled', 'Browser host connect was cancelled')
      }
      if (
        !attached ||
        typeof attached.hostSessionId !== 'string' ||
        attached.profileId !== binding.profileId ||
        attached.profileEpoch !== binding.epoch
      ) {
        this.teardownSession(nextSession, 'invalid attach')
        this.session = null
        await client.close().catch(() => undefined)
        throw new BrowserHostTransportError('host_error', 'MMS returned a mismatched browser host attachment')
      }

      nextSession.hostSessionId = attached.hostSessionId
      const buffered = nextSession.preAttachBuffer.splice(0)
      for (const message of buffered) {
        this.handleMessage(nextSession, message)
      }
      return attached
    } catch (error) {
      if (session && this.session === session) {
        this.session = null
        this.teardownSession(session, 'connect failed')
      }
      await client.close().catch(() => undefined)
      throw error
    }
  }

  /** A desktop surface takes over, hands back or ends, through this profile's live host session only. */
  async control(request: BrowserHostControlRequest): Promise<BrowserHostControlResult> {
    const session = this.session
    if (!session || !session.hostSessionId || !session.client.connected) {
      throw new BrowserHostTransportError('no_host', 'The browser is not connected to Mousse')
    }
    const params: BrowserHostControlParams = { ...request, hostSessionId: session.hostSessionId }
    const result = await session.client.request<BrowserHostControlResult>('browser.host.control', params)
    if (this.session !== session) throw new BrowserHostTransportError('host_disconnected', 'Browser host changed')
    return result
  }

  /** Cleanly aborts in-flight work, detaches from MMS, and closes the local connection. */
  async disconnect(): Promise<void> {
    this.generation += 1
    const current = this.session
    this.session = null
    if (!current) return

    const hostSessionId = current.hostSessionId
    this.teardownSession(current, 'disconnected')

    if (hostSessionId && current.client.connected) {
      await current.client
        .request('browser.host.detach', { hostSessionId }, DETACH_TIMEOUT_MS)
        .catch(() => undefined)
    }
    await current.client.close().catch(() => undefined)
  }

  private teardownSession(session: ActiveSession, reason: string): void {
    if (session.hostSessionId !== null) this.opts.handler.controlsReset?.(session.binding.profileId)
    session.hostSessionId = null
    session.preAttachBuffer.length = 0
    session.unsubEvent()
    session.unsubClose()
    for (const controller of session.inFlight.values()) {
      controller.abort(reason)
    }
    session.inFlight.clear()
    session.seenRequestIds.clear()
  }

  private handleUnexpectedClose(session: ActiveSession, error: Error): void {
    if (this.session !== session) return
    this.session = null
    this.teardownSession(session, 'connection closed')
    this.opts.onDisconnected?.(error)
  }

  private handleConnectionEvent(session: ActiveSession, event: ProtocolConnectionEvent): void {
    if (this.session !== session) return
    if (event.type !== BROWSER_HOST_CONNECTION_EVENT) return
    if (event.profileId !== session.binding.profileId || event.profileEpoch !== session.binding.epoch) return

    const message = parseBrowserHostDownstreamMessage(event.data)
    if (!message) return

    if (session.hostSessionId === null) {
      if (session.preAttachBuffer.length < this.maxConcurrentRequests * 2) {
        session.preAttachBuffer.push(message)
      }
      return
    }
    this.handleMessage(session, message)
  }

  private handleMessage(session: ActiveSession, message: BrowserHostDownstreamMessage): void {
    if (this.session !== session || session.hostSessionId !== message.hostSessionId) return

    if (message.kind === 'target') {
      this.opts.handler.target?.(session.binding.profileId, message.threadId, message.tabId, message.homeThreadId)
      return
    }
    if (message.kind === 'control') {
      const { kind: _kind, hostSessionId: _session, ...control } = message
      this.opts.handler.control?.(session.binding.profileId, control)
      return
    }
    if (message.kind === 'cancel') {
      this.rememberRequestId(session, message.requestId)
      const controller = session.inFlight.get(message.requestId)
      if (controller) controller.abort(message.reason ?? 'cancelled')
      // Its place is free: the service sends the request that waited for it right behind.
      session.inFlight.delete(message.requestId)
      return
    }

    // Never replay or double-execute a request id on the same host session.
    if (session.inFlight.has(message.requestId) || session.seenRequestIds.has(message.requestId)) {
      return
    }

    if (session.inFlight.size >= this.maxConcurrentRequests) {
      this.rememberRequestId(session, message.requestId)
      this.sendResponse(session, {
        hostSessionId: message.hostSessionId,
        requestId: message.requestId,
        ok: false,
        error: { code: 'busy', message: 'Browser host has too many concurrent requests' }
      })
      return
    }

    this.rememberRequestId(session, message.requestId)
    const controller = new AbortController()
    session.inFlight.set(message.requestId, controller)
    void this.executeRequest(session, message, controller)
  }

  private async executeRequest(
    session: ActiveSession,
    message: Extract<BrowserHostDownstreamMessage, { kind: 'request' }>,
    controller: AbortController
  ): Promise<void> {
    const context: BrowserHostRequestContext = {
      profileId: session.binding.profileId,
      requestId: message.requestId,
      signal: controller.signal
    }
    try {
      let result: BrowserHostResult
      switch (message.op) {
        case 'listTabs':
          result = { tabs: await this.opts.handler.listTabs(context) }
          break
        case 'openTab': {
          const tab = await this.opts.handler.openTab(message.params, context)
          // Made after the service gave up on it: nobody would ever use or list it, so it closes.
          if (controller.signal.aborted) {
            await Promise.resolve(this.opts.handler.closeTab({ threadId: tab.threadId, tabId: tab.id },
              { ...context, signal: new AbortController().signal })).catch(() => undefined)
            return
          }
          result = { tab }
          break
        }
        case 'captureFrame':
          result = { frame: await this.opts.handler.captureFrame(message.params, context) }
          break
        case 'readPage':
          if (!this.opts.handler.readPage) {
            throw new BrowserHostTransportError('host_error', 'Page text reading is not supported by this host')
          }
          result = { page: await this.opts.handler.readPage(message.params, context) }
          break
        case 'sendInput':
          result = { input: await this.opts.handler.sendInput(message.params, context) }
          break
        case 'closeTab':
          await this.opts.handler.closeTab(message.params, context)
          result = { closed: { tabId: message.params.tabId } }
          break
        case 'navigate':
          result = { navigated: { tabId: message.params.tabId, left: await this.opts.handler.navigate(message.params, context) } }
          break
        case 'setPageSize':
          await this.opts.handler.setPageSize?.(message.params, context)
          result = { sized: { tabId: message.params.tabId } }
          break
        case 'forgetSession':
          result = { forgotten: { tabs: await this.opts.handler.forgetSession(message.params, context) } }
          break
      }
      if (controller.signal.aborted) return
      this.sendResponse(session, {
        hostSessionId: message.hostSessionId,
        requestId: message.requestId,
        ok: true,
        result
      })
    } catch (error) {
      if (controller.signal.aborted || this.session !== session || session.hostSessionId !== message.hostSessionId) {
        return
      }
      this.sendResponse(session, {
        hostSessionId: message.hostSessionId,
        requestId: message.requestId,
        ok: false,
        error: toErrorPayload(error)
      })
    } finally {
      if (session.inFlight.get(message.requestId) === controller) {
        session.inFlight.delete(message.requestId)
      }
    }
  }

  private sendResponse(session: ActiveSession, params: BrowserHostRespondParams): void {
    if (this.session !== session || session.hostSessionId !== params.hostSessionId || !session.client.connected) {
      return
    }
    void session.client.request('browser.host.respond', params).catch(() => {
      if (!params.ok) return
      // A response exceeding the RPC bounds must fail promptly without replaying the operation.
      this.sendResponse(session, {
        hostSessionId: params.hostSessionId, requestId: params.requestId, ok: false,
        error: { code: 'host_error', message: 'Browser result could not be delivered' }
      })
    })
  }

  private rememberRequestId(session: ActiveSession, requestId: string): void {
    if (session.seenRequestIds.has(requestId)) return
    session.seenRequestIds.add(requestId)
    while (session.seenRequestIds.size > BROWSER_HOST_MAX_SEEN_REQUEST_IDS) {
      const oldest = session.seenRequestIds.values().next().value
      if (oldest === undefined) break
      session.seenRequestIds.delete(oldest)
    }
  }
}

/** Keep each profile's host attached independently of its renderer and window lifetime. */
export class BrowserHostConnections {
  private readonly clients = new Map<string, BrowserHostClient>()
  private readonly stopped = new AbortController()

  constructor(private readonly handler: BrowserHostHandler) {}

  serve(homeDir: string, profileId: string): void {
    if (this.stopped.signal.aborted || this.clients.has(profileId)) return
    let retry: NodeJS.Timeout | undefined
    let delay = 1000
    const reconnect = () => {
      if (retry || this.stopped.signal.aborted) return
      retry = setTimeout(connect, delay).unref()
      delay = Math.min(30_000, delay * 2)
    }
    const client = new BrowserHostClient({ homeDir, profileId, handler: this.handler, onDisconnected: reconnect })
    this.clients.set(profileId, client)
    const connect = () => {
      retry = undefined
      void client.connect().then(() => { delay = 1000 }, reconnect)
    }
    this.stopped.signal.addEventListener('abort', () => clearTimeout(retry), { once: true })
    connect()
  }

  /** Sends a desktop control request through `profileId`'s host connection. */
  control(profileId: string, request: BrowserHostControlRequest): Promise<BrowserHostControlResult> {
    const client = this.clients.get(profileId)
    if (!client) return Promise.reject(new BrowserHostTransportError('no_host', 'The browser is not connected to Mousse'))
    return client.control(request)
  }

  async stop(): Promise<void> {
    this.stopped.abort()
    await Promise.all([...this.clients.values()].map(client => client.disconnect()))
    this.clients.clear()
  }
}
