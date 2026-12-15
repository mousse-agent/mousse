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
 * Reads and drives a dense page (`site/dense.html`) in a real Electron webview through the attached backend, and writes
 * what each step gave to the evidence file. Every step is recorded, failed or not, so the test names what broke.
 */
const evidencePath = process.env.MOUSSE_ATTACHED_EVIDENCE
const artifactRoot = process.env.MOUSSE_ATTACHED_ARTIFACTS
const userData = process.env.MOUSSE_ATTACHED_USER_DATA
const hostHtml = process.env.MOUSSE_ATTACHED_HOST_HTML
const pageHtml = process.env.MOUSSE_ATTACHED_PAGE_HTML

if (!evidencePath || !artifactRoot || !userData || !hostHtml || !pageHtml) {
  process.stderr.write('Attached reading fixture requires evidence, artifact, user-data, host, and page paths\n')
  process.exit(1)
}

app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('Attached reading fixture timed out\n')
  app.exit(1)
}, 90_000).unref()

const profileId = 'prof_attached'
const profileEpoch = 'epoch_1'
const uiTabId = 'uitab_dense'
const threadId = 'thread_dense'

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
const brief = (element: BrowserElement | undefined) => element ? { role: element.role, name: element.name, text: element.text, states: element.states } : null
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
  const sent: Array<{ method: string; type?: unknown; text?: unknown }> = []
  const backend = new ElectronAttachedBrowserBackend({
    registry,
    policy: createLoopbackAttachedPolicy(),
    journal: { append() {} },
    artifacts: createFilesystemArtifactPort(artifactRoot!),
    uploads: attachedUploadPort((profile, sessionId) => join(artifactRoot!, profile, sessionId)),
    browserVersion: process.versions.chrome,
    interceptCommand: async (method, params) => {
      if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') sent.push({ method, type: params?.type, text: params?.text })
    }
  })
  const host = new BrowserWindow({
    show: false,
    focusable: false,
    width: 1280,
    height: 720,
    // Drawn offscreen, so it can draw few frames (`setFrameRate`).
    webPreferences: { offscreen: true, webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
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
  const initialHost = readFileSync(hostHtml!, 'utf8').replace('src="about:blank"', `src="${site.origin}/dense.html"`)
  await host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(initialHost))
  const guest = await attached
  // The page draws two frames a second, as a hidden window on a busy computer can: a step must see the page as it is
  // drawn, not as it was. Set once the page is shown: its frames keep the rate they started with.
  host.webContents.setFrameRate(2)
  const page = <T>(expression: string) => guest.executeJavaScript(expression) as Promise<T>

  const opened = await backend.call(request('session.open', { uiTabId, threadId }))
  if (!opened.ok) throw new Error('session.open failed: ' + opened.error?.message)
  const { session } = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
  const observe = async (params: Record<string, unknown> = {}) => {
    const observed = await backend.call(request('observe', { sessionId: session.id, ...params }))
    if (!observed.ok) throw new Error('observe failed: ' + observed.error?.message)
    return observed.result as BrowserObservation
  }
  const act = (observation: BrowserObservation, action: Record<string, unknown>) => backend.call(request('act', {
    requestId: 'req_' + randomUUID(), sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
    observationId: observation.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000, action
  }))
  evidence.passed = true

  // 1. Search the whole page: the text sits at the end, far past the observation budget and the viewport.
  const full = await observe({ visibleOnly: false })
  evidence.fullTruncated = full.truncated
  const found = await backend.call(request('find', { sessionId: session.id, tabId: full.tabId, text: 'quarterly report' }))
  const foundElements = found.ok ? (found.result as { elements: BrowserElement[] }).elements : []
  evidence.find = { error: failure(found), names: foundElements.map((element) => element.name ?? element.text ?? '') }
  // Text that runs from a field's name into its value.
  const total = await backend.call(request('find', { sessionId: session.id, tabId: full.tabId, text: 'Total $5' }))
  const totalElements = ((total as { result?: { elements?: BrowserElement[] } }).result?.elements ?? [])
  evidence.findAcross = { error: failure(total), names: totalElements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`) }
  const waited = await backend.call(request('wait', { sessionId: session.id, condition: { type: 'text', text: 'quarterly report' }, timeoutMs: 1_500 }))
  evidence.waitText = { error: failure(waited) }

  // 2. What the observation says about the controls.
  const byName = (observation: BrowserObservation, part: string, role?: string) =>
    observation.elements.find((element) => (!role || element.role === role) && (element.name ?? '').includes(part))
  const rowCheckbox = full.elements.find((element) => element.role === 'checkbox' && /Message 1 from/.test(element.name ?? ''))
  const rowStar = full.elements.find((element) => element.role === 'button' && /Message 2 from/.test(element.name ?? ''))
  evidence.rowCheckbox = brief(rowCheckbox)
  evidence.rowStar = brief(rowStar)
  evidence.agree = brief(byName(full, 'I agree', 'checkbox'))
  evidence.news = brief(byName(full, 'Send me news', 'checkbox'))
  evidence.colour = brief(byName(full, 'Colour', 'combobox'))
  const visible = await observe()
  evidence.attachVisibleOnly = brief(visible.elements.find((element) => /attach|file/i.test(`${element.name ?? ''} ${element.text ?? ''}`) && element.states.includes('hidden')))

  // A hidden file input takes an upload of a file Mousse staged.
  const uploads = join(artifactRoot!, profileId, session.id, 'uploads', 'upload_1')
  mkdirSync(uploads, { recursive: true })
  writeFileSync(join(uploads, 'notes.txt'), 'notes')
  const attach = visible.elements.find((element) => element.states.includes('file-input'))
  const uploaded = await act(visible, {
    type: 'upload', target: { kind: 'ref', ref: attach?.ref ?? 'el_missing' }, files: ['notes.txt'],
    resolvedArtifacts: [{ artifactId: 'upload_1', path: join(uploads, 'notes.txt'), byteLength: 5, displayName: 'notes.txt' }]
  })
  evidence.uploadHidden = { error: failure(uploaded), file: await page<string>('(() => { const f = document.getElementById("attach").files[0]; return f ? f.name + ":" + f.size : "none" })()') }

  // 3. Typing: short plain text goes in as key presses; long text in one insert.
  sent.length = 0
  const typed = await act(visible, { type: 'fill', target: { kind: 'ref', ref: byName(visible, 'Note', 'textbox')?.ref ?? 'el_missing' }, text: 'hello world' })
  evidence.typeShort = {
    error: failure(typed),
    value: await page<string>('document.getElementById("note").value'),
    keydowns: await page<string>('document.getElementById("note-keys").textContent'),
    inserts: sent.filter((entry) => entry.method === 'Input.insertText').length
  }
  sent.length = 0
  const long = 'x'.repeat(240)
  const afterShort = await observe()
  const typedLong = await act(afterShort, { type: 'fill', target: { kind: 'ref', ref: byName(afterShort, 'Note', 'textbox')?.ref ?? 'el_missing' }, text: long })
  evidence.typeLong = {
    error: failure(typedLong),
    valueLength: (await page<string>('document.getElementById("note").value')).length,
    inserts: sent.filter((entry) => entry.method === 'Input.insertText').length,
    chars: sent.filter((entry) => entry.type === 'char').length
  }

  // 4. Picking an option by its label, and one the select does not have.
  const forSelect = await observe()
  const colourRef = byName(forSelect, 'Colour', 'combobox')?.ref ?? 'el_missing'
  const picked = await act(forSelect, { type: 'select', target: { kind: 'ref', ref: colourRef }, values: ['Blue'] })
  evidence.selectLabel = { error: failure(picked), value: await page<string>('document.getElementById("colour-out").textContent') }
  const afterPick = await observe()
  const missing = await act(afterPick, { type: 'select', target: { kind: 'ref', ref: byName(afterPick, 'Colour', 'combobox')?.ref ?? 'el_missing' }, values: ['Purple'] })
  evidence.selectMissing = { error: failure(missing), value: await page<string>('document.getElementById("colour").value') }

  // 5. A click on a button's own words lands on the ripple inside the same button; a real overlay still stops one.
  const forClick = await observe()
  const archiveText = forClick.elements.find((element) => element.role === 'StaticText' && element.name === 'Archive all')
  const archived = await act(forClick, { type: 'click', target: { kind: 'ref', ref: archiveText?.ref ?? 'el_missing' } })
  evidence.clickInner = { error: failure(archived), outcome: archived.ok ? (archived.result as BrowserActionResult).outcome : null, clicks: await page<string>('document.getElementById("clicks").textContent') }
  const forBlocked = await observe()
  const blocked = await act(forBlocked, { type: 'click', target: { kind: 'ref', ref: byName(forBlocked, 'Delete all', 'button')?.ref ?? 'el_missing' } })
  evidence.clickOverlay = { error: failure(blocked), clicks: await page<string>('document.getElementById("clicks").textContent') }

  // 6. A scroll that names one delta, and a ref from an observation 12 readings back. The page takes a wheel only on its
  // next frame, so the scroll is read back at once.
  const forScroll = await observe()
  const scrolled = await act(forScroll, { type: 'scroll', deltaY: 200 })
  evidence.scrollOneDelta = { error: failure(scrolled), scrollY: await page<number>('scrollY') }
  const old = await observe({ visibleOnly: false })
  const oldRef = byName(old, 'I agree', 'checkbox')?.ref
  const oldObservation = oldRef ? old : undefined
  for (let index = 0; index < 12; index += 1) await observe()
  const checked = oldObservation
    ? await act(oldObservation, { type: 'check', target: { kind: 'ref', ref: oldRef! }, checked: true })
    : { ok: false, error: { code: 'fixture', message: 'checkbox not observed' } } as BrowserWorkerResponse
  evidence.oldRef = {
    error: failure(checked),
    agree: await page<boolean>('document.getElementById("agree").checked'),
    rowsChecked: await page<number>('document.querySelectorAll("#mail input:checked").length')
  }

  // 7. A check is read back after its click: one the page refuses, and one that lands beside a box the page moved, fail
  // without a second click; a switch says its state in `aria-checked`; a radio button is not unchecked by a click.
  const forChecks = await observe({ visibleOnly: false })
  const check = (ref: string | undefined, value: boolean) => act(forChecks, { type: 'check', target: { kind: 'ref', ref: ref ?? 'el_missing' }, checked: value })
  const toggles = () => page<string>('document.getElementById("toggles").textContent')
  const refused = await check(byName(forChecks, 'Keep me signed in', 'checkbox')?.ref, true)
  evidence.checkRefused = { error: failure(refused), checked: await page<boolean>('document.getElementById("refuse").checked'), toggles: await toggles() }
  const moved = await check(byName(forChecks, 'Remind me', 'checkbox')?.ref, true)
  evidence.checkMoved = { error: failure(moved), checked: await page<boolean>('document.getElementById("shifty").checked'), toggles: await toggles() }
  const switched = await check(byName(forChecks, 'Dark mode', 'switch')?.ref, true)
  evidence.checkSwitch = { error: failure(switched), ariaChecked: await page<string>('document.getElementById("dark").getAttribute("aria-checked")') }
  const radio = await check(byName(forChecks, 'Small', 'radio')?.ref, false)
  evidence.uncheckRadio = { error: failure(radio), checked: await page<boolean>('document.getElementById("small").checked') }

  // Every step so far waited for the page's frames: none of it ran in the page's own world.
  evidence.pageFrameRequests = await page<number>('window.pageFrameRequests')

  // 8. A box the page replaces when it is ticked (a to-do moved to the done list), and one whose click opens another
  // page: the old box cannot say what the click did, so the step says it could not confirm it, and does not fail.
  // Last, as it leaves the page.
  const forReplaced = await observe({ visibleOnly: false })
  const outcome = (response: BrowserWorkerResponse) => {
    const result = response.ok ? response.result as BrowserActionResult : undefined
    return { outcome: result?.outcome ?? null, message: result?.message ?? null }
  }
  const replaced = await act(forReplaced, { type: 'check', target: { kind: 'ref', ref: byName(forReplaced, 'Water the plants', 'checkbox')?.ref ?? 'el_missing' }, checked: true })
  evidence.checkReplaced = {
    error: failure(replaced), ...outcome(replaced),
    ariaChecked: await page<string | null>('document.querySelector("#done-list [role=checkbox]")?.getAttribute("aria-checked") ?? null')
  }
  const away = await act(forReplaced, { type: 'check', target: { kind: 'ref', ref: byName(forReplaced, 'Open the next page', 'checkbox')?.ref ?? 'el_missing' }, checked: true })
  evidence.checkAway = { error: failure(away), ...outcome(away) }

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
