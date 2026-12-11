import { randomUUID } from 'node:crypto'
import { BrowserWindow, WebContentsView, type HandlerDetails, type Rectangle, type WebContents, type WindowOpenHandlerResponse } from 'electron'
import { WINDOW_RESIZE_BORDER } from '../../shared/windowResize'
import type {
  InAppBrowserPopupCommand,
  InAppBrowserPopupEvent,
  InAppBrowserPopupFailure,
  InAppBrowserPopupView
} from '../../shared/browser/inApp'
import { markWebContentsRole } from '../diagnostics/webContentsRoles'
import { browserPopupDecision, isAllowedBrowserPopupUrl } from './browserPolicy'
import { BROWSER_GUEST_FRAMES } from './browserGuestPreload'

/** The window's channel for popup tabs (`InAppBrowserPopupEvent`). */
export const BROWSER_POPUP_CHANNEL = 'browser:popup'

/** Where a popup's page is drawn: a view over its window's content (`windowPopupFrame`; tests pass fakes). */
export interface PopupFrame {
  /** Shows the page at `bounds`, in the window's DIP. */
  show(bounds: Rectangle): void
  hide(): void
  /** Gives the page the keyboard, only while its window is the one in use. */
  focus(): void
  remove(): void
}

export interface BrowserPopupTabsOptions {
  /** Hosts a popup's page in the window whose renderer is `owner`. Null: that window is gone. */
  frame(owner: WebContents, page: WebContents): PopupFrame | null
  /** Readies a popup's page as the window's tabs are: shortcuts, the remote proxy retry, agents' access to it. */
  preparePage?(page: WebContents, owner: WebContents): void
  /** Hands a mail, phone or message address to the computer's own app. */
  openExternal(url: string): Promise<void>
  /** How long a window has to place a new popup before it closes: a window that found no opener tab never does. */
  claimTimeoutMs?: number
  now?: () => number
}

interface Popup {
  readonly id: string
  readonly owner: WebContents
  readonly page: WebContents
  readonly frame: PopupFrame
  placed: boolean
  focused: boolean
  failure?: InAppBrowserPopupFailure
  claimTimer?: ReturnType<typeof setTimeout>
  gone: boolean
}

/** A page may hand one address to the computer's apps per second, so a page cannot open a mail draft in a loop. */
const EXTERNAL_OPEN_GAP_MS = 1_000
const DEFAULT_CLAIM_TIMEOUT_MS = 15_000

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: 'browser_binding_invalid' })
}

function finite(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) invalid('Invalid popup view')
  return value
}

/**
 * Keeps the native view inside the window's content, clear of Linux's resize border at an edge: a view paints above the
 * window's own page, so one at the edge would take the border's drag.
 */
export function nativeViewBounds(win: BrowserWindow, bounds: Rectangle): Rectangle {
  const content = win.isDestroyed() ? null : win.getContentBounds()
  const inset = process.platform === 'linux' && !win.isDestroyed() && !win.isMaximized() && !win.isFullScreen() ? WINDOW_RESIZE_BORDER : 0
  const maxWidth = Math.max(0, (content?.width ?? bounds.x + bounds.width) - inset)
  const maxHeight = Math.max(0, (content?.height ?? bounds.y + bounds.height) - inset)
  const x = Math.min(maxWidth, Math.max(inset, Math.round(bounds.x)))
  const y = Math.min(maxHeight, Math.max(inset, Math.round(bounds.y)))
  const right = Math.min(maxWidth, Math.max(x, Math.round(bounds.x + bounds.width)))
  const bottom = Math.min(maxHeight, Math.max(y, Math.round(bounds.y + bounds.height)))
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) }
}

/** The production frame: a `WebContentsView` that adopts the page Chromium made, laid over the owner's window. */
export function windowPopupFrame(owner: WebContents, page: WebContents): PopupFrame | null {
  const win = BrowserWindow.fromWebContents(owner)
  if (!win || win.isDestroyed()) return null
  const view = new WebContentsView({ webContents: page })
  view.setVisible(false)
  win.contentView.addChildView(view)
  markWebContentsRole(page, 'browser', () => view.getBounds(), () => view.getVisible())
  const live = () => !win.isDestroyed() && !page.isDestroyed()
  return {
    show(bounds) {
      if (!live()) return
      view.setBounds(nativeViewBounds(win, bounds))
      view.setVisible(true)
    },
    hide() {
      if (!live()) return
      // A hidden page keeps no keyboard: it goes back to the window's own page.
      if (page.isFocused() && !owner.isDestroyed()) owner.focus()
      view.setVisible(false)
    },
    focus() {
      if (live() && win.isFocused()) page.focus()
    },
    remove() {
      if (!win.isDestroyed()) win.contentView.removeChildView(view)
    }
  }
}

/**
 * New windows of the in-app browser's pages (`browserPopupDecision` says which way each goes). A sign-in popup (a
 * window with window features), a blank one or a form posted to a new window stays the page Chromium made for it, so
 * `window.opener`, `postMessage` and the form's body hold: the window shows it as a popup tab right after its opener,
 * a view main lays over the panel where the window places it, and its `window.close()` closes the tab. A link to a new
 * tab is refused here and opens as an ordinary tab after its opener; a mail, phone or message address goes to the
 * computer's own app. No browser page ever gets a window of its own.
 */
export class BrowserPopupTabs {
  private readonly popups = new Map<string, Popup>()
  private readonly owners = new WeakSet<WebContents>()
  private readonly lastExternal = new WeakMap<WebContents, number>()

  constructor(private readonly options: BrowserPopupTabsOptions) {}

  /** Makes the new windows of `page`, a browser page of the window whose renderer is `owner`, its tabs. */
  attach(page: WebContents, owner: WebContents): void {
    this.watchOwner(owner)
    page.setWindowOpenHandler((details) => this.decide(page, owner, details))
  }

  /** The window placed a popup tab's page (or took it off screen). */
  setView(owner: WebContents, input: InAppBrowserPopupView): void {
    const popup = this.popupOf(owner, input?.popupId)
    const bounds = input.bounds
    popup.placed = true
    if (popup.claimTimer) { clearTimeout(popup.claimTimer); popup.claimTimer = undefined }
    if (bounds === null) {
      popup.frame.hide()
      return
    }
    if (!bounds || typeof bounds !== 'object') invalid('Invalid popup view')
    const zoom = owner.isDestroyed() ? 1 : owner.getZoomFactor() || 1
    const x = finite(bounds.x, -100_000, 100_000), y = finite(bounds.y, -100_000, 100_000)
    const width = finite(bounds.width, 0, 100_000), height = finite(bounds.height, 0, 100_000)
    // The window measures in its own CSS pixels; the view is placed in DIP.
    popup.frame.show({ x: Math.round(x * zoom), y: Math.round(y * zoom), width: Math.round(width * zoom), height: Math.round(height * zoom) })
    // A sign-in popup is where the person goes next.
    if (!popup.focused) { popup.focused = true; popup.frame.focus() }
  }

  command(owner: WebContents, input: InAppBrowserPopupCommand): void {
    const popup = this.popupOf(owner, input?.popupId)
    const page = popup.page
    switch (input.command) {
      case 'back': if (page.navigationHistory.canGoBack()) page.navigationHistory.goBack(); return
      case 'forward': if (page.navigationHistory.canGoForward()) page.navigationHistory.goForward(); return
      case 'reload': page.reload(); return
      case 'reloadIgnoringCache': page.reloadIgnoringCache(); return
      case 'stop': page.stop(); return
      case 'devtools': page.openDevTools({ mode: 'detach' }); return
      case 'zoom': page.setZoomFactor(finite(input.factor, 0.25, 5)); return
      case 'navigate': {
        if (typeof input.url !== 'string' || !isAllowedBrowserPopupUrl(input.url)) invalid('Unsupported navigation URL')
        // A page that fails to open reports it as the popup's failure.
        void page.loadURL(input.url).catch(() => {})
        return
      }
      default: invalid('Invalid popup command')
    }
  }

  /** The popup's tab closed, or unloaded: its page closes. */
  close(owner: WebContents, popupId: string): void {
    const popup = this.popups.get(typeof popupId === 'string' ? popupId : '')
    // Already gone (it closed itself meanwhile): nothing left to close.
    if (!popup) return
    if (popup.owner !== owner) invalid('Browser popup belongs to another window')
    this.closePage(popup)
  }

  /** Every popup of the window (its page reloaded or went away): their tabs load their addresses anew. */
  closeAll(owner: WebContents): void {
    for (const popup of [...this.popups.values()]) if (popup.owner === owner) this.closePage(popup)
  }

  /** Test and diagnostics view: the live popups of a window. */
  popupIds(owner: WebContents): string[] {
    return [...this.popups.values()].filter((popup) => popup.owner === owner).map((popup) => popup.id)
  }

  private decide(opener: WebContents, owner: WebContents, details: HandlerDetails): WindowOpenHandlerResponse {
    const decision = browserPopupDecision(details)
    if (decision.kind === 'external') {
      this.openExternal(opener, decision.url)
      return { action: 'deny' }
    }
    if (decision.kind === 'deny' || owner.isDestroyed()) return { action: 'deny' }
    if (decision.kind === 'tab') {
      // Refused before Chromium makes a page, so the address is asked for once, by the tab's own page.
      this.send(owner, { kind: 'open-url', openerWebContentsId: opener.id, url: details.url, ...(decision.background ? { background: true as const } : {}) })
      return { action: 'deny' }
    }
    if (decision.kind === 'same-tab') {
      setTimeout(() => {
        if (!opener.isDestroyed()) void opener.loadURL(details.url, { httpReferrer: details.referrer }).catch(() => {})
      }, 0)
      return { action: 'deny' }
    }
    return {
      action: 'allow',
      // Its tab stays when its opener's closes, as a browser's does.
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, ...BROWSER_GUEST_FRAMES }
      },
      createWindow: (options) => {
        const page = (options as { webContents?: WebContents }).webContents
        if (!page) {
          // Chromium made no page for it: an ordinary tab opens the address.
          this.send(owner, { kind: 'open-url', openerWebContentsId: opener.id, url: details.url })
          return undefined as unknown as WebContents
        }
        this.adopt(opener, owner, page, details.url)
        return page
      }
    }
  }

  private adopt(opener: WebContents, owner: WebContents, page: WebContents, url: string): void {
    let frame: PopupFrame | null = null
    try { frame = this.options.frame(owner, page) } catch { frame = null }
    if (!frame) {
      page.close()
      return
    }
    const popup: Popup = { id: `popup_${randomUUID()}`, owner, page, frame, placed: false, focused: false, gone: false }
    this.popups.set(popup.id, popup)
    this.attach(page, owner)
    try { this.options.preparePage?.(page, owner) } catch { /* Agents just do not see it. */ }
    const emit = () => this.emitState(popup)
    page.on('did-start-loading', emit)
    page.on('did-stop-loading', emit)
    page.on('did-navigate', () => { popup.failure = undefined; emit() })
    page.on('did-navigate-in-page', (_event, _url, isMainFrame) => { if (isMainFrame) emit() })
    page.on('page-title-updated', emit)
    page.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return
      popup.failure = { url: validatedURL, errorCode, errorDescription }
      emit()
    })
    page.once('destroyed', () => this.forget(popup))
    const timeout = this.options.claimTimeoutMs ?? DEFAULT_CLAIM_TIMEOUT_MS
    popup.claimTimer = setTimeout(() => { if (!popup.placed) this.closePage(popup) }, timeout)
    popup.claimTimer.unref?.()
    this.send(owner, { kind: 'opened', popupId: popup.id, openerWebContentsId: opener.id, webContentsId: page.id, url })
  }

  private emitState(popup: Popup): void {
    if (popup.gone || popup.page.isDestroyed()) return
    const page = popup.page
    this.send(popup.owner, {
      kind: 'state', popupId: popup.id, url: page.getURL() || 'about:blank', title: page.getTitle(),
      canGoBack: page.navigationHistory.canGoBack(), canGoForward: page.navigationHistory.canGoForward(), loading: page.isLoading(),
      ...(popup.failure ? { failure: popup.failure } : {})
    })
  }

  private closePage(popup: Popup): void {
    if (popup.page.isDestroyed()) { this.forget(popup); return }
    popup.page.close()
    // A page that waits for nothing is destroyed at once; one that takes a moment is forgotten when it goes.
    if (popup.page.isDestroyed()) this.forget(popup)
  }

  private forget(popup: Popup): void {
    if (popup.gone) return
    popup.gone = true
    if (popup.claimTimer) clearTimeout(popup.claimTimer)
    this.popups.delete(popup.id)
    try { popup.frame.remove() } catch { /* its window is gone */ }
    this.send(popup.owner, { kind: 'closed', popupId: popup.id })
  }

  private popupOf(owner: WebContents, popupId: unknown): Popup {
    const popup = typeof popupId === 'string' ? this.popups.get(popupId) : undefined
    if (!popup || popup.gone) invalid('Browser popup is unavailable')
    if (popup.owner !== owner) invalid('Browser popup belongs to another window')
    return popup
  }

  private openExternal(opener: WebContents, url: string): void {
    const now = (this.options.now ?? Date.now)()
    const last = this.lastExternal.get(opener)
    if (last !== undefined && now - last < EXTERNAL_OPEN_GAP_MS) return
    this.lastExternal.set(opener, now)
    void this.options.openExternal(url).catch((error) => console.warn('[browser] could not open an address in its app:', error))
  }

  private watchOwner(owner: WebContents): void {
    if (this.owners.has(owner)) return
    this.owners.add(owner)
    // The window's page reloaded: its tabs and their pages started over, and popups load anew as ordinary tabs.
    owner.on('did-navigate', () => this.closeAll(owner))
    owner.on('render-process-gone', () => this.closeAll(owner))
    owner.once('destroyed', () => this.closeAll(owner))
  }

  private send(owner: WebContents, event: InAppBrowserPopupEvent): void {
    if (!owner.isDestroyed()) owner.send(BROWSER_POPUP_CHANNEL, event)
  }
}
