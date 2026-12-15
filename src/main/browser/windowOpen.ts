import { screen, type BrowserWindow, type WebContents } from 'electron'
import { centeredPopupBounds, classifyWindowOpen } from './browserPolicy'
import { BROWSER_GUEST_FRAMES } from './browserGuestPreload'
import { offerGoogleSignIn } from './googleSignIn'

export interface WindowOpenRouting {
  /** The app window popups open over, centered and parented; `null` once it is gone (no popup then). */
  parent(): BrowserWindow | null
  /**
   * Opens `url` in an in-app tab next to `opener`'s, in its thread or bot (`AttachedBrowserHost.openPageTab`). False
   * when the opener has no registered tab (still registering, or a page with no tabs): the address then loads in place.
   */
  openTab(opener: WebContents, url: string, activate: boolean): boolean
  /** Readies a popup window main allowed (its menu, shortcuts). */
  popupCreated?(popup: BrowserWindow): void
}

/**
 * Routes the new windows a browser page asks for (`classifyWindowOpen`): a real popup window over the app, sharing the
 * page's session (and with it the browser preload, identity and sign-ins) and keeping its `window.opener`; an in-app
 * tab next to the page's; or the page's own tab. A popup's own new windows follow the same rules, their tabs opening
 * next to the tab that opened the popup.
 */
export function routeWindowOpens(contents: WebContents, routing: WindowOpenRouting, tabOpener: WebContents = contents): void {
  // Attached tabs share host focus. BrowserPanel shows the action only on the visible tab.
  if (contents === tabOpener && !contents.hostWebContents) offerGoogleSignIn(contents, routing.parent)
  contents.setWindowOpenHandler((details) => {
    const route = classifyWindowOpen(details)
    if (route.kind === 'deny') return { action: 'deny' }
    if (route.kind === 'popup') {
      const parent = routing.parent()
      if (!parent || parent.isDestroyed()) return { action: 'deny' }
      const parentBounds = parent.getBounds()
      const bounds = centeredPopupBounds(parentBounds, details.features ?? '', screen.getDisplayMatching(parentBounds).workArea)
      // Chromium creates the window itself, which keeps the form's POST body, the referrer and `window.opener`.
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...bounds,
          parent,
          show: true,
          autoHideMenuBar: true,
          webPreferences: {
            session: contents.session,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            ...BROWSER_GUEST_FRAMES
          }
        }
      }
    }
    if (route.kind === 'tab' && !tabOpener.isDestroyed() && routing.openTab(tabOpener, route.url, route.activate)) return { action: 'deny' }
    void contents.loadURL(route.url, details.referrer?.url ? { httpReferrer: details.referrer } : undefined).catch(() => { /* The page reports its own failure. */ })
    return { action: 'deny' }
  })
  contents.on('did-create-window', (popup) => {
    popup.removeMenu()
    routing.popupCreated?.(popup)
    offerGoogleSignIn(popup.webContents, () => popup, tabOpener.isDestroyed() ? undefined : tabOpener.getURL())
    routeWindowOpens(popup.webContents, routing, tabOpener)
  })
}
