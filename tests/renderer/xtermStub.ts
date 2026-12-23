/**
 * A stand-in for xterm and its addons, which draw on a canvas jsdom lacks. A test mocks each package with it
 * (`vi.mock('@xterm/xterm', () => import('./xtermStub'))`) and reads what reached each terminal in `xterms`.
 */
export interface StubTerminal {
  written: string[]
  /** How wide it was as each of `written` was drawn. */
  widths: number[]
  disposed: boolean
  focused: number
  /** The size it draws at, and that of its text. */
  shows: { cols: number; rows: number; font: number }
  /** Where it was opened: its view's wrapper. */
  wrapper?: HTMLElement
  /** What the person types, or the terminal answers. */
  input?: (data: string) => void
  /** Set by a test: what the terminal still has to draw, which waits here until the test runs it. */
  waiting?: Array<() => void>
}
export const xterms: StubTerminal[] = []
/** What `FitAddon` proposes at the usual text size; a view laid out at no size proposes nothing, or nonsense. */
export const fitSize: { current: { cols: number; rows: number } | undefined } = { current: { cols: 80, rows: 24 } }

interface StubAddon { activate?(terminal: unknown): void; dispose?(): void }

export class Terminal {
  readonly options: { fontSize: number }
  unicode = { activeVersion: '6' }
  private readonly record: StubTerminal
  private readonly addons: StubAddon[] = []
  private readonly osc = new Map<number, (data: string) => boolean>()
  parser = { registerOscHandler: (code: number, handler: (data: string) => boolean) => { this.osc.set(code, handler) } }
  constructor(options: { fontSize: number }) {
    const shows = { cols: 80, rows: 24, font: options.fontSize }
    this.record = { written: [], widths: [], disposed: false, focused: 0, shows }
    this.options = Object.defineProperty({ ...options }, 'fontSize', { get: () => shows.font, set: (size: number) => { shows.font = size } })
    xterms.push(this.record)
  }
  get rows() { return this.record.shows.rows }
  resize(cols: number, rows: number) { Object.assign(this.record.shows, { cols, rows }) }
  // As xterm does: an addon starts when loaded and ends with the terminal.
  loadAddon(addon: StubAddon) { this.addons.push(addon); addon.activate?.(this) }
  open(parent: HTMLElement) { this.record.wrapper = parent; parent.appendChild(document.createElement('div')).className = 'xterm' }
  onData(listener: (data: string) => void) { this.record.input = listener; return { dispose() {} } }
  attachCustomKeyEventHandler() {}
  focus() { this.record.focused++ }
  refresh() {}
  reset() { this.record.written.length = 0 }
  /** Draws, and answers a program that asks where the cursor is or uses the clipboard, as xterm does. */
  write(data: string, drawn?: () => void) {
    if (this.record.waiting) this.record.waiting.push(() => this.draw(data, drawn))
    else this.draw(data, drawn)
  }
  private draw(data: string, drawn?: () => void) {
    if (data) {
      this.record.written.push(data)
      this.record.widths.push(this.record.shows.cols)
    }
    if (data.includes('\u001b[6n')) this.record.input?.('\u001b[1;1R')
    for (const [, request] of data.matchAll(/\u001b\]52;(.*?)\u0007/gu)) this.osc.get(52)?.(request!)
    drawn?.()
  }
  dispose() { this.record.disposed = true; for (const addon of this.addons) addon.dispose?.() }
}
export class FitAddon {
  private terminal?: Terminal
  activate(terminal: Terminal) { this.terminal = terminal }
  fit() { const size = this.proposeDimensions(); if (size) this.terminal?.resize(size.cols, size.rows) }
  proposeDimensions() {
    const { current } = fitSize
    const fits = (count: number) => Math.floor(count * 13 / this.terminal!.options.fontSize)
    return current && { cols: fits(current.cols), rows: fits(current.rows) }
  }
}
export class Unicode11Addon {}
export class WebLinksAddon {}
/** No graphics context here: the terminal draws with page elements. */
export class WebglAddon { constructor() { throw new Error('no WebGL') } }
