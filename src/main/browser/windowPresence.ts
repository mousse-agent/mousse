import type { BrowserWindow, WebContents } from 'electron'
import { BROWSER_WINDOW_PRESENCE_METHOD, BROWSER_WINDOW_PRESENCE_INTERVAL_MS } from '../../shared/browser/tabRequests'

/** What the presence beat needs of the service connection (`GuiMmsController`). */
export interface WindowPresenceService {
  getWindowBindingForSender(senderId: number): { profileId: string } | null | undefined
  runWithSender<T>(sender: WebContents, fn: () => T): T
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
}

/**
 * Tells the service, every `BROWSER_WINDOW_PRESENCE_INTERVAL_MS` from the main process, that this window is alive
 * (`browser.windowPresence`): its tabs exist whether it is shown, hidden, minimized or covered, so a bot uses them
 * instead of a signed-out browser without a window. Its own page's timers are slowed while it is hidden, so the beat is
 * main's. When the window closes it says so at once (`present: false`, sent while its page and connection still exist);
 * its connection closing, or the beats stopping, say so too.
 */
export function startBrowserWindowPresence(window: BrowserWindow, service: () => WindowPresenceService | null, intervalMs = BROWSER_WINDOW_PRESENCE_INTERVAL_MS): () => void {
  let stopped = false
  let inFlight = false
  const say = (present: boolean): Promise<unknown> | undefined => {
    const controller = service()
    const contents = window.isDestroyed() ? undefined : window.webContents
    if (!controller || !contents || contents.isDestroyed()) return undefined
    const binding = controller.getWindowBindingForSender(contents.id)
    if (!binding) return undefined
    return controller.runWithSender(contents, () => controller.request(BROWSER_WINDOW_PRESENCE_METHOD, { profileId: binding.profileId, present }, intervalMs * 2))
  }
  const beat = () => {
    if (stopped || inFlight) return
    if (window.isDestroyed()) { stop(); return }
    const sent = say(true)
    if (!sent) return
    inFlight = true
    void sent
      .catch(() => { /* The next beat tries again; an older service without the method falls back on the window's own reports. */ })
      .finally(() => { inFlight = false })
  }
  const timer = setInterval(beat, intervalMs)
  timer.unref?.()
  const stop = () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }
  // The main window's close is never cancelled: once it starts, the window is going.
  window.once('close', () => {
    if (stopped) return
    stop()
    void say(false)?.catch(() => { /* The connection closing says the same. */ })
  })
  window.once('closed', stop)
  beat()
  return stop
}
