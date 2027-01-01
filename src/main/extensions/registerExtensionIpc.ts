import { dialog, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents, type WebPreferences } from 'electron'
import { validateAppletAppearance } from '../../shared/appletAppearance'
import { APPLET_ICON_ALIASES, APPLET_ICON_GEOMETRY } from '../../shared/appletIcons'
import type { ExtensionMediaAssetRef, ExtensionPanelCommand, ExtensionPanelEvent, ExtensionsChangedEventData } from '../../shared/extensions/types'
import { EXTENSION_PANEL_SNAPSHOT_MAX_BYTES } from '../../shared/extensions/types'
import { MOUSSE_EXTENSION_SDK_VERSION, type MousseExtensionAppearance } from '../../shared/extensions/sdk'
import type { GuiMmsController } from '../mms/GuiMmsController'
import { EXTENSION_MEDIA_SCHEME, type ExtensionMediaPiece, type ExtensionMediaProxy, type OpenDialogFn } from './ExtensionMediaProxy'
import {
  ExtensionPanelRuntimeManager,
  ExtensionPanelSlotsBusyError,
  type ExtensionPanelAttachGrant,
  type ExtensionPanelMediaLease,
  type ExtensionPanelMount,
  type ExtensionPackageAsset,
  type ExtensionPanelRuntimeEvent
} from './ExtensionPanelRuntimeManager'

/** Renderer channel → daemon method, for calls main only authenticates and forwards. */
export const EXTENSION_RENDERER_METHODS: Readonly<Record<string, string>> = {
  'extensions:list': 'extensions.list',
  'extensions:catalog': 'extensions.catalog',
  'extensions:media': 'extensions.media',
  'extensions:sync-catalog': 'extensions.syncCatalog',
  'extensions:inspect-local': 'extensions.inspectLocal',
  'extensions:install': 'extensions.install',
  'extensions:update': 'extensions.update',
  'extensions:set-enabled': 'extensions.setEnabled',
  'extensions:rollback': 'extensions.rollback',
  'extensions:uninstall': 'extensions.uninstall',
  'extensions:add-registry': 'extensions.addRegistry',
  'extensions:remove-registry': 'extensions.removeRegistry',
  'extensions:connections': 'extensions.connections',
  'extensions:set-connection': 'extensions.setConnection',
  'extensions:settings': 'extensions.settings',
  'extensions:update-settings': 'extensions.updateSettings',
  'extensions:set-secret': 'extensions.setSecret',
  'extensions:delete-secret': 'extensions.deleteSecret',
  'extensions:accounts-list': 'extensions.accounts.list',
  'extensions:accounts-check-status': 'extensions.accounts.checkStatus',
  'extensions:accounts-start-google-sign-in': 'extensions.accounts.startGoogleSignIn',
  'extensions:accounts-finish-google-sign-in': 'extensions.accounts.finishGoogleSignIn',
  'extensions:accounts-connect-app-password': 'extensions.accounts.connectAppPassword',
  'extensions:accounts-cancel-connect': 'extensions.accounts.cancelConnect',
  'extensions:accounts-set-default': 'extensions.accounts.setDefault',
  'extensions:accounts-remove': 'extensions.accounts.remove',
  'extensions:key-pool-list': 'extensions.keyPool.list',
  'extensions:key-pool-add': 'extensions.keyPool.add',
  'extensions:key-pool-replace': 'extensions.keyPool.replace',
  'extensions:key-pool-update': 'extensions.keyPool.update',
  'extensions:key-pool-reorder': 'extensions.keyPool.reorder',
  'extensions:key-pool-remove': 'extensions.keyPool.remove',
  'extensions:key-pool-check-again': 'extensions.keyPool.checkAgain',
  'extensions:search-status': 'extensions.search.status',
  'extensions:search-select': 'extensions.search.select',
  'extensions:search-migrate-legacy-key': 'extensions.search.migrateLegacyKey',
  'extensions:panel-list-sessions': 'extensions.panel.listSessions',
  'extensions:panel-open': 'extensions.panel.open',
  'extensions:panel-close': 'extensions.panel.close'
}

/**
 * The calls the Extensions page makes for another computer (`extensions:remote`): what it does for this one but for its
 * panels and package files. This computer's service sends each to that computer, which takes it only from one with Full.
 */
const REMOTE_EXTENSION_METHODS: ReadonlySet<string> = new Set([
  'extensions.changes',
  ...Object.values(EXTENSION_RENDERER_METHODS).filter((method) => !method.startsWith('extensions.panel.') && method !== 'extensions.inspectLocal')
])

/** Daemon methods main calls on a panel's behalf (Slice 4 serves them). */
export const EXTENSION_PANEL_DAEMON_METHODS = {
  attach: 'extensions.panel.attach',
  detach: 'extensions.panel.detach',
  readPackageAsset: 'extensions.panel.readPackageAsset',
  readMediaPiece: 'extensions.panel.readMediaPiece',
  registerMediaFiles: 'extensions.panel.registerMediaFiles',
  saveState: 'extensions.panel.saveState',
  invokeTool: 'extensions.panel.invokeTool'
} as const

/** Renderer channels main sends on. */
export const EXTENSION_RENDERER_EVENTS = {
  changed: 'extensions:changed',
  panelCommand: 'extensions:panel-command',
  panelEvent: 'extensions:panel-event',
  panelRuntime: 'extensions:panel-runtime'
} as const

/** Guest channels; the guest preload is the only caller. */
export const EXTENSION_GUEST_CHANNELS = {
  bootstrap: 'ext-guest:bootstrap',
  saveState: 'ext-guest:save-state',
  invokeTool: 'ext-guest:invoke-tool',
  pickFiles: 'ext-guest:pick-files',
  conversationInput: 'ext-guest:conversation-input',
  event: 'ext-guest:event',
  appearance: 'ext-guest:appearance'
} as const

type InvokeHandler = (event: IpcMainInvokeEvent, input: unknown) => unknown
/** The slice of `ipcMain` this module registers on. */
export interface ExtensionIpcRegistrar {
  handle(channel: string, handler: InvokeHandler): void
  on(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void
}

interface Owner {
  manager: ExtensionPanelRuntimeManager
  window: BrowserWindow
  profileId: string
  epoch: number
}

/** Each window's panels, by the window's web contents id. */
const owners = new Map<number, Owner>()

/** `will-attach-webview` for a `mousse-ext:` webview: false refuses it (the caller prevents the attach, no fallback). */
export function attachExtensionPanelWebview(embedder: WebContents, webPreferences: WebPreferences, params: Record<string, string>): boolean {
  return owners.get(embedder.id)?.manager.attach(webPreferences, params) ?? false
}

/** `did-attach-webview`: true when the guest is an extension panel, which the browser must then leave alone. */
export function adoptExtensionPanelWebview(embedder: WebContents, guest: WebContents): boolean {
  return owners.get(embedder.id)?.manager.adopt(guest) ?? false
}

/** The mount a guest IPC message came from, checked against its lease, frame and partition; null otherwise. */
export function extensionGuestMount(event: { sender: WebContents; senderFrame: unknown }): { owner: Owner; mount: ExtensionPanelMount } | null {
  for (const owner of owners.values()) {
    const mount = owner.manager.guestMount(event.sender, event.senderFrame)
    if (mount) return { owner, mount }
  }
  return null
}

/** Mousse's icons as inline SVG markup (without the outer element), for the guest's `icons.svg`. */
export function extensionIconMarkup(): Record<string, string> {
  const escape = (value: unknown) => String(value).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
  const kebab = (key: string) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
  const markup: Record<string, string> = {}
  for (const [name, shapes] of Object.entries(APPLET_ICON_GEOMETRY) as Array<[string, ReadonlyArray<readonly [string, Record<string, unknown>]>]>) {
    markup[name] = shapes
      .map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).filter(([key]) => key !== 'key').map(([key, value]) => `${kebab(key)}="${escape(value)}"`).join(' ')}/>`)
      .join('')
  }
  for (const [alias, name] of Object.entries(APPLET_ICON_ALIASES)) if (markup[name] && !markup[alias]) markup[alias] = markup[name]
  return markup
}

/** The renderer's applet appearance, as a panel sees it. */
export function extensionAppearance(raw: unknown): MousseExtensionAppearance {
  const value = validateAppletAppearance(raw)
  const tokens = Object.fromEntries(Object.entries(value.tokens).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  const fontSize = Number.parseFloat(value.fontSize)
  return {
    colorScheme: value.colorScheme,
    accent: tokens['--accent'] ?? '',
    tokens,
    fontFamily: value.fontFamily,
    fontSize: Number.isFinite(fontSize) && fontSize > 0 && fontSize < 100 ? fontSize : 14,
    reducedMotion: value.reducedMotion
  }
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid extension request.')
  return value as Record<string, unknown>
}
const id = (value: unknown, max = 160): string => {
  if (typeof value !== 'string' || !value || value.length > max) throw new Error('Invalid extension request.')
  return value
}
/** JSON that crosses to MMS: plain data under `max` bytes. */
const boundedJson = (value: unknown, max: number): unknown => {
  const text = JSON.stringify(value ?? null)
  if (text === undefined || Buffer.byteLength(text) > max) throw new Error('The value is too large.')
  return JSON.parse(text) as unknown
}

export interface RegisterExtensionIpcOptions {
  allowedWindows: () => Array<BrowserWindow | null>
  preloadPath: string
  media: ExtensionMediaProxy<ExtensionPanelMediaLease>
  showOpenDialog?: OpenDialogFn
}

/**
 * Bridges `window.mousse.extensions` to MMS and serves the guest preload's narrow channels. Renderer calls must come from
 * an allowed window's main frame with a bound profile; guest calls must come from the main frame of a guest mounted
 * under a live lease at its own address.
 */
export function registerExtensionIpc(ipc: ExtensionIpcRegistrar, gui: GuiMmsController, options: RegisterExtensionIpcOptions): void {
  const showOpenDialog: OpenDialogFn = options.showOpenDialog ?? ((window, dialogOptions) => dialog.showOpenDialog(window, dialogOptions))
  const watched = new WeakSet<BrowserWindow>()
  const drop = (senderId: number) => {
    owners.get(senderId)?.manager.destroy()
    owners.delete(senderId)
  }
  gui.on('window-profile-changing', ({ senderId }: { senderId: number }) => drop(senderId))
  // The daemon ended this window's connection (it restarted, or dropped it): its panel leases are gone, so the guests
  // go now, and the page reattaches the panels it still shows under fresh leases when the connection is back.
  gui.on('window-connection-lost', ({ senderId }: { senderId: number }) => {
    owners.get(senderId)?.manager.releaseAll('reconnected')
  })
  gui.on('window-session-reopened', ({ senderId }: { senderId: number }) => {
    const win = options.allowedWindows().find((candidate) => candidate && !candidate.isDestroyed() && candidate.webContents.id === senderId)
    if (win) win.webContents.send(EXTENSION_RENDERER_EVENTS.changed, { extensionIds: [], reason: 'reconnected' } satisfies ExtensionsChangedEventData)
  })

  const current = (own: Owner) => {
    const binding = gui.getWindowBindingForSender(own.window.webContents.id)
    return owners.get(own.window.webContents.id) === own && binding?.profileId === own.profileId && binding.epoch === own.epoch
  }
  const daemon = <T>(own: Owner, method: string, params: unknown): Promise<T> =>
    gui.runWithSender(own.window.webContents, () => gui.request<T>(method, params))

  function windowOf(event: IpcMainInvokeEvent): { win: BrowserWindow; profileId: string; epoch: number } {
    const win = options.allowedWindows().find((candidate) => candidate && !candidate.isDestroyed() && candidate.webContents === event.sender)
    if (!win || event.senderFrame !== event.sender.mainFrame) throw new Error('Extensions require the owning Mousse window.')
    const binding = gui.getWindowBindingForSender(event.sender.id)
    if (!binding?.profileId || binding.epoch === undefined) throw new Error('Choose a profile before using extensions.')
    return { win, profileId: binding.profileId, epoch: binding.epoch }
  }

  function owner(event: IpcMainInvokeEvent): Owner {
    const { win, profileId, epoch } = windowOf(event)
    const previous = owners.get(event.sender.id)
    if (previous?.profileId === profileId && previous.epoch === epoch) return previous
    previous?.manager.destroy()
    const senderId = event.sender.id
    const own: Owner = { window: win, profileId, epoch, manager: null as unknown as ExtensionPanelRuntimeManager }
    own.manager = new ExtensionPanelRuntimeManager({
      owner: win,
      preloadPath: options.preloadPath,
      media: options.media,
      readPackageAsset: (params) => daemon<ExtensionPackageAsset>(own, EXTENSION_PANEL_DAEMON_METHODS.readPackageAsset, params),
      releaseLease: (lease) => {
        if (current(own)) void daemon(own, EXTENSION_PANEL_DAEMON_METHODS.detach, { leaseId: lease.leaseId }).catch(() => undefined)
      },
      emit: (runtimeEvent: ExtensionPanelRuntimeEvent) => {
        if (!win.isDestroyed()) win.webContents.send(EXTENSION_RENDERER_EVENTS.panelRuntime, runtimeEvent)
      }
    })
    owners.set(senderId, own)
    if (!watched.has(win)) {
      watched.add(win)
      win.once('closed', () => drop(senderId))
      // A reload, navigation or crashed page has no panel webviews left: none of their guests may run on.
      win.webContents.on('did-start-navigation', (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (details.isMainFrame && !details.isSameDocument) drop(senderId)
      })
      win.webContents.on('render-process-gone', () => drop(senderId))
    }
    return own
  }

  // ---- Renderer: authenticated forwarding ---------------------------------------------------------------------------
  for (const [channel, method] of Object.entries(EXTENSION_RENDERER_METHODS)) {
    ipc.handle(channel, async (event, input) => {
      const own = owner(event)
      const params = input === undefined ? {} : boundedJson(object(input), 1024 * 1024)
      const result = await daemon<unknown>(own, method, params)
      // A closed or torn-down panel ends its guests here too, without waiting for the daemon's command.
      if (channel === 'extensions:panel-close') {
        const raw = object(input)
        if (typeof raw.sessionKey === 'string')
          for (const mount of own.manager.list()) if (mount.lease.sessionKey === raw.sessionKey) own.manager.unmount(mount.mountId, 'closed')
      }
      return result
    })
  }

  // Another computer's extensions. A key in `params` is passed on and never kept or logged here.
  ipc.handle('extensions:remote', async (event, input) => {
    const own = owner(event)
    const { node, method, params } = object(input)
    if (typeof method !== 'string' || !REMOTE_EXTENSION_METHODS.has(method)) throw new Error('Not an extension call another computer takes.')
    return daemon<unknown>(own, method, { ...(boundedJson(object(params ?? {}), 1024 * 1024) as object), node: id(node) })
  })

  ipc.handle('extensions:pick-local-package', async (event, input) => {
    const { win } = windowOf(event)
    const folder = input !== undefined && object(input).folder === true
    const result = await showOpenDialog(win, folder
      ? { title: 'Choose an unpacked extension folder', properties: ['openDirectory'] }
      : { title: 'Choose an extension package', properties: ['openFile'], filters: [{ name: 'Mousse extension', extensions: ['mousse-ext'] }] })
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0]
  })

  ipc.handle('extensions:panel-attach', async (event, input) => {
    const own = owner(event)
    const raw = object(input)
    const appearance = extensionAppearance(raw.appearance)
    const request = {
      extensionId: id(raw.extensionId),
      panelId: id(raw.panelId),
      ownerKind: raw.ownerKind === 'bot' ? 'bot' : raw.ownerKind === 'thread' ? 'thread' : (() => { throw new Error('Invalid extension request.') })(),
      ownerId: id(raw.ownerId, 512),
      windowId: own.manager.windowId,
      bindingEpoch: own.epoch,
      profileId: own.profileId
    }
    const grant = await daemon<ExtensionPanelAttachGrant>(own, EXTENSION_PANEL_DAEMON_METHODS.attach, request)
    const reject = () => void daemon(own, EXTENSION_PANEL_DAEMON_METHODS.detach, { leaseId: grant?.lease?.leaseId }).catch(() => undefined)
    if (!grant?.lease || grant.lease.extensionId !== request.extensionId || grant.lease.panelId !== request.panelId || grant.lease.ownerKind !== request.ownerKind || grant.lease.ownerId !== request.ownerId) {
      reject()
      throw new Error('The panel lease does not match the request.')
    }
    if (!current(own)) {
      reject()
      throw new Error('Profile changed while opening the panel.')
    }
    try {
      const mounted = await own.manager.mount(grant, { bindingEpoch: own.epoch, visible: raw.visible !== false, appearance })
      return { ...mounted, leaseId: grant.lease.leaseId, sessionKey: grant.lease.sessionKey, session: grant.session }
    } catch (error) {
      reject()
      if (error instanceof ExtensionPanelSlotsBusyError) return { busy: true }
      throw error
    }
  })
  ipc.handle('extensions:panel-detach', (event, input) => {
    const own = owner(event)
    own.manager.unmount(id(object(input).mountId))
  })
  ipc.handle('extensions:panel-visible', (event, input) => {
    const own = owner(event)
    const raw = object(input)
    if (typeof raw.visible !== 'boolean') throw new Error('Invalid extension request.')
    own.manager.setVisible(id(raw.mountId), raw.visible)
  })
  ipc.handle('extensions:panel-appearance', (event, input) => {
    const own = owner(event)
    const raw = object(input)
    own.manager.setAppearance(extensionAppearance(raw.appearance), raw.mountId === undefined ? undefined : id(raw.mountId))
  })

  // ---- Guest: narrow channels, checked against the live lease -------------------------------------------------------
  const icons = extensionIconMarkup()
  ipc.on(EXTENSION_GUEST_CHANNELS.bootstrap, (event) => {
    const found = extensionGuestMount(event)
    if (!found) {
      event.returnValue = { ok: false }
      return
    }
    const { mount } = found
    event.returnValue = {
      ok: true,
      sdkVersion: MOUSSE_EXTENSION_SDK_VERSION,
      session: mount.session,
      appearance: mount.appearance,
      icons,
      viewState: mount.viewState,
      snapshot: mount.snapshot,
      seq: mount.seq,
      media: mount.capabilities.media ? { scheme: EXTENSION_MEDIA_SCHEME, token: mount.leaseToken } : null
    }
  })

  /** The calling guest's mount, after the budget check; throws for anything else. */
  const guest = (event: IpcMainInvokeEvent) => {
    const found = extensionGuestMount(event)
    if (!found) throw new Error('This page is not an extension panel.')
    if (!found.owner.manager.allowCall(found.mount)) throw new Error('Too many panel requests.')
    if (!current(found.owner)) throw new Error('The panel is closing.')
    return found
  }
  /** The mount is still the live one after an await. */
  const live = ({ owner: own, mount }: { owner: Owner; mount: ExtensionPanelMount }) => {
    if (own.manager.get(mount.mountId) !== mount || !current(own)) throw new Error('The panel was closed.')
  }

  ipc.handle(EXTENSION_GUEST_CHANNELS.saveState, async (event, input) => {
    const found = guest(event)
    const state = boundedJson(input, EXTENSION_PANEL_SNAPSHOT_MAX_BYTES)
    await daemon(found.owner, EXTENSION_PANEL_DAEMON_METHODS.saveState, { leaseId: found.mount.lease.leaseId, state })
    found.mount.viewState = state
  })
  ipc.handle(EXTENSION_GUEST_CHANNELS.invokeTool, async (event, input) => {
    const found = guest(event)
    const raw = object(input)
    const args = raw.args === undefined ? {} : boundedJson(object(raw.args), 256 * 1024)
    // MMS applies the agent's own permission and bot fences, and refuses a mutating tool without a gesture.
    const result = await daemon(found.owner, EXTENSION_PANEL_DAEMON_METHODS.invokeTool, {
      leaseId: found.mount.lease.leaseId,
      serverId: id(raw.serverId, 128),
      toolName: id(raw.toolName, 128),
      args,
      userGesture: found.owner.manager.hasUserGesture(found.mount)
    })
    live(found)
    return result
  })
  ipc.handle(EXTENSION_GUEST_CHANNELS.pickFiles, async (event, input) => {
    const found = guest(event)
    if (!found.mount.capabilities.media) throw new Error('This panel may not open files.')
    if (!found.owner.manager.hasUserGesture(found.mount, true)) throw new Error('Choosing files needs a click in the panel.')
    const raw = input === undefined ? {} : object(input)
    const accept = Array.isArray(raw.accept) ? raw.accept.filter((entry): entry is string => typeof entry === 'string' && entry.length <= 64).slice(0, 32) : undefined
    const paths = await options.media.pickMediaFiles(found.owner.window, { accept, multiple: raw.multiple === true })
    if (!paths.length) return []
    live(found)
    const assets = await daemon<ExtensionMediaAssetRef[]>(found.owner, EXTENSION_PANEL_DAEMON_METHODS.registerMediaFiles, { leaseId: found.mount.lease.leaseId, paths })
    live(found)
    return (Array.isArray(assets) ? assets : []).map((asset) => ({
      assetId: id(asset.assetId, 128),
      name: String(asset.name).slice(0, 512),
      mimeType: String(asset.mimeType).slice(0, 128),
      size: Number(asset.size) || 0,
      url: `${EXTENSION_MEDIA_SCHEME}://${found.mount.leaseToken}/${encodeURIComponent(asset.assetId)}`
    }))
  })
  ipc.handle(EXTENSION_GUEST_CHANNELS.conversationInput, (event, input) => {
    const found = guest(event)
    if (typeof input !== 'string' || !input.trim() || input.length > 4000) throw new Error('Invalid conversation input.')
    if (!found.owner.manager.hasUserGesture(found.mount)) throw new Error('Offering a message needs a click in the panel.')
    const runtimeEvent: ExtensionPanelRuntimeEvent = {
      mountId: found.mount.mountId,
      extensionId: found.mount.lease.extensionId,
      panelId: found.mount.lease.panelId,
      sessionKey: found.mount.lease.sessionKey,
      type: 'conversation-input',
      text: input,
      ownerKind: found.mount.lease.ownerKind,
      ownerId: found.mount.lease.ownerId
    }
    found.owner.window.webContents.send(EXTENSION_RENDERER_EVENTS.panelRuntime, runtimeEvent)
    return { accepted: true }
  })
}

/**
 * The window's media reads go through its own MMS connection. Used by `src/main/index.ts` to build the one proxy.
 */
export function extensionMediaReader(gui: GuiMmsController) {
  return (params: { leaseId: string; assetId: string; offset: number; length: number }, lease: ExtensionPanelMediaLease): Promise<ExtensionMediaPiece> => {
    const own = owners.get(lease.ownerId)
    if (!own) return Promise.reject(new Error('The panel is closed.'))
    return gui.runWithSender(own.window.webContents, () => gui.request<ExtensionMediaPiece>(EXTENSION_PANEL_DAEMON_METHODS.readMediaPiece, params))
  }
}

/**
 * `extension.panelCommand` / `extension.panelEvent` on a window's own connection: straight to its mounted guests, and
 * to its page (which shows an `open`). Windows that do not host panels (the pill) get nothing.
 */
export function deliverExtensionConnectionEvent(
  senderId: number,
  event: { type: string; data: unknown },
  allowedWindows: () => Array<BrowserWindow | null>
): void {
  const win = allowedWindows().find((candidate) => candidate && !candidate.isDestroyed() && candidate.webContents.id === senderId)
  if (!win) return
  const own = owners.get(senderId)
  if (event.type === 'extension.panelEvent') {
    own?.manager.deliverEvent(event.data as ExtensionPanelEvent)
    win.webContents.send(EXTENSION_RENDERER_EVENTS.panelEvent, event.data)
  } else if (event.type === 'extension.panelCommand') {
    own?.manager.handleCommand(event.data as ExtensionPanelCommand)
    win.webContents.send(EXTENSION_RENDERER_EVENTS.panelCommand, event.data)
  }
}

/** For tests: forget every window's panels. */
export function resetExtensionPanelOwnersForTest(): void {
  for (const own of owners.values()) own.manager.destroy()
  owners.clear()
}
