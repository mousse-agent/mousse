/**
 * A page's file picker opened twice in a row, alike in site, kind and document (cancelled, then asked again), in a pilot
 * browser on real managed Chromium (skipped without it): each opening has its own number from the browser, carried in
 * the view's updates and with the chosen files to the browser's own final check. An answer for the first never reaches
 * the second, whether the host learned of it at once, late, or not yet; the second's own answer goes through.
 */
import { HostViewSessions } from '../src/mms/browser/host/hostAdapters'
import { vi } from 'vitest'
import { HumanInputDriver } from '../src/browser-worker/session/humanInput'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import type { WatchedBrowserInput } from '../src/shared/browser/watched'
import { chooseBrowserViewFiles, type BrowserViewFilesDeps } from '../src/main/ipc/browserViewFiles'
import { registerBrowserViewMethods } from '../src/mms/browser/viewer/registerBrowserViewMethods'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { BROWSER_VIEW_CAPABILITY } from '../src/shared/browser/threadView'
import { stat } from 'node:fs/promises'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-77777777777b'
const THREAD = 'pilot-openings'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })
const reader: BrowserToolContext = { execution: { profileId, threadId: THREAD, runId: 'run-read', turnId: 'turn', actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: 'run-read' }, policy, target: { backend: 'managed-chromium' } }
const tabOf = (frame: { pageKey?: string } | undefined): string | undefined => frame?.pageKey ? (JSON.parse(frame.pageKey) as string[])[0] : undefined
const press = (x: number, y: number): WatchedBrowserInput[] => [
  { kind: 'pointer', type: 'move', x, y, button: 'none', buttons: 0 },
  { kind: 'pointer', type: 'down', x, y, button: 'left', buttons: 1, clicks: 1 },
  { kind: 'pointer', type: 'up', x, y, button: 'left', buttons: 0, clicks: 1 }
]

describe.skipIf(!chrome.ok)('a page that asks for files again with an identical picker', () => {
  it.each(['immediate', 'gate', 'resumed'] as const)('refuses the earlier dialog\'s answer when the picker reopens (%s), leaves the new picker open, and takes its own answer', async (mode) => {
    const observed = vi.spyOn(HumanInputDriver.prototype, 'pageChooser')
    let unlock!: () => void
    const gate = new Promise<void>((resolve) => { unlock = resolve })
    let delayed = false
    let seen = false
    // The view's updates held back once it has seen the first picker: the host learns of the second late ('resumed') or not
    // before the answer ('gate').
    const original = HostViewSessions.prototype.viewerNext
    const calls = vi.spyOn(HostViewSessions.prototype, 'viewerNext').mockImplementation(async function (this: HostViewSessions, ...args) {
      if (mode !== 'immediate' && seen && !delayed) { delayed = true; await gate }
      const result = await original.apply(this, args)
      if (result.chooser) seen = true
      return result
    })
    cleanups.push(async () => { unlock(); calls.mockRestore(); observed.mockRestore() })
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-openings-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const sample = join(root, 'sample.txt')
    await writeFile(sample, 'synthetic sample\n')
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await startFixtureSite()
    const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
      installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
      views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
    cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const views = browser.views
    const conn = 'gui-window-1'
    const view = 'view-desk'
    const domains = new DomainHandlerRegistry()
    registerBrowserViewMethods(domains, () => browser)
    domains.seal()
    const context = { connection: { id: conn, clientType: 'gui', binding: { profileId, epoch: 1 }, capabilities: new Set([BROWSER_VIEW_CAPABILITY]), emitConnectionEvent: async () => undefined } } as never
    let dialog: { resolve: (paths: string[] | null) => void } | undefined
    const deps = {
      showOpenDialog: () => new Promise<{ canceled: boolean; filePaths: string[] }>((resolve) => { dialog = { resolve: (paths) => resolve(paths ? { canceled: false, filePaths: paths } : { canceled: true, filePaths: [] }) } }),
      stat: (path: string) => stat(path),
      readFile: async () => Buffer.alloc(0),
      request: async (method: string, params: Record<string, unknown>) => await domains.dispatch(context, method, params)
    } as unknown as BrowserViewFilesDeps

    const opened = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/upload.html` }, conn)
    const holdId = opened.hold!.id
    const events: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w1', { width: 960, fps: 15, connectionId: conn, viewId: view, emit: async (event) => void events.push(event) })
    await expect.poll(() => events.some((event) => event.frame), { timeout: 15_000 }).toBe(true)
    let seq = 0
    const send = async (inputs: WatchedBrowserInput[]) => {
      const picture = events.filter((event) => event.frame).at(-1)!.frame!.id
      return (await views.send(THREAD, view, holdId, inputs.map((input) => ({ seq: ++seq, picture, input })), conn)).acks.map((ack) => ack.status)
    }
    const shown = async () => (await views.view(THREAD, { viewId: view, connectionId: conn })).chooser
    const ask = async () => {
      const chooser = (await shown())!
      return chooseBrowserViewFiles({ threadId: THREAD, viewId: view, holdId, multiple: chooser.multiple, ...(chooser.site ? { site: chooser.site } : {}), chooserId: chooser.id }, 'threadId', deps)
    }
    const openings = () => observed.mock.calls.filter(([, chooser]) => !!chooser).map(([, chooser]) => chooser!.opening)
    const pageHas = async () => {
      const read = await browser.dispatch(reader, 'browser_extract', { sessionId: 'host-browser', tabId: opened.browser.tabId })
      return JSON.stringify(read).includes('sample.txt')
    }

    await send(press(60, 12))
    await expect.poll(shown, { timeout: 5_000 }).toBeDefined()
    // The dialog opens for that picker, and waits.
    const late = ask()
    await expect.poll(() => dialog !== undefined).toBe(true)
    // Meanwhile the picker is cancelled and the page asks again, alike in all but its opening.
    expect(await send([{ kind: 'files' }])).toEqual(['applied'])
    if (mode === 'immediate') await expect.poll(shown, { timeout: 5_000 }).toBeUndefined()
    expect(await send(press(60, 12))).toEqual(['applied', 'applied', 'applied'])
    await expect.poll(() => openings().length, { timeout: 5_000 }).toBe(2)
    expect(new Set(openings()).size).toBe(2)
    if (mode === 'immediate') await expect.poll(async () => (await shown())?.id, { timeout: 5_000 }).toBeDefined()
    if (mode === 'resumed') { unlock(); await expect.poll(async () => (await shown())?.opening, { timeout: 5_000 }).toBe(openings()[1]) }
    if (mode !== 'immediate') expect(delayed).toBe(true)

    // The earlier dialog answers: nothing reaches the page, and the picker asking now stays open.
    dialog!.resolve([sample])
    const reply = await late
    if ('token' in reply) expect(await send([{ kind: 'files', token: reply.token }])).not.toContain('applied')
    else expect(reply).toMatchObject({ refused: expect.any(String) })
    unlock()
    await expect.poll(async () => (await shown())?.opening, { timeout: 5_000 }).toBe(openings()[1])

    // Its own answer goes through.
    dialog = undefined
    const fresh = ask()
    await expect.poll(() => dialog !== undefined).toBe(true)
    dialog!.resolve([sample])
    const token = (await fresh) as { token: string }
    expect(await send([{ kind: 'files', token: token.token }])).toEqual(['applied'])
    await views.hold(THREAD, view, { op: 'release', holdId }, conn)
    await expect.poll(pageHas, { timeout: 5_000 }).toBe(true)
  }, 90_000)

  it('a staged copy is released once when its picker is answered, and a stale choice or cancel leaves the new picker open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-openings-release-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const sample = join(root, 'sample.txt')
    await writeFile(sample, 'synthetic sample\n')
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await startFixtureSite()
    const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
      installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
      views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
    // The view never learns of the second opening before its input goes: its updates stop after the first picker.
    let unlock!: () => void
    const gate = new Promise<void>((resolve) => { unlock = resolve })
    let seen = false
    const original = HostViewSessions.prototype.viewerNext
    const calls = vi.spyOn(HostViewSessions.prototype, 'viewerNext').mockImplementation(async function (this: HostViewSessions, ...args) {
      if (seen) await gate
      const result = await original.apply(this, args)
      if (result.chooser) seen = true
      return result
    })
    cleanups.push(async () => { unlock(); calls.mockRestore(); await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const views = browser.views
    const conn = 'gui-window-2'
    const view = 'view-desk'
    const opened = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/upload.html` }, conn)
    const holdId = opened.hold!.id
    const events: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w1', { width: 960, fps: 15, connectionId: conn, viewId: view, emit: async (event) => void events.push(event) })
    await expect.poll(() => events.some((event) => event.frame), { timeout: 15_000 }).toBe(true)
    let seq = 0
    const send = async (inputs: WatchedBrowserInput[]) => {
      const picture = events.filter((event) => event.frame).at(-1)!.frame!.id
      return (await views.send(THREAD, view, holdId, inputs.map((input) => ({ seq: ++seq, picture, input })), conn)).acks.map((ack) => ack.status)
    }
    const shown = async () => (await views.view(THREAD, { viewId: view, connectionId: conn })).chooser
    await send(press(60, 12))
    await expect.poll(shown, { timeout: 5_000 }).toBeDefined()
    let released = 0
    const staged = await views.chooseFiles(THREAD, view, holdId, [sample], conn, () => { released += 1 })
    const observed = vi.spyOn(HumanInputDriver.prototype, 'pageChooser')
    cleanups.push(async () => observed.mockRestore())
    // A cancel for the picker the view showed, then a press that opens an identical one: the host has not heard.
    expect(await send([{ kind: 'files' }])).toEqual(['applied'])
    expect(await send(press(60, 12))).toEqual(['applied', 'applied', 'applied'])
    await expect.poll(() => observed.mock.calls.filter(([, chooser]) => !!chooser).length, { timeout: 5_000 }).toBe(1)
    // The cancel took the first picker's token with it (its copy released once); a stale cancel now leaves the new picker.
    expect(released).toBe(1)
    expect(await send([{ kind: 'files', token: staged.token }])).not.toContain('applied')
    expect(released).toBe(1)
    expect(await send([{ kind: 'files' }])).not.toContain('applied')
    unlock()
    await expect.poll(async () => (await shown()) !== undefined, { timeout: 5_000 }).toBe(true)
  }, 90_000)

  it.each(['anonymous', 'stale', 'current'] as const)('a Cancel sent through browser.view.send: %s', async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-cancel-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await startFixtureSite()
    const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
      installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
      views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
    cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const views = browser.views
    const conn = 'gui-window-3'
    const view = 'view-desk'
    const domains = new DomainHandlerRegistry()
    registerBrowserViewMethods(domains, () => browser)
    domains.seal()
    const context = { connection: { id: conn, clientType: 'gui', binding: { profileId, epoch: 1 }, capabilities: new Set([BROWSER_VIEW_CAPABILITY]), emitConnectionEvent: async () => undefined } } as never
    const opened = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/upload.html` }, conn)
    const holdId = opened.hold!.id
    const events: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w1', { width: 960, fps: 15, connectionId: conn, viewId: view, emit: async (event) => void events.push(event) })
    await expect.poll(() => events.some((event) => event.frame), { timeout: 15_000 }).toBe(true)
    let seq = 0
    const send = async (inputs: WatchedBrowserInput[]) => {
      const picture = events.filter((event) => event.frame).at(-1)!.frame!.id
      const answer = await domains.dispatch(context, 'browser.view.send', { threadId: THREAD, viewId: view, holdId, inputs: inputs.map((input) => ({ seq: ++seq, picture, input })) }) as { acks: Array<{ status: string }> }
      return answer.acks.map((ack) => ack.status)
    }
    const shown = async () => (await views.view(THREAD, { viewId: view, connectionId: conn })).chooser
    await send(press(60, 12))
    await expect.poll(shown, { timeout: 5_000 }).toBeDefined()
    const first = (await shown())!
    expect(await send([{ kind: 'files', chooserId: first.id }])).toEqual(['applied'])
    await expect.poll(shown, { timeout: 5_000 }).toBeUndefined()
    await send(press(60, 12))
    await expect.poll(async () => (await shown())?.id, { timeout: 5_000 }).toBeDefined()
    const second = (await shown())!
    expect(second.id).not.toBe(first.id)
    // An older view's Cancel names no picker and answers the one asking now; a Cancel for the first is refused.
    const input: WatchedBrowserInput = mode === 'anonymous' ? { kind: 'files' } : { kind: 'files', chooserId: mode === 'stale' ? first.id : second.id }
    const ack = await send([input])
    if (mode === 'stale') {
      expect(ack).not.toContain('applied')
      expect((await shown())?.id).toBe(second.id)
    } else {
      expect(ack).toEqual(['applied'])
      await expect.poll(shown, { timeout: 5_000 }).toBeUndefined()
    }
  }, 90_000)
})
