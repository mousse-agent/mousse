import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../../electronWithoutGpu.mjs'
import { createServer, type AddressInfo } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ElectronAttachedBrowserBackend } from '../../../../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../../../../src/main/browser/automation/registry'
import { wrapElectronWebContents } from '../../../../src/main/browser/automation/electronGuest'
import { createLoopbackAttachedPolicy } from '../../../../src/main/browser/automation/policy'
import { attachedUploadPort } from '../../../../src/main/browser/automation/uploads'
import { profileBrowserPartition } from '../../../../src/main/browser/browserPolicy'
import { createFilesystemArtifactPort } from '../../../../src/mms/browser/defaultPorts'
import type { BrowserActionResult, BrowserElement, BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../../../../src/shared/browser/types'

/**
 * An agent's steps on a page whose buttons open file choosers (`site/chooser.html`), in a real Electron webview through
 * the attached backend. Each step records the file-chooser interception it switched (`Page.setInterceptFileChooserDialog`),
 * the choosers the page opened, and what the page heard, so the test names what broke.
 */
const evidencePath = process.env.MOUSSE_ATTACHED_EVIDENCE
const artifactRoot = process.env.MOUSSE_ATTACHED_ARTIFACTS
const userData = process.env.MOUSSE_ATTACHED_USER_DATA
const hostHtml = process.env.MOUSSE_ATTACHED_HOST_HTML
const pageHtml = process.env.MOUSSE_ATTACHED_PAGE_HTML

if (!evidencePath || !artifactRoot || !userData || !hostHtml || !pageHtml) {
  process.stderr.write('Attached chooser fixture requires evidence, artifact, user-data, host, and page paths\n')
  process.exit(1)
}

app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('Attached chooser fixture timed out\n')
  app.exit(1)
}, 90_000).unref()

const profileId = 'prof_attached'
const profileEpoch = 'epoch_1'
const uiTabId = 'uitab_chooser'
const threadId = 'thread_chooser'

function request(method: BrowserWorkerRequest['method'], params: Record<string, unknown>): BrowserWorkerRequest {
  return { version: 1, id: 'id_' + randomUUID(), profileId, method, params }
}

async function startSite(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(readFileSync(pageHtml!))
    void req
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}

const evidence: Record<string, unknown> = {}
const failure = (response: BrowserWorkerResponse) => response.ok ? null : { code: response.error?.code, message: response.error?.message }

async function main(): Promise<void> {
  mkdirSync(userData!, { recursive: true })
  mkdirSync(artifactRoot!, { recursive: true })
  const site = await startSite()
  await app.whenReady()
  const partition = profileBrowserPartition(profileId)
  const registry = new TrustedGuestRegistry({
    expectedPartition: profileBrowserPartition,
    ownerBinding: ({ profileId: boundProfile, profileEpoch: boundEpoch, uiTabId: boundTab }) =>
      boundProfile === profileId && boundEpoch === profileEpoch && boundTab === uiTabId
  })
  // Every interception switch the backend sends, in order; and a press held until the test lets it go (the Stop case).
  const switches: Array<{ enabled: unknown; cancel: unknown }> = []
  let holdPress: (() => Promise<void>) | undefined
  const backend = new ElectronAttachedBrowserBackend({
    registry,
    policy: createLoopbackAttachedPolicy(),
    journal: { append() {} },
    artifacts: createFilesystemArtifactPort(artifactRoot!),
    uploads: attachedUploadPort((profile, sessionId) => join(artifactRoot!, profile, sessionId)),
    browserVersion: process.versions.chrome,
    interceptCommand: async (method, params) => {
      if (method === 'Page.setInterceptFileChooserDialog') switches.push({ enabled: params?.enabled, cancel: params?.cancel })
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed' && holdPress) await holdPress()
    }
  })
  const host = new BrowserWindow({
    show: false,
    focusable: false,
    width: 1280,
    height: 720,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  })
  host.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload
    webPreferences.partition = partition
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.javascript = true
    webPreferences.backgroundThrottling = false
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
  const initialHost = readFileSync(hostHtml!, 'utf8').replace('src="about:blank"', `src="${site.origin}/chooser.html"`)
  await host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(initialHost))
  const guest = await attached
  const page = <T>(expression: string) => guest.executeJavaScript(expression) as Promise<T>

  const opened = await backend.call(request('session.open', { uiTabId, threadId }))
  if (!opened.ok) throw new Error('session.open failed: ' + opened.error?.message)
  const { session } = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
  // The choosers Chromium reports on the tab's debugger, whoever listens.
  let choosers = 0
  guest.debugger.on('message', (_event, method) => { if (method === 'Page.fileChooserOpened') choosers += 1 })
  const observe = async () => {
    const observed = await backend.call(request('observe', { sessionId: session.id }))
    if (!observed.ok) throw new Error('observe failed: ' + observed.error?.message)
    return observed.result as BrowserObservation
  }
  const button = (observation: BrowserObservation, name: string) =>
    observation.elements.find((element: BrowserElement) => element.role === 'button' && element.name === name)?.ref ?? 'el_missing'
  const act = (observation: BrowserObservation, action: Record<string, unknown>, signal?: AbortSignal) => backend.call(request('act', {
    requestId: 'req_' + randomUUID(), sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
    observationId: observation.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000, action
  }), signal ? { signal } : {})
  // One step: what it answered, the switches it sent, the choosers it saw, and what the page then shows.
  const step = async (run: () => Promise<BrowserWorkerResponse>) => {
    switches.length = 0
    const before = choosers
    const response = await run()
    // What the page heard reaches it a moment after the step answers.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const result = response.ok ? response.result as BrowserActionResult : undefined
    return {
      error: failure(response),
      outcome: result?.outcome ?? null,
      message: result?.message ?? null,
      switches: [...switches],
      choosers: choosers - before,
      chosen: await page<string>('document.getElementById("chosen").textContent'),
      events: await page<string>('document.getElementById("events").textContent')
    }
  }
  const staged = (name: string, body: string) => {
    const id = 'upload_' + randomUUID().slice(0, 8)
    const folder = join(artifactRoot!, profileId, session.id, 'uploads', id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, name), body)
    return [{ artifactId: id, path: join(folder, name), byteLength: Buffer.byteLength(body), displayName: name, mediaType: 'text/plain' }]
  }
  evidence.passed = true
  // Before any step: the page's choosers are the window's own.
  evidence.idleSwitches = [...switches]

  // 1. A click on Upload opens the chooser: closed at once, the page hears cancel, and the agent is told what to do.
  const first = await observe()
  evidence.click = await step(() => act(first, { type: 'click', target: { kind: 'ref', ref: button(first, 'Upload') } }))

  // 2. An upload on the same button: its chooser takes the staged file.
  const second = await observe()
  evidence.uploadButton = await step(() => act(second, {
    type: 'upload', target: { kind: 'ref', ref: button(second, 'Upload') }, files: ['report.txt'], resolvedArtifacts: staged('report.txt', 'quarterly')
  }))

  // 3. An upload the chooser's input refuses (it takes PDFs only): the step fails, and interception still ends.
  const fourth = await observe()
  evidence.refused = await step(() => act(fourth, {
    type: 'upload', target: { kind: 'ref', ref: button(fourth, 'Upload PDF') }, files: ['notes.txt'], resolvedArtifacts: staged('notes.txt', 'notes')
  }))

  // 4. A step stopped while its click is under way: interception still ends.
  const fifth = await observe()
  const stop = new AbortController()
  holdPress = async () => {
    holdPress = undefined
    stop.abort()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  evidence.stopped = await step(() => act(fifth, { type: 'click', target: { kind: 'ref', ref: button(fifth, 'Upload') } }, stop.signal))

  // 5. After all that the page is not stuck: the next click's chooser opens, and is closed as the first was.
  const sixth = await observe()
  evidence.again = await step(() => act(sixth, { type: 'click', target: { kind: 'ref', ref: button(sixth, 'Upload') } }))

  writeFileSync(evidencePath!, JSON.stringify(evidence, null, 2))
  await backend.call(request('session.close', { sessionId: session.id }))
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
