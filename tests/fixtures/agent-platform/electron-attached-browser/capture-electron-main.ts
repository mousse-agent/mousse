// A real webview guest in a hidden window, captured through AttachedBrowserHost's capture watch while the agent's
// debugger stays attached. The guest keeps Electron's production default of background throttling.
import { app, BrowserWindow, nativeImage, type WebContents } from 'electron'
import { runWithoutGpu } from '../../electronWithoutGpu.mjs'
import { createServer, type AddressInfo } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { AttachedBrowserHost } from '../../../../src/main/browser/AttachedBrowserHost'
import { CAPTURE_WATCHED_ATTRIBUTE } from '../../../../src/main/browser/automation/electronGuest'
import type { GuestCaptureResult, GuestCaptureWatch } from '../../../../src/main/browser/automation/guestCapture'
import { profileBrowserPartition } from '../../../../src/main/browser/browserPolicy'
import type { AttachedBrowserCommand } from '../../../../src/mms/protocol/connectionCommands'
import type { BrowserWorkerRequest } from '../../../../src/shared/browser/types'

const evidencePath = process.env.MOUSSE_CAPTURE_EVIDENCE
const artifactRoot = process.env.MOUSSE_CAPTURE_ARTIFACTS
const userData = process.env.MOUSSE_CAPTURE_USER_DATA
const globalCss = process.env.MOUSSE_CAPTURE_GLOBAL_CSS
if (!evidencePath || !artifactRoot || !userData || !globalCss) {
  process.stderr.write('Capture fixture requires evidence, artifact, user-data and stylesheet paths\n')
  process.exit(1)
}

app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('Capture fixture timed out\n')
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(1)
}, 90_000).unref()

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Where the fixture got to, for a run that times out. */
const step = (name: string) => process.stderr.write(`capture fixture: ${name}
`)
const profileId = 'prof_capture'
const binding = { profileId, epoch: 3 }

/** The window's real inactive-tab rules, as the app loads them. */
function inactiveTabRules(): string {
  const css = readFileSync(globalCss!, 'utf8')
  const rules = css.match(/\.keep-mounted-layout-inactive[^{]*\{[^}]*\}/g) ?? []
  if (!rules.some((rule) => rule.includes('.browser-webview'))) throw new Error('global.css lost its inactive browser tab rule')
  return rules.join('\n')
}

async function startSite(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><title>${req.url === '/next.html' ? 'Next' : 'Painted'}</title><style>html,body{margin:0;height:100%}</style><div id="paint" style="position:fixed;inset:0"></div>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}

/** The colors the fixture paints, one per picture, at least 115 apart (RGB distance) from each other and from black and white. */
const PALETTE: ReadonlyArray<readonly [number, number, number]> = [[220, 30, 40], [30, 170, 60], [40, 70, 220], [230, 160, 20], [150, 40, 200], [20, 180, 190]]
/** What a stale or blank picture would show instead: any palette color, or a black or white frame. */
const CANDIDATES: ReadonlyArray<readonly [number, number, number]> = [...PALETTE, [0, 0, 0], [255, 255, 255]]
/**
 * How far a sample may sit from the painted color. A wide-gamut macOS display converts the guest's sRGB colors (up to
 * about 54 seen, e.g. 20,180,190 read as 71,167,181) on top of JPEG's error; still well short of the palette's spacing.
 */
const MAX_DISTANCE = 64
const distance = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/** Whether a JPEG shows the painted color at three points: each sample is nearest that color of all candidates, and close to it. */
function shows(bytes: Uint8Array, rgb: readonly [number, number, number]): { ok: boolean; sample: number[]; width: number; height: number } {
  const image = nativeImage.createFromBuffer(Buffer.from(bytes))
  const { width, height } = image.getSize()
  const bitmap = image.toBitmap()
  const at = (fx: number, fy: number) => {
    const index = (Math.floor(height * fy) * width + Math.floor(width * fx)) * 4
    return [bitmap[index + 2], bitmap[index + 1], bitmap[index]]
  }
  const points = [at(0.5, 0.5), at(0.2, 0.8), at(0.8, 0.2)]
  const matches = (point: number[]) => {
    const own = distance(point, rgb)
    return own <= MAX_DISTANCE && CANDIDATES.every((other) => other === rgb || distance(point, other) > own)
  }
  return { ok: width > 0 && points.every(matches), sample: points[0], width, height }
}

async function main(): Promise<void> {
  mkdirSync(userData!, { recursive: true })
  mkdirSync(artifactRoot!, { recursive: true })
  const site = await startSite()
  await app.whenReady()
  const registrations = new Map<string, Record<string, unknown>>()
  const requests: string[] = []
  const host = new AttachedBrowserHost({
    binding: () => binding,
    request: async <T>(_sender: WebContents, method: string, params: unknown) => {
      requests.push(method)
      const value = params as Record<string, unknown>
      if (method === 'browser.attachments.register') {
        registrations.set(String(value.uiTabId), value)
        return { ...value, profileId, profileEpoch: binding.epoch, artifactRoot } as T
      }
      return { ok: true } as T
    }
  })

  const window = new BrowserWindow({
    show: false,
    focusable: false,
    width: 900,
    height: 640,
    // Production window and guest preferences: background throttling stays on.
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  window.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload
    webPreferences.partition = profileBrowserPartition(profileId)
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
  })
  const attached = new Promise<WebContents>((resolve) => {
    window.webContents.on('did-attach-webview', (_event, guest) => {
      host.observeGuest(window.webContents, guest)
      guest.once('did-finish-load', () => resolve(guest))
    })
  })
  const page = `<!doctype html><html><head><style>html,body{margin:0;width:800px;height:600px}
    .browser-viewport{position:relative;width:800px;height:600px}.browser-webview{width:800px;height:600px;display:flex}
    ${inactiveTabRules()}</style></head><body>
    <div id="viewport" class="browser-viewport"><webview id="guest" class="browser-webview" src="${site.origin}/page.html" partition="${profileBrowserPartition(profileId)}"></webview></div>
    </body></html>`
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page))
  const guest = await attached
  const owner = window.webContents
  const { uiTabId } = await host.registerTab(owner, { localTabId: 'local_watch', webContentsId: guest.id, threadId: 'thread_watch' })
  const invoke = (method: BrowserWorkerRequest['method'], params: Record<string, unknown>) => host.handleCommand(owner, {
    commandId: 'command_' + randomUUID(), ...(registrations.get(uiTabId) as { registrationId: string; registrationEpoch: number }),
    profileId, profileEpoch: binding.epoch,
    request: { version: 1, id: 'request_' + randomUUID(), profileId, method, params }
  } as AttachedBrowserCommand, new AbortController().signal)

  // The agent's debugger is attached through its own session before any picture is taken.
  const opened = await invoke('session.open', { uiTabId, threadId: 'thread_watch' })
  if (!opened.ok) throw new Error('session.open failed: ' + opened.error?.message)
  const sessionId = (opened.result as { session: { id: string } }).session.id
  if (!guest.debugger.isAttached()) throw new Error('The agent debugger did not attach')
  const throttledBefore = guest.getBackgroundThrottling()
  const windowThrottledBefore = owner.getBackgroundThrottling()

  const colors = PALETTE
  let colorIndex = 0
  /** Paints a color no earlier picture had, then takes one picture: a stale frame would show the previous color. */
  async function freshCapture(watch: GuestCaptureWatch, label: string, attemptsAllowed = 1) {
    const color = colors[colorIndex++ % colors.length]
    step(label + ': paint')
    await guest.executeJavaScript(`document.getElementById('paint').style.background = 'rgb(${color.join(',')})'; 1`)
    await delay(400)
    const visibility = await guest.executeJavaScript('document.visibilityState') as string
    let result: GuestCaptureResult = { ok: false, reason: 'failed' }
    let attempts = 0
    // A consumer tries again after a failed picture; only the cases that allow it get more than one attempt.
    while (attempts < attemptsAllowed) {
      attempts += 1
      step(`${label}: capture ${attempts}`)
      result = await watch.capture()
      if (result.ok || result.reason !== 'failed') break
      await delay(250)
    }
    step(label + ': observe after ' + (result.ok ? 'picture' : result.reason))
    const observed = await invoke('observe', { sessionId })
    return {
      label,
      attempts,
      visibility,
      windowVisible: window.isVisible(),
      result: result.ok ? { ok: true, sequence: result.frame.sequence, bytes: result.frame.bytes.byteLength, ...shows(result.frame.bytes, color) } : { ok: false, reason: result.reason },
      debuggerAttached: guest.debugger.isAttached(),
      debuggerObserveOk: observed.ok
    }
  }

  const cases: unknown[] = []
  let watch = host.openCaptureWatch({ uiTabId, owner: { kind: 'thread', threadId: 'thread_watch' } })
  const throttledWhileWatched = guest.getBackgroundThrottling()
  const windowThrottledWhileWatched = owner.getBackgroundThrottling()
  cases.push(await freshCapture(watch, 'never-shown'))

  // The tab sits in an inactive pane: the window's rule hides an unwatched, agent-free tab, but not a watched one.
  await owner.executeJavaScript(`document.getElementById('viewport').classList.add('keep-mounted-layout-inactive'); 1`)
  const watchedStyle = await owner.executeJavaScript(`(() => { const el = document.getElementById('guest'); return { marked: el.hasAttribute(${JSON.stringify(CAPTURE_WATCHED_ATTRIBUTE)}), visibility: getComputedStyle(el).visibility } })()`)
  cases.push(await freshCapture(watch, 'inactive-tab'))
  // The last watch closes and a new one opens at once, before the old one's cleanup runs: the tab must stay drawn.
  watch.close()
  watch = host.openCaptureWatch({ uiTabId, owner: { kind: 'thread', threadId: 'thread_watch' } })
  await delay(300)
  const reopenedStyle = await owner.executeJavaScript(`(() => { const el = document.getElementById('guest'); return { marked: el.hasAttribute(${JSON.stringify(CAPTURE_WATCHED_ATTRIBUTE)}), visibility: getComputedStyle(el).visibility } })()`)
  const windowThrottledReopened = owner.getBackgroundThrottling()
  cases.push(await freshCapture(watch, 'reopened-inactive-tab'))
  await owner.executeJavaScript(`document.getElementById('viewport').classList.remove('keep-mounted-layout-inactive'); 1`)

  // Shown out of sight (as fullShellWindow.mjs does), then hidden again: the window the person closed or hid.
  const { width, height } = window.getBounds()
  window.setPosition(-20_000 - width, -20_000 - height)
  window.setSkipTaskbar(true)
  window.setOpacity(0)
  window.setIgnoreMouseEvents(true)
  window.showInactive()
  await delay(600)
  window.hide()
  await delay(600)
  cases.push(await freshCapture(watch, 'hidden-after-shown'))

  // A picture in flight when the page navigates, the tab changes owner or the tab closes is dropped.
  let openGate!: () => void
  const original = guest.capturePage.bind(guest)
  const gated = () => {
    const gate = new Promise<void>((resolve) => { openGate = resolve })
    let entered!: () => void
    const reached = new Promise<void>((resolve) => { entered = resolve })
    guest.capturePage = (async (...args: Parameters<WebContents['capturePage']>) => { entered(); await gate; return original(...args) }) as WebContents['capturePage']
    return reached
  }
  const restore = () => { guest.capturePage = original }

  let reached = gated()
  const duringNavigation = watch.capture()
  await reached
  const documentEvents: string[] = []
  const stopEvents = watch.onEvent((event) => documentEvents.push(event.kind))
  // The page navigates itself: a navigation from outside the page counts as the person's, and the agent would wait for them.
  const loaded = new Promise<void>((resolve) => guest.once('did-finish-load', () => resolve()))
  await guest.executeJavaScript(`location.href = '/next.html'; 1`)
  await loaded
  openGate(); restore()
  const navigation: GuestCaptureResult = await duringNavigation
  step('navigation capture: ' + (navigation.ok ? 'picture' : navigation.reason))
  stopEvents()
  // The new document's surface starts on the first request in a hidden window: that one picture may fail.
  cases.push(await freshCapture(watch, 'after-navigation', 3))

  reached = gated()
  const duringMove = watch.capture()
  await reached
  let endedBeforeOwnerRequest: boolean | null = null
  const ownerRequestsBefore = requests.filter((method) => method === 'browser.attachments.owner').length
  watch.onEvent((event) => {
    if (event.kind === 'ended') endedBeforeOwnerRequest = requests.filter((method) => method === 'browser.attachments.owner').length === ownerRequestsBefore
  })
  step('owner change')
  host.setTabOwner(owner, 'local_watch', null)
  openGate(); restore()
  const moved: GuestCaptureResult = await duringMove
  const afterMove = await watch.capture()
  const throttledAfterLastWatch = guest.getBackgroundThrottling()
  await delay(200)
  const windowThrottledAfterLastWatch = owner.getBackgroundThrottling()
  const releasedStyle = await owner.executeJavaScript(`document.getElementById('guest').hasAttribute(${JSON.stringify(CAPTURE_WATCHED_ATTRIBUTE)})`)
  const debuggerAfterMove = guest.debugger.isAttached()

  const free = host.openCaptureWatch({ uiTabId, owner: { kind: 'free' } })
  cases.push(await freshCapture(free, 'free-owner'))
  reached = gated()
  const duringClose = free.capture()
  await reached
  step('tab removal')
  await owner.executeJavaScript(`document.getElementById('guest').remove(); 1`)
  await delay(300)
  openGate(); restore()
  const closed: GuestCaptureResult = await duringClose

  const evidence = {
    passed: true,
    throttledBefore,
    throttledWhileWatched,
    throttledAfterLastWatch,
    windowThrottledBefore,
    windowThrottledWhileWatched,
    windowThrottledAfterLastWatch,
    watchedStyle,
    reopenedStyle,
    windowThrottledReopened,
    releasedStyle,
    cases,
    navigation: navigation.ok ? 'picture' : navigation.reason,
    documentEvents,
    moved: moved.ok ? 'picture' : moved.reason,
    afterMove: afterMove.ok ? 'picture' : afterMove.reason,
    endedBeforeOwnerRequest,
    debuggerAfterMove,
    closed: closed.ok ? 'picture' : closed.reason,
    freeEnded: free.ended
  }
  writeFileSync(evidencePath!, JSON.stringify(evidence, null, 2))
  await host.shutdown().catch(() => undefined)
  window.destroy()
  await site.close()
  app.exit(0)
}

main().catch((error) => {
  try {
    writeFileSync(evidencePath!, JSON.stringify({ passed: false, error: error instanceof Error ? error.stack ?? error.message : String(error) }, null, 2))
  } catch { /* ignore */ }
  process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n')
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(1)
})
