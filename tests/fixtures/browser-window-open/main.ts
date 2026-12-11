import { app, BrowserWindow, type WebContents } from 'electron'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent } from '../fullShellWindow.mjs'
import { windowOpenPage } from './pages.mjs'
import { routeWindowOpens } from '../../../src/main/browser/windowOpen'

/**
 * A page of the in-app browser opening new windows three ways, in real Chromium: a `<webview>` guest routed by
 * `routeWindowOpens` as the app's window routes its tabs, with the app's tab opening recorded instead of a window's
 * tab strip. The page clicks a `target=_blank` link, opens a sized sign-in popup that posts back to it and closes
 * itself, and calls a plain `window.open(url)`; the fixture records where each went.
 */
const directory = process.env.MOUSSE_WINDOW_OPEN_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40000).unref()

const partition = 'persist:window-open'

function loaded(contents: WebContents): Promise<void> {
  return new Promise((done) => (contents.isLoading() ? contents.once('did-finish-load', () => done()) : done()))
}
async function until<T>(read: () => Promise<T> | T, ready: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = await read()
    if (ready(value)) return value
    await new Promise((done) => setTimeout(done, 25))
  }
  throw new Error('Timed out waiting for the page')
}

app.whenReady().then(async () => {
  const server = createServer((req, res) => {
    const html = windowOpenPage(new URL(req.url ?? '/', 'http://localhost').pathname)
    res.statusCode = html ? 200 : 404
    res.setHeader('Content-Type', 'text/html')
    res.end(html ?? 'not found')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const host = new BrowserWindow({ show: false, x: 100, y: 100, width: 1000, height: 700, webPreferences: { webviewTag: true, contextIsolation: true, sandbox: true } })
  const tabs: Array<{ url: string; activate: boolean; fromGuest: boolean }> = []
  // Whether the page has a registered tab to open beside (`openTab` true); false makes the address load in place.
  let tabsOpen = true
  const windows: BrowserWindow[] = []
  const guestReady = new Promise<WebContents>((done) => {
    host.webContents.on('will-attach-webview', (_event, webPreferences) => {
      webPreferences.sandbox = true
      webPreferences.contextIsolation = true
    })
    host.webContents.on('did-attach-webview', (_event, guest) => {
      routeWindowOpens(guest, {
        parent: () => host,
        openTab: (opener, url, activate) => {
          if (!tabsOpen) return false
          tabs.push({ url, activate, fromGuest: opener === guest })
          return true
        },
        popupCreated: (popup) => { windows.push(popup) }
      })
      done(guest)
    })
  })
  await host.loadURL(`data:text/html,${encodeURIComponent(`<webview partition="${partition}" src="${origin}/" allowpopups></webview>`)}`)
  const guest = await guestReady
  await loaded(guest)

  const click = (id: string) => guest.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).click()`, true)
  await click('blank')
  await until(() => tabs.length, (count) => count >= 1)

  const created = new Promise<BrowserWindow>((done) => guest.once('did-create-window', (window) => done(window)))
  await click('popup')
  const popup = await created
  const closed = new Promise<void>((done) => popup.once('closed', () => done()))
  const popupEvidence = {
    parentIsApp: popup.getParentWindow() === host,
    sameSession: popup.webContents.session === guest.session,
    bounds: popup.getBounds(),
    appBounds: host.getBounds()
  }
  const received = await until(() => guest.executeJavaScript('window.received') as Promise<unknown[]>, (list) => list.length > 0)
  await closed
  const openerSeesClosed = await guest.executeJavaScript('window.openedPopup.closed')

  await click('plain')
  await until(() => tabs.length, (count) => count >= 2)
  // Nothing loaded in the page itself, and no other window opened.
  await new Promise((done) => setTimeout(done, 200))

  const guestUrl = guest.getURL()
  const openWindows = BrowserWindow.getAllWindows().filter((window) => window !== host).length

  // The third way: a page with no tab to open beside loads the address in its own tab, and opens nothing else.
  tabsOpen = false
  await click('plain')
  const sameTabUrl = await until(() => guest.getURL(), (url) => url.endsWith('/plain'))
  await loaded(guest)

  writeFileSync(join(directory, 'evidence.json'), JSON.stringify({
    origin, tabs, popup: popupEvidence, received, openerSeesClosed,
    windowsCreated: windows.length, guestUrl, openWindows,
    sameTab: { url: sameTabUrl, tabsAfter: tabs.length, windowsAfter: windows.length }
  }))
  host.destroy()
  server.close()
  app.exit(0)
}).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
  app.exit(1)
})
