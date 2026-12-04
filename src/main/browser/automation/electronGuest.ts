import { session as electronSession, type Debugger as ElectronDebugger, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import type { GuestCaptureHandle, GuestDebuggerHandle, GuestWebContentsHandle } from './guestHandle'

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

/** The window's mark on a watched tab's `<webview>`: its inactive-tab rule keeps that tab painted (`global.css`). */
export const CAPTURE_WATCHED_ATTRIBUTE = 'data-capture-watched'

/** Residency holds per guest, and the chain its window's marks are applied in. Kept for the guest's life. */
const residencyHolds = new WeakMap<WebContents, { count: number; applied: Promise<void> }>()

/** Watched guests per window, and the window's own throttling before the first of them. */
const embedderHolds = new WeakMap<WebContents, { count: number; previous: boolean }>()

/**
 * Keeps the window's own page compositing while any of its tabs is watched. A window hidden after it was shown stops
 * compositing, and a guest document committed after that never paints, so every later capture of it hangs, even with
 * the guest's own throttling off. The window stays hidden and unfocused. The last release restores its throttling.
 */
function holdEmbedderPainting(embedder: WebContents): () => void {
  const hold = embedderHolds.get(embedder)
  if (hold) hold.count += 1
  else {
    if (embedder.isDestroyed()) return () => {}
    const previous = embedder.getBackgroundThrottling()
    embedderHolds.set(embedder, { count: 1, previous })
    embedder.setBackgroundThrottling(false)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const current = embedderHolds.get(embedder)
    if (!current) return
    current.count -= 1
    if (current.count > 0) return
    embedderHolds.delete(embedder)
    if (!embedder.isDestroyed()) embedder.setBackgroundThrottling(current.previous)
  }
}

function captureHandle(contents: WebContents): GuestCaptureHandle {
  return {
    async captureHidden({ maxWidth, maxHeight, quality }) {
      // `stayHidden` reads the guest's own surface without telling its page it became visible or showing a window.
      const image = await contents.capturePage(undefined, { stayHidden: true })
      if (image.isEmpty()) return null
      const size = image.getSize()
      if (!(size.width > 0) || !(size.height > 0)) return null
      const scale = Math.min(1, maxWidth / size.width, maxHeight / size.height)
      const fitted = scale < 1
        ? image.resize({ width: Math.max(1, Math.floor(size.width * scale)), height: Math.max(1, Math.floor(size.height * scale)), quality: 'good' })
        : image
      const out = fitted.getSize()
      return { mediaType: 'image/jpeg', bytes: fitted.toJPEG(quality), width: out.width, height: out.height }
    },
    getBackgroundThrottling: () => contents.getBackgroundThrottling(),
    setBackgroundThrottling: (allowed) => { if (!contents.isDestroyed()) contents.setBackgroundThrottling(allowed) },
    async holdResidency() {
      const owner = contents.hostWebContents
      const guestId = contents.id
      // Taken before the first await, so it is in place by the time the first picture is requested.
      const releaseEmbedder = owner ? holdEmbedderPainting(owner) : () => {}
      const mark = (on: boolean) => owner && !owner.isDestroyed()
        ? owner.executeJavaScript(`(() => {
            const target = [...document.querySelectorAll('webview')].find(element => {
              try { return element.getWebContentsId() === ${guestId}; } catch { return false; }
            });
            if (!target) return false;
            ${on ? `target.setAttribute(${JSON.stringify(CAPTURE_WATCHED_ATTRIBUTE)}, '')` : `target.removeAttribute(${JSON.stringify(CAPTURE_WATCHED_ATTRIBUTE)})`};
            return true;
          })()`).then(Boolean, () => false)
        : Promise.resolve(false)
      let residency = residencyHolds.get(contents)
      if (!residency) {
        residency = { count: 0, applied: Promise.resolve() }
        residencyHolds.set(contents, residency)
      }
      const state = residency
      // One mark at a time, each set to what the holds want when it runs: a late release of an earlier hold cannot
      // clear the mark of a hold taken after it.
      const apply = () => {
        state.applied = state.applied.then(() => mark(state.count > 0)).then(() => undefined, () => undefined)
        return state.applied
      }
      state.count += 1
      await apply()
      let released = false
      return async () => {
        if (released) return
        released = true
        releaseEmbedder()
        state.count -= 1
        await apply()
      }
    },
    onDocumentChanged(listener) {
      const onStart = (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
        if (details?.isMainFrame && !details.isSameDocument) listener()
      }
      const onCommit = () => listener()
      contents.on('did-start-navigation', onStart as never)
      contents.on('did-navigate', onCommit)
      contents.on('render-process-gone', onCommit)
      return () => {
        try {
          contents.off('did-start-navigation', onStart as never)
          contents.off('did-navigate', onCommit)
          contents.off('render-process-gone', onCommit)
        } catch { /* already gone */ }
      }
    }
  }
}

class ElectronDebuggerAdapter implements GuestDebuggerHandle {
  constructor(private readonly debuggerRef: ElectronDebugger) {}

  attach(protocolVersion?: string): void {
    this.debuggerRef.attach(protocolVersion)
  }

  detach(): void {
    this.debuggerRef.detach()
  }

  isAttached(): boolean {
    return this.debuggerRef.isAttached()
  }

  sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    if (sessionId) return this.debuggerRef.sendCommand(method, commandParams, sessionId)
    return this.debuggerRef.sendCommand(method, commandParams)
  }

  on(event: 'message' | 'detach', listener: (...args: never[]) => void): void {
    this.debuggerRef.on(event as 'message', listener as never)
  }

  off(event: 'message' | 'detach', listener: (...args: never[]) => void): void {
    this.debuggerRef.off(event as 'message', listener as never)
  }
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
    debugger: new ElectronDebuggerAdapter(contents.debugger),
    acquireKeyboardFocus: (signal) => acquireKeyboardFocus(contents, signal),
    capture: captureHandle(contents),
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
      const onNav = (_event: unknown, url: string) => listener(url)
      const onInPage = (_event: unknown, url: string) => listener(url)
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
