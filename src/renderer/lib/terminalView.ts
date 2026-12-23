import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import type { PtyOutput } from '../../shared/types'
import { followXtermAppearance, getXtermTheme, xtermFont } from './xtermTheme'
import { handleTerminalKey, terminalFiles, writeClipboard } from './terminalInput'

export interface TerminalSize {
  cols: number
  rows: number
}

/** The shell a view shows. Who owns it (a thread's `pty.*` or a bot's `pty.bot.*`) is the caller's. */
export interface TerminalShell {
  ptyId: string
  /** The size it was started with; none for one found running, which is told the view's. */
  size?: TerminalSize
  write(data: string): Promise<void>
  /** `use`: the person uses the shell on this screen, which it then has the size of. */
  resize(cols: number, rows: number, use: boolean): Promise<void>
  outputSince(afterSequence: number): Promise<PtyOutput>
  /** Its first output reached the view. */
  onOutput?(): void
  onExit(): void
}

/**
 * The one xterm a terminal tab shows, for a thread's terminals and a bot's alike: it is made with the app's font and
 * colours, follows them as they change, opens once in its own wrapper, fits to where it is shown and tells its shell
 * the size, and is disposed with its tab.
 */
export interface TerminalView {
  /** The element the xterm draws in; callers place it (and show or hide it), never the xterm itself. */
  readonly wrapper: HTMLDivElement
  /** Puts the view in `host` and opens the xterm the first time; later moves only redraw it. */
  mount(host: HTMLElement): void
  /** Fits the xterm to its wrapper and tells the shell the new size; a no-op while it is not on the page. */
  fit(): void
  /** The size a shell started now should have. */
  size(): TerminalSize
  /**
   * Shows `shell`: what it printed so far, then what it prints. One started for this view (`size`) runs on it from its
   * first character; one found running (a remounted panel, another computer's) is only shown what came before.
   */
  connect(shell: TerminalShell): void
  /** Stops showing its shell, which goes on. What is on screen stays. */
  disconnect(): void
  /** Clears the screen for the next shell. */
  reset(): void
  /** Focuses the xterm when it is on screen to use; never a hidden, inert or disposed one. */
  focus(): void
  /** Ends the xterm and takes its wrapper off the page. */
  dispose(): void
  readonly disposed: boolean
}

export interface TerminalViewOptions {
  /** The panel's own surface shows through the xterm, whatever the theme's terminal colour. */
  transparent?: boolean
  /** Whether a font change should refit it now (a hidden view has no size and refits when shown). */
  refitOnAppearance?(): boolean
  /** Whether its shell runs on this computer, so a file dropped on it can be named by its path here. */
  takesFiles(): boolean
}

/** What a shell gets when its view is not laid out yet. */
const DEFAULT_SIZE: TerminalSize = { cols: 120, rows: 30 }
/** What a terminal sends without a person's doing: answers to a program, that it has the focus, and where the mouse is. */
const BY_ITSELF = /^\u001b(\[[?>]?[\d;]*(\$y|[cnRtIO])|\[<35;|[\]P][\d>])/u
/** The start of what a program is told of the mouse. */
const MOUSE = '\u001b[<'
/** How many lines a terminal keeps to scroll back to. */
const SCROLLBACK_LINES = 10_000
const FONT_SIZE = 13
/** The output says that this screen has the shell now at most so long after the answer to its asking. */
const TAKES_MS = 500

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
  const mac = window.mousse.platform === 'darwin'
  const wrapper = document.createElement('div')
  wrapper.className = 'xterm-wrapper'
  // A web address, or a link a program drew (OSC 8), opens in the person's browser. The address shows on hover: a drawn
  // link's text may say anything.
  const link = {
    activate: (event: MouseEvent, url: string) => { if (mac ? event.metaKey : event.ctrlKey) window.open(url, '_blank', 'noopener,noreferrer') },
    hover: (_event: MouseEvent, url: string) => { wrapper.title = `${url}\n${mac ? 'Cmd' : 'Ctrl'}+click to open` },
    leave: () => wrapper.removeAttribute('title')
  }
  const terminal = new Terminal({
    allowProposedApi: true,
    allowTransparency: true,
    cursorBlink: true,
    fontSize: FONT_SIZE,
    fontFamily: xtermFont(),
    linkHandler: link,
    macOptionClickForcesSelection: true,
    minimumContrastRatio: 4.5,
    scrollback: SCROLLBACK_LINES,
    theme: themeOf()
  })
  const fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  terminal.loadAddon(new WebLinksAddon(link.activate, link))
  // Emoji and other wide characters take the two cells programs expect.
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'

  let opened = false
  let disposed = false
  let shell: TerminalShell | undefined
  let unroute: (() => void) | undefined
  /** The size this view last gave the shell. */
  let told: TerminalSize | undefined
  /** The shell is in use on this computer, not on another screen of it (a phone), as of the output drawn so far. */
  let inUse = true
  /** The size programs draw for while another screen is in use, as of the output drawn so far. */
  let theirs: TerminalSize | undefined
  /** The same once it is shown: all of it, in smaller text where it must. */
  let other: TerminalSize | undefined
  /** The last time this screen asked for the shell, until it has it: it does not turn small for that moment. */
  let taking: object | undefined
  /** The click going on only takes the shell back: its program hears of neither half. */
  let ignored = false
  /** How many writes of old output are still being drawn. */
  let replaying = 0
  live++

  // Old output holds what programs asked the terminal then (its colours, where the cursor is) and what they put on the
  // clipboard. Shown again, it answers and copies nothing: an answer now would be typed into the shell.
  terminal.onData((data) => {
    // While another screen is in use, that one answers programs: a second answer would be taken for typing.
    if (replaying || (!inUse && BY_ITSELF.test(data)) || (ignored && data.startsWith(MOUSE))) return
    // Typing into a terminal that has exited fails on every key; that is expected, not an error.
    void shell?.write(data).catch(() => {})
  })
  terminal.attachCustomKeyEventHandler((event) => handleTerminalKey(event, terminal, window.mousse.platform))
  terminal.parser.registerOscHandler(52, (data) => {
    if (!replaying && wrapper.contains(document.activeElement)) writeClipboard(data)
    return true
  })
  terminalFiles(wrapper, terminal, window.mousse.platform, options.takesFiles)

  /** Makes the text small enough for all of another screen's size to show where `room` fits at the usual one. */
  const shrink = (to: TerminalSize, room: TerminalSize): void => {
    let font = Math.max(1, Math.floor(FONT_SIZE * Math.min(1, room.cols / to.cols, room.rows / to.rows) * 2) / 2)
    let fits: TerminalSize | undefined
    // A character's size is rounded, so the first guess may be too large.
    do {
      terminal.options.fontSize = font
      fits = fitAddon.proposeDimensions()
      font -= 0.5
    } while (font >= 1 && fits && (fits.cols < to.cols || fits.rows < to.rows))
  }

  /** What fits here at the usual text size, which it then has while the shell is in use here. */
  const propose = (): TerminalSize | undefined => {
    // A hidden or detached view has no size: fitting it would shrink the shell to nothing.
    if (disposed || !opened || offScreen(wrapper)) return undefined
    terminal.options.fontSize = FONT_SIZE
    const size = fitAddon.proposeDimensions()
    if (!size || !usable(size.cols, size.rows)) return undefined
    if (other) shrink(other, size)
    else fitAddon.fit()
    return size
  }

  /** The shell has one size, that of the screen in use: this one's from now on with `use`, and else when it is the one. */
  const tellSize = (use: boolean): void => {
    const size = propose()
    // The shell already has this size: telling it again is needless work on both ends.
    if (!size || !shell || (!use && told?.cols === size.cols && told.rows === size.rows)) return
    told = size
    // The terminal may already have exited; a failed resize needs no report.
    const answer = shell.resize(size.cols, size.rows, use).catch(() => {})
    if (!use) return
    const take = taking = {}
    // Refused, it shows the other screen's size after all.
    void answer.then(() => setTimeout(() => {
      if (taking !== take || disposed) return
      taking = undefined
      terminal.write('', () => { if (theirs) follow(false, theirs) })
    }, TAKES_MS))
  }

  /** The shell is used here, or on another screen, and has this size: it is shown at that, or at its own again. */
  const follow = (here: boolean | undefined, size: TerminalSize | undefined): void => {
    const was = other
    inUse = here !== false
    if (inUse) taking = undefined
    theirs = inUse ? undefined : size ?? theirs
    if (!theirs || other || !taking) other = theirs
    // Out of sight it cannot be fitted, and has the shell's size all the same.
    const shows = other ?? (offScreen(wrapper) ? size : undefined)
    if (shows) terminal.resize(shows.cols, shows.rows)
    // In use as before it has its size: measured again after each answer, it could go back and forth by a column.
    if (!here || was) view.fit()
  }

  // A click counts once it is over: a program told of the button before the new size and of its release after it reads
  // the two as a drag.
  const use = (): void => { if (!inUse) tellSize(true) }
  for (const event of ['click', 'wheel', 'keydown', 'beforeinput', 'paste', 'drop']) wrapper.addEventListener(event, use, true)
  wrapper.addEventListener('mousedown', () => {
    ignored = !inUse
    // After the terminal has told its program of the release.
    window.addEventListener('mouseup', () => setTimeout(() => { ignored = false }), { capture: true, once: true })
  }, true)

  const view: TerminalView = {
    wrapper,
    get disposed() { return disposed },
    mount(host) {
      if (disposed) return
      if (wrapper.parentElement !== host) host.appendChild(wrapper)
      if (opened) return terminal.refresh(0, terminal.rows - 1)
      terminal.open(wrapper)
      opened = true
      // Draws lines, blocks and boxes to fill their cells; without a graphics context xterm draws with page elements.
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => { webgl.dispose(); terminal.options.letterSpacing = 0; view.fit() })
        terminal.loadAddon(webgl)
        // It rounds a character's width down to whole pixels, which squeezes the letters: give the pixel back.
        terminal.options.letterSpacing = 1
      } catch { /* drawn with page elements */ }
      followXtermAppearance(terminal, () => { if (options.refitOnAppearance?.() ?? true) view.fit() }, themeOf)
    },
    fit: () => tellSize(false),
    size: () => propose() ?? DEFAULT_SIZE,
    connect(next) {
      view.disconnect()
      if (disposed) return
      shell = next
      told = next.size
      inUse = true
      theirs = other = taking = undefined
      /** What arrived before the output so far was read; none once it is shown. */
      let early: Array<() => void> | undefined = []
      let ended = false
      let printed = false
      /** The newest chunk that is shown. Another computer may send older ones again. */
      let shown = 0
      const show = (data: string) => {
        terminal.write(data)
        if (printed) return
        printed = true
        next.onOutput?.()
      }
      const replay = (data: string) => {
        replaying++
        terminal.write(data, () => { replaying-- })
      }
      const showChunk = (chunk: PtyChunk) => {
        if (chunk.sequence <= shown) return
        // Of several chunks at once, only those not shown yet.
        const fresh = chunk.pieces?.slice(shown - chunk.sequence).reduce((sum, length) => sum + length, 0) ?? chunk.data.length
        shown = chunk.sequence
        if (chunk.replay) replay(`\x1bc${chunk.data}`)
        else show(chunk.data.slice(chunk.data.length - fresh))
      }
      // Done in its place in the output: what programs printed before is drawn at the size it was printed for, and what
      // they asked then is for the screen used then to answer.
      const inPlace = (step: () => void) => terminal.write('', () => { if (shell === next) step() })
      const inOrder = (step: () => void) => { if (early) early.push(step); else step() }
      unroute = routePty(next.ptyId, {
        data: (chunk) => inOrder(() => showChunk(chunk)),
        exit: () => { if (early) ended = true; else next.onExit() },
        used: (here, size) => {
          // The shell's computer may have forgotten this screen, as after a long absence.
          if (here === undefined || (!here && inUse)) told = undefined
          inOrder(() => inPlace(() => follow(here, size)))
        }
      })
      void next.outputSince(0).catch(() => undefined).then((past) => {
        if (shell !== next || !early) return
        const data = past?.scrollback ?? past?.chunks.map((chunk) => chunk.data).join('') ?? ''
        const size = past?.size
        if (size) inPlace(() => terminal.resize(size.cols, size.rows))
        if (data && next.size) show(data)
        else if (data) replay(data)
        inPlace(() => { follow(past?.here, size); view.fit() })
        shown = past?.sequence ?? 0
        const waiting = early
        early = undefined
        for (const step of waiting) step()
        if (ended) next.onExit()
      })
      tellSize(!next.size)
    },
    disconnect() {
      unroute?.()
      unroute = undefined
      shell = undefined
    },
    reset: () => terminal.reset(),
    focus() {
      if (!disposed && opened && !offScreen(wrapper)) terminal.focus()
    },
    dispose() {
      if (disposed) return
      view.disconnect()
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

interface PtyChunk {
  data: string
  sequence: number
  pieces?: number[]
  replay?: boolean
}

interface PtySink {
  data(chunk: PtyChunk): void
  exit(): void
  used(here: boolean | undefined, size: TerminalSize | undefined): void
}

const sinks = new Map<string, PtySink>()
let unlisten: (() => void) | undefined

/** Sends shell `ptyId`'s output and end to `sink` until the returned function is called. */
function routePty(ptyId: string, sink: PtySink): () => void {
  sinks.set(ptyId, sink)
  if (!unlisten) {
    const offData = window.mousse.pty.onData((chunk) => sinks.get(chunk.ptyId)?.data(chunk))
    const offExit = window.mousse.pty.onExit(({ ptyId: id }) => sinks.get(id)?.exit())
    const offUsed = window.mousse.pty.onUsed(({ ptyId: id, here, size }) => sinks.get(id)?.used(here, size))
    unlisten = () => { offData(); offExit(); offUsed(); unlisten = undefined }
  }
  return () => {
    if (sinks.get(ptyId) !== sink) return
    sinks.delete(ptyId)
    if (!sinks.size) unlisten?.()
  }
}

/** How many shells are routed and whether the shared listener is on: the resource counts mounted tests read. */
export const ptyRoutes = (): { routes: number; listening: boolean } => ({ routes: sinks.size, listening: Boolean(unlisten) })
