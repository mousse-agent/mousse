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
import { TabActivity } from '../../../../src/main/browser/automation/tabActivity'
import { attachGuestShortcuts, setGuestShortcuts } from '../../../../src/main/menu/guestShortcutForward'
import type { BrowserActionResult, BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../../../../src/shared/browser/types'

/**
 * Fills the sign-up form (`tests/fixtures/browser/site/agent-form.html`) in a real Electron webview through the attached
 * backend, as an agent does in the sidebar, and writes what each step returned and what the page took to the evidence
 * file. Every step is recorded, failed or not, so the test names what broke.
 */
const evidencePath = process.env.MOUSSE_ATTACHED_EVIDENCE
const artifactRoot = process.env.MOUSSE_ATTACHED_ARTIFACTS
const userData = process.env.MOUSSE_ATTACHED_USER_DATA
const hostHtml = process.env.MOUSSE_ATTACHED_HOST_HTML
const pageHtml = process.env.MOUSSE_ATTACHED_PAGE_HTML

if (!evidencePath || !artifactRoot || !userData || !hostHtml || !pageHtml) {
  process.stderr.write('Attached form fixture requires evidence, artifact, user-data, host, and page paths\n')
  process.exit(1)
}

app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('Attached form fixture timed out\n')
  app.exit(1)
}, 90_000).unref()

const profileId = 'prof_attached'
const profileEpoch = 'epoch_1'
const uiTabId = 'uitab_form'
const threadId = 'thread_form'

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
  // The tab's activity, as the app keeps one per tab: it knows when the agent sends keys.
  const activity = new TabActivity()
  const backend = new ElectronAttachedBrowserBackend({
    registry,
    activityFor: () => activity,
    policy: createLoopbackAttachedPolicy(),
    journal: { append() {} },
    artifacts: createFilesystemArtifactPort(artifactRoot!),
    uploads: attachedUploadPort((profile, sessionId) => join(artifactRoot!, profile, sessionId)),
    browserVersion: process.versions.chrome
  })
  const host = new BrowserWindow({
    show: false,
    focusable: false,
    width: 1280,
    height: 900,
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
  const initialHost = readFileSync(hostHtml!, 'utf8').replace('src="about:blank"', `src="${site.origin}/agent-form.html"`)
  await host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(initialHost))
  const guest = await attached
  // The window's chords in the tab, wired as the app wires each tab (`src/main/index.ts`): Mousse commands the window
  // would run go to its renderer as `commands:run`, recorded here.
  const commands: unknown[] = []
  const owner = host.webContents
  owner.send = ((channel: string, ...args: unknown[]) => { if (channel === 'commands:run') commands.push(args[0]) }) as typeof owner.send
  setGuestShortcuts(owner.id, [{ binding: 'CommandOrControl+K', id: 'palette.open' }])
  attachGuestShortcuts(guest, owner, { agentKeys: () => activity.agentKeys() })

  const opened = await backend.call(request('session.open', { uiTabId, threadId }))
  if (!opened.ok) throw new Error('session.open failed: ' + opened.error?.message)
  const { session } = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
  const observe = async () => {
    const observed = await backend.call(request('observe', { sessionId: session.id, visibleOnly: false }))
    if (!observed.ok) throw new Error('observe failed: ' + observed.error?.message)
    return observed.result as BrowserObservation
  }
  /** One step on a fresh reading of the page, recorded with what the page took after it. */
  const step = async (name: string, field: string, action: Record<string, unknown>) => {
    const observation = await observe()
    const element = observation.elements.find((entry) => entry.role === 'textbox' && (entry.name ?? '').includes(field))
    const response: BrowserWorkerResponse = await backend.call(request('act', {
      requestId: 'req_' + randomUUID(), sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
      observationId: observation.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000,
      action: { ...action, target: { kind: 'ref', ref: element?.ref ?? 'el_missing' } }
    }))
    const result = response.ok ? response.result as BrowserActionResult : undefined
    evidence[name] = {
      error: response.ok ? null : { code: response.error?.code, message: response.error?.message },
      outcome: result?.outcome ?? null,
      message: result?.message ?? null,
      state: JSON.parse(await guest.executeJavaScript('JSON.stringify(window.__state)') as string)
    }
  }
  evidence.passed = true

  await step('fillName', 'Full name', { type: 'fill', text: 'Ada Lovelace' })
  await step('clearName', 'Full name', { type: 'fill', text: '' })
  await step('typeNotes', 'Notes', { type: 'type', text: ' The end.' })
  await step('refillName', 'Full name', { type: 'fill', text: 'Ada Lovelace' })
  await step('selectAllName', 'Full name', { type: 'key', key: 'Control+a' })
  await step('typeName', 'Full name', { type: 'type', text: 'Grace Hopper' })
  await step('undoName', 'Full name', { type: 'key', key: 'Control+z' })
  await step('shiftTab', 'Phone', { type: 'key', key: 'Shift+Tab' })
  await step('ctrlEnter', 'Bio', { type: 'key', key: 'Control+Enter' })
  await step('fillBio', 'Bio', { type: 'fill', text: 'Hello world' })
  await step('refillBio', 'Bio', { type: 'fill', text: 'Second text' })
  await step('leaveBio', 'Full name', { type: 'fill', text: 'Ada' })
  await step('typeBio', 'Bio', { type: 'type', text: ' and more' })
  await step('clearBio', 'Bio', { type: 'fill', text: '' })
  await step('fillPhone', 'Phone', { type: 'fill', text: '5551234567' })
  // An agent's Control+K is the page's (a page shortcut), and runs no Mousse command; the person's still opens the palette.
  await step('agentCtrlK', 'Full name', { type: 'key', key: 'ControlOrMeta+k' })
  evidence.agentCommands = [...commands]
  guest.focus()
  guest.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
  guest.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
  await new Promise((resolve) => setTimeout(resolve, 300))
  evidence.personCommands = [...commands]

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
