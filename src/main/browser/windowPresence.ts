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
 * main's. It stops with the window; the service hears the window is gone when its connection closes, or the beats stop.
 */
export function startBrowserWindowPresence(window: BrowserWindow, service: () => WindowPresenceService | null, intervalMs = BROWSER_WINDOW_PRESENCE_INTERVAL_MS): () => void {
  let stopped = false
  let inFlight = false
  const beat = () => {
    if (stopped || inFlight) return
    if (window.isDestroyed()) { stop(); return }
    const controller = service()
    const contents = window.webContents
    if (!controller || contents.isDestroyed()) return
    const binding = controller.getWindowBindingForSender(contents.id)
    if (!binding) return
    inFlight = true
    void controller.runWithSender(contents, () => controller.request(BROWSER_WINDOW_PRESENCE_METHOD, { profileId: binding.profileId, present: true }, intervalMs * 2))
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
  window.once('closed', stop)
  beat()
  return stop
}
