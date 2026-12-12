import type { BrowserWindow, Event as ElectronEvent, Input, Rectangle, WebContents } from 'electron'

/**
 * A file shown full screen fills the display, not only the window: the window goes full screen while the file does,
 * and comes back as it was (its bounds, maximized or not, focused or not). A window already full screen stays so, and
 * is left so. Where the system never makes the window full screen (some window managers, a display-less test), the
 * window takes the display's bounds instead, and gets its own back.
 *
 * The window says when to start and stop (`set`); the window is told to stop (`window:file-full-screen-exit`) when
 * full screen ends another way (the system's own control, a window manager key), and when Escape is pressed in a frame
 * of the page (an HTML preview's sandboxed frame), which never passes its keys to the page.
 */

export type FileFullScreenWindow = Pick<BrowserWindow,
  'isDestroyed' | 'isFullScreen' | 'setFullScreen' | 'isFullScreenable' | 'setFullScreenable' | 'isMaximized' | 'maximize' | 'unmaximize' |
  'getBounds' | 'getNormalBounds' | 'setBounds' | 'isFocused' | 'focus' | 'once' | 'on' | 'removeListener'> & {
  webContents: Pick<WebContents, 'id' | 'on' | 'once' | 'send' | 'isDestroyed'> & { readonly focusedFrame?: unknown; readonly mainFrame?: unknown }
}

/** How a session filled the display: the system's full screen, the display's bounds, or nothing (already full screen). */
type Mode = 'os' | 'bounds' | 'kept'

interface Session {
  mode: Mode
  bounds: Rectangle
  /** A maximized window's own size, for when it is not maximized. */
  normalBounds: Rectangle
  maximized: boolean
  focused: boolean
  fullScreenable: boolean
}

export interface FileFullScreenOptions {
  /** The bounds of the display the window is on. */
  displayBounds(bounds: Rectangle): Rectangle
  /** How long to wait for the system to enter or leave full screen. */
  settleMs?: number
}

export interface FileFullScreen {
  set(on: boolean): Promise<void>
  /** Whether a file is full screen now. */
  readonly active: boolean
}

const controllers = new Map<number, FileFullScreen>()

/** The controller of the window whose page sent a request. */
export const fileFullScreenFor = (webContentsId: number): FileFullScreen | undefined => controllers.get(webContentsId)

/** Waits for one of the window's events, or `ms`, whichever comes first. */
function settled(win: FileFullScreenWindow, event: 'enter-full-screen' | 'leave-full-screen', ms: number, done: () => boolean): Promise<void> {
  if (done()) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      win.removeListener(event as 'enter-full-screen', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    win.once(event as 'enter-full-screen', finish)
  })
}

export function attachFileFullScreen(win: FileFullScreenWindow, options: FileFullScreenOptions): FileFullScreen {
  const settleMs = options.settleMs ?? 1500
  const contents = win.webContents
  const id = contents.id
  let session: Session | null = null
  /** The window itself is changing its state: its own full screen events are ours. */
  let changing = false
  let queue: Promise<void> = Promise.resolve()

  const tellPageToStop = () => {
    if (!contents.isDestroyed()) contents.send('window:file-full-screen-exit')
  }

  const restore = (from: Session) => {
    if (win.isDestroyed()) return
    if (from.maximized) {
      win.setBounds(from.normalBounds)
      win.maximize()
    } else win.setBounds(from.bounds)
    if (!from.fullScreenable) win.setFullScreenable(false)
    if (from.focused && !win.isFocused()) win.focus()
  }

  const enter = async () => {
    if (session || win.isDestroyed()) return
    const base = { bounds: win.getBounds(), normalBounds: win.getNormalBounds(), maximized: win.isMaximized(), focused: win.isFocused(), fullScreenable: win.isFullScreenable() }
    if (win.isFullScreen()) {
      session = { mode: 'kept', ...base }
      return
    }
    session = { mode: 'os', ...base }
    changing = true
    try {
      if (!base.fullScreenable) win.setFullScreenable(true)
      win.setFullScreen(true)
      await settled(win, 'enter-full-screen', settleMs, () => win.isFullScreen())
      if (win.isDestroyed() || !session) return
      if (!win.isFullScreen()) {
        // The system kept the window as it was: it takes the display's bounds itself.
        session.mode = 'bounds'
        if (!base.fullScreenable) win.setFullScreenable(false)
        if (base.maximized) win.unmaximize()
        win.setBounds(options.displayBounds(base.bounds))
      }
    } finally {
      changing = false
    }
  }

  const exit = async () => {
    const from = session
    if (!from || win.isDestroyed()) {
      session = null
      return
    }
    session = null
    if (from.mode === 'kept') return
    changing = true
    try {
      if (from.mode === 'os' && win.isFullScreen()) {
        win.setFullScreen(false)
        await settled(win, 'leave-full-screen', settleMs, () => !win.isFullScreen())
      }
      restore(from)
    } finally {
      changing = false
    }
  }

  const controller: FileFullScreen = {
    set(on) {
      queue = queue.then(on ? enter : exit, on ? enter : exit)
      return queue
    },
    get active() { return session !== null }
  }

  // Full screen ended another way while a file was full screen: the page stops showing it so, and the window's
  // bounds and full screen setting are its own again.
  win.on('leave-full-screen', () => {
    if (changing || !session || session.mode === 'bounds') return
    const from = session
    session = null
    // A window that was full screen before the file was is left as the person just made it.
    if (from.mode === 'os') restore(from)
    tellPageToStop()
  })

  // Escape in a frame of the page (a sandboxed HTML preview has no scripts and keeps its keys): the page never hears
  // it, so it is taken here. Escape in the page's own fields and players is theirs, as everywhere.
  contents.on('before-input-event', (event: ElectronEvent, input: Input) => {
    if (!session || input.type !== 'keyDown' || input.key !== 'Escape' || input.control || input.meta || input.alt || input.shift) return
    const frame = contents.focusedFrame
    if (!frame || frame === contents.mainFrame) return
    event.preventDefault()
    tellPageToStop()
  })

  // A page that loads again, or is gone, leaves no file full screen.
  const reset = () => { void controller.set(false) }
  contents.on('did-start-navigation', (details: { isMainFrame: boolean; isSameDocument: boolean }) => { if (details.isMainFrame && !details.isSameDocument) reset() })
  contents.on('render-process-gone', reset)
  controllers.set(id, controller)
  contents.once('destroyed', () => controllers.delete(id))
  return controller
}
