import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../../../electronWithoutGpu.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ElectronAttachedBrowserBackend } from '../../../../../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../../../../../src/main/browser/automation/registry'
import { wrapElectronWebContents } from '../../../../../src/main/browser/automation/electronGuest'
import { createLoopbackAttachedPolicy } from '../../../../../src/main/browser/automation/policy'
import { attachedUploadPort } from '../../../../../src/main/browser/automation/uploads'
import { profileBrowserPartition } from '../../../../../src/main/browser/browserPolicy'
import { createFilesystemArtifactPort } from '../../../../../src/mms/browser/defaultPorts'
import { TabActivity } from '../../../../../src/main/browser/automation/tabActivity'
import { startBenchServer } from '../server'
import { runScriptedTask } from '../scripted'
import { BENCH_TASKS } from '../tasks'
import type { TaskRecord } from '../score'
import { createBenchTools } from './tools'

/**
 * The scripted driver on the sidebar's browser: a real Electron webview in a hidden offscreen window, registered as a
 * thread's in-app tab and driven through the attached backend, as an agent started at the window drives it.
 * Env: BENCH_OUT (result JSON), BENCH_PAGES (pages folder), BENCH_TASKS (comma list, optional), BENCH_SCRATCH.
 */
const out = process.env.BENCH_OUT
const pagesDir = process.env.BENCH_PAGES
const scratch = process.env.BENCH_SCRATCH
if (!out || !pagesDir || !scratch) {
  process.stderr.write('sidebar bench needs BENCH_OUT, BENCH_PAGES and BENCH_SCRATCH\n')
  process.exit(1)
}
const wanted = (process.env.BENCH_TASKS ?? '').split(',').map((id) => id.trim()).filter(Boolean)
const tasks = wanted.length ? BENCH_TASKS.filter((task) => wanted.includes(task.id)) : BENCH_TASKS

app.setPath('userData', join(scratch, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.commandLine.appendSwitch('in-process-gpu')
setTimeout(() => {
  process.stderr.write('sidebar bench timed out\n')
  app.exit(1)
}, 30 * 60_000).unref()

const profileId = '5a0c2e7d-0b8e-4b7a-9d55-3c1f6a2b9e10'
const profileEpoch = 'epoch_1'
const threadId = '9c4e1f20-7d3b-4a6e-8f02-b5d7c3a1e946'

async function main(): Promise<void> {
  const artifactRoot = join(scratch!, 'artifacts')
  mkdirSync(artifactRoot, { recursive: true })
  const server = await startBenchServer({ pagesDir: pagesDir! })
  await app.whenReady()
  const partition = profileBrowserPartition(profileId)
  const registry = new TrustedGuestRegistry({
    expectedPartition: profileBrowserPartition,
    ownerBinding: ({ profileId: boundProfile, profileEpoch: boundEpoch, uiTabId: boundTab }) =>
      boundProfile === profileId && boundEpoch === profileEpoch && boundTab.startsWith('uitab_bench_')
  })
  const activity = new TabActivity()
  const backend = new ElectronAttachedBrowserBackend({
    registry,
    activityFor: () => activity,
    policy: createLoopbackAttachedPolicy(),
    journal: { append() {} },
    artifacts: createFilesystemArtifactPort(artifactRoot),
    uploads: attachedUploadPort((profile, sessionId) => join(artifactRoot, profile, sessionId)),
    browserVersion: process.versions.chrome
  })
  const broker = { call: (request: Parameters<typeof backend.call>[0]) => backend.call(request) }

  // One window; each task gets a new tab in it (the old one removed), so a dialog one task left open blocks no other.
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
  let nextTab: string | undefined
  let attachedTab: (() => void) | undefined
  host.webContents.on('did-attach-webview', (_event, guest) => {
    if (!nextTab) return
    registry.registerGuest({
      guest: wrapElectronWebContents(guest),
      owner: wrapElectronWebContents(host.webContents),
      profileId,
      profileEpoch,
      uiTabId: nextTab,
      thread: { kind: 'thread', threadId }
    })
    const done = attachedTab
    guest.once('did-finish-load', () => done?.())
  })
  await host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><meta charset="utf-8"><title>Bench host</title><style>html,body,webview{margin:0;width:1280px;height:860px}</style><body></body>'))
  const openTab = async (uiTabId: string): Promise<void> => {
    nextTab = uiTabId
    const attached = new Promise<void>((resolve) => { attachedTab = resolve })
    await host.webContents.executeJavaScript(`(() => { for (const old of document.querySelectorAll('webview')) old.remove(); const tab = document.createElement('webview'); tab.setAttribute('partition', ${JSON.stringify(partition)}); tab.setAttribute('src', ${JSON.stringify(server.origin + '/truth.js')}); document.body.appendChild(tab) })()`)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([attached, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`tab ${uiTabId} did not attach`)), 30_000) })])
    clearTimeout(timer)
  }

  const records: TaskRecord[] = []
  try {
    for (const [index, task] of tasks.entries()) {
      const uiTabId = `uitab_bench_${index}`
      await openTab(uiTabId)
      const { tools, close } = createBenchTools({ profileId, profileRoot: join(scratch!, 'profiles', task.id), broker, target: { backend: 'electron-attached', uiTabId }, threadId })
      try {
        records.push(await runScriptedTask(task, tools, server, 'sidebar'))
      } finally {
        await close().catch(() => undefined)
      }
      process.stdout.write(`sidebar scripted ${task.id}: ${records.at(-1)!.truthCheck.ok ? 'met' : 'not met'}${records.at(-1)!.falseDone ? ' FALSE DONE' : ''}\n`)
    }
    writeFileSync(out!, JSON.stringify({ records, browser: `Electron ${process.versions.electron} (Chromium ${process.versions.chrome})` }, null, 2))
  } finally {
    for (const window of BrowserWindow.getAllWindows()) window.destroy()
    await server.close()
  }
  app.exit(0)
}

main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n')
  try { writeFileSync(out!, JSON.stringify({ error: String(error instanceof Error ? error.stack ?? error.message : error) })) } catch { /* ignore */ }
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(1)
})
