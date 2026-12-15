import type { CdpTransport } from '../cdp/transport'
import { fail } from '../errors'

/** What `waitForStillPage` saw. */
export interface StillPage {
  /** Something in the document scrolled while it waited. */
  scrolled: boolean
  /** It drew a frame with nothing scrolling; false when it drew too few frames to tell before the wait ran out. */
  still: boolean
}

/**
 * Waits for frames until one in which nothing in the document scrolled, and at least two frames: a page scrolled on
 * its compositor (a mouse wheel) is moved in its DOM, its layout and its hit tests only on its next frame, and a smooth
 * scroll goes on for a few frames more. Scroll events fire in a frame before its animation callbacks, so a frame's
 * callback knows whether that frame scrolled.
 */
const STILL_PAGE = `(maxMs) => new Promise((resolve) => {
  let frames = 0;
  let scrolled = false;
  let moving = false;
  const onScroll = () => { scrolled = true; moving = true; };
  globalThis.addEventListener('scroll', onScroll, { capture: true, passive: true });
  const finish = (still) => {
    globalThis.removeEventListener('scroll', onScroll, { capture: true });
    clearTimeout(timer);
    resolve({ scrolled, still });
  };
  const timer = setTimeout(() => finish(false), maxMs);
  const frame = () => {
    frames += 1;
    if (frames >= 2 && !moving) return finish(true);
    moving = false;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})`

/** The world the wait runs in: Mousse's own, beside the page's, so page scripts neither see nor change it. */
const STILL_WORLD = 'mousse-still-page'

/**
 * Waits, at most `maxMs`, until the page has stopped moving. About two frames when nothing moves (some 30 ms at 60
 * frames a second); longer only while it scrolls, or when it draws frames slowly. It runs in an isolated world of
 * Mousse's own (`Page.createIsolatedWorld`, which gives the same world again for the same name): a page that wraps
 * `requestAnimationFrame`, timers or promises (zone.js, a polyfill) neither sees the wait nor changes it, and it still
 * hears the document's scroll events. Never fails for the page: a page that cannot answer is taken as it is
 * (`still: false`). Fails only when `signal` stops the step.
 */
export async function waitForStillPage(cdp: CdpTransport, sessionId: string, maxMs: number, signal?: AbortSignal): Promise<StillPage> {
  try {
    const tree = await cdp.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, { sessionId, signal, timeoutMs: 2_000 })
    const frameId = tree.frameTree?.frame?.id
    if (!frameId) return { scrolled: false, still: false }
    const world = await cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', { frameId, worldName: STILL_WORLD }, { sessionId, signal, timeoutMs: 2_000 })
    if (typeof world.executionContextId !== 'number') return { scrolled: false, still: false }
    const result = await cdp.send<{ result?: { value?: Partial<StillPage> } }>('Runtime.evaluate', {
      expression: `(${STILL_PAGE})(${Math.max(0, Math.round(maxMs))})`,
      contextId: world.executionContextId,
      awaitPromise: true,
      returnByValue: true
    }, { sessionId, signal, timeoutMs: maxMs + 500 })
    const value = result.result?.value
    return { scrolled: value?.scrolled === true, still: value?.still !== false }
  } catch {
    if (signal?.aborted) fail('cancelled', 'Action cancelled while the page was still moving')
    return { scrolled: false, still: false }
  }
}
