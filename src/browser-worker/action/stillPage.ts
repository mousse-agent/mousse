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

/**
 * Waits, at most `maxMs`, until the page has stopped moving. About two frames when nothing moves (some 30 ms at 60
 * frames a second); longer only while it scrolls, or when it draws frames slowly. Never fails for the page: a page that
 * cannot answer is taken as it is (`still: false`). Fails only when `signal` stops the step.
 */
export async function waitForStillPage(cdp: CdpTransport, sessionId: string, maxMs: number, signal?: AbortSignal): Promise<StillPage> {
  try {
    const result = await cdp.send<{ result?: { value?: Partial<StillPage> } }>('Runtime.evaluate', {
      expression: `(${STILL_PAGE})(${Math.max(0, Math.round(maxMs))})`,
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
