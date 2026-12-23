import type { IpcMain, WebContents } from 'electron'

type Contents = Pick<
  WebContents,
  'isDestroyed' | 'getBackgroundThrottling' | 'setBackgroundThrottling' | 'once' | 'removeListener'
>

/**
 * A window transcribing or reading aloud for another computer or a phone (the speech host) says so while it works.
 * Until then its page is treated as hidden whenever its window is hidden, minimized or covered, and Chromium runs a
 * hidden page's renderer at background priority: on macOS the speech model's worker then gets about a sixth of the
 * speed (a 7 s dictation took 4.5 s instead of 0.7 s on an M4). While it works, background throttling is off for that
 * window, so its renderer keeps normal priority; afterwards the window's own setting comes back.
 */
export function registerSpeechWorkIpc(register: IpcMain['handle']): void {
  const working = new Map<Contents, () => void>()

  const start = (sender: Contents): void => {
    if (working.has(sender) || sender.isDestroyed()) return
    const previous = sender.getBackgroundThrottling()
    const end = (): void => {
      if (working.get(sender) !== end) return
      working.delete(sender)
      sender.removeListener('destroyed', end)
      sender.removeListener('render-process-gone', end)
      sender.removeListener('did-navigate', end)
      if (!sender.isDestroyed()) sender.setBackgroundThrottling(previous)
    }
    working.set(sender, end)
    sender.once('destroyed', end)
    sender.once('render-process-gone', end)
    // A reload or another page replaces the page that was working.
    sender.once('did-navigate', end)
    sender.setBackgroundThrottling(false)
  }

  register('speech:working', ({ sender }, busy: unknown): void => {
    if (busy === true) start(sender)
    else working.get(sender)?.()
  })
}
