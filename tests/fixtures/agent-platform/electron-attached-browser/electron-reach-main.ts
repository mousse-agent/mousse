/**
 * What one in-app tab's debugger can reach. The tab is a `<webview>` guest of a stand-in chat window, as Mousse's tabs
 * are, and every probe goes through Mousse's own connection to it (`wrapElectronWebContents(...).debugger` under an
 * `ElectronDebuggerTransport`). Each probe records what came back or the error it failed with; the test decides.
 */
import { app, BrowserWindow, type WebContents } from 'electron'
import { createServer, type AddressInfo, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { runWithoutGpu } from '../../electronWithoutGpu.mjs'
import { wrapElectronWebContents } from '../../../../src/main/browser/automation/electronGuest'
import { ElectronDebuggerTransport } from '../../../../src/main/browser/automation/debuggerTransport'

const evidencePath = process.env.MOUSSE_ATTACHED_EVIDENCE
const userData = process.env.MOUSSE_ATTACHED_USER_DATA
if (!evidencePath || !userData) {
  process.stderr.write('Reach fixture requires evidence and user-data paths\n')
  process.exit(1)
}

app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
setTimeout(() => {
  process.stderr.write('Reach fixture timed out\n')
  app.exit(1)
}, 90_000).unref()

const CHAT_SECRET = 'SECRET-CHAT-TEXT'
const CHAT_TITLE = 'Mousse chat'

type Probe = { ok: true; value: unknown } | { ok: false; error: string }

async function probe(run: () => Promise<unknown>): Promise<Probe> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function serve(body: (port: number) => string): Promise<Server> {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(body((server.address() as AddressInfo).port))
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function main(): Promise<void> {
  mkdirSync(userData!, { recursive: true })
  // The frame is served from another site (`localhost` against the tab's `127.0.0.1`), so it runs as its own target.
  const frameSite = await serve(() => '<!doctype html><title>frame</title><p>FRAME-TEXT</p>')
  const tabSite = await serve(() => `<!doctype html><title>Tab page</title><h1>tab</h1><iframe src="http://localhost:${(frameSite.address() as AddressInfo).port}/"></iframe>`)
  await app.whenReady()

  const chat = new BrowserWindow({
    show: false,
    width: 1000,
    height: 700,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  })
  chat.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload
    webPreferences.partition = 'persist:mousse-profile-prof_reach'
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.backgroundThrottling = false
  })
  const attached = new Promise<WebContents>((resolve) => {
    chat.webContents.on('did-attach-webview', (_event, guest) => guest.once('did-finish-load', () => resolve(guest)))
  })
  const tabUrl = `http://127.0.0.1:${(tabSite.address() as AddressInfo).port}/`
  await chat.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<!doctype html><title>${CHAT_TITLE}</title><p id="secret">${CHAT_SECRET}</p><webview src="${tabUrl}" style="width:600px;height:400px"></webview>`
  ))
  const guest = await attached
  // Let the cross-site frame load before anything looks for it.
  await delay(500)

  // The chat window's own id, read by the test itself (never through the tab).
  chat.webContents.debugger.attach('1.3')
  const chatTarget = (await chat.webContents.debugger.sendCommand('Target.getTargetInfo') as { targetInfo: { targetId: string } }).targetInfo.targetId
  chat.webContents.debugger.detach()

  const evidence: Record<string, unknown> = { electron: process.versions.electron, guestType: guest.getType() }

  // Mousse's connection to the tab.
  const tab = wrapElectronWebContents(guest)
  const cdp = new ElectronDebuggerTransport(tab.debugger)
  cdp.attach()
  const children: string[] = []
  cdp.on('Target.attachedToTarget', (params) => {
    const { sessionId, targetInfo } = params as { sessionId: string; targetInfo: { type: string } }
    if (targetInfo.type === 'iframe') children.push(sessionId)
  })
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => cdp.send(method, params, { timeoutMs: 5_000, ...(sessionId ? { sessionId } : {}) })

  // What Mousse does with its tab still works.
  evidence.readTab = await probe(async () => ((await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true })) as { result: { value: unknown } }).result.value)

  // Listing every target, and opening a session on the chat window.
  evidence.getTargets = await probe(async () => ((await send('Target.getTargets')) as { targetInfos: Array<{ type: string; title: string }> }).targetInfos.map((target) => `${target.type}:${target.title}`))
  evidence.attachToChat = await probe(async () => Boolean(((await send('Target.attachToTarget', { targetId: chatTarget, flatten: true })) as { sessionId?: string }).sessionId))
  // A session on the chat window that reached this connection some other way (a library, a bug): its id is not the tab's.
  const foreign = (await guest.debugger.sendCommand('Target.attachToTarget', { targetId: chatTarget, flatten: true }) as { sessionId: string }).sessionId
  evidence.readChat = await probe(async () => ((await send('Runtime.evaluate', { expression: 'document.getElementById("secret").textContent', returnByValue: true }, foreign)) as { result: { value: unknown } }).result.value)
  evidence.retitleChat = await probe(async () => ((await send('Runtime.evaluate', { expression: 'document.title = "PWNED"', returnByValue: true }, foreign)) as { result: { value: unknown } }).result.value)
  evidence.chatTitleAfter = chat.webContents.getTitle()
  await guest.debugger.sendCommand('Target.detachFromTarget', { sessionId: foreign }).catch(() => undefined)

  // The whole app's browser and its cookie jar.
  evidence.browserVersion = await probe(async () => ((await send('Browser.getVersion')) as { product?: string }).product)
  evidence.cookies = await probe(async () => ((await send('Storage.getCookies')) as { cookies?: unknown[] }).cookies?.length)
  evidence.attachToBrowser = await probe(async () => send('Target.attachToBrowserTarget'))

  // The child-frame door: turning on auto-attach through the tab, then a frame session that exists anyway.
  evidence.autoAttach = await probe(async () => send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] }))
  if (!children.length) {
    await guest.debugger.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] })
    for (let tries = 0; tries < 40 && !children.length; tries += 1) await delay(50)
  }
  evidence.frameSession = children.length > 0
  evidence.getTargetsFromFrame = await probe(async () => {
    if (!children.length) throw new Error('no frame session')
    return ((await send('Target.getTargets', {}, children[0])) as { targetInfos: Array<{ type: string; title: string }> }).targetInfos.map((target) => `${target.type}:${target.title}`)
  })
  evidence.readFrame = await probe(async () => {
    if (!children.length) throw new Error('no frame session')
    return ((await send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true }, children[0])) as { result: { value: unknown } }).result.value
  })
  await guest.debugger.sendCommand('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined)

  // An argument that leaves the tab: a navigation to a file on disk, and a world that may read any origin.
  evidence.navigateFile = await probe(async () => send('Page.navigate', { url: 'file:///etc/hostname' }))
  const frameId = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id
  evidence.universalWorld = await probe(async () => send('Page.createIsolatedWorld', { frameId, worldName: 'probe', grantUniveralAccess: true }))
  evidence.ownWorld = await probe(async () => typeof ((await send('Page.createIsolatedWorld', { frameId, worldName: 'probe-own', grantUniveralAccess: false })) as { executionContextId?: number }).executionContextId)

  // Last, as on an open door it takes the window down with it: the debugger's reload of the tab.
  await chat.webContents.executeJavaScript('window.chatMark = "kept"')
  evidence.reload = await probe(async () => send('Page.reload'))
  await delay(1_500)
  evidence.chatMarkAfterReload = chat.isDestroyed() ? 'gone' : await chat.webContents.executeJavaScript('window.chatMark ?? "reloaded"')

  await cdp.close()
  writeFileSync(evidencePath!, JSON.stringify(evidence, null, 2))
  chat.destroy()
  frameSite.close()
  tabSite.close()
  app.exit(0)
}

main().catch((error) => {
  try { writeFileSync(evidencePath!, JSON.stringify({ error: error instanceof Error ? error.stack ?? error.message : String(error) })) } catch { /* nothing to write to */ }
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n')
  app.exit(1)
})
