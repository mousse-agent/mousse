/**
 * A stand-in for xterm and its addons, which draw on a canvas jsdom lacks. A test mocks each package with it
 * (`vi.mock('@xterm/xterm', () => import('./xtermStub'))`) and reads what reached each terminal in `xterms`.
 */
export interface StubTerminal {
  written: string[]
  disposed: boolean
  focused: number
  /** Where it was opened: its view's wrapper. */
  wrapper?: HTMLElement
  /** What the person types, or the terminal answers. */
  input?: (data: string) => void
  /** Set by a test: what the terminal still has to draw, which waits here until the test runs it. */
  waiting?: Array<() => void>
}
export const xterms: StubTerminal[] = []
/** What `FitAddon` proposes; a view laid out at no size proposes nothing, or nonsense. */
export const fitSize: { current: { cols: number; rows: number } | undefined } = { current: { cols: 80, rows: 24 } }

interface StubAddon { activate?(terminal: unknown): void; dispose?(): void }

export class Terminal {
  rows = 24
  options = {}
  unicode = { activeVersion: '6' }
  private readonly record: StubTerminal = { written: [], disposed: false, focused: 0 }
  private readonly addons: StubAddon[] = []
  private readonly osc = new Map<number, (data: string) => boolean>()
  parser = { registerOscHandler: (code: number, handler: (data: string) => boolean) => { this.osc.set(code, handler) } }
  constructor() { xterms.push(this.record) }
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
    if (data) this.record.written.push(data)
    if (data.includes('\u001b[6n')) this.record.input?.('\u001b[1;1R')
    for (const [, request] of data.matchAll(/\u001b\]52;(.*?)\u0007/gu)) this.osc.get(52)?.(request!)
    drawn?.()
  }
  dispose() { this.record.disposed = true; for (const addon of this.addons) addon.dispose?.() }
}
export class FitAddon { fit() {} proposeDimensions() { return fitSize.current } }
export class Unicode11Addon {}
export class WebLinksAddon {}
/** No graphics context here: the terminal draws with page elements. */
export class WebglAddon { constructor() { throw new Error('no WebGL') } }
