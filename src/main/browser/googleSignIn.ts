import { dialog, shell, type BrowserWindow, type WebContents } from 'electron'
import { openExternalSafely } from '../safeExternalUrl'

const GOOGLE = 'https://accounts.google.com'

function signInPage(url: string): boolean {
  const page = URL.parse(url)
  return page?.origin === GOOGLE && /^\/(?:v\d+\/signin|signin|ServiceLogin|AccountChooser|o\/oauth2)(?:\/|$)/i.test(page.pathname)
}

// Restart the flow in one browser. Replaying the Google URL would leave state, cookies and the
// popup's opener behind in Electron. Never forward a path, query, credentials or redirect parameter.
function site(url: string): string | undefined {
  const page = URL.parse(url)
  return page?.protocol === 'https:' && page.origin !== GOOGLE ? page.origin : undefined
}

/** Google can refuse embedded browsers. Offer a fresh start once, when the person sees the sign-in page. */
export function offerGoogleSignIn(contents: WebContents, parent: () => BrowserWindow | null, openerUrl?: string): void {
  const opener = openerUrl && site(openerUrl)
  let source: string | undefined
  let visit: { origin: string; offered: boolean } | undefined

  async function offer() {
    if (!visit || visit.offered || !contents.isFocused()) return
    const window = parent()
    if (!window || window.isDestroyed()) return
    const current = visit
    current.offered = true
    const { origin } = current
    const { response } = await dialog.showMessageBox(window, {
      type: 'info',
      message: 'Google may block sign-in inside Mousse',
      detail: `Open ${origin} in your default browser and start sign-in there. You’ll stay signed in only in that browser, separate from Mousse and its bots.`,
      buttons: ['Stay in Mousse', 'Open in browser'],
      defaultId: 0,
      cancelId: 0
    })
    if (response !== 1 || visit !== current || contents.isDestroyed() || window.isDestroyed()) return
    const opened = await openExternalSafely((url) => shell.openExternal(url), origin, 'googleSignIn')
    if (!opened && !window.isDestroyed()) {
      await dialog.showMessageBox(window, { type: 'error', message: 'Couldn’t open your browser', detail: `Open ${origin} in your browser to sign in.` })
    }
  }

  function check() {
    void offer().catch(() => console.warn('[googleSignIn] Could not show the browser choice'))
  }

  // Page-initiated navigation (including a redirect chain), unlike typing an unrelated address.
  contents.on('did-start-navigation', ({ isMainFrame, isSameDocument, initiator }) => {
    if (isMainFrame && !isSameDocument) source = initiator ? site(contents.getURL()) : undefined
  })
  function navigated(url: string) {
    if (signInPage(url)) {
      visit ??= { origin: opener || source || GOOGLE, offered: false }
      check()
    } else {
      visit = undefined
    }
    source = undefined
  }
  contents.on('did-navigate', (_event, url) => navigated(url))
  contents.on('did-navigate-in-page', (_event, url, main) => { if (main) navigated(url) })
  contents.on('focus', check)
}
