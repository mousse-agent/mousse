import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { followXtermAppearance, getXtermTheme, xtermFont } from './xtermTheme'

/**
 * The one xterm a terminal tab shows, for a thread's terminals and a bot's alike: it is made with the app's font and
 * colours, follows them as they change, opens once in its own wrapper, fits to where it is shown and tells its shell
 * the size, and is disposed with its tab. Who owns the shell (a thread's `pty.*` or a bot's `pty.bot.*`) is the
 * caller's: it passes how keys and sizes reach the shell.
 */
export interface TerminalView {
  readonly terminal: Terminal
  /** The element the xterm draws in; callers place it (and show or hide it), never the xterm itself. */
  readonly wrapper: HTMLDivElement
  /** Puts the view in `host` and opens the xterm the first time; later moves only redraw it. */
  mount(host: HTMLElement): void
  /** Fits the xterm to its wrapper and tells the shell the new size; a no-op while it is not on the page. */
  fit(): void
  /** A new shell runs in this view (a restart): its size is told again on the next fit. */
  newShell(): void
  /** Focuses the xterm when it is on screen to use; never a hidden, inert or disposed one. */
  focus(): void
  write(data: string): void
  /** Ends the xterm and takes its wrapper off the page. */
  dispose(): void
  readonly disposed: boolean
}

export interface TerminalViewOptions {
  /** Keys typed into the xterm, for its shell. */
  onInput(data: string): void
  /** The size the xterm fits to, for its shell. */
  /** Answers false when no shell took the size (none runs yet): it is told again on the next fit. */
  onResize(cols: number, rows: number): boolean | void
  /** The panel's own surface shows through the xterm, whatever the theme's terminal colour. */
  transparent?: boolean
  /** Whether a font change should refit it now (a hidden view has no size and refits when shown). */
  refitOnAppearance?(): boolean
}

/** The smallest size worth giving a shell; a view laid out at no size proposes less, or nothing. */
const usable = (cols: number, rows: number): boolean =>
  Number.isFinite(cols) && Number.isFinite(rows) && cols >= 2 && rows >= 1

/**
 * Whether the view or anything holding it is not on screen to use: set not to show, `hidden`, or `inert` (a pane kept
 * mounted behind another keeps its layout but is inert, and takes no size or focus).
 */
export function offScreen(element: HTMLElement): boolean {
  if (!element.isConnected) return true
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.style.display === 'none' || node.hidden || node.inert || node.hasAttribute('inert')) return true
  }
  return false
}

const transparentTheme = () => ({ ...getXtermTheme(), background: '#00000000' })

/** How many views are open now: the resource count mounted tests read. */
let live = 0
export const liveTerminalViews = (): number => live

export function createTerminalView(options: TerminalViewOptions): TerminalView {
  const themeOf = options.transparent ? transparentTheme : getXtermTheme
  const terminal = new Terminal({ allowTransparency: true, cursorBlink: true, fontSize: 13, fontFamily: xtermFont(), theme: themeOf() })
  const fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  const wrapper = document.createElement('div')
  wrapper.className = 'xterm-wrapper'
  terminal.onData((data) => options.onInput(data))
  let opened = false
  let disposed = false
  /** The size last told to the shell; forgotten when a new shell starts in this view (`newShell`). */
  let sent: { cols: number; rows: number } | undefined
  live++

  const view: TerminalView = {
    terminal,
    wrapper,
    get disposed() { return disposed },
    mount(host) {
      if (disposed) return
      if (wrapper.parentElement !== host) host.appendChild(wrapper)
      if (!opened) {
        terminal.open(wrapper)
        opened = true
        followXtermAppearance(terminal, () => { if (options.refitOnAppearance?.() ?? true) view.fit() }, themeOf)
      } else terminal.refresh(0, terminal.rows - 1)
    },
    fit() {
      // A hidden or detached view has no size: fitting it would shrink the shell to nothing.
      if (disposed || !opened || offScreen(wrapper)) return
      const dims = fitAddon.proposeDimensions()
      if (!dims || !usable(dims.cols, dims.rows)) return
      fitAddon.fit()
      // The shell already has this size: telling it again is needless work on both ends.
      if (sent && sent.cols === dims.cols && sent.rows === dims.rows) return
      sent = options.onResize(dims.cols, dims.rows) === false ? undefined : { cols: dims.cols, rows: dims.rows }
    },
    newShell() {
      sent = undefined
    },
    focus() {
      if (!disposed && opened && !offScreen(wrapper)) terminal.focus()
    },
    write(data) {
      if (!disposed) terminal.write(data)
    },
    dispose() {
      if (disposed) return
      disposed = true
      live--
      terminal.dispose()
      wrapper.remove()
    }
  }
  return view
}

// ---------------------------------------------------------------------------------------------------------------
// One listener for every terminal's output and end: each view names the shell it shows, by shell id.

export interface PtySink {
  data(data: string): void
  exit(agentId: string): void
}

const sinks = new Map<string, PtySink>()
let unlisten: (() => void) | undefined

/** Sends shell `ptyId`'s output and end to `sink` until the returned function is called. */
export function routePty(ptyId: string, sink: PtySink): () => void {
  sinks.set(ptyId, sink)
  if (!unlisten) {
    const offData = window.mousse.pty.onData(({ ptyId: id, data }) => sinks.get(id)?.data(data))
    const offExit = window.mousse.pty.onExit(({ ptyId: id, agentId }) => sinks.get(id)?.exit(agentId))
    unlisten = () => { offData(); offExit(); unlisten = undefined }
  }
  return () => {
    if (sinks.get(ptyId) !== sink) return
    sinks.delete(ptyId)
    if (!sinks.size) unlisten?.()
  }
}

/** How many shells are routed and whether the shared listener is on: the resource counts mounted tests read. */
export const ptyRoutes = (): { routes: number; listening: boolean } => ({ routes: sinks.size, listening: Boolean(unlisten) })
