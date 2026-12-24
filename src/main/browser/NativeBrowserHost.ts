import type { BrowserWindow, ContextMenuParams, IpcMainInvokeEvent, MenuItemConstructorOptions, NativeImage, Rectangle, WebContents } from 'electron'
import { randomBytes } from 'node:crypto'
import type { BrowserHostControlRequest, BrowserHostHandler } from './BrowserHostClient'
import type { PickedRect } from './elementPicker'
import { pageMenuTemplate } from './pageMenu'
import { DomainRpcError } from '../../mms/protocol/domainRegistry'
import { NativeTabs, browserPartition, inScope, type BrowserOwner, type NativeTabEvents, type TabScope } from './NativeTabs'
import { AGENT_TABS_MAX, BROWSER_HOST_MAX_FRAME_BYTES, BrowserHostTransportError, type BrowserHostControlResult, type BrowserHostForgottenSession, type BrowserHostLiveTab, type BrowserHostTabControl, type BrowserTabOpener } from '../../shared/browserHostTransport'
import {
  browserSessionOf,
  browserThreadRefusal,
  isWebUrl,
  pickedElementText,
  type BrowserThreadFacts,
  type NativeBrowserEvent,
  type NativeBrowserHistoryAction,
  type NativeBrowserMountKind,
  type NativeBrowserState,
  type NativeBrowserTab,
  type NativeTabControl,
  type NativeTabControlOp
} from '../../shared/nativeBrowser'

export const NATIVE_BROWSER_STATE_CHANNEL = 'browser:changed'
export const NATIVE_BROWSER_EVENT_CHANNEL = 'browser:event'

/** Who asked: the sending page and the frame in it. */
export type NativeBrowserCaller = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>

export interface NativeBrowserHostDeps {
  /** The one window whose panel shows tabs: the main window, never the pill. */
  window(): BrowserWindow | null
  /** The profile main bound the window's connection to; null while unbound or switching. */
  profileOf(senderId: number): string | null
  /**
   * The thread as the window's service has it now, with the bot it belongs to (`ownerBot`) when it is a bot's own;
   * null when the service has no such thread, 'deleting' while its delete is not final (`threadLookupRefusal`).
   * Throws when the service cannot answer.
   */
  thread(sender: WebContents, threadId: string): Promise<BrowserThreadFacts | null | 'deleting'>
  /** Makes the registry on first use (it needs a ready app). */
  createTabs(events: NativeTabEvents): NativeTabs
  /**
   * Sends a desktop takeover, hand-back or the end of a surface to MMS through `profileId`'s own host connection
   * (`browser.host.control`). Absent: no desktop control (a fixture without MMS).
   */
  control?(profileId: string, request: BrowserHostControlRequest): Promise<BrowserHostControlResult>
  /**
   * Erases a native browser partition's site data now and its folder at the next start (`eraseBrowserPartition`).
   * Absent: nothing can be erased (a fixture), and a request to erase is refused so the service asks again later.
   */
  erasePartition?(partition: string): Promise<boolean>
  /** A tab opened in a partition: an erase still queued for its folder is dropped (`keepBrowserPartition`). */
  keepPartition?(partition: string): void
  /** What a page's right-click menu needs of the computer. Absent: pages have no menu (a fixture). */
  desktop?: {
    showMenu(template: MenuItemConstructorOptions[], window: BrowserWindow): void
    openExternal(url: string): void
    copyText(text: string): void
    copyPicture(png: Uint8Array): Promise<void>
  }
}

/**
 * What a service refusal of `threads.get` says of the thread: null when it is gone for good, 'deleting' while its
 * delete is not final (it may yet be undone), undefined for any other failure (no answer).
 */
export function threadLookupRefusal(error: unknown): null | 'deleting' | undefined {
  const refusal = error as { code?: unknown; details?: { deleting?: unknown } } | null
  if (refusal?.code !== 'thread_not_found') return undefined
  return refusal.details?.deleting === true ? 'deleting' : null
}

/** The most tabs pages may open in one browser (a thread's, or a bot's) while a person browses there: their links add up. */
export const PERSON_LINK_TABS = 40

const PAGE_CHANGED = 'The page changed. Try again.'

interface PlacedSurface {
  threadId: string
  kind: NativeBrowserMountKind
  tabId?: string
  bounds: Rectangle
}

/** What the window's panel shows: per thread the tab it selected, and where the viewport is now. */
interface Surface {
  window: BrowserWindow
  profileId: string
  selected: Map<string, string>
  placed?: PlacedSurface
  /** This window page's control lease: what a takeover from here holds in MMS. A reload or profile switch ends it. */
  lease: string
}

const CONTROL_OPS: ReadonlySet<string> = new Set<NativeTabControlOp>(['take', 'release'])

function newLease(): string {
  return 'bl_' + randomBytes(16).toString('base64url')
}

const HISTORY_ACTIONS: ReadonlySet<string> = new Set<NativeBrowserHistoryAction>(['back', 'forward', 'reload'])

function boundedRead<T>(work: Promise<T>, signal: AbortSignal, ms: number, fallback: T): Promise<T> {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(ms)])
  return new Promise<T>((resolve) => {
    const done = () => resolve(fallback)
    if (budget.aborted) { done(); return }
    budget.addEventListener('abort', done, { once: true })
    work.then(
      (value) => { budget.removeEventListener('abort', done); resolve(value) },
      () => { budget.removeEventListener('abort', done); resolve(fallback) }
    )
  })
}
const MOUNT_KINDS: ReadonlySet<string> = new Set<NativeBrowserMountKind>(['panel', 'pip'])
const MAX_EDGE = 16384
const FRAME_JPEG_QUALITIES = [80, 60, 40] as const

function encodeBoundedFrame(image: NativeImage): {
  mimeType: 'image/jpeg'
  data: string
  width: number
  height: number
} {
  if (image.isEmpty()) throw new BrowserHostTransportError('empty_frame', 'Captured frame is empty')
  let current = image
  for (let attempt = 0; attempt < 3; attempt++) {
    const { width, height } = current.getSize()
    if (width < 1 || height < 1) break
    for (const quality of FRAME_JPEG_QUALITIES) {
      const bytes = current.toJPEG(quality)
      if (bytes.byteLength > 0 && bytes.byteLength <= BROWSER_HOST_MAX_FRAME_BYTES) {
        return { mimeType: 'image/jpeg', data: bytes.toString('base64'), width, height }
      }
    }
    const nextWidth = Math.floor(width * 0.75)
    const nextHeight = Math.floor(height * 0.75)
    if (nextWidth < 64 || nextHeight < 64) break
    current = current.resize({ width: nextWidth, height: nextHeight })
  }
  throw new BrowserHostTransportError('host_error', 'Captured frame exceeds size limit')
}

/** A refusal the window receives with its code and message (`browser_refused`). */
function refuse(message: string): never {
  throw new DomainRpcError('browser_refused', message)
}

/** A plain id of a thread of this computer; another computer's (`<node>:<id>`) is refused. */
function threadIdOf(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 200) refuse('Invalid thread')
  if (value.includes(':')) refuse('A thread of another computer has no browser here')
  return value
}

function tabIdOf(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 64) refuse('Invalid browser tab')
  return value
}

function webUrlOf(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || !isWebUrl(value)) refuse('Only web addresses open in the browser')
  return value
}

function boundsOf(value: unknown, zoom: number): Rectangle {
  const raw = value as Record<string, unknown> | null
  const edge = (key: string, min: number) => {
    const n = raw?.[key]
    if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > MAX_EDGE) refuse('Invalid browser bounds')
    return Math.round(n * zoom)
  }
  return { x: edge('x', 0), y: edge('y', 0), width: edge('width', 1), height: edge('height', 1) }
}

function mountKindOf(value: unknown): NativeBrowserMountKind {
  if (value === undefined) return 'panel'
  if (typeof value !== 'string' || !MOUNT_KINDS.has(value)) refuse('Invalid browser surface')
  return value as NativeBrowserMountKind
}

function isClearRequest(value: unknown): value is { clear: NativeBrowserMountKind } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return 'clear' in raw && typeof raw.clear === 'string' && MOUNT_KINDS.has(raw.clear)
}

/**
 * The desktop panel's side of the native browser. Every call comes from the main window's own page, runs for the
 * profile main bound that window to, and touches only tabs of the thread it names in that profile. Tabs live in
 * `NativeTabs` until closed; the panel only chooses which one it shows and where.
 */
export class NativeBrowserHost {
  private registry: NativeTabs | undefined
  private surface: Surface | undefined
  private readonly targets = new Map<string, { profileId: string; threadId: string; tabId: string; sourceThreadId?: string }>()
  /** Latest control epoch per live tab, cleared when its profile disconnects. */
  private readonly controls = new Map<string, BrowserHostTabControl & { profileId: string }>()
  private readonly pending = new Set<string>()
  private readonly watched = new WeakSet<BrowserWindow>()
  /** Threads whose tabs wait on the service's word that the thread is gone (`profile\nthread`). */
  private readonly checking = new Map<string, 'reading' | 'refresh'>()
  /** Who opened each tab. The service decides by it which tabs an agent may load over or close (`AgentBrowser`). */
  private readonly openedBy = new Map<string, BrowserTabOpener>()
  /** The page and control the person last used each tab at (`useOf`), so the service is told once of each. */
  private readonly used = new Map<string, string>()
  private flushQueued = false

  constructor(private readonly deps: NativeBrowserHostDeps) {}

  private get tabs(): NativeTabs {
    this.registry ??= this.deps.createTabs({
      popup: (openerId, id, { background }) => this.popup(openerId, id, background),
      mayOpenPage: (openerId) => this.mayOpenPage(openerId),
      changed: (id) => this.push(this.registry?.ownerOf(id)),
      pageRefused: (openerId) => this.notice(this.registry?.ownerOf(openerId), 'error', 'Too many tabs are open here. Close some to open more.'),
      blocked: (id) => {
        const owner = this.registry?.ownerOf(id)
        if (owner) this.tell(owner, { kind: 'blocked', threadId: owner.threadId, tabId: id })
      },
      used: (id) => this.personUsed(id),
      contextMenu: (id, params) => this.pageMenu(id, params),
      downloaded: (id, { name, status, path }) => this.notice(this.registry?.ownerOf(id), status === 'saved' ? 'neutral' : 'error',
        status === 'saved' ? `Saved ${path ?? name}` : `${name} could not be saved`),
      closed: (id, tab) => this.closed(id, tab)
    })
    return this.registry
  }

  /** Only the profile-bound MMS connection can use this path. No window or panel selection is needed. */
  readonly background: BrowserHostHandler = {
    control: (profileId, control) => this.controlled(profileId, control),
    controlsReset: (profileId) => {
      for (const [tabId, entry] of [...this.controls]) {
        if (entry.profileId !== profileId) continue
        this.controls.delete(tabId)
        this.syncLock(tabId)
        this.push(this.registry?.ownerOf(tabId))
      }
    },
    target: (profileId, threadId, tabId, homeThreadId) => {
      if (!tabId) {
        for (const [key, target] of this.targets) {
          if (target.profileId === profileId && target.sourceThreadId === threadId) {
            this.targets.delete(key)
            this.push({ profileId, threadId: key.slice(profileId.length + 1) })
          }
        }
        return
      }
      const owner = this.registry?.ownerOf(tabId)
      if (!owner || owner.profileId !== profileId || (owner.threadId !== threadId && !(homeThreadId && owner.session.kind === 'bot' && owner.threadId === homeThreadId))) return
      const views = new Set([threadId, owner.threadId])
      if (homeThreadId && owner.session.kind === 'bot') views.add(homeThreadId)
      for (const view of views) {
        this.targets.set(profileId + '\n' + view, { profileId, threadId: owner.threadId, tabId, sourceThreadId: threadId })
        this.push({ profileId, threadId: view })
      }
    },
    listTabs: ({ profileId, signal }) => {
      signal.throwIfAborted()
      const registry = this.registry
      if (!registry) return []
      return registry.threadsWithTabs(profileId).flatMap(threadId =>
        registry.list({ profileId, threadId }).map(tab => this.liveTab(registry, threadId, tab)))
    },
    openTab: ({ threadId, session, openedBy, url, downloadDir }, { profileId, signal }) => {
      signal.throwIfAborted()
      const owner = { profileId, threadId, session }
      const id = this.tabs.open(owner, downloadDir ? { downloadDir } : undefined)
      this.openedBy.set(id, openedBy)
      this.keepPartition(owner)
      if (url) void this.tabs.navigate(id, url)
      this.push(owner)
      return this.liveTab(this.tabs, threadId, this.tabs.info(id))
    },
    closeTab: ({ threadId, tabId }, { profileId, signal }) => {
      signal.throwIfAborted()
      const owner = this.registry?.ownerOf(tabId)
      if (!owner) return
      if (!inScope(owner, { profileId, threadId })) throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is not in this thread')
      this.tabs.close(tabId)
    },
    navigate: async ({ threadId, tabId, documentVersion, to }, { profileId, signal }) => {
      signal.throwIfAborted()
      const registry = this.registry
      const owner = registry?.ownerOf(tabId)
      if (!registry || !owner || !inScope(owner, { profileId, threadId })) throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is not in this thread')
      // Only from the page the person saw: one that moved on since is theirs to look at again first.
      if (registry.documentVersion(tabId) !== documentVersion) throw new BrowserHostTransportError('stale_document', 'Document changed. Capture a fresh frame.')
      return 'url' in to ? registry.navigate(tabId, to.url) : registry.go(tabId, to.history)
    },
    setPageSize: ({ threadId, tabId, page }, { profileId, signal }) => {
      signal.throwIfAborted()
      const registry = this.registry
      const owner = registry?.ownerOf(tabId)
      if (!registry || !owner || !inScope(owner, { profileId, threadId })) throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is not in this thread')
      registry.setPageSize?.(tabId, page)
    },
    forgetSession: async ({ session, erase }, { profileId, signal }) => {
      signal.throwIfAborted()
      return this.forget(profileId, session, erase)
    },
    captureFrame: async ({ threadId, tabId, observe }, { profileId, signal }) => {
      const registry = this.requireScopedTab(profileId, threadId, tabId, signal)
      if (observe) {
        await registry.waitForContent(tabId, signal)
        signal.throwIfAborted()
      }
      const documentVersion = registry.documentVersion(tabId)
      const image = await registry.capture(tabId, signal)
      signal.throwIfAborted()
      const viewport = registry.viewport(tabId)
      const pendingBefore = observe ? registry.pendingUrl(tabId) : undefined
      const readSignal = pendingBefore ? AbortSignal.any([signal, AbortSignal.timeout(250)]) : signal
      const [focus, read] = await Promise.all([
        pendingBefore ? boundedRead(registry.focus(tabId), signal, 250, undefined) : registry.focus(tabId),
        observe ? registry.readText(tabId, readSignal) : Promise.resolve(undefined)
      ])
      signal.throwIfAborted()
      this.assertUnchanged(registry, profileId, threadId, tabId, documentVersion)
      const downloads = registry.downloads(tabId)
      if (!observe) {
        return { tabId, threadId, documentVersion, ...encodeBoundedFrame(image), ...(viewport ? { viewport } : {}), ...(focus ? { focus } : {}),
          ...(downloads ? { downloads } : {}) }
      }
      const info = registry.info(tabId)
      const pendingUrl = registry.pendingUrl(tabId)
      return {
        tabId, threadId, documentVersion, ...encodeBoundedFrame(image),
        ...(viewport ? { viewport } : {}),
        ...(focus ? { focus } : {}),
        ...(downloads ? { downloads } : {}),
        ...(read ? { text: read.text, ...(read.truncated ? { textTruncated: true } : {}) } : {}),
        url: info.url,
        title: info.title,
        ...(pendingUrl ? { pendingUrl } : {}),
        loading: info.loading
      }
    },
    readPage: async ({ threadId, tabId }, { profileId, signal }) => {
      const registry = this.requireScopedTab(profileId, threadId, tabId, signal)
      await registry.waitForContent(tabId, signal)
      signal.throwIfAborted()
      const documentVersion = registry.documentVersion(tabId)
      const pendingBefore = registry.pendingUrl(tabId)
      const read = await registry.readText(tabId, pendingBefore ? AbortSignal.any([signal, AbortSignal.timeout(250)]) : signal)
      signal.throwIfAborted()
      this.assertUnchanged(registry, profileId, threadId, tabId, documentVersion)
      const info = registry.info(tabId)
      const pendingUrl = registry.pendingUrl(tabId)
      const downloads = registry.downloads(tabId)
      return {
        tabId, threadId, documentVersion,
        url: info.url,
        ...(pendingUrl ? { pendingUrl } : {}),
        title: info.title,
        loading: info.loading,
        text: read?.text ?? '',
        ...(read?.truncated ? { textTruncated: true } : {}),
        ...(downloads ? { downloads } : {})
      }
    },
    sendInput: async ({ threadId, tabId, documentVersion, input, focus: expected, signIn }, { profileId, signal }) => {
      signal.throwIfAborted()
      const registry = this.registry
      const owner = registry?.ownerOf(tabId)
      if (!registry || !owner || !inScope(owner, { profileId, threadId })) {
        throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is not in this thread')
      }
      if (registry.documentVersion(tabId) !== documentVersion) {
        throw new BrowserHostTransportError('stale_document', 'Document changed. Capture a fresh frame.')
      }
      const currentVersion = await registry.input(tabId, documentVersion, input, signal, expected, signIn)
      signal.throwIfAborted()
      const current = registry.ownerOf(tabId)
      if (!current || !inScope(current, { profileId, threadId })) {
        throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is no longer in this thread')
      }
      // Where the keyboard went: a press may have moved it. Read with the version it belongs to: a focus read after
      // the page moved on is not of the document this input left.
      const focus = await registry.focus(tabId).catch(() => undefined)
      const same = registry.ownerOf(tabId) !== undefined && registry.documentVersion(tabId) === currentVersion
      const downloads = registry.downloads(tabId)
      return { tabId, threadId, documentVersion: currentVersion, ...(focus && same ? { focus } : {}), ...(downloads ? { downloads } : {}) }
    }
  }

  private liveTab(registry: NativeTabs, threadId: string, tab: NativeBrowserTab): BrowserHostLiveTab {
    const pendingUrl = registry.pendingUrl(tab.id)
    return {
      ...tab, ...(pendingUrl ? { pendingUrl } : {}), threadId, documentVersion: registry.documentVersion(tab.id),
      openedBy: this.openedBy.get(tab.id) ?? 'person', pageCount: registry.pageCount(tab.id),
      ...(registry.mountOf(tab.id)?.kind !== 'hidden' ? { onScreen: true as const } : {})
    }
  }

  private requireScopedTab(profileId: string, threadId: string, tabId: string, signal: AbortSignal): NativeTabs {
    signal.throwIfAborted()
    const registry = this.registry
    const owner = registry?.ownerOf(tabId)
    if (!registry || !owner || !inScope(owner, { profileId, threadId })) {
      throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is not in this thread')
    }
    return registry
  }

  private assertUnchanged(registry: NativeTabs, profileId: string, threadId: string, tabId: string, documentVersion: number): void {
    const current = registry.ownerOf(tabId)
    if (!current || !inScope(current, { profileId, threadId }) || registry.documentVersion(tabId) !== documentVersion) {
      throw new BrowserHostTransportError('stale_document', 'The page changed while it was read')
    }
  }

  /** The main window, when its own top frame asked; anything else (the pill, a subframe) is refused. */
  private window({ sender, senderFrame }: NativeBrowserCaller): BrowserWindow {
    const window = this.deps.window()
    if (!window || window.isDestroyed() || sender !== window.webContents || !senderFrame || senderFrame !== sender.mainFrame) {
      refuse('The browser is only available in the Mousse window')
    }
    return window
  }

  /** The caller's window and the profile main bound it to; an unbound window is refused. */
  private caller(caller: NativeBrowserCaller): Surface {
    const window = this.window(caller)
    const { sender } = caller
    const profileId = this.deps.profileOf(sender.id)
    if (!profileId) refuse('Choose a profile before using the browser')
    const surface = this.surface
    if (surface?.window === window && surface.profileId === profileId) return surface
    this.reset()
    this.watch(window)
    this.surface = { window, profileId, selected: new Map(), lease: newLease() }
    this.syncLocks()
    return this.surface
  }

  /** MMS says who controls a tab of `profileId` now; a tab this host does not hold for that profile is ignored. */
  private controlled(profileId: string, control: BrowserHostTabControl): void {
    const owner = this.registry?.ownerOf(control.tabId)
    if (!owner || owner.profileId !== profileId) return
    // A take reply can arrive after a newer push. Keep the last epoch even when the tab is free.
    const before = this.controls.get(control.tabId)
    if ((before?.epoch ?? 0) >= control.epoch) return
    this.controls.set(control.tabId, { ...control, profileId })
    // Control changed hands (another holder, or another desktop surface): a button the one before pressed and never let
    // go is released now, before the new holder acts, so the page never keeps it held.
    if (!before || before.holder !== control.holder || before.lease !== control.lease) void this.registry?.letGo(control.tabId).catch(() => undefined)
    this.syncLock(control.tabId)
    this.push(owner)
  }

  /** The tab's control as this window shows it, or undefined while nobody holds it. */
  private controlFor(tabId: string): NativeTabControl | undefined {
    const entry = this.controls.get(tabId)
    if (!entry || entry.holder === 'idle' || entry.holder === 'closed') return undefined
    const surface = this.surface
    const mine = entry.holder === 'person' && entry.lease !== undefined && surface?.profileId === entry.profileId && entry.lease === surface.lease
    if (entry.holder === 'asked') return { holder: 'asked', epoch: entry.epoch, ...(entry.asks ? { asks: entry.asks } : {}) }
    return { holder: mine ? 'you' : entry.holder === 'person' ? 'person' : entry.holder === 'agent' ? 'agent' : 'paused', epoch: entry.epoch }
  }

  /** Whether a person's own input here must not reach the tab: someone other than this window holds it (and not waiting on a person). */
  private lockedHere(tabId: string): boolean {
    const control = this.controlFor(tabId)
    return control !== undefined && control.holder !== 'you' && control.holder !== 'asked'
  }

  /**
   * A person pressed or typed on the page, or used it from the toolbar or its menu: the service keeps it for them, and
   * a free tab is theirs until they hand it back (`browser.host.control` `used`).
   */
  private personUsed(tabId: string): void {
    const surface = this.surface
    const owner = this.registry?.ownerOf(tabId)
    if (!owner || surface?.profileId !== owner.profileId || this.lockedHere(tabId) || this.controlFor(tabId)?.holder === 'you') return
    const use = this.useOf(tabId)
    if (this.used.get(tabId) === use) return
    this.used.set(tabId, use)
    void this.deps.control?.(surface.profileId, { lease: surface.lease, op: 'used', threadId: owner.threadId, tabId, documentVersion: this.tabs.documentVersion(tabId) })
      .then(({ control }) => { if (control) this.controlled(surface.profileId, control) })
      // The page moved on first, or the service is away: the person's next press tells it again.
      .catch(() => { if (this.used.get(tabId) === use) this.used.delete(tabId) })
  }

  private useOf(tabId: string): string {
    return `${this.tabs.documentVersion(tabId)}:${this.controls.get(tabId)?.epoch ?? 0}`
  }

  private syncLock(tabId: string): void {
    this.registry?.setLocked(tabId, this.lockedHere(tabId))
  }

  private syncLocks(): void {
    for (const tabId of this.controls.keys()) this.syncLock(tabId)
  }

  /** The window page that held `surface`'s lease is gone: MMS ends what it held (a run it interrupted stays paused). */
  private endLease(surface: Surface): void {
    const lease = surface.lease
    surface.lease = newLease()
    void this.deps.control?.(surface.profileId, { lease, op: 'end' }).catch(() => {})
    this.syncLocks()
  }

  private watch(window: BrowserWindow): void {
    if (this.watched.has(window)) return
    this.watched.add(window)
    window.on('show', () => {
      if (this.surface?.window === window) this.show(this.surface)
    })
    const contents = window.webContents
    window.once('closed', () => {
      if (this.surface?.window !== window) return
      this.endLease(this.surface)
      this.surface = undefined
    })
    // A reloaded window page shows nothing until its panel places a tab again, and holds no tab it took over.
    contents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument || this.surface?.window !== window) return
      this.surface.placed = undefined
      this.endLease(this.surface)
      this.show(this.surface)
    })
  }

  /** The window switched profile: what it showed goes back to the hidden host, still live. */
  profileChanging(senderId: number): void {
    if (this.surface && !this.surface.window.isDestroyed() && this.surface.window.webContents.id === senderId) this.reset()
  }

  private reset(): void {
    const surface = this.surface
    if (!surface) return
    surface.placed = undefined
    this.show(surface)
    this.endLease(surface)
    this.surface = undefined
    this.pending.clear()
    this.syncLocks()
  }

  private scope(surface: Surface, threadId: string): TabScope {
    return { profileId: surface.profileId, threadId }
  }

  /** The tab, when it is one of this thread's. A tab of another thread is refused, one in the same bot session too. */
  private ownTab(surface: Surface, threadId: string, tabId: string): string {
    const owner = this.registry?.ownerOf(tabId)
    if (!owner || !inScope(owner, this.scope(surface, threadId))) refuse('Browser tab is not in this thread')
    return tabId
  }

  /** The tab the window shows for a thread: the one it selected while it lives, else the thread's first. */
  private selectedTab(surface: Surface, threadId: string): string | null {
    if (!this.registry) return null
    const tabs = this.registry.list(this.scope(surface, threadId))
    const chosen = surface.selected.get(threadId)
    const tab = tabs.find((entry) => entry.id === chosen) ?? tabs[0]
    if (tab) surface.selected.set(threadId, tab.id)
    else surface.selected.delete(threadId)
    return tab?.id ?? null
  }

  /** Mounts the placed thread's tab over its viewport, or nothing. One native view per window. */
  private show(surface: Surface): void {
    const placed = surface.placed
    if (!placed || surface.window.isDestroyed()) {
      this.registry?.release(surface.window)
      return
    }
    let want: string | null = null
    if (placed.tabId !== undefined) {
      const owner = this.registry?.ownerOf(placed.tabId)
      if (owner && inScope(owner, this.scope(surface, placed.threadId))) want = placed.tabId
    } else {
      want = this.selectedTab(surface, placed.threadId)
    }
    if (!want) {
      this.registry?.release(surface.window)
      return
    }
    this.tabs.mount(want, { kind: placed.kind, window: surface.window, bounds: placed.bounds })
  }

  private snapshot(surface: Surface, threadId: string): NativeBrowserState {
    const selectedId = this.selectedTab(surface, threadId)
    const tabs = this.registry ? this.registry.list(this.scope(surface, threadId)) : []
    const rawTarget = this.targets.get(surface.profileId + '\n' + threadId)
    const agentTarget = rawTarget ? { profileId: rawTarget.profileId, threadId: rawTarget.threadId, tabId: rawTarget.tabId } : undefined
    const controls: Record<string, NativeTabControl> = {}
    for (const tab of tabs) {
      const control = this.controlFor(tab.id)
      if (control) controls[tab.id] = control
    }
    const shown = tabs.map((tab) => {
      const icon = this.registry?.icon?.(tab.id)
      return icon ? { ...tab, icon } : tab
    })
    return { profileId: surface.profileId, threadId, tabs: shown, selectedId, ...(agentTarget ? { agentTarget } : {}),
      ...(Object.keys(controls).length ? { controls } : {}) }
  }

  /** Tells the window a thread's tabs changed; several changes in one turn send once. */
  private push(owner: TabScope | undefined): void {
    if (!owner || this.surface?.profileId !== owner.profileId) return
    this.pending.add(owner.threadId)
    if (this.flushQueued) return
    this.flushQueued = true
    queueMicrotask(() => {
      this.flushQueued = false
      const surface = this.surface
      const threads = [...this.pending]
      this.pending.clear()
      if (!surface || surface.window.isDestroyed()) return
      for (const threadId of threads) surface.window.webContents.send(NATIVE_BROWSER_STATE_CHANNEL, this.snapshot(surface, threadId))
    })
  }

  /** Tells the window something about a thread it follows; a window of another profile hears nothing. */
  private tell(owner: TabScope, event: NativeBrowserEvent): void {
    const surface = this.surface
    if (surface?.profileId !== owner.profileId || surface.window.isDestroyed()) return
    surface.window.webContents.send(NATIVE_BROWSER_EVENT_CHANNEL, event)
    // The composer takes the keys next, which the page has until the window itself has focus.
    if (event.kind === 'chat') surface.window.webContents.focus()
  }

  private notice(owner: TabScope | undefined, tone: 'neutral' | 'error', message: string): void {
    // Only for the thread on screen: an agent's page in another thread is not this person's business now.
    if (owner && this.surface?.placed?.threadId === owner.threadId) this.tell(owner, { kind: 'notice', threadId: owner.threadId, tone, message })
  }

  /** The person's right click on a page this window shows and may use. */
  private pageMenu(tabId: string, params: ContextMenuParams): void {
    const desktop = this.deps.desktop
    const registry = this.registry
    const surface = this.surface
    const owner = registry?.ownerOf(tabId)
    if (!desktop || !registry || !owner || surface?.profileId !== owner.profileId || surface.window.isDestroyed()) return
    if (this.lockedHere(tabId) || registry.mountOf(tabId)?.kind === 'hidden') return
    const page = registry.contents(tabId)
    const info = registry.info(tabId)
    const failed = () => this.notice(owner, 'error', PAGE_CHANGED)
    const same = this.samePage(registry, tabId, owner)
    const focused = registry.focusedDocument(tabId)
    /** The tab may have closed, or gone to an agent or another device, while the menu was open. */
    const run = (act: () => void | Promise<void>) => () => {
      if (!registry.ownerOf(tabId) || this.lockedHere(tabId)) return
      void Promise.resolve().then(act).catch(failed)
    }
    /** For what acts on the page the menu was opened on, never on one that took its place. */
    const onPage = (act: () => void | Promise<void>) => run(() => (same() ? act() : undefined))
    /** For what acts where the keyboard is: a frame may have changed too. */
    const onField = (act: () => void) => onPage(() => (registry.focusedDocument(tabId) === focused ? act() : failed()))
    const openTab = (url: string, background: boolean) => run(() => {
      this.personUsed(tabId)
      const id = registry.openLink(tabId, url)
      if (id) this.popup(tabId, id, background)
    })
    const template = pageMenuTemplate(params, info, {
      openTab,
      openExternal: (url) => () => desktop.openExternal(url),
      copyText: (text) => () => desktop.copyText(text),
      copyImage: onPage(() => page.copyImageAt(params.x, params.y)),
      saveImage: (url) => run(() => page.downloadURL(url)),
      edit: (command) => onField(() => page[command]()),
      replaceWord: (word) => onField(() => page.replaceMisspelling(word)),
      history: (action) => onPage(() => void registry.go(tabId, action)),
      addText: (text) => () => this.tell(owner, { kind: 'chat', threadId: owner.threadId, text }),
      addElement: onPage(async () => this.addElement(registry, tabId, owner, same, await registry.elementAt(tabId, params.x, params.y))),
      pickElement: onPage(async () => this.addElement(registry, tabId, owner, same, await registry.pick(tabId), true)),
      addPage: onPage(async () => {
        const data = await registry.picture(tabId)
        if (!same()) return
        if (!data) return failed()
        this.tell(owner, { kind: 'chat', threadId: owner.threadId, text: `The page ${registry.info(tabId).url}, shown in the attached picture.`, picture: { name: 'page.png', data } })
      }),
      copyPage: onPage(async () => {
        const data = await registry.picture(tabId)
        if (!same()) return
        if (!data) return failed()
        await desktop.copyPicture(data)
      }),
      inspect: onPage(() => {
        // Docked tools have no window to dock in here.
        if (!page.isDevToolsOpened()) page.openDevTools({ mode: 'detach' })
        page.inspectElement(params.x, params.y)
      })
    })
    desktop.showMenu(template, surface.window)
  }

  /**
   * Answers whether the tab still shows the page it shows now, is this window's to use and was nobody else's meanwhile;
   * asked again after every wait. Tells the person to try again when they may.
   */
  private samePage(registry: NativeTabs, tabId: string, owner: BrowserOwner): () => boolean {
    const page = registry.pageVersion(tabId)
    const epoch = this.controls.get(tabId)?.epoch
    return () => {
      if (!registry.ownerOf(tabId) || this.lockedHere(tabId)) return false
      // The person's own press is what took the tab for them just now: it is still the same page in the same hands.
      const theirs = this.controlFor(tabId)?.holder === 'you' || this.controls.get(tabId)?.epoch === epoch
      if (registry.pageVersion(tabId) === page && theirs) return true
      this.notice(owner, 'error', PAGE_CHANGED)
      return false
    }
  }

  /** Sends an element of the page to the chat, with a picture of it. `picked`: none means the person ended the pick. */
  private async addElement(registry: NativeTabs, tabId: string, owner: BrowserOwner, same: () => boolean, element: PickedRect | undefined, picked = false): Promise<void> {
    if (!element) {
      if (!picked) this.notice(owner, 'error', 'That part of the page could not be read.')
      return
    }
    if (!same()) return
    const url = registry.info(tabId).url
    const data = await registry.picture(tabId, element.rect)
    if (!same()) return
    this.tell(owner, {
      kind: 'chat', threadId: owner.threadId, text: pickedElementText(element, url),
      ...(data ? { picture: { name: `${element.tag.replace(/[^a-z0-9-]/gi, '') || 'element'}.png`, data } } : {})
    })
  }

  /** The toolbar's pick button: settles when the person picked, ended it, or the page went away. */
  async pick(caller: NativeBrowserCaller, rawThreadId: unknown, rawTabId: unknown, on: unknown): Promise<void> {
    const surface = this.caller(caller)
    const tabId = this.ownTab(surface, threadIdOf(rawThreadId), tabIdOf(rawTabId))
    if (on !== true) {
      this.tabs.cancelPick(tabId)
      return
    }
    this.usable(tabId)
    const owner = this.tabs.ownerOf(tabId)!
    await this.addElement(this.tabs, tabId, owner, this.samePage(this.tabs, tabId, owner), await this.tabs.pick(tabId), true)
  }

  /**
   * A tab a page opened (a sign-in window, a link to a new tab) comes to the front of the panel when its opener was
   * there, unless it opened behind; it shows until it closes.
   */
  private popup(openerId: string, id: string, background: boolean): void {
    const owner = this.registry?.ownerOf(id)
    const surface = this.surface
    this.openedBy.set(id, this.browsedBy(openerId))
    if (!background && owner && surface?.profileId === owner.profileId && surface.selected.get(owner.threadId) === openerId) {
      surface.selected.set(owner.threadId, id)
      if (surface.placed?.tabId === id) {
        surface.placed = undefined
        this.show(surface)
      } else if (surface.placed?.threadId === owner.threadId) {
        this.show(surface)
      }
    }
    this.push(owner)
  }

  /**
   * A bot's or thread's browser session ends: its tabs close first (a page still open could write new site data until
   * its partition is erased), then with `erase` its partition is erased. Answers how many tabs closed.
   */
  private async forget(profileId: string, session: BrowserHostForgottenSession, erase: boolean): Promise<number> {
    const closed = this.registry?.closeWhere((owner) => owner.profileId === profileId && (session.kind === 'bot'
      ? owner.session.kind === 'bot' && owner.session.botId === session.botId
      : owner.threadId === session.threadId)) ?? 0
    if (!erase) return closed
    if (!this.deps.erasePartition) throw new BrowserHostTransportError('host_error', 'This browser cannot erase site data')
    const partition = session.kind === 'bot'
      ? browserPartition(profileId, { kind: 'bot', botId: session.botId }, '')
      : browserPartition(profileId, { kind: 'thread' }, session.threadId)
    await this.deps.erasePartition(partition)
    return closed
  }

  /** Its partition is in use: a removal of its folder still queued from an earlier delete must not take it. */
  private keepPartition(owner: BrowserOwner): void {
    try { this.deps.keepPartition?.(browserPartition(owner.profileId, owner.session, owner.threadId)) } catch { /* best-effort */ }
  }

  /** Whose browsing what the tab does is: whoever holds it, else the person who just used it here, else its opener's. */
  private browsedBy(tabId: string): BrowserTabOpener {
    const holder = this.controlFor(tabId)?.holder
    if (holder === 'agent') return 'agent'
    if (holder === 'you' || holder === 'person' || this.used.get(tabId) === this.useOf(tabId)) return 'person'
    return this.openedBy.get(tabId) ?? 'person'
  }

  /** Whether a page may open another tab: the agents' limit for their browser, a wider one while a person browses on screen. */
  private mayOpenPage(openerId: string): boolean {
    const registry = this.registry
    const owner = registry?.ownerOf(openerId)
    if (!registry || !owner) return false
    const browser = (of: BrowserOwner) => browserPartition(of.profileId, of.session, of.threadId)
    const tabs = registry.owners().filter((tab) => browser(tab.owner) === browser(owner))
    const person = registry.mountOf(openerId)?.kind !== 'hidden' && !this.lockedHere(openerId) && this.browsedBy(openerId) === 'person'
    if (person) return tabs.filter((tab) => tab.openerId).length < PERSON_LINK_TABS
    return tabs.filter((tab) => tab.openerId || this.openedBy.get(tab.id) === 'agent').length < AGENT_TABS_MAX
  }

  /** A closed child returns the panel to its opener; any other closed tab to the one beside it. */
  private closed(id: string, { owner, openerId, nextId, itself }: Parameters<NonNullable<NativeTabEvents['closed']>>[1]): void {
    this.openedBy.delete(id)
    this.used.delete(id)
    this.controls.delete(id)
    for (const [key, target] of [...this.targets]) {
      if (target.profileId !== owner.profileId || target.tabId !== id) continue
      this.targets.delete(key)
      this.push({ profileId: owner.profileId, threadId: key.slice(owner.profileId.length + 1) })
    }
    const surface = this.surface
    if (surface?.profileId === owner.profileId) {
      if (surface.selected.get(owner.threadId) === id) {
        const next = [openerId, nextId].find((other) => other && this.registry?.ownerOf(other))
        if (next) surface.selected.set(owner.threadId, next)
        else surface.selected.delete(owner.threadId)
      }
      if (surface.placed?.tabId === id) {
        surface.placed = undefined
        this.show(surface)
      } else if (surface.placed?.threadId === owner.threadId) {
        this.show(surface)
      }
    }
    this.push(owner)
    // Nobody else knows a page closed its own tab (a sign-in window that is done): MMS looks at the tabs again.
    if (itself) void this.deps.control?.(owner.profileId, { op: 'gone' }).catch(() => {})
  }

  state(caller: NativeBrowserCaller, threadId: unknown): NativeBrowserState {
    const surface = this.caller(caller)
    return this.snapshot(surface, threadIdOf(threadId))
  }

  /** A new tab, blank or on `rawUrl` (a link the person clicked beside it, so the keyboard stays where it was). */
  async open(caller: NativeBrowserCaller, rawThreadId: unknown, rawUrl?: unknown): Promise<NativeBrowserState> {
    const surface = this.caller(caller)
    const threadId = threadIdOf(rawThreadId)
    const url = rawUrl === undefined ? undefined : webUrlOf(rawUrl)
    const thread = await this.deps.thread(caller.sender, threadId)
    if (!thread || thread === 'deleting' || thread.id !== threadId) refuse('Thread not found')
    const refusal = browserThreadRefusal(thread)
    if (refusal) refuse(refusal)
    // The window may have switched profile while the service answered.
    if (this.caller(caller) !== surface) refuse('The profile changed')
    // An erase a delete left for this bot's or thread's browser runs before any page opens on its old data; a failed
    // one, or no service to ask, refuses the open. (Absent: a fixture without MMS.)
    let downloadDir: string | undefined
    if (this.deps.control) {
      try {
        const opened = await this.deps.control(surface.profileId, { lease: surface.lease, op: 'open', threadId })
        downloadDir = opened.downloadDir
      } catch (error) {
        const message = (error as { message?: unknown } | null)?.message
        refuse(typeof message === 'string' && message ? message : 'The browser is not ready. Try again.')
      }
      if (this.caller(caller) !== surface) refuse('The profile changed')
    }
    // The session is the service's word: a bot's own thread uses its bot's, any other thread its own.
    const owner: BrowserOwner = { ...this.scope(surface, threadId), session: browserSessionOf(thread) }
    const id = this.tabs.open(owner, downloadDir ? { downloadDir } : undefined)
    this.openedBy.set(id, 'person')
    this.keepPartition(owner)
    if (url) {
      this.personUsed(id)
      void this.tabs.navigate(id, url)
    }
    surface.selected.set(threadId, id)
    if (surface.placed?.threadId === threadId) this.show(surface)
    this.push(owner)
    return this.snapshot(surface, threadId)
  }

  select(caller: NativeBrowserCaller, rawThreadId: unknown, rawTabId: unknown): NativeBrowserState {
    const surface = this.caller(caller)
    const threadId = threadIdOf(rawThreadId)
    const tabId = this.ownTab(surface, threadId, tabIdOf(rawTabId))
    surface.selected.set(threadId, tabId)
    if (surface.placed?.threadId === threadId) this.show(surface)
    return this.snapshot(surface, threadId)
  }

  close(caller: NativeBrowserCaller, rawThreadId: unknown, rawTabId: unknown): NativeBrowserState {
    const surface = this.caller(caller)
    const threadId = threadIdOf(rawThreadId)
    const tabId = this.ownTab(surface, threadId, tabIdOf(rawTabId))
    this.tabs.close(tabId)
    // Tell MMS immediately that a person closed this tab (distinct from agent/system closes).
    void this.deps.control?.(surface.profileId, { lease: surface.lease, op: 'closed', threadId, tabId }).catch(() => {})
    return this.snapshot(surface, threadId)
  }

  navigate(caller: NativeBrowserCaller, rawThreadId: unknown, rawTabId: unknown, rawUrl: unknown): void {
    const surface = this.caller(caller)
    const tabId = this.ownTab(surface, threadIdOf(rawThreadId), tabIdOf(rawTabId))
    const url = webUrlOf(rawUrl)
    this.usable(tabId)
    void this.tabs.navigate(tabId, url)
    this.tabs.giveKeys(tabId)
  }

  history(caller: NativeBrowserCaller, rawThreadId: unknown, rawTabId: unknown, action: unknown): void {
    const surface = this.caller(caller)
    const tabId = this.ownTab(surface, threadIdOf(rawThreadId), tabIdOf(rawTabId))
    if (typeof action !== 'string' || !HISTORY_ACTIONS.has(action)) refuse('Invalid browser action')
    this.usable(tabId)
    void this.tabs.go(tabId, action as NativeBrowserHistoryAction)
    this.tabs.giveKeys(tabId)
  }

  /** The window's own toolbar acts on a tab only while nobody else controls it. */
  private usable(tabId: string): void {
    if (this.lockedHere(tabId)) refuse('Take over this tab first')
    this.personUsed(tabId)
  }

  /**
   * Takes a tab of the thread over from the agent or another device, or hands it back, at the epoch the window showed.
   * MMS decides through this profile's own host connection; a takeover cancels the work pending there. Opening, showing
   * or moving a tab never does this on its own.
   */
  async control(caller: NativeBrowserCaller, rawThreadId: unknown, rawTabId: unknown, rawOp: unknown, rawEpoch: unknown): Promise<NativeBrowserState> {
    const surface = this.caller(caller)
    const threadId = threadIdOf(rawThreadId)
    const tabId = this.ownTab(surface, threadId, tabIdOf(rawTabId))
    if (typeof rawOp !== 'string' || !CONTROL_OPS.has(rawOp)) refuse('Invalid browser action')
    if (typeof rawEpoch !== 'number' || !Number.isSafeInteger(rawEpoch) || rawEpoch < 1) refuse('Invalid browser control')
    const send = this.deps.control
    if (!send) refuse('The browser is not connected to Mousse')
    const lease = surface.lease
    let result: BrowserHostControlResult
    try {
      result = await send(surface.profileId, { lease, op: rawOp as NativeTabControlOp, threadId, tabId, epoch: rawEpoch, documentVersion: this.tabs.documentVersion(tabId) })
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : 'The tab changed'
      refuse(/changed|Observe|Take over/i.test(message) ? 'The tab changed. Look at it again and retry.' : message)
    }
    // The window may have reloaded or switched profile while MMS answered: what it took is then already ended.
    if (this.caller(caller) !== surface || surface.lease !== lease) refuse('The window changed')
    if (result.control) this.controlled(surface.profileId, result.control)
    return this.snapshot(surface, threadId)
  }

  /**
   * Shows a live tab over `bounds` (`kind: 'panel'` or `'pip'`), hides everything (`null`), or hides only the matching
   * mount kind (`{ clear }`) so a closing PiP never races with a newly placed panel (and vice versa).
   */
  place(caller: NativeBrowserCaller, placement: unknown): void {
    if (placement === null || isClearRequest(placement)) {
      // Hiding needs no profile: it works while the window's connection is down or switching.
      const window = this.window(caller)
      if (this.surface?.window !== window) return
      if (placement !== null && this.surface.placed?.kind !== placement.clear) return
      this.surface.placed = undefined
      this.show(this.surface)
      return
    }
    const surface = this.caller(caller)
    const raw = placement as { threadId?: unknown; bounds?: unknown; kind?: unknown; tabId?: unknown } | undefined
    const threadId = threadIdOf(raw?.threadId)
    const kind = mountKindOf(raw?.kind)
    let tabId: string | undefined
    if (raw?.tabId !== undefined) {
      if (kind !== 'pip') refuse('Only picture-in-picture placement may select a tab')
      tabId = this.ownTab(surface, threadId, tabIdOf(raw.tabId))
    }
    surface.placed = {
      threadId,
      kind,
      ...(tabId ? { tabId } : {}),
      bounds: boundsOf(raw?.bounds, surface.window.webContents.getZoomFactor())
    }
    this.show(surface)
  }

  /** A row of the service says the thread is archived: its tabs close. Other threads' stay, in the same session too. */
  threadArchived(profileId: string, threadId: string): void {
    this.registry?.closeThread({ profileId, threadId })
  }

  /**
   * A row of the service says the thread left the window's lists. A window never lists a bot's own threads, and every
   * change of one reaches it as such a removal, so this proves nothing alone: the service is asked (`checkGone`).
   */
  threadRemoved(profileId: string, threadId: string): void {
    this.checkGone(profileId, threadId)
  }

  /** The window's whole thread list: an archived thread's tabs close; a thread with tabs that is missing is asked. */
  threadList(profileId: string, threads: readonly BrowserThreadFacts[]): void {
    if (!this.registry) return
    const listed = new Map(threads.map((thread) => [thread.id, thread]))
    for (const threadId of this.registry.threadsWithTabs(profileId)) {
      const row = listed.get(threadId)
      if (row?.archivedAt) this.threadArchived(profileId, threadId)
      else if (!row) this.checkGone(profileId, threadId)
    }
  }

  /**
   * Asks the service about a thread with tabs, through the window bound to its profile, and closes its tabs only when the
   * service says it has no such thread, or it is archived or no longer browses here. A service that cannot answer, or
   * a window that left the profile meanwhile, closes nothing.
   */
  private checkGone(profileId: string, threadId: string): void {
    const key = `${profileId}\n${threadId}`
    if (!this.registry?.list({ profileId, threadId }).length) return
    // A second removal can be a real deletion after a routine hidden-row update.
    if (this.checking.has(key)) {
      this.checking.set(key, 'refresh')
      return
    }
    const window = this.deps.window()
    if (!window || window.isDestroyed() || this.deps.profileOf(window.webContents.id) !== profileId) return
    this.checking.set(key, 'reading')
    this.deps.thread(window.webContents, threadId).then((thread) => {
      if (this.checking.get(key) !== 'reading' || window.isDestroyed() || this.deps.profileOf(window.webContents.id) !== profileId) return
      // No such thread: it is gone for good, and its own browser data goes with its tabs. Archived or no longer browsing
      // here: its tabs close and its sign-ins stay, as an archived thread may come back.
      if (!thread) void this.forget(profileId, { kind: 'thread', threadId }, true).catch(() => undefined)
      // Still being deleted: the delete may yet be undone, so its tabs close and its data waits for the delete to be
      // final (the service erases it then).
      else if (thread === 'deleting') this.threadArchived(profileId, threadId)
      else if (thread.id !== threadId || browserThreadRefusal(thread)) this.threadArchived(profileId, threadId)
    }, () => {}).finally(() => {
      const refresh = this.checking.get(key) === 'refresh'
      this.checking.delete(key)
      if (refresh) this.checkGone(profileId, threadId)
    })
  }

  dispose(): void {
    this.targets.clear()
    this.controls.clear()
    this.surface = undefined
    this.registry?.dispose()
    this.registry = undefined
  }
}

type Register = (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void

export function registerNativeBrowserIpc(register: Register, host: NativeBrowserHost): void {
  register('browser:state', (event, threadId) => host.state(event, threadId))
  register('browser:open', (event, threadId, url) => host.open(event, threadId, url))
  register('browser:select', (event, threadId, tabId) => host.select(event, threadId, tabId))
  register('browser:close', (event, threadId, tabId) => host.close(event, threadId, tabId))
  register('browser:navigate', (event, threadId, tabId, url) => host.navigate(event, threadId, tabId, url))
  register('browser:history', (event, threadId, tabId, action) => host.history(event, threadId, tabId, action))
  register('browser:control', (event, threadId, tabId, op, epoch) => host.control(event, threadId, tabId, op, epoch))
  register('browser:pick', (event, threadId, tabId, on) => host.pick(event, threadId, tabId, on))
  register('browser:place', (event, placement) => host.place(event, placement))
}
