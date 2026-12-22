import { session, type CustomScheme, type Session, type WebContents, type WebPreferences } from 'electron'
import { randomBytes } from 'node:crypto'
import { validateArchiveEntryPath } from '../../shared/extensions/pathSafety'
import type {
  EffectiveAuthorityPanelCapabilities,
  ExtensionPanelAttachmentLease,
  ExtensionPanelCommand,
  ExtensionPanelEvent
} from '../../shared/extensions/types'
import type { MousseExtensionAppearance, MousseExtensionSessionInfo } from '../../shared/extensions/sdk'
import { EXTENSION_MEDIA_SCHEME, type ExtensionMediaLease, type ExtensionMediaProxy } from './ExtensionMediaProxy'

/** The scheme an extension panel's package files load from. The host is the mount's lease token. */
export const EXTENSION_PANEL_SCHEME = 'mousse-ext'

const PRIVILEGES = { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }
/** Registered before `app.whenReady()`, in the one `protocol.registerSchemesAsPrivileged` call. */
export const EXTENSION_SCHEME_PRIVILEGES: CustomScheme[] = [
  { scheme: EXTENSION_PANEL_SCHEME, privileges: PRIVILEGES },
  { scheme: EXTENSION_MEDIA_SCHEME, privileges: PRIVILEGES }
]

/** Guests a window keeps at once. Each slot is one reused in-memory partition, so Electron never piles up sessions. */
export const EXTENSION_PANEL_MAX_SLOTS = 4
/** How long a click or key press in a panel counts as the person asking for what the panel then does. */
export const EXTENSION_PANEL_GESTURE_MS = 5000
/**
 * The guest's WebRTC IP-handling policy. It only narrows ICE; the page's `Connection-Allowlist` refuses every peer
 * connection, and the guest preload (`disableGuestWebRtc`) removes their APIs from the page.
 */
export const EXTENSION_PANEL_WEBRTC_IP_POLICY = 'disable_non_proxied_udp' as const
/** Guest calls per second a mount may make; the rest are refused. */
const GUEST_CALLS_PER_SECOND = 60

/** A `<webview>` that asks for an extension page (or media); such a webview never takes the browser's path. */
export function isExtensionPanelWebviewSource(src: unknown): boolean {
  return typeof src === 'string' && /^\s*mousse-ext(-media)?:/i.test(src)
}

// ---------------------------------------------------------------------------------------------------------------------
// Policy (pure)
// ---------------------------------------------------------------------------------------------------------------------

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const CONNECT_HOST = new RegExp(`^(?=.{1,253}$)${HOST_LABEL}(?:\\.${HOST_LABEL})+$`)

/** What a mounted guest may load: its own package and media, and the HTTPS hosts its manifest declared. */
export interface ExtensionRequestPolicy {
  leaseToken: string
  media: boolean
  connectHosts: readonly string[]
}

/** The capabilities the CSP depends on. */
export type ExtensionPanelCspCapabilities = Pick<EffectiveAuthorityPanelCapabilities, 'media' | 'workers' | 'wasm' | 'connectHosts'>

/** A declared connect host: a lower-case DNS name with at least one dot, no scheme, port, path or wildcard. */
export function assertConnectHost(host: unknown): string {
  if (typeof host !== 'string' || !CONNECT_HOST.test(host)) throw new Error(`Invalid connect host: ${String(host).slice(0, 80)}`)
  return host
}

/** The page's Content-Security-Policy for its capabilities. Throws on a connect host that is not a plain hostname. */
export function buildExtensionPanelCsp(capabilities: ExtensionPanelCspCapabilities): string {
  const hosts = [...new Set(capabilities.connectHosts.map(assertConnectHost))]
  const directives = [
    "default-src 'none'",
    `script-src 'self'${capabilities.wasm ? " 'wasm-unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${capabilities.media ? ` ${EXTENSION_MEDIA_SCHEME}:` : ''}`,
    "font-src 'self'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'"
  ]
  if (capabilities.media) directives.push(`media-src 'self' blob: ${EXTENSION_MEDIA_SCHEME}:`)
  if (capabilities.workers) directives.push("worker-src 'self' blob:")
  if (hosts.length) directives.push(`connect-src ${hosts.map((host) => `https://${host}`).join(' ')}`)
  // Never framed by anything, never a form target, never a base-URL rewrite.
  directives.push("frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'")
  return `${directives.join('; ')};`
}

/**
 * The page's `Connection-Allowlist`: the declared hosts, and no other connection of any kind, in the page and in every
 * frame it makes. It also covers what is no request, and so passes no `isExtensionRequestAllowed`: a name looked up
 * ahead, a call. Each hop of a redirect is a request of its own and is checked there.
 */
export function buildExtensionPanelConnections(connectHosts: readonly string[]): string {
  return `(${[...new Set(connectHosts.map(assertConnectHost))].map((host) => `"https://${host}/*"`).join(' ')}); redirects=allow`
}

/**
 * Whether a slot's session lets a request through. Everything is refused but the mount's own `mousse-ext://<token>/`,
 * its `mousse-ext-media://<token>/` when it holds media, declared `https://<host>/` (default port only), and inline
 * `data:`/`blob:` the page made itself.
 */
export function isExtensionRequestAllowed(url: string, policy: ExtensionRequestPolicy | null): boolean {
  if (!policy) return false
  if (/^(data|blob):/i.test(url)) return true
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (parsed.protocol === `${EXTENSION_PANEL_SCHEME}:`) return parsed.hostname === policy.leaseToken
  if (parsed.protocol === `${EXTENSION_MEDIA_SCHEME}:`) return policy.media && parsed.hostname === policy.leaseToken
  if (parsed.protocol === 'https:') return parsed.port === '' && policy.connectHosts.includes(parsed.hostname)
  return false
}

/** What choosing a slot needs to know about a mounted guest. */
export interface ExtensionPanelSlotHolder {
  visible: boolean
  keepAlive: boolean
  /** When the guest was mounted. */
  mountedAt: number
  /** When it went out of sight; unset while visible. */
  hiddenAt?: number
}

/**
 * Which guest gives up its slot when every slot is taken, or null when none may (all are on screen). A hidden guest
 * that did not ask to stay alive goes first, then the hidden `keepAlive` guest out of sight longest. A visible guest is
 * never evicted.
 */
export function extensionPanelToEvict<T extends ExtensionPanelSlotHolder>(holders: readonly T[]): T | null {
  const hidden = holders.filter((holder) => !holder.visible)
  const order = (a: T, b: T) => (a.hiddenAt ?? a.mountedAt) - (b.hiddenAt ?? b.mountedAt) || a.mountedAt - b.mountedAt
  return hidden.filter((holder) => !holder.keepAlive).sort(order)[0] ?? hidden.filter((holder) => holder.keepAlive).sort(order)[0] ?? null
}

/** Every slot holds a panel on screen; the new panel waits until one comes free. */
export class ExtensionPanelSlotsBusyError extends Error {
  constructor() {
    super('Every extension panel slot is in use')
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------------------------------

/** What MMS answers `extensions.panel.attach` with: a single-use lease and what the guest needs to start. */
export interface ExtensionPanelAttachGrant {
  lease: ExtensionPanelAttachmentLease
  /** Package-relative HTML entry. */
  entry: string
  capabilities: EffectiveAuthorityPanelCapabilities
  session: MousseExtensionSessionInfo
  /** Saved per-session view state (`state.getState`). */
  viewState?: unknown
  snapshot?: unknown
  seq?: number
}

/** A package file as MMS reads it under a live lease. `data` is base64. */
export interface ExtensionPackageAsset {
  data: string
  mimeType: string
}

export interface ExtensionPanelRuntimeEvent {
  mountId: string
  extensionId: string
  panelId: string
  sessionKey: string
  type: 'released' | 'error' | 'conversation-input'
  reason?: 'evicted' | 'closed' | 'teardown' | 'crashed' | 'destroyed' | 'reconnected'
  message?: string
  text?: string
  ownerKind?: string
  ownerId?: string
}

/** Who owns the manager: the window's page. */
export interface ExtensionPanelOwner {
  webContents: { id: number }
  isDestroyed(): boolean
}

export interface ExtensionPanelRuntimeDeps {
  owner: ExtensionPanelOwner
  /** Absolute path of the built guest preload (`out/preload/extensionPanelGuest.cjs`). */
  preloadPath: string
  media: ExtensionMediaProxy<ExtensionPanelMediaLease>
  readPackageAsset(params: { leaseId: string; path: string }, signal: AbortSignal): Promise<ExtensionPackageAsset>
  /** Tells MMS the lease ended (detach); errors are ignored. */
  releaseLease(lease: ExtensionPanelAttachmentLease): void
  emit(event: ExtensionPanelRuntimeEvent): void
  sessionFor?(partition: string): Session
  now?(): number
}

/** What the media proxy is handed for a request: the lease and the window that reads through MMS for it. */
export interface ExtensionPanelMediaLease extends ExtensionMediaLease {
  ownerId: number
}

/** One mounted guest: the attachment the guest's webContents, partition and IPC are checked against. */
export interface ExtensionPanelMount extends ExtensionPanelSlotHolder {
  mountId: string
  leaseToken: string
  lease: ExtensionPanelAttachmentLease
  windowId: string
  bindingEpoch: number
  capabilities: EffectiveAuthorityPanelCapabilities
  session: MousseExtensionSessionInfo
  entry: string
  src: string
  csp: string
  slot: number
  partition: string
  claimed: boolean
  guest: WebContents | null
  appearance: MousseExtensionAppearance
  viewState?: unknown
  snapshot?: unknown
  seq: number
  lastGestureAt: number
  callsEpoch: number
  calls: number
  aborts: Set<AbortController>
}

const mimeByExtension: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8'
}
const SAFE_MIME = /^[a-z0-9.+-]{1,64}\/[a-z0-9.+-]{1,64}(; ?charset=[a-z0-9-]{1,32})?$/i

/** Preferences Electron derives for every webview that may stay as they are; everything else is set here. */
const SAFE_INHERITED = new Set<keyof WebPreferences>(['zoomFactor', 'defaultFontFamily', 'defaultFontSize', 'defaultMonospaceFontSize', 'minimumFontSize', 'defaultEncoding'])

const denyRequests: Parameters<Session['webRequest']['onBeforeRequest']>[0] = (_details, callback) => callback({ cancel: true })
const denyPermissionRequest: Parameters<Session['setPermissionRequestHandler']>[0] = (_wc, _permission, callback) => callback(false)
const denyCheck = () => false

/**
 * The extension panels of one window. Each panel is a `<webview>` the window's page draws; this class owns everything
 * else: which slot partition it runs in, its single-use address, what it may load and do, and its end. Callers
 * authenticate the owner window and obtain each lease from MMS.
 */
export class ExtensionPanelRuntimeManager {
  private readonly mounts = new Map<string, ExtensionPanelMount>()
  private readonly sessions = new Map<number, Session>()
  /** Each slot's revoke → clear → rebind chain, so a new guest never sees the last one's storage. */
  private readonly slotQueue = new Map<number, Promise<void>>()
  /** Slots reserved by a mount still waiting for its slot's cleanup. */
  private readonly reserved = new Set<number>()
  private destroyed = false
  private readonly now: () => number

  constructor(private readonly deps: ExtensionPanelRuntimeDeps) {
    this.now = deps.now ?? Date.now
  }

  get windowId(): string {
    return String(this.deps.owner.webContents.id)
  }

  partition(slot: number): string {
    return `ext-panel-slot-${this.windowId}-${slot}`
  }

  list(): ExtensionPanelMount[] {
    return [...this.mounts.values()]
  }

  get(mountId: string): ExtensionPanelMount | undefined {
    return this.mounts.get(mountId)
  }

  /**
   * Prepares a guest for a lease and returns the one address its `<webview>` may load. The slot's session is cleared
   * and its default-deny policy is in place before the address exists.
   */
  async mount(
    grant: ExtensionPanelAttachGrant,
    options: { bindingEpoch: number; visible: boolean; appearance: MousseExtensionAppearance }
  ): Promise<{ mountId: string; src: string }> {
    if (this.destroyed || this.deps.owner.isDestroyed()) throw new Error('Extension panels are closed for this window')
    const { lease, capabilities } = grant
    if (lease.windowId !== this.windowId || lease.bindingEpoch !== options.bindingEpoch) throw new Error('The panel lease is for another window')
    if (lease.extensionId !== grant.session.extensionId || lease.panelId !== grant.session.panelId || lease.sessionKey !== grant.session.sessionKey || capabilities.panelId !== lease.panelId)
      throw new Error('The panel lease does not match its session')
    if ([...this.mounts.values()].some((mount) => mount.lease.leaseId === lease.leaseId)) throw new Error('The panel lease was already used')
    const entry = validateArchiveEntryPath(grant.entry)
    if (!entry.ok || entry.isDirectory) throw new Error('Invalid panel entry')
    const csp = buildExtensionPanelCsp(capabilities)

    // One view per session and owner in a window: a remount replaces the old one.
    for (const mount of [...this.mounts.values()])
      if (mount.lease.sessionKey === lease.sessionKey && mount.lease.ownerKind === lease.ownerKind && mount.lease.ownerId === lease.ownerId)
        this.unmount(mount.mountId, 'closed')

    const slot = this.takeSlot()
    this.reserved.add(slot)
    try {
      await (this.slotQueue.get(slot) ?? Promise.resolve())
    } finally {
      this.reserved.delete(slot)
    }
    if (this.destroyed || this.deps.owner.isDestroyed()) throw new Error('Extension panels are closed for this window')
    if ([...this.mounts.values()].some((mount) => mount.slot === slot)) throw new ExtensionPanelSlotsBusyError()

    const leaseToken = randomBytes(16).toString('hex')
    const src = `${EXTENSION_PANEL_SCHEME}://${leaseToken}/${entry.path.split('/').map(encodeURIComponent).join('/')}`
    const now = this.now()
    const mount: ExtensionPanelMount = {
      mountId: leaseToken,
      leaseToken,
      lease,
      windowId: this.windowId,
      bindingEpoch: options.bindingEpoch,
      capabilities,
      session: grant.session,
      entry: entry.path,
      src,
      csp,
      slot,
      partition: this.partition(slot),
      claimed: false,
      guest: null,
      appearance: options.appearance,
      viewState: grant.viewState,
      snapshot: grant.snapshot,
      seq: grant.seq ?? 0,
      visible: options.visible,
      keepAlive: capabilities.keepAlive,
      mountedAt: now,
      ...(options.visible ? {} : { hiddenAt: now }),
      lastGestureAt: 0,
      callsEpoch: 0,
      calls: 0,
      aborts: new Set()
    }
    this.mounts.set(mount.mountId, mount)
    this.bindSlot(slot, mount)
    return { mountId: mount.mountId, src }
  }

  /** A free slot, or one taken from the guest the eviction order picks (its cleanup then runs before reuse). */
  private takeSlot(): number {
    const taken = new Set([...this.mounts.values()].map((mount) => mount.slot).concat([...this.reserved]))
    for (let slot = 0; slot < EXTENSION_PANEL_MAX_SLOTS; slot++) if (!taken.has(slot)) return slot
    const victim = extensionPanelToEvict([...this.mounts.values()].filter((mount) => !this.reserved.has(mount.slot)))
    if (!victim) throw new ExtensionPanelSlotsBusyError()
    this.unmount(victim.mountId, 'evicted')
    return victim.slot
  }

  /**
   * Decides a `<webview>` that asks for an extension page (`will-attach-webview`). Only an address this manager minted
   * and no webview has claimed attaches, into its slot's partition with fixed preferences and the guest preload; the
   * page supplies no partition or preload of its own. False refuses the attach (the caller must then prevent it and
   * never hand the webview to the browser).
   */
  attach(webPreferences: WebPreferences, params: Record<string, string>): boolean {
    if (this.destroyed || this.deps.owner.isDestroyed()) return false
    const mount = [...this.mounts.values()].find((item) => item.src === params.src)
    if (!mount || mount.claimed) return false
    if (webPreferences.partition || webPreferences.preload || params.partition || params.preload) return false
    mount.claimed = true
    for (const key of Object.keys(webPreferences) as Array<keyof WebPreferences>) if (!SAFE_INHERITED.has(key)) delete webPreferences[key]
    Object.assign(webPreferences, {
      partition: mount.partition,
      preload: this.deps.preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      experimentalFeatures: false,
      javascript: true,
      images: true,
      webgl: mount.capabilities.webgl,
      spellcheck: false,
      navigateOnDragDrop: false,
      autoplayPolicy: 'user-gesture-required',
      disableDialogs: true,
      safeDialogs: true,
      backgroundThrottling: !mount.keepAlive,
      disablePopups: true
    } as WebPreferences)
    return true
  }

  /** Takes the guest a claimed `<webview>` attached (`did-attach-webview`). False when it is not an extension's. */
  adopt(guest: WebContents): boolean {
    const mount = [...this.mounts.values()].find((item) => item.claimed && !item.guest && this.sessions.get(item.slot) === guest.session)
    if (!mount) return false
    mount.guest = guest
    const { mountId } = mount
    guest.setWebRTCIPHandlingPolicy(EXTENSION_PANEL_WEBRTC_IP_POLICY)
    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    guest.on('will-navigate', (event) => event.preventDefault())
    guest.on('will-frame-navigate', (event) => event.preventDefault())
    guest.on('will-redirect', (event) => event.preventDefault())
    guest.on('will-attach-webview', (event) => event.preventDefault())
    guest.on('input-event', (_event, input) => {
      if (['mouseDown', 'keyDown', 'rawKeyDown', 'touchStart', 'gestureTap'].includes(input.type)) mount.lastGestureAt = this.now()
    })
    guest.on('render-process-gone', () => {
      if (this.mounts.get(mountId) !== mount) return
      this.notify(mount, { type: 'error', message: 'The extension panel stopped. Open it again to restart it.' })
      this.unmount(mountId, 'crashed')
    })
    // The page removed or moved the webview: this guest is gone for good, and a new one needs a new lease.
    guest.once('destroyed', () => {
      if (this.mounts.get(mountId) === mount) this.unmount(mountId, 'destroyed')
    })
    return true
  }

  /** The mount whose guest sent an IPC message from its main frame at its own address, or null. */
  guestMount(sender: WebContents, senderFrame: unknown): ExtensionPanelMount | null {
    if (this.destroyed) return null
    for (const mount of this.mounts.values()) {
      if (mount.guest !== sender || sender.isDestroyed()) continue
      const frame = senderFrame as { url?: string } | null
      if (!frame || frame !== sender.mainFrame) return null
      if (!frame.url?.startsWith(`${EXTENSION_PANEL_SCHEME}://${mount.leaseToken}/`)) return null
      if (sender.session !== this.sessions.get(mount.slot)) return null
      return mount
    }
    return null
  }

  /** A click or key press reached the guest in the last few seconds. `consume` uses it up (one dialog per click). */
  hasUserGesture(mount: ExtensionPanelMount, consume = false): boolean {
    const fresh = mount.lastGestureAt > 0 && this.now() - mount.lastGestureAt <= EXTENSION_PANEL_GESTURE_MS
    if (fresh && consume) mount.lastGestureAt = 0
    return fresh
  }

  /** Counts a guest call; false when the mount is over its budget for this second. */
  allowCall(mount: ExtensionPanelMount): boolean {
    const now = this.now()
    if (now - mount.callsEpoch >= 1000) {
      mount.callsEpoch = now
      mount.calls = 0
    }
    return ++mount.calls <= GUEST_CALLS_PER_SECOND
  }

  setVisible(mountId: string, visible: boolean): void {
    const mount = this.mounts.get(mountId)
    if (!mount) return
    mount.visible = visible
    if (visible) mount.hiddenAt = undefined
    else mount.hiddenAt ??= this.now()
  }

  /** New look for one guest, or every guest when `mountId` is omitted (`mousse-appearance-change`). */
  setAppearance(appearance: MousseExtensionAppearance, mountId?: string): void {
    for (const mount of this.mounts.values()) {
      if (mountId !== undefined && mount.mountId !== mountId) continue
      mount.appearance = appearance
      this.send(mount, 'ext-guest:appearance', appearance)
    }
  }

  /** A live event from the extension's MCP server: to the guests of that session only. */
  deliverEvent(event: ExtensionPanelEvent): number {
    let delivered = 0
    if (!event || typeof event.sessionKey !== 'string' || typeof event.event !== 'string' || !Number.isSafeInteger(event.seq)) return 0
    for (const mount of this.mounts.values()) {
      if (mount.lease.sessionKey !== event.sessionKey || mount.lease.extensionId !== event.extensionId || mount.lease.panelId !== event.panelId) continue
      if (event.seq <= mount.seq) continue
      mount.seq = event.seq
      if (event.snapshot !== undefined) mount.snapshot = event.snapshot
      if (this.send(mount, 'ext-guest:event', { seq: event.seq, event: event.event, payload: event.payload, snapshot: event.snapshot })) delivered++
    }
    return delivered
  }

  /** `close` and `teardown` end guests now; `open` is the renderer's to show. */
  handleCommand(command: ExtensionPanelCommand): void {
    if (command.kind === 'close') {
      for (const mount of [...this.mounts.values()])
        if (mount.lease.sessionKey === command.sessionKey && mount.lease.extensionId === command.extensionId && mount.lease.panelId === command.panelId)
          this.unmount(mount.mountId, 'closed')
    } else if (command.kind === 'teardown') {
      for (const mount of [...this.mounts.values()])
        if (mount.lease.extensionId === command.extensionId) this.unmount(mount.mountId, 'teardown')
    }
  }

  /**
   * Ends a guest: the lease is revoked (media reads abort, package reads stop), the guest closes, the slot is cleared
   * before reuse, and MMS is told. `reason` other than a requested detach is reported to the renderer as `released`.
   */
  unmount(mountId: string, reason: NonNullable<ExtensionPanelRuntimeEvent['reason']> | 'detached' = 'detached'): void {
    const mount = this.mounts.get(mountId)
    if (!mount) return
    if (reason !== 'detached') this.notify(mount, { type: 'released', reason })
    this.mounts.delete(mountId)
    this.deps.media.revokeLease(mount.lease.leaseId)
    for (const abort of mount.aborts) abort.abort()
    mount.aborts.clear()
    const guest = mount.guest
    if (guest && !guest.isDestroyed()) {
      if (reason === 'crashed') guest.forcefullyCrashRenderer()
      guest.close({ waitForBeforeUnload: false })
    }
    this.clearSlot(mount.slot)
    try {
      this.deps.releaseLease(mount.lease)
    } catch {
      /* MMS revokes on its own when the window goes. */
    }
  }

  /**
   * The window's daemon connection ended, and its leases with it: every guest goes (`released` / `reconnected`), and the
   * page mounts the panels it still shows again under fresh leases once the window reconnects.
   */
  releaseAll(reason: 'reconnected' = 'reconnected'): number {
    const ids = [...this.mounts.keys()]
    for (const id of ids) this.unmount(id, reason)
    return ids.length
  }

  destroy(): void {
    if (this.destroyed) return
    for (const id of [...this.mounts.keys()]) this.unmount(id, 'destroyed')
    this.destroyed = true
    for (const isolated of this.sessions.values()) {
      if (isolated.protocol.isProtocolHandled(EXTENSION_PANEL_SCHEME)) isolated.protocol.unhandle(EXTENSION_PANEL_SCHEME)
      this.deps.media.detach(isolated)
      isolated.webRequest.onBeforeRequest(denyRequests)
    }
    this.sessions.clear()
  }

  private notify(mount: ExtensionPanelMount, event: Omit<ExtensionPanelRuntimeEvent, 'mountId' | 'extensionId' | 'panelId' | 'sessionKey'>): void {
    this.deps.emit({ mountId: mount.mountId, extensionId: mount.lease.extensionId, panelId: mount.lease.panelId, sessionKey: mount.lease.sessionKey, ...event })
  }

  private send(mount: ExtensionPanelMount, channel: string, payload: unknown): boolean {
    const guest = mount.guest
    if (!guest || guest.isDestroyed()) return false
    guest.send(channel, payload)
    return true
  }

  /** The mount currently bound to a slot, if any. */
  private slotMount(slot: number): ExtensionPanelMount | undefined {
    for (const mount of this.mounts.values()) if (mount.slot === slot) return mount
    return undefined
  }

  /** Queues the slot's storage and cache wipe; the next mount there waits for it. */
  private clearSlot(slot: number): void {
    const isolated = this.sessions.get(slot)
    if (!isolated) return
    if (isolated.protocol.isProtocolHandled(EXTENSION_MEDIA_SCHEME)) this.deps.media.detach(isolated)
    const previous = this.slotQueue.get(slot) ?? Promise.resolve()
    const next = previous
      .then(() => Promise.all([isolated.clearStorageData(), isolated.clearCache()]))
      .then(
        () => undefined,
        () => undefined
      )
    this.slotQueue.set(slot, next)
  }

  /** Points the slot's session at its new mount: the media scheme exists there only while that mount holds media. */
  private bindSlot(slot: number, mount: ExtensionPanelMount): void {
    const isolated = this.slotSession(slot)
    if (mount.capabilities.media)
      this.deps.media.attach(isolated, (token) => {
        const current = this.slotMount(slot)
        return current && current.leaseToken === token && current.capabilities.media ? { leaseId: current.lease.leaseId, ownerId: this.deps.owner.webContents.id } : null
      })
    else this.deps.media.detach(isolated)
  }

  /**
   * The slot's session, made once with its default-deny policy. Its handlers look up the slot's current mount on every
   * request, so a slot between mounts (or one this manager let go) refuses everything.
   */
  private slotSession(slot: number): Session {
    const existing = this.sessions.get(slot)
    if (existing) return existing
    const isolated = (this.deps.sessionFor ?? ((partition: string) => session.fromPartition(partition, { cache: false })))(this.partition(slot))
    const policy = (): ExtensionRequestPolicy | null => {
      const mount = this.slotMount(slot)
      return mount ? { leaseToken: mount.leaseToken, media: mount.capabilities.media, connectHosts: mount.capabilities.connectHosts } : null
    }
    isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isExtensionRequestAllowed(details.url, policy()) }))
    isolated.setPermissionRequestHandler(denyPermissionRequest)
    isolated.setPermissionCheckHandler(denyCheck)
    isolated.setDevicePermissionHandler(denyCheck)
    isolated.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }))
    isolated.setDisplayMediaRequestHandler((_request, callback) => callback({}))
    isolated.setSpellCheckerEnabled(false)
    isolated.on('select-hid-device', (event, _details, callback) => {
      event.preventDefault()
      callback(null)
    })
    isolated.on('select-serial-port', (event, _ports, _wc, callback) => {
      event.preventDefault()
      callback('')
    })
    isolated.on('select-usb-device', (event, _details, callback) => {
      event.preventDefault()
      callback()
    })
    isolated.on('will-download', (event, item) => {
      event.preventDefault()
      item.cancel()
    })
    isolated.protocol.handle(EXTENSION_PANEL_SCHEME, (request) => this.servePackageAsset(slot, request))
    this.sessions.set(slot, isolated)
    return isolated
  }

  /** `mousse-ext://<token>/<path>`: a package file read through MMS under the slot's current lease, with its CSP. */
  private async servePackageAsset(slot: number, request: Request): Promise<Response> {
    const mount = this.slotMount(slot)
    const deny = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
    if (request.method !== 'GET' && request.method !== 'HEAD') return deny(405)
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      return deny(400)
    }
    if (!mount || parsed.hostname !== mount.leaseToken || parsed.search || parsed.username || parsed.password) return deny(404)
    let path: string
    try {
      path = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
    } catch {
      return deny(400)
    }
    const valid = validateArchiveEntryPath(path)
    if (!valid.ok || valid.isDirectory) return deny(404)
    const abort = new AbortController()
    mount.aborts.add(abort)
    try {
      const asset = await Promise.race([
        this.deps.readPackageAsset({ leaseId: mount.lease.leaseId, path: valid.path }, abort.signal),
        new Promise<never>((_resolve, reject) => abort.signal.addEventListener('abort', () => reject(new Error('revoked')), { once: true }))
      ])
      if (this.slotMount(slot) !== mount) return deny(410)
      const extension = valid.path.split('.').pop()?.toLowerCase() ?? ''
      const mimeType = SAFE_MIME.test(asset.mimeType) ? asset.mimeType : (mimeByExtension[extension] ?? 'application/octet-stream')
      const body = request.method === 'HEAD' ? null : Buffer.from(asset.data, 'base64')
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Security-Policy': mount.csp,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Referrer-Policy': 'no-referrer',
          'Connection-Allowlist': buildExtensionPanelConnections(mount.capabilities.connectHosts),
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), payment=(), display-capture=()'
        }
      })
    } catch {
      return deny(abort.signal.aborted ? 410 : 404)
    } finally {
      mount.aborts.delete(abort)
    }
  }
}
