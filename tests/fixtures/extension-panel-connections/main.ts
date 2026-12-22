import { app, BrowserWindow, ipcMain, netLog, protocol, session, type WebContents } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent, keepWindowsOffScreen } from '../fullShellWindow.mjs'
import { EXTENSION_SCHEME_PRIVILEGES, ExtensionPanelRuntimeManager } from '../../../src/main/extensions/ExtensionPanelRuntimeManager'
import { ExtensionMediaProxy } from '../../../src/main/extensions/ExtensionMediaProxy'
import { generateSelfSignedCert } from '../../../src/mms/net/link/selfSignedCert'
import { namesIn, tryEveryWay, tryWay, WAYS } from '../pageCalls'

/** A real extension panel, with its real preload, that reaches its declared hosts and then tries every other way out. */
const directory = process.env.MOUSSE_PANEL_CONNECTIONS_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
protocol.registerSchemesAsPrivileged(EXTENSION_SCHEME_PRIVILEGES)
runWithoutGpu({ app, BrowserWindow })
keepWindowsOffScreen()
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40_000).unref()

/** The hosts a panel may name, all on this computer: two it declares, and one it does not. */
const seen: string[] = []
const { cert, key } = generateSelfSignedCert('panel-hosts')
const hosts = createServer({ cert, key }, (request, response) => {
  seen.push(`${request.headers.host}${request.url}`)
  const next = { '/to-second': 'https://second.example/text', '/to-other': 'https://other.example/text' }[request.url!]
  response.writeHead(next ? 302 : 200, { 'Access-Control-Allow-Origin': '*', ...(next ? { Location: next } : {}) })
  response.end(`from ${request.headers.host}`)
})
await new Promise<void>((done) => hosts.listen(0, '127.0.0.1', done))
app.commandLine.appendSwitch('host-resolver-rules', `MAP *.example 127.0.0.1:${(hosts.address() as AddressInfo).port}`)
app.commandLine.appendSwitch('ignore-certificate-errors')

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const FILES: Record<string, { data: string; mimeType: string }> = {
  'panel/index.html': { data: Buffer.from('<!doctype html><body><img id="own" src="own.png">').toString('base64'), mimeType: 'text/html; charset=utf-8' },
  'panel/own.png': { data: PIXEL, mimeType: 'image/png' }
}

// The preload asks for its session first, and an unanswered page starts only half a minute later.
ipcMain.on('ext-guest:bootstrap', (event) => { event.returnValue = { ok: false } })

async function main() {
  await app.whenReady()
  app.dock?.hide()
  const log = join(directory, 'net.json')
  await netLog.startLogging(log, { captureMode: 'everything' })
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
  /** Runs `use` in a fresh panel's page. */
  const inPanel = async <T>(use: (page: WebContents) => Promise<T>): Promise<T> => {
    const { mountId, src } = await manager.mount({
      lease: { ...ids, leaseId: 'lease', generation: 1, windowId: manager.windowId, bindingEpoch: 1, grantEpoch: 1, issuedAt: new Date().toISOString() },
      entry: 'panel/index.html',
      capabilities: { panelId: 'editor', scope: 'thread', media: false, webgl: false, workers: false, wasm: false, keepAlive: false, connectHosts: ['first.example', 'second.example'] },
      session: { ...ids, scope: 'thread' }
    }, { bindingEpoch: 1, visible: true, appearance: { theme: 'dark', colorScheme: 'dark', fontFamily: 'Inter', fontSize: '14px', reducedMotion: false, tokens: {} } })
    await window.webContents.executeJavaScript(`(()=>{const view=document.createElement('webview');view.src=${JSON.stringify(src)};document.body.replaceChildren(view);return new Promise(done=>view.addEventListener('did-finish-load',()=>done(),{once:true}))})()`)
    try {
      return await use(manager.get(mountId)!.guest!)
    } finally {
      manager.unmount(mountId)
    }
  }
  const evidence: Record<string, unknown> = {}
  try {
    evidence.reached = await inPanel((page) => page.executeJavaScript(`(async()=>{
      const answers={own:document.getElementById('own').naturalWidth};
      for(const at of ['first.example/text','first.example/to-second','first.example/to-other','other.example/text'])
        answers[at]=await fetch('https://'+at).then(r=>r.text(),()=>'refused');
      return answers})()`))
    evidence.seen = [...seen]
    const ways: Record<string, string> = {}
    for (const way of WAYS) ways[way] = await inPanel((page) => tryWay(page, way))
    evidence.ways = ways
    await tryEveryWay(control.webContents)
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
