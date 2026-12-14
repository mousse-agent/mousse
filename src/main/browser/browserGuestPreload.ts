import { join } from 'node:path'
import type { Session } from 'electron'
import { passkeysNeedHonestReport } from '../../shared/browser/passkeyCapabilities'
import { chromeClientHintHeaders, reducedChromeUserAgent, withClientHints } from '../../shared/browser/chromeIdentity'
import { addRequestHeaderRewrite } from './requestHeaders'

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
 * The permissions an in-app browser page gets. Every other one is refused, the same way when a page only asks
 * (`navigator.permissions.query`, `Notification.permission`) as when it requests it, so the two answers always agree.
 * `local-network-access`, `local-network` and `loopback-network` are the names Chromium gives a page's access to this
 * computer or its network: sign-in widgets that work with local helpers check it first.
 */
export const BROWSER_GUEST_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-sanitized-write',
  'fullscreen',
  'pointerLock',
  'local-network-access',
  'local-network',
  'loopback-network'
])

/** Whether an in-app browser page gets `permission`. */
export function browserGuestPermissionAllowed(permission: string): boolean {
  return BROWSER_GUEST_ALLOWED_PERMISSIONS.has(permission)
}

/** The sessions whose permission handlers are set. */
const sessionsWithPermissionHandlers = new WeakSet<object>()

/** Sets the in-app browser's permission answers on `target` (see `BROWSER_GUEST_ALLOWED_PERMISSIONS`), once. */
export function setBrowserGuestPermissions(target: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>): void {
  if (sessionsWithPermissionHandlers.has(target)) return
  sessionsWithPermissionHandlers.add(target)
  target.setPermissionRequestHandler((_contents, permission, callback) => callback(browserGuestPermissionAllowed(permission)))
  target.setPermissionCheckHandler((_contents, permission) => browserGuestPermissionAllowed(permission))
}

/** The sessions whose requests already carry the client hints. */
const sessionsWithClientHints = new WeakSet<object>()

export interface BrowserGuestSessionOptions {
  /** The browser preload's file (`browserGuestPreloadPath()`). */
  filePath?: string
  /** Node's `process.platform`. */
  platform?: string
  /** The Chromium version Electron runs (`process.versions.chrome`). */
  chromeVersion?: string
}

/**
 * Readies an in-app browser session (a profile's, a bot's, a remote computer's, the fallback one) before its first page:
 * Chrome's reduced User-Agent with no `Electron/...` or app product, set on the session so the pages, their frames
 * and their dedicated, shared and service workers all report it; the low-entropy client hints added to the requests
 * Electron sends without them (see `withClientHints`); the permissions its pages get (`setBrowserGuestPermissions`);
 * and the browser preload. Safe to call again on the same session.
 */
export function prepareBrowserGuestSession(
  target: Pick<
    Session,
    'getUserAgent' | 'setUserAgent' | 'getPreloadScripts' | 'registerPreloadScript' | 'webRequest' | 'setPermissionRequestHandler' | 'setPermissionCheckHandler'
  >,
  options: BrowserGuestSessionOptions = {}
): void {
  const platform = options.platform ?? process.platform
  const chromeVersion = options.chromeVersion ?? process.versions.chrome
  const userAgent = reducedChromeUserAgent(chromeVersion, platform)
  if (userAgent && target.getUserAgent() !== userAgent) target.setUserAgent(userAgent)
  const hints = chromeClientHintHeaders(chromeVersion, platform)
  if (hints && !sessionsWithClientHints.has(target)) {
    sessionsWithClientHints.add(target)
    addRequestHeaderRewrite(target, (details, headers) => withClientHints(details.url, headers, hints))
  }
  setBrowserGuestPermissions(target)
  registerBrowserGuestPreload(target, options.filePath ?? browserGuestPreloadPath(), platform)
}
