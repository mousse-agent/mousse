import { join } from 'node:path'
import type { Session } from 'electron'
import { passkeysNeedHonestReport } from '../../shared/browser/passkeyCapabilities'
import { browserCompatibleUserAgent } from './browserPolicy'

const BROWSER_GUEST_PRELOAD_ID = 'mousse-browser-guest'

/**
 * Part of the web preferences of every in-app browser page and pop-up: where the browser preload runs, the frames
 * inside a page (a sign-in in an iframe) run it too. A frame gets no Node either way, with `sandbox` on and
 * `nodeIntegration` off. On Windows, which has no browser preload, frames start without the preload setup.
 */
export const BROWSER_GUEST_FRAMES = { nodeIntegrationInSubFrames: passkeysNeedHonestReport(process.platform) } as const

/** Where the build writes the in-app browser's preload (`src/preload/browserGuest.ts`). */
export function browserGuestPreloadPath(): string {
  return join(__dirname, '../preload/browserGuest.cjs')
}

/**
 * Gives every page of an in-app browser session (a profile's, or that of a tab of another computer's thread) the
 * browser preload, which tells pages which passkey sign-ins can work here. Once per session, before its first page,
 * and its pop-ups share it. Not on Windows, where passkey requests open Windows' own window.
 */
export function registerBrowserGuestPreload(
  target: Pick<Session, 'getPreloadScripts' | 'registerPreloadScript'>,
  filePath = browserGuestPreloadPath(),
  platform: string = process.platform
): void {
  if (!passkeysNeedHonestReport(platform)) return
  if (target.getPreloadScripts().some((script) => script.id === BROWSER_GUEST_PRELOAD_ID)) return
  target.registerPreloadScript({ id: BROWSER_GUEST_PRELOAD_ID, type: 'frame', filePath })
}

/**
 * Readies an in-app browser session (a profile's, a remote computer's, the fallback one) before its first page: the
 * User-Agent without `Electron/...` or the app's own product, so sign-in pages treat it as Chrome, and the browser
 * preload. Safe to call again on the same session.
 */
export function prepareBrowserGuestSession(
  target: Pick<Session, 'getUserAgent' | 'setUserAgent' | 'getPreloadScripts' | 'registerPreloadScript'>,
  appName: string,
  filePath = browserGuestPreloadPath(),
  platform: string = process.platform
): void {
  const current = target.getUserAgent()
  const compatible = browserCompatibleUserAgent(current, appName)
  if (compatible !== current) target.setUserAgent(compatible)
  registerBrowserGuestPreload(target, filePath, platform)
}
