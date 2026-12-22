import { app, BrowserWindow, ipcMain, netLog, protocol, session } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent, keepWindowsOffScreen } from '../fullShellWindow.mjs'
import { EXTENSION_SCHEME_PRIVILEGES, ExtensionPanelRuntimeManager } from '../../../src/main/extensions/ExtensionPanelRuntimeManager'
import { ExtensionMediaProxy } from '../../../src/main/extensions/ExtensionMediaProxy'
import { namesIn, TRY } from '../pageCalls'

/** A real extension panel, with its real preload, that reaches its declared host and then tries every other way out. */
const directory = process.env.MOUSSE_PANEL_CONNECTIONS_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
protocol.registerSchemesAsPrivileged(EXTENSION_SCHEME_PRIVILEGES)
runWithoutGpu({ app, BrowserWindow })
keepWindowsOffScreen()
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40_000).unref()

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const FILES: Record<string, { data: string; mimeType: string }> = {
  'panel/index.html': { data: Buffer.from('<!doctype html><body><img id="own" src="own.png"><script src="panel.js"></script>').toString('base64'), mimeType: 'text/html; charset=utf-8' },
  'panel/panel.js': { data: Buffer.from(TRY).toString('base64'), mimeType: 'text/javascript; charset=utf-8' },
  'panel/own.png': { data: PIXEL, mimeType: 'image/png' }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

// The preload asks for its session first, and an unanswered page starts only half a minute later.
ipcMain.on('ext-guest:bootstrap', (event) => { event.returnValue = { ok: false } })

async function main() {
  await app.whenReady()
  app.dock?.hide()
  const log = join(directory, 'net.json')
  await netLog.startLogging(log, { captureMode: 'everything' })
  // The control: a page nothing guards, so the log is known to show each of these.
  const control = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('control') } })
  await control.loadURL('data:text/html,<body></body>')
  const window = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: true } })
  await window.loadURL('data:text/html,<body></body>')
  const manager = new ExtensionPanelRuntimeManager({
    owner: window,
    preloadPath: join(directory, 'extensionPanelGuest.cjs'),
    media: new ExtensionMediaProxy(async () => ({ data: '', size: 0, mimeType: 'video/mp4' })),
    readPackageAsset: async ({ path }) => FILES[path] ?? Promise.reject(new Error('Not there.')),
    releaseLease: () => undefined,
    emit: () => undefined
  })
  window.webContents.on('will-attach-webview', (event, webPreferences, params) => { if (!manager.attach(webPreferences, params)) event.preventDefault() })
  window.webContents.on('did-attach-webview', (_event, guest) => { manager.adopt(guest) })

  const ids = { extensionId: 'acme.video', panelId: 'editor', sessionKey: 'session', ownerKind: 'thread' as const, ownerId: 'thread' }
  const { mountId, src } = await manager.mount({
    lease: { ...ids, leaseId: 'lease', generation: 1, windowId: manager.windowId, bindingEpoch: 1, grantEpoch: 1, issuedAt: new Date().toISOString() },
    entry: 'panel/index.html',
    capabilities: { panelId: 'editor', scope: 'thread', media: false, webgl: false, workers: false, wasm: false, keepAlive: false, connectHosts: ['declared.invalid'] },
    session: { ...ids, scope: 'thread' }
  }, { bindingEpoch: 1, visible: true, appearance: { theme: 'dark', colorScheme: 'dark', fontFamily: 'Inter', fontSize: '14px', reducedMotion: false, tokens: {} } })
  await window.webContents.executeJavaScript(`(()=>{const view=document.createElement('webview');view.src=${JSON.stringify(src)};document.body.append(view);return new Promise(done=>view.addEventListener('did-finish-load',()=>done(),{once:true}))})()`)
  const guest = manager.get(mountId)!.guest!
  const evidence: Record<string, unknown> = {}
  try {
    evidence.own = await guest.executeJavaScript(`document.getElementById('own').naturalWidth`)
    await guest.executeJavaScript(`Promise.allSettled([fetch('https://declared.invalid/x'),fetch('https://undeclared.invalid/x')]).then(()=>tryNames())`)
    // The page may be ended for the calls it tries.
    await Promise.race([guest.executeJavaScript('tryCalls()').catch(() => undefined), pause(1500)])
    await control.webContents.executeJavaScript(`{${TRY};hint(document,'dns-prefetch','control-hint');call(RTCPeerConnection,'control-call')}`)
    // A look-up starts a moment after it is asked for; the control's get the same time.
    await pause(1000)
  } finally {
    manager.destroy()
    window.destroy()
    control.destroy()
    await netLog.stopLogging()
  }
  evidence.names = namesIn(readFileSync(log, 'utf8'))
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  app.exit(0)
}
main().catch((error) => { console.error(error); app.exit(1) })
