import { app, BrowserWindow, nativeImage, session as electronSession } from 'electron'
import { runWithoutGpu } from '../../electronWithoutGpu.mjs'
import { createServer, type AddressInfo, type IncomingHttpHeaders } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ElectronAttachedBrowserBackend } from '../../../../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../../../../src/main/browser/automation/registry'
import { captureGuestThumbnail, wrapElectronWebContents } from '../../../../src/main/browser/automation/electronGuest'
import { createLoopbackAttachedPolicy } from '../../../../src/main/browser/automation/policy'
import { prepareBrowserGuestSession } from '../../../../src/main/browser/browserGuestPreload'
import { profileBrowserPartition } from '../../../../src/main/browser/browserPolicy'
import { createFilesystemArtifactPort } from '../../../../src/mms/browser/defaultPorts'
import type { BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../../../../src/shared/browser/types'

/**
 * The in-app browser's reliability, in a real Electron webview of a hidden window, against a local site
 * (`site/reliability.html`) on 127.0.0.1 at a random port. The tab's session is readied as the app readies a profile's
 * (`prepareBrowserGuestSession`, with the built browser preload). Each step writes what it saw to the evidence file,
 * failed or not, so the test names what broke:
 * - identity: the headers the site got, and what the page reads;
 * - a passkey request with no authenticator, and when it ended;
 * - pictures of the hidden tab: an agent's screenshot and the chat's thumbnail, with the colours at known points;
 * - typing non-ASCII text, newlines and long text, and a click;
 * - a second run on the tab: refused while the first drives it, then the same tab once it closed;
 * - the debugger detached under the session: the next steps, in the same session (it attached the debugger again);
 * - a cross-site navigation, and a renderer crash with a reload: the same session's next steps (Electron keeps the
 *   debugger across both, which `crossSiteDetached` and `crashDetached` record);
 * - the person taking the tab back: the session driving it ends.
 */
const evidencePath = process.env.MOUSSE_ATTACHED_EVIDENCE
const artifactRoot = process.env.MOUSSE_ATTACHED_ARTIFACTS
const userData = process.env.MOUSSE_ATTACHED_USER_DATA
const hostHtml = process.env.MOUSSE_ATTACHED_HOST_HTML
const pageHtml = process.env.MOUSSE_ATTACHED_PAGE_HTML
const preload = process.env.MOUSSE_ATTACHED_PRELOAD

if (!evidencePath || !artifactRoot || !userData || !hostHtml || !pageHtml || !preload) {
  process.stderr.write('Reliability fixture requires evidence, artifact, user-data, host, page and preload paths\n')
  process.exit(1)
}

const DISPLAYLESS = process.platform === 'linux' && process.argv.includes('--ozone-platform=headless')
app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
if (!DISPLAYLESS) app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('Reliability fixture timed out\n')
  try { writeFileSync(evidencePath!, JSON.stringify({ ...evidence, passed: false, error: 'fixture timed out' }, null, 2)) } catch { /* ignore */ }
  app.exit(1)
}, 100_000).unref()

const profileId = 'prof_attached'
const profileEpoch = 'epoch_1'
const uiTabId = 'uitab_reliability'
const threadId = 'thread_reliability'

function request(method: BrowserWorkerRequest['method'], params: Record<string, unknown>): BrowserWorkerRequest {
  return { version: 1, id: 'id_' + randomUUID(), profileId, method, params }
}

const evidence: Record<string, unknown> = {}
const failure = (response: BrowserWorkerResponse) => response.ok ? null : { code: response.error?.code, message: response.error?.message }

/** The site: the page for every path, and the headers each request of the page came with. */
async function startSite(): Promise<{ port: number; requests: Array<{ path: string; host: string; headers: IncomingHttpHeaders }>; close: () => Promise<void> }> {
  const requests: Array<{ path: string; host: string; headers: IncomingHttpHeaders }> = []
  const server = createServer((req, res) => {
    requests.push({ path: req.url ?? '/', host: req.headers.host ?? '', headers: req.headers })
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(readFileSync(pageHtml!))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections()
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
}

/** The colour at a point of a picture, in CSS pixels of a 1280-wide page (the picture may be scaled). */
function colourAt(image: Electron.NativeImage, x: number, y: number, pageWidth = 1280): [number, number, number] {
  const size = image.getSize()
  const scale = size.width / pageWidth
  const px = Math.min(size.width - 1, Math.round(x * scale))
  const py = Math.min(size.height - 1, Math.round(y * scale))
  const bitmap = image.toBitmap() // BGRA
  const at = (py * size.width + px) * 4
  return [bitmap[at + 2]!, bitmap[at + 1]!, bitmap[at]!]
}

async function main(): Promise<void> {
  mkdirSync(userData!, { recursive: true })
  mkdirSync(artifactRoot!, { recursive: true })
  const site = await startSite()
  // localhost is a secure context (a passkey request needs one); 127.0.0.1 is another site of the same server.
  const origin = `http://localhost:${site.port}`
  const otherSite = `http://127.0.0.1:${site.port}`
  await app.whenReady()
  const partition = profileBrowserPartition(profileId)
  // As the app readies a profile's browser session: the reduced Chrome identity and the browser preload.
  prepareBrowserGuestSession(electronSession.fromPartition(partition), { filePath: preload! })
  const registry = new TrustedGuestRegistry({
    expectedPartition: profileBrowserPartition,
    ownerBinding: ({ profileId: boundProfile, profileEpoch: boundEpoch, uiTabId: boundTab }) =>
      boundProfile === profileId && boundEpoch === profileEpoch && boundTab === uiTabId
  })
  const backend = new ElectronAttachedBrowserBackend({
    registry,
    policy: createLoopbackAttachedPolicy(),
    journal: { append() {} },
    artifacts: createFilesystemArtifactPort(artifactRoot!),
    browserVersion: process.versions.chrome
  })
  // Hidden for the whole run: the tab is out of sight, as a bot's is behind the app.
  // On Linux Aura, a native window that has never been shown has no compositor surface; under displayless headless
  // ozone, showing once and hiding immediately creates the native surface before hiding (as in a hidden app window),
  // keeping the guest on the real native compositor path (`isOffscreen() === false`).
  const host = new BrowserWindow({
    show: false,
    ...(DISPLAYLESS ? { frame: false } : { focusable: false }),
    width: 1280,
    height: 720,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  host.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload
    webPreferences.partition = partition
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.javascript = true
  })
  const attached = new Promise<Electron.WebContents>((resolve, reject) => {
    host.webContents.on('did-attach-webview', (_event, guest) => {
      registry.registerGuest({
        guest: wrapElectronWebContents(guest),
        owner: wrapElectronWebContents(host.webContents),
        profileId,
        profileEpoch,
        uiTabId,
        thread: { kind: 'thread', threadId }
      })
      guest.once('did-finish-load', () => resolve(guest))
      guest.once('did-fail-load', (_event, code, description, url, mainFrame) => {
        if (mainFrame) reject(new Error(`Fixture guest navigation failed (${code}): ${description}: ${url}`))
      })
    })
  })
  const initialHost = readFileSync(hostHtml!, 'utf8').replace('src="about:blank"', `src="${origin}/reliability.html"`)
  await host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(initialHost))
  const guest = await attached
  if (DISPLAYLESS) {
    host.showInactive()
    await new Promise((resolve) => setTimeout(resolve, 150))
    host.hide()
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  const page = <T>(expression: string) => guest.executeJavaScript(expression) as Promise<T>
  evidence.passed = true

  // 1. Identity: what the site was sent, and what the page reads of itself.
  const first = site.requests.find((entry) => entry.path === '/reliability.html')
  evidence.identity = {
    chromeVersion: process.versions.chrome,
    platform: process.platform,
    userAgent: first?.headers['user-agent'] ?? null,
    secChUa: first?.headers['sec-ch-ua'] ?? null,
    secChUaMobile: first?.headers['sec-ch-ua-mobile'] ?? null,
    secChUaPlatform: first?.headers['sec-ch-ua-platform'] ?? null,
    navigatorUserAgent: await page<string>('navigator.userAgent')
  }

  // 2. A passkey request with nothing to answer it: started now, read once the steps below are done.
  await page(`(() => {
    window.passkey = { started: performance.now() }
    navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), rpId: 'localhost', timeout: 600000, userVerification: 'preferred' } })
      .then(() => { window.passkey.outcome = 'resolved' }, (error) => { window.passkey.outcome = error && error.name })
      .finally(() => { window.passkey.elapsed = performance.now() - window.passkey.started })
    return true
  })()`)

  // 3. The first run's session, and pictures of the hidden tab.
  const open = (runId: string, url?: string) => backend.call(request('session.open', { uiTabId, threadId, runId, ...(url ? { url } : {}) }))
  const openedA = await open('run_1')
  if (!openedA.ok) throw new Error('session.open failed: ' + openedA.error?.message)
  const sessionA = (openedA.result as { session: BrowserSessionRecord }).session
  const observe = async (session: BrowserSessionRecord, params: Record<string, unknown> = {}) => backend.call(request('observe', { sessionId: session.id, ...params }))
  const act = (session: BrowserSessionRecord, observation: BrowserObservation, action: Record<string, unknown>) => backend.call(request('act', {
    requestId: 'req_' + randomUUID(), sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
    observationId: observation.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000, action
  }))
  const refOf = (observation: BrowserObservation, name: string, role = 'textbox') => observation.elements.find((element) => element.role === role && element.name === name)?.ref ?? 'el_missing'
  const fresh = async (session: BrowserSessionRecord): Promise<BrowserObservation> => {
    const observed = await observe(session)
    if (!observed.ok) throw new Error('observe failed: ' + observed.error?.message)
    return observed.result as BrowserObservation
  }

  evidence.windowVisible = host.isVisible()
  evidence.guestOffscreen = guest.isOffscreen()
  const shot = await observe(sessionA, { includeScreenshot: true })
  const shotObservation = shot.ok ? shot.result as BrowserObservation : undefined
  let screenshot: Record<string, unknown> = { error: failure(shot) }
  if (shotObservation?.screenshot?.artifactId) {
    const bytes = readFileSync(join(artifactRoot!, profileId, sessionA.id, shotObservation.screenshot.artifactId))
    const image = nativeImage.createFromBuffer(bytes)
    screenshot = {
      error: null,
      png: bytes.subarray(0, 8).toString('hex'),
      width: image.getSize().width,
      red: colourAt(image, 320, 100),
      blue: colourAt(image, 960, 100)
    }
  }
  evidence.screenshot = screenshot
  const thumbnail = await captureGuestThumbnail(guest, 320, 5_000)
  if (thumbnail) {
    const image = nativeImage.createFromBuffer(Buffer.from(thumbnail.data, 'base64'))
    evidence.thumbnail = { width: thumbnail.width, red: colourAt(image, 320, 100), blue: colourAt(image, 960, 100) }
  } else {
    evidence.thumbnail = null
  }

  // 4. Typing lands exactly: non-ASCII text in a field, then newlines and tabs, then long text, in a text area.
  const nonAscii = 'Zoë’s café — 日本語 ✓ 😀'
  const multiLine = 'first line\nsecond line — ü\n\n\tindented 😀\nlast'
  const long = Array.from({ length: 30 }, (_, index) => `line ${index + 1}: ${'ab cd ef '.repeat(5)}é`).join('\n')
  const typing: Record<string, unknown> = {}
  let observation = await fresh(sessionA)
  const typedTitle = await act(sessionA, observation, { type: 'fill', target: { kind: 'ref', ref: refOf(observation, 'Title') }, text: nonAscii })
  typing.title = { error: failure(typedTitle), exact: (await page<string>('document.getElementById("title").value')) === nonAscii }
  observation = await fresh(sessionA)
  const typedNotes = await act(sessionA, observation, { type: 'fill', target: { kind: 'ref', ref: refOf(observation, 'Notes') }, text: multiLine })
  typing.multiLine = { error: failure(typedNotes), exact: (await page<string>('document.getElementById("notes").value')) === multiLine }
  observation = await fresh(sessionA)
  const typedLong = await act(sessionA, observation, { type: 'fill', target: { kind: 'ref', ref: refOf(observation, 'Notes') }, text: long })
  const longValue = await page<string>('document.getElementById("notes").value')
  typing.long = { error: failure(typedLong), exact: longValue === long, length: longValue.length, expected: long.length }
  observation = await fresh(sessionA)
  const saved = await act(sessionA, observation, { type: 'click', target: { kind: 'ref', ref: refOf(observation, 'Save', 'button') } })
  typing.click = { error: failure(saved), saved: await page<string>('document.getElementById("saved").textContent') }
  evidence.typing = typing

  // 2 (end). The passkey request ended by its deadline.
  const passkeyDeadline = Date.now() + 25_000
  let passkey: { outcome?: string; elapsed?: number } = {}
  while (Date.now() < passkeyDeadline) {
    passkey = JSON.parse(await page<string>('JSON.stringify(window.passkey)')) as typeof passkey
    if (passkey.outcome) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  evidence.passkey = passkey

  // 5. A second run: refused while the first drives the tab, then given the same tab once the first closed.
  const whileFirst = await open('run_2')
  await backend.call(request('session.close', { sessionId: sessionA.id }))
  const afterFirst = await open('run_2')
  const sessionB = afterFirst.ok ? (afterFirst.result as { session: BrowserSessionRecord }).session : undefined
  evidence.secondRun = {
    whileFirst: failure(whileFirst),
    afterFirst: failure(afterFirst),
    // Its page is the one the first run typed in (one tab is registered: the reuse is what is checked).
    sameTab: afterFirst.ok && (afterFirst.result as { observation: BrowserObservation }).observation.url === guest.getURL()
      && (await page<string>('document.getElementById("saved").textContent')).startsWith('saved:')
  }
  if (!sessionB) throw new Error('second run did not open: ' + afterFirst.error?.message)

  // 6. The debugger detached under the session (the session's own detach after a timed-out command, or after a failed
  // focus restore): the next steps attach it again. Every step below runs in the run's one session, sessionB: none
  // opens a new session, so a step that works after a detach shows that session attached its debugger again.
  const reattach: Record<string, unknown> = {}
  let detaches = 0
  guest.debugger.on('detach', () => { detaches += 1 })
  guest.debugger.detach()
  reattach.detachedWas = !guest.debugger.isAttached()
  const afterDetach = await observe(sessionB)
  reattach.observe = failure(afterDetach)
  if (afterDetach.ok) {
    const read = afterDetach.result as BrowserObservation
    const filled = await act(sessionB, read, { type: 'fill', target: { kind: 'ref', ref: refOf(read, 'Title') }, text: 'after detach' })
    reattach.fill = { error: failure(filled), value: await page<string>('document.getElementById("title").value') }
  }
  reattach.attachedAgain = guest.debugger.isAttached()

  // A cross-site navigation (a new renderer process for the tab) by the session's own step, then a step there.
  const beforeNavigation = detaches
  const here = await observe(sessionB)
  const navigated = here.ok
    ? await act(sessionB, here.result as BrowserObservation, { type: 'navigate', url: `${otherSite}/reliability.html` })
    : here
  reattach.crossSiteOpen = failure(navigated)
  // Whether the navigation took the debugger away (Electron keeps it across a renderer swap): the step after it shows
  // the run's session goes on, and a re-attach only if it did.
  reattach.crossSiteDetached = detaches > beforeNavigation
  const atOtherSite = await observe(sessionB)
  reattach.crossSiteSameSession = atOtherSite.ok
  if (atOtherSite.ok) {
    const read = atOtherSite.result as BrowserObservation
    const filled = await act(sessionB, read, { type: 'fill', target: { kind: 'ref', ref: refOf(read, 'Title') }, text: 'other site' })
    reattach.crossSite = { error: failure(filled), url: guest.getURL(), value: await page<string>('document.getElementById("title").value') }
  } else {
    reattach.crossSite = { error: failure(atOtherSite), url: guest.getURL(), value: '' }
  }

  // The renderer crashes, and the tab is reloaded: the same session takes its next step. Whether the crash took the
  // debugger away is recorded (Electron keeps it): only then would the step show a re-attach.
  const beforeCrash = detaches
  const gone = new Promise<string>((resolve) => guest.once('render-process-gone', (_event, details) => resolve(details.reason)))
  guest.forcefullyCrashRenderer()
  reattach.crashReason = await gone
  const reloaded = new Promise<void>((resolve) => guest.once('did-finish-load', () => resolve()))
  guest.reload()
  await reloaded
  reattach.crashDetached = detaches > beforeCrash
  const afterCrash = await observe(sessionB)
  reattach.crashObserve = failure(afterCrash)
  reattach.crashSameSession = afterCrash.ok
  if (afterCrash.ok) {
    const read = afterCrash.result as BrowserObservation
    const filled = await act(sessionB, read, { type: 'fill', target: { kind: 'ref', ref: refOf(read, 'Title') }, text: 'after crash' })
    reattach.crashFill = { error: failure(filled), value: await page<string>('document.getElementById("title").value') }
  }
  evidence.reattach = reattach

  // 7. The person takes the tab back: the session driving it ends at once.
  backend.tabTakenBack(uiTabId)
  const takenBack = await observe(sessionB)
  evidence.takenBack = failure(takenBack)

  writeFileSync(evidencePath!, JSON.stringify(evidence, null, 2))
  await backend.call(request('session.close', { sessionId: sessionB.id }))
  await backend.shutdown({ timeoutMs: 5_000 })
  host.destroy()
  await site.close()
  app.exit(0)
}

main().catch((error) => {
  try {
    writeFileSync(evidencePath!, JSON.stringify({ ...evidence, passed: false, error: error instanceof Error ? error.stack ?? error.message : String(error) }, null, 2))
  } catch { /* ignore */ }
  process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n')
  app.exit(1)
})
