import { BrowserWindow, nativeImage, session as electronSession, type Debugger as ElectronDebugger, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { checkTabCommand } from './debuggerFence'
import type { GuestDebuggerHandle, GuestWebContentsHandle } from './guestHandle'

// Two owned guests may share one embedder. Keep its focus routing exclusive for
// the entire keyboard action, including asynchronous native input settlement.
const keyboardOwners = new WeakMap<WebContents, Promise<void>>()

async function acquireKeyboardFocus(contents: WebContents, signal: AbortSignal) {
  const owner = contents.hostWebContents
  const guestId = contents.id
  if (!owner || owner.isDestroyed()) throw new Error('Attached guest has no live embedder')
  const previous = keyboardOwners.get(owner) ?? Promise.resolve()
  let unlock!: () => void
  const reservation = new Promise<void>((resolve) => { unlock = resolve })
  keyboardOwners.set(owner, reservation)
  const token = randomUUID()
  const check = () => { if (signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' }) }
  const evaluate = (body: string) => owner.executeJavaScript(`(() => { const key = Symbol.for('mousse.attached.keyboardFocus'); const token = ${JSON.stringify(token)}; ${body} })()`)
  try {
    await previous
    check()
    await evaluate(`
      const target = [...document.querySelectorAll('webview')].find(element => {
        try { return element.getWebContentsId() === ${guestId}; } catch { return false; }
      });
      if (!target) throw new Error('Owned webview is no longer attached');
      window[key] = { token, target, previous: document.activeElement };
    `)
    check()
  } catch (error) {
    if (!owner.isDestroyed()) await evaluate('if (window[key]?.token === token) delete window[key];').catch(() => undefined)
    unlock()
    if (keyboardOwners.get(owner) === reservation) keyboardOwners.delete(owner)
    throw error
  }
  let released = false
  return {
    async focus() {
      check()
      await evaluate(`
        const state = window[key];
        if (state?.token !== token || !state.target.isConnected || state.target.getWebContentsId() !== ${guestId}) throw new Error('Owned keyboard focus scope expired');
        state.target.focus({ preventScroll: true });
        if (document.activeElement !== state.target) throw new Error('Owned webview cannot receive keyboard input');
      `)
      check()
    },
    async release(restore: boolean) {
      if (released) return
      released = true
      try {
        if (!owner.isDestroyed()) await evaluate(`
          const state = window[key];
          if (state?.token !== token) return;
          delete window[key];
          let sameGuest = false;
          try { sameGuest = state.target.isConnected && state.target.getWebContentsId() === ${guestId}; } catch { /* guest is gone: treat as a different guest */ }
          if (${restore} && sameGuest && document.activeElement === state.target) {
            state.target.blur();
            if (state.previous?.isConnected) state.previous.focus?.({ preventScroll: true });
          }
        `)
      } finally {
        unlock()
        if (keyboardOwners.get(owner) === reservation) keyboardOwners.delete(owner)
      }
    }
  }
}

// Holds that keep a page painting while out of sight (`holdBackgroundPainting`), counted per page: an agent's turn and
// its screenshots can overlap, and throttling comes back only when the last one lets go.
const paintingHolds = new WeakMap<WebContents, number>()

/** Turns background throttling off for `contents` until every hold taken on it is released. */
export function holdBackgroundPainting(contents: WebContents): () => void {
  const held = paintingHolds.get(contents) ?? 0
  paintingHolds.set(contents, held + 1)
  if (held === 0) {
    try { contents.setBackgroundThrottling(false) } catch { /* already gone */ }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (paintingHolds.get(contents) ?? 1) - 1
    if (left > 0) { paintingHolds.set(contents, left); return }
    paintingHolds.delete(contents)
    try { if (!contents.isDestroyed()) contents.setBackgroundThrottling(true) } catch { /* already gone */ }
  }
}

/**
 * Debuggers attached only to take a still picture of the tab (`captureGuestThumbnail`). They never stand in an agent's
 * way: such a debugger reads as free, and a session attaching takes it over (the picture is given up).
 */
const pictureDebuggers = new WeakSet<ElectronDebugger>()

/**
 * A small still picture of an in-app tab, as JPEG. A webview's own `capturePage` comes back black, so the picture is the
 * page's (`Page.captureScreenshot`), over the debugger a session of the tab already holds, or one borrowed for the
 * picture alone when none does. A tab out of sight is not drawn: its picture never comes, and after `timeoutMs` there is
 * none.
 */
export async function captureGuestThumbnail(contents: WebContents, maxWidth: number, timeoutMs: number): Promise<{ data: string; width: number; height: number } | null> {
  const tab = tabDebugger(contents)
  let giveBack: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const releasePainting = holdBackgroundPainting(contents)
  try {
    giveBack = tab.borrowForPicture()
    try { contents.invalidate?.() } catch { /* already gone */ }
    const shot = await Promise.race([
      // PNG: a page that sets no background is see-through, which JPEG turns black.
      tab.sendCommand('Page.captureScreenshot', { format: 'png' }) as Promise<{ data?: string }>,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.() })
    ])
    if (!shot?.data) return null
    let image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'))
    if (image.isEmpty()) return null
    if (image.getSize().width > maxWidth) image = image.resize({ width: maxWidth, quality: 'good' })
    // A tall, narrow tab (the side panel's) shows its top, at most 16:10, as the preview's frame is wide.
    const scaled = image.getSize()
    const top = Math.round(scaled.width * 10 / 16)
    if (scaled.height > top) image = image.crop({ x: 0, y: 0, width: scaled.width, height: top })
    const { width, height } = image.getSize()
    // Laid on white, as a browser draws a page that sets no background (the bitmap's colours are premultiplied).
    const pixels = image.toBitmap()
    for (let at = 0; at + 3 < pixels.length; at += 4) {
      const clear = 255 - pixels[at + 3]!
      if (clear === 0) continue
      pixels[at] = Math.min(255, pixels[at]! + clear)
      pixels[at + 1] = Math.min(255, pixels[at + 1]! + clear)
      pixels[at + 2] = Math.min(255, pixels[at + 2]! + clear)
      pixels[at + 3] = 255
    }
    const flat = nativeImage.createFromBitmap(pixels, { width, height })
    return { data: flat.toJPEG(70).toString('base64'), width, height }
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
    releasePainting()
    giveBack?.()
  }
}

/**
 * An in-app tab's debugger as Mousse uses it, and the only way to it: every command passes the fence
 * (`checkTabCommand`) before Chromium sees it, as Electron's own debugger of a page reaches far past the page.
 */
class ElectronDebuggerAdapter implements GuestDebuggerHandle {
  constructor(private readonly contents: WebContents, private readonly debuggerRef: ElectronDebugger) {}

  attach(protocolVersion?: string): void {
    // A debugger borrowed for a picture gives way to the session.
    if (pictureDebuggers.has(this.debuggerRef)) {
      pictureDebuggers.delete(this.debuggerRef)
      try { this.debuggerRef.detach() } catch { /* already detached */ }
    }
    this.debuggerRef.attach(protocolVersion)
  }

  detach(): void {
    this.debuggerRef.detach()
  }

  isAttached(): boolean {
    return this.debuggerRef.isAttached() && !pictureDebuggers.has(this.debuggerRef)
  }

  sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    try { checkTabCommand(method, commandParams, sessionId) } catch (error) { return Promise.reject(error) }
    if (sessionId) return this.debuggerRef.sendCommand(method, commandParams, sessionId)
    return this.debuggerRef.sendCommand(method, commandParams)
  }

  /**
   * The debugger for one still picture (`captureGuestThumbnail`): attached for it alone when nothing holds it. The
   * returned release lets it go again, unless a session took it over meanwhile.
   */
  borrowForPicture(): () => void {
    const ref = this.debuggerRef
    if (ref.isAttached()) return () => undefined
    ref.attach('1.3')
    pictureDebuggers.add(ref)
    return () => {
      if (!pictureDebuggers.has(ref)) return
      pictureDebuggers.delete(ref)
      try { if (!this.contents.isDestroyed() && ref.isAttached()) ref.detach() } catch { /* already gone */ }
    }
  }

  on(event: 'message' | 'detach', listener: (...args: never[]) => void): void {
    this.debuggerRef.on(event as 'message', listener as never)
  }

  off(event: 'message' | 'detach', listener: (...args: never[]) => void): void {
    this.debuggerRef.off(event as 'message', listener as never)
  }
}

const tabDebuggers = new WeakMap<WebContents, ElectronDebuggerAdapter>()

/** The tab's one adapter: the only place Mousse reads Electron's own debugger of a page. */
function tabDebugger(contents: WebContents): ElectronDebuggerAdapter {
  let adapter = tabDebuggers.get(contents)
  if (!adapter) {
    adapter = new ElectronDebuggerAdapter(contents, contents.debugger)
    tabDebuggers.set(contents, adapter)
  }
  return adapter
}

export function wrapElectronWebContents(contents: WebContents): GuestWebContentsHandle {
  return {
    nativeId: contents.id,
    isDestroyed: () => {
      try {
        return contents.isDestroyed()
      } catch {
        return true
      }
    },
    getURL: () => {
      try {
        return contents.getURL()
      } catch {
        return ''
      }
    },
    getTitle: () => {
      try {
        return contents.getTitle()
      } catch {
        return ''
      }
    },
    reload: () => contents.reload(),
    hostWebContents: () => {
      try {
        const host = contents.hostWebContents
        return host && !host.isDestroyed() ? wrapElectronWebContents(host) : null
      } catch {
        return null
      }
    },
    session: {
      matchesPartition(expected: string) {
        try {
          return contents.session === electronSession.fromPartition(expected)
        } catch {
          return false
        }
      }
    },
    debugger: tabDebugger(contents),
    windowVisible: () => {
      try {
        const host = contents.hostWebContents
        const window = host && !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null
        return !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
      } catch {
        return false
      }
    },
    holdBackgroundPainting: () => holdBackgroundPainting(contents),
    invalidate: () => {
      try { if (!contents.isDestroyed()) contents.invalidate() } catch { /* already gone */ }
    },
    acquireKeyboardFocus: (signal) => acquireKeyboardFocus(contents, signal),
    onDestroyed(listener) {
      const onDestroyed = () => listener()
      contents.once('destroyed', onDestroyed)
      return () => {
        try {
          contents.off('destroyed', onDestroyed)
        } catch { /* already gone */ }
      }
    },
    onNavigated(listener) {
      const onNav = (_event: unknown, url: string) => listener(url, false)
      // Only the main frame's own hash or history change keeps its document; a subframe's leaves the page as it is.
      const onInPage = (_event: unknown, url: string, isMainFrame?: boolean) => { if (isMainFrame !== false) listener(url, true) }
      contents.on('did-navigate', onNav)
      contents.on('did-navigate-in-page', onInPage)
      return () => {
        try {
          contents.off('did-navigate', onNav)
          contents.off('did-navigate-in-page', onInPage)
        } catch { /* already gone */ }
      }
    },
    onUserInput(listener) {
      // Keys before the page sees them; clicks, wheels and touches as they are sent to it. Never a script in the page.
      const onKey = (_event: unknown, input: { type?: string }) => { if (input?.type === 'keyDown' || input?.type === 'rawKeyDown') listener('key') }
      const onInput = (_event: unknown, input: { type?: string }) => {
        const type = input?.type
        if (type === 'mouseDown' || type === 'touchStart') listener('pointer')
        else if (type === 'mouseWheel' || type === 'gestureScrollBegin') listener('wheel')
      }
      contents.on('before-input-event', onKey)
      contents.on('input-event', onInput)
      return () => {
        try {
          contents.off('before-input-event', onKey)
          contents.off('input-event', onInput)
        } catch { /* already gone */ }
      }
    },
    onUserNavigation(listener) {
      // A navigation a frame started is the page's own (a redirect, or a link the person's click already counted).
      const onStart = (details: { isMainFrame?: boolean; isSameDocument?: boolean; initiator?: unknown }) => {
        if (details?.isMainFrame && !details.isSameDocument && !details.initiator) listener()
      }
      contents.on('did-start-navigation', onStart as never)
      return () => {
        try { contents.off('did-start-navigation', onStart as never) } catch { /* already gone */ }
      }
    },
    executeJavaScript<T = unknown>(code: string): Promise<T> {
      return contents.executeJavaScript(code) as Promise<T>
    }
  }
}
