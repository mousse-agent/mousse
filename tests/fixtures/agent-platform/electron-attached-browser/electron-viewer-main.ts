import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../../electronWithoutGpu.mjs'
import { createServer, type AddressInfo } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { ElectronAttachedBrowserBackend } from '../../../../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../../../../src/main/browser/automation/registry'
import { wrapElectronWebContents } from '../../../../src/main/browser/automation/electronGuest'
import { createLoopbackAttachedPolicy } from '../../../../src/main/browser/automation/policy'
import { profileBrowserPartition } from '../../../../src/main/browser/browserPolicy'
import type { BrowserHumanInputResult, BrowserObservation, BrowserSessionRecord, BrowserViewerUpdate, BrowserWorkerRequest, BrowserWorkerResponse } from '../../../../src/shared/browser/types'

/**
 * A person's view of an in-app tab from another computer (`frame.next`, `human.input`), on a real Electron window with
 * a real `<webview>`: pictures come while the window is on screen, the person's clicks, typing and scrolling reach the
 * page, and a hidden window answers at once that it is paused (never hanging, never detaching the agent's debugger).
 */

const evidencePath = process.env.MOUSSE_ATTACHED_EVIDENCE
const userData = process.env.MOUSSE_ATTACHED_USER_DATA
if (!evidencePath || !userData) {
  process.stderr.write('Attached viewer fixture requires evidence and user-data paths\n')
  process.exit(1)
}
app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('Attached viewer fixture timed out\n')
  app.exit(1)
}, 90_000).unref()

const PAGE = `<!doctype html><html><head><title>Viewer</title><style>body{margin:0;font:16px sans-serif}#name{position:absolute;left:40px;top:40px;width:300px;height:30px}#tall{height:4000px}</style></head>
<body><input id="name" autocomplete="off"><div id="tall"></div></body></html>`

const evidence: Record<string, unknown> = {}
let onScreen = true

async function main(): Promise<void> {
  mkdirSync(userData!, { recursive: true })
  const server = createServer((_req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(PAGE) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await app.whenReady()
  const profileId = 'prof_attached'
  const profileEpoch = 'epoch_1'
  const uiTabId = 'uitab_view'
  const threadId = 'thread_view'
  const partition = profileBrowserPartition(profileId)
  const registry = new TrustedGuestRegistry({ expectedPartition: profileBrowserPartition, ownerBinding: () => true })
  const backend = new ElectronAttachedBrowserBackend({ registry, policy: createLoopbackAttachedPolicy(), journal: { append() {} }, browserVersion: process.versions.chrome })
  const call = async <T>(method: BrowserWorkerRequest['method'], params: Record<string, unknown>): Promise<T> => {
    const response: BrowserWorkerResponse = await backend.call({ version: 1, id: 'id_' + randomUUID(), profileId, method, params })
    if (!response.ok) throw Object.assign(new Error(`${method}: ${response.error?.code}: ${response.error?.message}`), { code: response.error?.code })
    return response.result as T
  }
  const host = new BrowserWindow({
    show: false,
    focusable: false,
    width: 800,
    height: 600,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  })
  host.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload
    webPreferences.partition = partition
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.backgroundThrottling = false
  })
  const attached = new Promise<Electron.WebContents>((resolve) => {
    host.webContents.on('did-attach-webview', (_event, guest) => {
      // Whether the window is on screen is the fixture's to say: a hidden window stands in for one the compositor
      // does not paint (minimized, hidden, or a locked session), and "on screen" for one it should paint.
      registry.registerGuest({ guest: { ...wrapElectronWebContents(guest), windowVisible: () => onScreen }, owner: wrapElectronWebContents(host.webContents), profileId, profileEpoch, uiTabId, thread: { kind: 'thread', threadId } })
      guest.once('did-finish-load', () => resolve(guest))
    })
  })
  const hostHtml = `<!doctype html><html><body style="margin:0"><webview id="guest" src="${origin}/" partition="${partition}" style="width:800px;height:600px"></webview></body></html>`
  await host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(hostHtml))
  const guest = await attached

  const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { uiTabId, threadId })
  const sessionId = opened.session.id
  const tabId = opened.observation.tabId
  const next = (after: { frameSeq: number; stateSeq: number }, waitMs = 5_000) => call<BrowserViewerUpdate>('frame.next', {
    sessionId, tabId, watchKey: 'watch_1', maxWidth: 800, maxFps: 15, afterFrame: after.frameSeq, afterState: after.stateSeq, waitMs
  })
  // The first picture of the tab, while its window is on screen.
  let update = await next({ frameSeq: 0, stateSeq: 0 })
  for (let tries = 0; !update.picture && tries < 3; tries += 1) update = await next(update, 2_000)
  evidence.firstUpdate = { ...update, picture: update.picture ? { ...update.picture, data: update.picture.data.length } : undefined }
  evidence.picture = Boolean(update.picture?.data)
  evidence.pictureChars = update.picture?.data.length ?? 0
  evidence.pictureDocument = update.picture?.spot?.documentId
  // A window Chromium does not paint (this one is never shown) answers no picture: the view waits within its bound, and
  // the agent's debugger stays attached.
  evidence.attachedAfterUnpainted = guest.debugger.isAttached()

  // A person takes the tab from their view. With a window that paints (MOUSSE_LIVE_WINDOW), they click, type and scroll
  // on the picture they saw; Chromium takes no input in a window it does not paint, so without one the input is
  // refused while the window is hidden, at once.
  const taken = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId, chooser: true })
  evidence.agentWhileHeld = await call('act', { sessionId, tabId, observationId: opened.observation.observationId, generation: 1, action: { type: 'scroll', direction: 'down' } }).then(() => 'ok', (error: { code?: string }) => error.code ?? 'error')
  // Their reload reloads the tab's page, never the window around it (the debugger's own reload would take the window).
  await host.webContents.executeJavaScript('window.fixtureHostMark = "kept"')
  await guest.executeJavaScript('window.fixtureGuestMark = "old"')
  evidence.personReload = await call<{ ok: boolean }>('human.input', { sessionId, tabId, controlLeaseId: taken.controlLeaseId, input: { kind: 'reload' } })
    .then((result) => result.ok, (error: { code?: string; message?: string }) => `${error.code}: ${error.message}`)
  evidence.hostMarkAfterPersonReload = host.isDestroyed() ? 'gone' : await host.webContents.executeJavaScript('window.fixtureHostMark ?? "reloaded"')
  evidence.guestMarkAfterPersonReload = guest.isDestroyed() ? 'gone' : await guest.executeJavaScript('window.fixtureGuestMark ?? "reloaded"')
  if (process.env.MOUSSE_LIVE_WINDOW) {
    host.show()
    update = await next(update, 2_000)
    const spot = update.picture?.spot ?? { documentId: update.page, scrollX: 0, scrollY: 0 }
    const box = await guest.executeJavaScript('(() => { const r = document.getElementById("name").getBoundingClientRect(); return { x: r.left + 10, y: r.top + 10 } })()') as { x: number; y: number }
    const input = await call<{ results: BrowserHumanInputResult[] }>('human.input', {
      sessionId, tabId, controlLeaseId: taken.controlLeaseId,
      inputs: [
        { input: { kind: 'click', x: box.x, y: box.y }, spot },
        { input: { kind: 'type', text: 'Bo' } },
        { input: { kind: 'scroll', x: 400, y: 300, deltaX: 0, deltaY: 400 }, spot }
      ]
    })
    evidence.inputResults = input.results.map((result) => result.applied)
    evidence.typed = await guest.executeJavaScript('document.getElementById("name").value')
    for (let tries = 0; tries < 20 && (await guest.executeJavaScript('scrollY') as number) === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100))
    evidence.scrolled = await guest.executeJavaScript('scrollY')
    host.hide()
  }
  onScreen = false
  const refusedAt = Date.now()
  evidence.inputWhileHidden = await call('human.input', { sessionId, tabId, controlLeaseId: taken.controlLeaseId, input: { kind: 'click', x: 50, y: 50 } })
    .then(() => 'ok', (error: { code?: string }) => error.code ?? 'error')
  evidence.inputRefusedMs = Date.now() - refusedAt
  await call('control.release', { sessionId, controlLeaseId: taken.controlLeaseId })

  // The window is hidden: the view hears it is paused within its wait, and the agent's debugger stays attached.
  const started = Date.now()
  const paused = await next(update, 1_500)
  evidence.pausedMs = Date.now() - started
  evidence.paused = typeof paused.paused === 'string'
  evidence.frameWhileHidden = await call('frame', { sessionId, tabId }).then(() => 'ok', (error: { code?: string }) => error.code ?? 'error')
  evidence.observeWhileHidden = await call<BrowserObservation>('observe', { sessionId }).then((observation) => observation.elements.length > 0, () => false)
  evidence.debuggerAttached = guest.debugger.isAttached()

  // Back on screen: pictures come again.
  onScreen = true
  const resumed = await next(paused, 2_000)
  evidence.resumed = !resumed.paused
  evidence.resumedPicture = Boolean(resumed.picture?.data)
  evidence.attachedAtEnd = guest.debugger.isAttached()

  await call('frame.stop', { sessionId, watchKey: 'watch_1' })
  await backend.shutdown()
  server.close()
  host.destroy()
  evidence.passed = true
}

main().then(() => {
  writeFileSync(evidencePath!, JSON.stringify(evidence, null, 2))
  app.exit(0)
}, (error: unknown) => {
  writeFileSync(evidencePath!, JSON.stringify({ ...evidence, passed: false, error: error instanceof Error ? error.stack ?? error.message : String(error) }, null, 2))
  app.exit(1)
})
