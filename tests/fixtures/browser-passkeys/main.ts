import { app, BrowserWindow, session, type WebContents } from 'electron'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent } from '../fullShellWindow.mjs'
import { registerBrowserGuestPreload } from '../../../src/main/browser/browserGuestPreload'

/**
 * What a page of the in-app browser is told about passkeys, in real Chromium: a `<webview>` whose session gets the
 * browser preload in `will-attach-webview` as the app's window does, its pop-up, and a `<webview>` of a session
 * without it. Each page records what its own first script saw and what it sees once loaded.
 */
const directory = process.env.MOUSSE_BROWSER_PASSKEYS_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40000).unref()

const PAGE = `<!doctype html><title>page</title><script>
  // The page's first script: it must already see the corrected answers.
  window.early = PublicKeyCredential.isConditionalMediationAvailable()
</script><body>page</body>`

const READ = `(async () => ({
  early: await window.early,
  conditional: await PublicKeyCredential.isConditionalMediationAvailable(),
  platform: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
  capabilities: await PublicKeyCredential.getClientCapabilities()
}))()`

function loaded(contents: WebContents): Promise<void> {
  return new Promise((done) => (contents.isLoading() ? contents.once('did-finish-load', () => done()) : done()))
}

app.whenReady().then(async () => {
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(PAGE)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  // localhost is a secure context, so the page has PublicKeyCredential.
  const url = `http://localhost:${(server.address() as AddressInfo).port}/`
  const corrected = 'persist:passkeys-corrected'
  const plain = 'persist:passkeys-plain'

  const host = new BrowserWindow({ show: false, webPreferences: { webviewTag: true, contextIsolation: true, sandbox: true } })
  const guests = new Map<string, WebContents>()
  const attached = new Promise<void>((done) => {
    host.webContents.on('will-attach-webview', (_event, webPreferences) => {
      if (webPreferences.partition === corrected) registerBrowserGuestPreload(session.fromPartition(corrected), process.env.MOUSSE_BROWSER_PASSKEYS_PRELOAD!, 'linux')
      webPreferences.sandbox = true
      webPreferences.contextIsolation = true
    })
    host.webContents.on('did-attach-webview', (_event, guest) => {
      guests.set(guest.session === session.fromPartition(corrected) ? corrected : plain, guest)
      guest.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { show: false, webPreferences: { session: guest.session, sandbox: true, contextIsolation: true } } }))
      if (guests.size === 2) done()
    })
  })
  await host.loadURL(`data:text/html,${encodeURIComponent(`<webview partition="${corrected}" src="${url}" allowpopups></webview><webview partition="${plain}" src="${url}"></webview>`)}`)
  await attached

  const evidence: Record<string, unknown> = {}
  for (const [name, guest] of guests) {
    await loaded(guest)
    evidence[name === corrected ? 'corrected' : 'plain'] = await guest.executeJavaScript(READ)
  }

  const correctedGuest = guests.get(corrected)!
  const popup = new Promise<BrowserWindow>((done) => correctedGuest.once('did-create-window', (window) => done(window)))
  await correctedGuest.executeJavaScript(`void window.open(${JSON.stringify(url + 'popup')}, '_blank')`, true)
  const popupWindow = await popup
  await loaded(popupWindow.webContents)
  evidence.popup = await popupWindow.webContents.executeJavaScript(READ)
  evidence.registered = session.fromPartition(corrected).getPreloadScripts().map((script) => script.id)

  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  popupWindow.destroy()
  host.destroy()
  server.close()
  app.exit(0)
}).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
  app.exit(1)
})
