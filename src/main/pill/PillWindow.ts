import { BrowserWindow, screen, type Point, type Rectangle, type WebFrameMain } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_PILL_SETTINGS, PILL_BEAD_SIZE, STOP_MEETING_RECORDING_MESSAGE, type PillAction, type PillContentBounds, type PillPosition, type PillSettings, type PillSizeRequest } from '../../shared/pill'
import { attachWindowWebContentsRecovery } from '../windowResume'
import type { WindowRoles } from '../windows/windowRoles'
import { contentInPage, defaultPillPosition, pillLayoutKey, placePill, requestInWindow } from './pillPlacement'
import { rememberWindowsForeground } from './windowsForeground'

interface PillWindowOptions {
  windows: WindowRoles
  showOnReady?: boolean
  settings(): PillSettings
  isMeetingRecording(sender: BrowserWindow['webContents']): Promise<boolean>
  savePosition(layout: string, position: PillPosition): Promise<unknown>
  onVisibilityChanged?(): void
  onClosed(): void
}

const sameBounds = (a: Rectangle, b: Rectangle): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/**
 * At a fractional scale (Linux X11 at 150%, Windows at 125%) bounds go to device pixels and back, so the window can
 * report its origin up to one DIP away from the bounds main set. Such a move is main's own, not a drag.
 */
const ROUNDING_DIP = 1
const sameOrigin = (a: Rectangle, b: Rectangle): boolean =>
  Math.abs(a.x - b.x) <= ROUNDING_DIP && Math.abs(a.y - b.y) <= ROUNDING_DIP

export class PillWindow {
  readonly window: BrowserWindow
  private readonly rendererUrl: string
  private size: PillSizeRequest
  private layout: string
  private placement: ReturnType<typeof placePill>
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private movedTo: PillPosition | undefined
  /** While the face is dragged: where the cursor holds the bead, from the bead's top left, in DIPs. */
  private grab: { x: number; y: number } | undefined
  private restoreFocus: (() => void) | undefined
  private readyToShow = false
  private showOnReady: boolean
  private rendererLoaded = false
  private readonly pendingMessages: (['pill:action', PillAction] | ['pill:hideRefused', string])[] = []
  private pendingToggle?: Promise<void>
  private recordingRevision = 0

  constructor(private readonly options: PillWindowOptions) {
    this.showOnReady = options.showOnReady ?? true
    const beadSize = PILL_BEAD_SIZE[options.settings().size ?? DEFAULT_PILL_SETTINGS.size]
    this.size = { layout: 'bead', width: beadSize, height: beadSize, beadSize }
    this.layout = pillLayoutKey(screen.getAllDisplays())
    this.placement = this.place(this.savedPosition())
    const win = this.window = new BrowserWindow({
      ...this.placement.bounds,
      title: 'Mousse pill',
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: process.platform === 'linux',
      // X11 window managers use the toolbar hint for taskbar and pager visibility.
      ...(process.platform === 'linux' ? { type: 'toolbar' } : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.mjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        enableBlinkFeatures: 'SharedArrayBuffer'
      }
    })
    options.windows.register(win, 'pill')
    win.setAlwaysOnTop(true, 'screen-saver')
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    } else {
      win.removeMenu()
    }
    screen.on('display-added', this.onDisplaysChanged)
    screen.on('display-removed', this.onDisplaysChanged)
    screen.on('display-metrics-changed', this.onDisplaysChanged)
    win.on('move', this.onMove)
    win.on('blur', () => {
      this.restoreFocus = undefined
    })
    if (options.onVisibilityChanged) {
      win.on('show', options.onVisibilityChanged)
      win.on('hide', options.onVisibilityChanged)
    }
    win.on('closed', () => {
      this.saveMove()
      screen.removeListener('display-added', this.onDisplaysChanged)
      screen.removeListener('display-removed', this.onDisplaysChanged)
      screen.removeListener('display-metrics-changed', this.onDisplaysChanged)
      options.onClosed()
    })
    win.once('ready-to-show', () => {
      this.readyToShow = true
      if (this.showOnReady) win.showInactive()
    })
    win.webContents.on('did-finish-load', () => {
      this.rendererLoaded = true
      for (const [channel, value] of this.pendingMessages.splice(0)) win.webContents.send(channel, value)
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    const devUrl = process.env.ELECTRON_RENDERER_URL
    const target = {
      devUrl: devUrl ? new URL('pill.html', devUrl).href : undefined,
      prodFile: join(__dirname, '../renderer/pill.html')
    }
    this.rendererUrl = target.devUrl ?? pathToFileURL(target.prodFile).href
    attachWindowWebContentsRecovery(win, target)
    const load = target.devUrl ? win.loadURL(target.devUrl) : win.loadFile(target.prodFile)
    void load.catch((error: unknown) => {
      if (win.isDestroyed()) return
      console.error('Pill window could not load:', error)
      win.destroy()
    })
  }

  ownsRendererFrame(frame: WebFrameMain): boolean {
    return !this.window.isDestroyed() && frame === this.window.webContents.mainFrame && frame.url === this.rendererUrl
  }

  /** `size` is in the page's CSS pixels; the window and the saved position are in DIPs. */
  resize(size: PillSizeRequest): PillContentBounds {
    // A face drag saves once, when it ends; meanwhile the bead stays where the cursor has it.
    if (!this.grab) this.saveMove()
    const zoom = this.window.webContents.getZoomFactor()
    this.size = requestInWindow(size, zoom)
    this.reposition((this.grab && this.movedTo) || this.placement.position)
    return contentInPage(this.placement.content, zoom)
  }

  /**
   * The person pressed the bot's face and moved past the click threshold: from here the window follows the pointer
   * (`dragMove`) until `dragEnd`. The page asks for this rather than using a native drag region, so the face can be both
   * a button and a handle. `pointer` is the pointer's screen point from the page's event, in the page's CSS pixels:
   * under Xwayland, `screen.getCursorScreenPoint()` stays where it was while the button is held.
   */
  dragStart(pointer: Point): void {
    if (this.window.isDestroyed()) return
    this.saveMove()
    const cursor = this.inDips(pointer)
    const { bounds, content } = this.placement
    this.grab = { x: cursor.x - bounds.x - content.beadX, y: cursor.y - bounds.y - content.beadY }
  }

  dragMove(pointer: Point): void {
    if (!this.grab || this.window.isDestroyed()) return
    const cursor = this.inDips(pointer)
    const { bounds, content } = this.placement
    this.movedTo = { x: Math.round(cursor.x - this.grab.x), y: Math.round(cursor.y - this.grab.y) }
    // The placed size, not the window's: at a fractional scale the window can read back a DIP larger.
    this.window.setBounds({ x: this.movedTo.x - content.beadX, y: this.movedTo.y - content.beadY, width: bounds.width, height: bounds.height })
  }

  /** Ends a drag: the bead stays on a screen and its place is saved, as after a native drag. Returns the window. */
  dragEnd(): PillContentBounds {
    this.grab = undefined
    this.saveMove()
    return contentInPage(this.placement.content, this.window.webContents.getZoomFactor())
  }

  private inDips(pointer: Point): Point {
    const zoom = this.window.webContents.getZoomFactor()
    return { x: pointer.x * zoom, y: pointer.y * zoom }
  }

  destroy(): void {
    this.focusForTyping(false)
    this.window.destroy()
  }

  dispatchAction(action: PillAction): void {
    if (action === 'toggle-pill') this.toggleVisibility(() => this.send('pill:action', action))
    else this.send('pill:action', action)
  }

  notifyHideRefused(message = STOP_MEETING_RECORDING_MESSAGE): void {
    this.send('pill:hideRefused', message)
  }

  recordingStarted(): void {
    // A recording can start while a hide request is crossing the daemon connection.
    this.recordingRevision++
    if (!(this.readyToShow ? this.window.isVisible() : this.showOnReady)) this.show()
  }

  private send(...message: ['pill:action', PillAction] | ['pill:hideRefused', string]): void {
    if (this.window.isDestroyed()) return
    const contents = this.window.webContents
    if (this.rendererLoaded && !contents.isLoadingMainFrame()) contents.send(message[0], message[1])
    else this.pendingMessages.push(message)
  }

  toggleVisibility(onToggled?: () => void): void {
    const toggle = () => {
      if (this.window.isDestroyed()) return
      if (this.readyToShow ? this.window.isVisible() : this.showOnReady)
        return this.hide().then(hidden => { if (hidden) onToggled?.() })
      this.show()
      onToggled?.()
    }
    const pending = this.pendingToggle ? this.pendingToggle.then(toggle) : toggle()
    if (!pending) return
    this.pendingToggle = pending
    void pending.finally(() => {
      if (this.pendingToggle === pending) this.pendingToggle = undefined
    })
  }

  private show(): void {
    if (this.readyToShow) this.window.showInactive()
    else this.showOnReady = true
  }

  private async hide(): Promise<boolean> {
    const revision = this.recordingRevision
    try {
      if (await this.options.isMeetingRecording(this.window.webContents) || revision !== this.recordingRevision) {
        this.notifyHideRefused()
        return false
      }
    } catch (error) {
      console.error('Could not check whether a meeting is recording:', error)
      this.notifyHideRefused('Could not check whether a meeting is recording. You can still quit Mousse.')
      return false
    }
    if (this.window.isDestroyed()) return false
    this.showOnReady = false
    if (this.readyToShow) {
      this.restoreTypingFocus()
      this.window.hide()
      this.setTypingFocusable(false)
    }
    return true
  }

  focusForTyping(typing: boolean): boolean {
    const win = this.window
    if (typing) {
      if (process.platform !== 'linux' && !win.isFocused()) {
        const previous = BrowserWindow.getFocusedWindow()
        const restoreForeground = process.platform === 'win32' ? rememberWindowsForeground() : undefined
        this.restoreFocus = () => {
          if (!restoreForeground?.() && previous && !previous.isDestroyed()) previous.focus()
        }
      }
      this.setTypingFocusable(true)
      win.focus()
      return win.isFocused()
    }
    this.restoreTypingFocus()
    // Hiding a pill that still has focus lets the system activate another
    // window before the bead comes back without activating.
    const needsHide = win.isFocused()
    if (needsHide) win.hide()
    this.setTypingFocusable(false)
    if (needsHide) win.showInactive()
    return true
  }

  private restoreTypingFocus(): void {
    if (this.window.isFocused()) this.restoreFocus?.()
    this.restoreFocus = undefined
  }

  private setTypingFocusable(focusable: boolean): void {
    // Electron only supports changing focusability on Windows and macOS.
    if (process.platform === 'linux') return
    this.window.setFocusable(focusable)
    // On Windows, Electron changes taskbar visibility along with focusability.
    if (process.platform === 'win32') this.window.setSkipTaskbar(true)
  }

  private savedPosition(): PillPosition {
    return this.options.settings().position?.[this.layout] ??
      defaultPillPosition(screen.getPrimaryDisplay().workArea, this.size.beadSize)
  }

  private place(position: PillPosition) {
    return placePill(position, this.size, screen.getAllDisplays().map(({ workArea }) => workArea))
  }

  private reposition(position: PillPosition): void {
    this.placement = this.place(position)
    if (!sameBounds(this.window.getBounds(), this.placement.bounds)) this.window.setBounds(this.placement.bounds)
  }

  private onDisplaysChanged = (): void => {
    this.saveMove()
    const layout = pillLayoutKey(screen.getAllDisplays())
    const position = layout === this.layout ? this.placement.position : this.options.settings().position?.[layout]
    this.layout = layout
    this.reposition(position ?? this.placement.position)
  }

  private onMove = (): void => {
    // A face drag saves once, when it ends.
    if (this.window.isDestroyed() || this.grab) return
    const bounds = this.window.getBounds()
    const { content, bounds: expected } = this.placement
    // A drag moves the window without resizing it; only a moved origin can be one.
    if (sameOrigin(bounds, expected)) {
      this.movedTo = undefined
      clearTimeout(this.saveTimer)
      return
    }
    this.movedTo = { x: bounds.x + content.beadX, y: bounds.y + content.beadY }
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.saveMove(), 200)
  }

  private saveMove(): void {
    clearTimeout(this.saveTimer)
    const position = this.movedTo
    this.movedTo = undefined
    if (!position) return
    if (!this.window.isDestroyed()) this.reposition(position)
    const saved = this.window.isDestroyed() ? position : this.placement.position
    void this.options.savePosition(this.layout, saved).catch((error: unknown) => {
      console.error('Pill position could not be saved:', error)
    })
  }
}
