/**
 * The preload of an extension side-panel guest (`<webview src="mousse-ext://…">`). It runs sandboxed and context
 * isolated, and exposes exactly `window.mousseExtension` (`MousseExtensionPanelApi`, frozen): no `window.mousse`, no
 * Node, no raw IPC. Main checks every call against the guest's live lease, frame and address.
 *
 * Built as its own CommonJS file (`out/preload/extensionPanelGuest.cjs`): sandboxed preloads cannot load ES modules,
 * so this file imports nothing but `electron` (and types).
 */
import { contextBridge, ipcRenderer } from 'electron'
import { disableGuestWebRtc, GUEST_WEBRTC_GLOBALS } from './extensionGuestWebRtc'
import type {
  MousseExtensionAppearance,
  MousseExtensionEventSubscription,
  MousseExtensionMediaPickOptions,
  MousseExtensionMediaPickResult,
  MousseExtensionPanelApi,
  MousseExtensionPanelEventMessage,
  MousseExtensionSessionInfo,
  MousseExtensionToolResult
} from '../shared/extensions/sdk'

interface Bootstrap {
  ok: boolean
  sdkVersion: number
  session: MousseExtensionSessionInfo
  appearance: MousseExtensionAppearance
  icons: Record<string, string>
  viewState?: unknown
  snapshot?: unknown
  seq: number
  media: { scheme: string; token: string } | null
}

// Before anything else, and whether or not the bootstrap succeeds: the page's scripts must never see WebRTC.
try {
  contextBridge.executeInMainWorld({ func: disableGuestWebRtc, args: [undefined, [...GUEST_WEBRTC_GLOBALS]] })
} catch (error) {
  console.error('Could not disable WebRTC in the extension panel', error)
}

const boot = ipcRenderer.sendSync('ext-guest:bootstrap') as Bootstrap | undefined

if (boot?.ok) {
  let appearance = boot.appearance
  let viewState = boot.viewState
  let snapshot = boot.snapshot
  let seq = boot.seq
  const appearanceListeners = new Set<(value: MousseExtensionAppearance) => void>()
  const eventListeners = new Set<(event: MousseExtensionPanelEventMessage) => void>()
  const snapshotListeners = new Set<(snapshot: unknown, seq: number) => void>()
  const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T))
  const call = (listener: () => void) => {
    try {
      listener()
    } catch (error) {
      console.error(error)
    }
  }
  const subscription = <T>(set: Set<T>, listener: T): MousseExtensionEventSubscription => {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    set.add(listener)
    return Object.freeze({ dispose: () => void set.delete(listener) })
  }

  ipcRenderer.on('ext-guest:appearance', (_event, value: MousseExtensionAppearance) => {
    appearance = value
    for (const listener of appearanceListeners) call(() => listener(clone(value)))
  })
  ipcRenderer.on('ext-guest:event', (_event, message: { seq: number; event: string; payload?: unknown; snapshot?: unknown }) => {
    if (!message || typeof message.seq !== 'number' || message.seq <= seq) return
    seq = message.seq
    const event: MousseExtensionPanelEventMessage = { seq: message.seq, event: message.event, ...(message.payload === undefined ? {} : { payload: message.payload }) }
    for (const listener of eventListeners) call(() => listener(clone(event)))
    if (message.snapshot !== undefined) {
      snapshot = message.snapshot
      for (const listener of snapshotListeners) call(() => listener(clone(snapshot), seq))
    }
  })

  const icon = (name: string, options?: { size?: number }): string | undefined => {
    const body = typeof name === 'string' && Object.hasOwn(boot.icons, name) ? boot.icons[name] : undefined
    if (body === undefined) return undefined
    const size = Number.isFinite(options?.size) && options!.size! > 0 && options!.size! <= 512 ? options!.size! : 16
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true">${body}</svg>`
  }

  const api: MousseExtensionPanelApi = {
    sdkVersion: boot.sdkVersion,
    session: Object.freeze(clone(boot.session)),
    appearance: Object.freeze({
      get: () => clone(appearance),
      onChange: (listener: (value: MousseExtensionAppearance) => void) => subscription(appearanceListeners, listener)
    }),
    icons: Object.freeze({ svg: icon }),
    state: Object.freeze({
      getState: async <T = unknown>() => clone(viewState) as T | undefined,
      setState: async (value: unknown) => {
        await ipcRenderer.invoke('ext-guest:save-state', value)
        viewState = clone(value)
      }
    }),
    events: Object.freeze({
      onEvent: (listener: (event: MousseExtensionPanelEventMessage) => void) => subscription(eventListeners, listener),
      onSnapshot: (listener: (value: unknown, at: number) => void) => {
        const handle = subscription(snapshotListeners, listener)
        if (snapshot !== undefined) queueMicrotask(() => snapshotListeners.has(listener) && call(() => listener(clone(snapshot), seq)))
        return handle
      }
    }),
    invokeTool: (serverId: string, toolName: string, args?: Record<string, unknown>) =>
      ipcRenderer.invoke('ext-guest:invoke-tool', { serverId, toolName, args }) as Promise<MousseExtensionToolResult>,
    media: Object.freeze({
      resolveUrl: async (assetId: string) =>
        boot.media && typeof assetId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(assetId)
          ? `${boot.media.scheme}://${boot.media.token}/${assetId}`
          : undefined,
      pickFiles: (options?: MousseExtensionMediaPickOptions) =>
        ipcRenderer.invoke('ext-guest:pick-files', options === undefined ? undefined : { accept: options.accept, multiple: options.multiple }) as Promise<MousseExtensionMediaPickResult[]>
    }),
    conversation: Object.freeze({
      requestConversationInput: (text: string) => ipcRenderer.invoke('ext-guest:conversation-input', text) as Promise<{ accepted: boolean }>
    })
  }
  contextBridge.exposeInMainWorld('mousseExtension', Object.freeze(api))
}
