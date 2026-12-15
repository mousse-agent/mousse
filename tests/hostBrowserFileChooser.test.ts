/**
 * The page's file picker in a pilot browser, answered through the person's view (`chooseFiles` and the `files` input),
 * on real managed Chromium (skipped without it): a synthetic file reaches the page, and files chosen for one tab's
 * picker never reach another tab or a picker that is no longer asking.
 *
 * Inputs listed: the happy path; Show to another tab and back while a choice is pending; a stale picker on the other tab;
 * the staged copy released when its choice can no longer be used.
 */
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
const profileId = '77777777-7777-4777-8777-77777777777a'
const THREAD = 'pilot-files'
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

describe.skipIf(!chrome.ok)('a pilot page\'s file picker', () => {
  it('takes a synthetic file through the view, and a choice never follows the hold to another tab', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-files-'))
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
    const conn = 'local-desk'
    const view = 'view-desk'
    const other = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/form.html` }, conn)
    const pageB = other.browser.tabId!
    await views.hold(THREAD, view, { op: 'release', holdId: other.hold!.id }, conn)
    const opened = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/upload.html` }, conn)
    const pageA = opened.browser.tabId!
    let holdId = opened.hold!.id
    const events: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w1', { width: 960, fps: 15, connectionId: conn, viewId: view, emit: async (event) => void events.push(event) })
    await expect.poll(() => tabOf(events.filter((event) => event.frame).at(-1)?.frame), { timeout: 15_000 }).toBe(pageA)
    let seq = 0
    const send = async (inputs: WatchedBrowserInput[]) => {
      const picture = events.filter((event) => event.frame).at(-1)!.frame!.id
      const acks = (await views.send(THREAD, view, holdId, inputs.map((input) => ({ seq: ++seq, picture, input })), conn)).acks
      return acks.map((ack) => ack.status)
    }
    const asking = () => views.view(THREAD, { viewId: view, connectionId: conn }).then((state) => state.chooser !== undefined)
    // What the page says it received, read by an agent's look (after the person lets go: an older worker refuses agents while held).
    const pageText = async () => JSON.stringify(await browser.dispatch(reader, 'browser_extract', { sessionId: 'host-browser', tabId: pageA }))

    // 1. The person presses the file field: the picker asks through their view; a synthetic file reaches the page.
    expect(await send(press(60, 12))).toEqual(['applied', 'applied', 'applied'])
    await expect.poll(asking, { timeout: 5_000 }).toBe(true)
    const chosen = await views.chooseFiles(THREAD, view, holdId, [sample], conn)
    expect(await send([{ kind: 'files', token: chosen.token }])).toEqual(['applied'])
    await views.hold(THREAD, view, { op: 'release', holdId }, conn)
    await expect.poll(pageText, { timeout: 5_000 }).toContain('sample.txt')
    holdId = (await views.hold(THREAD, view, { op: 'take', platform: 'other' }, conn)).hold!.id
    // A new hold numbers its inputs from the start.
    seq = 0
    // Presses land on a picture taken since (the page changed when the file arrived).
    const since = events.length
    await expect.poll(() => events.slice(since).some((event) => event.frame), { timeout: 10_000 }).toBe(true)

    // 2. The picker asks again; a choice is made, then the view moves to B and back before it is sent.
    expect(await send(press(60, 12))).toEqual(['applied', 'applied', 'applied'])
    await expect.poll(asking, { timeout: 5_000 }).toBe(true)
    let released = 0
    const pending = await views.chooseFiles(THREAD, view, holdId, [sample], conn, () => { released += 1 })
    const switched = await views.tab(THREAD, view, { op: 'show', tabId: pageB }, conn)
    // B is not asking: no picker is told under it.
    expect(switched.browser.chooser).toBeUndefined()
    const boundary = events.length
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(events.slice(boundary).some((event) => event.chooser)).toBe(false)
    expect(released).toBe(1)
    await views.tab(THREAD, view, { op: 'show', tabId: pageA }, conn)
    // The choice made before the move is not given to A's picker either: it is gone.
    expect(await send([{ kind: 'files', token: pending.token }])).not.toContain('applied')
  }, 90_000)

  it('a file dialog answered late goes only to the picker it was opened for; a cancelled or replaced picker drops choices and copies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-files-late-'))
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
    const conn = 'local-desk'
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
    const picker = async () => (await views.view(THREAD, { viewId: view, connectionId: conn })).chooser?.id
    let released = 0
    const release = () => { released += 1 }

    // A chosen token, then the person cancels the page's picker: the token is gone and its copy released.
    await send(press(60, 12))
    await expect.poll(picker, { timeout: 5_000 }).toBeDefined()
    const chosen = await views.chooseFiles(THREAD, view, holdId, [sample], conn, release)
    expect(await send([{ kind: 'files' }])).toEqual(['applied'])
    await expect.poll(picker, { timeout: 5_000 }).toBeUndefined()
    expect(released).toBe(1)
    expect(await send([{ kind: 'files', token: chosen.token }])).not.toContain('applied')

    // The person opens their file dialog for picker 1 (a fake dialog that answers late, as main's does).
    await send(press(60, 12))
    await expect.poll(picker, { timeout: 5_000 }).toBeDefined()
    const seen = (await picker())!
    let answer!: (paths: string[]) => void
    const dialog = new Promise<string[]>((resolve) => { answer = resolve })
    const late = dialog.then((paths) => views.chooseFiles(THREAD, view, holdId, paths, conn, release, { chooser: seen }))
    // Meanwhile that picker closes and the page asks again: another picker.
    expect(await send([{ kind: 'files' }])).toEqual(['applied'])
    await expect.poll(picker, { timeout: 5_000 }).toBeUndefined()
    await send(press(60, 12))
    await expect.poll(picker, { timeout: 5_000 }).toBeDefined()
    expect(await picker()).not.toBe(seen)
    // The dialog answers now: refused, its copy released, nothing given to the new picker.
    answer([sample])
    await expect(late).rejects.toMatchObject({ code: 'not_actionable' })
    expect(released).toBe(2)
    // The same choice for the picker shown now goes through.
    const current = await views.chooseFiles(THREAD, view, holdId, [sample], conn, release, { chooser: await picker() })
    expect(await send([{ kind: 'files', token: current.token }])).toEqual(['applied'])
    expect(released).toBe(2)
  }, 90_000)

  it('main\'s own file dialog, answered late, gives files only to the picker the person saw when it opened', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-files-main-'))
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
    // The window's own connection, through the registered handlers, as main's request reaches them.
    const conn = 'gui-window-1'
    const view = 'view-desk'
    const domains = new DomainHandlerRegistry()
    registerBrowserViewMethods(domains, () => browser)
    domains.seal()
    const context = { connection: { id: conn, clientType: 'gui', binding: { profileId, epoch: 1 }, capabilities: new Set([BROWSER_VIEW_CAPABILITY]), emitConnectionEvent: async () => undefined } } as never
    const requests: Array<Record<string, unknown>> = []
    let dialog: { resolve: (paths: string[] | null) => void } | undefined
    const deps = {
      showOpenDialog: () => new Promise<{ canceled: boolean; filePaths: string[] }>((resolve) => { dialog = { resolve: (paths) => resolve(paths ? { canceled: false, filePaths: paths } : { canceled: true, filePaths: [] }) } }),
      stat: (path: string) => stat(path),
      readFile: async () => Buffer.alloc(0),
      request: async (method: string, params: Record<string, unknown>) => { requests.push(params); return await domains.dispatch(context, method, params) }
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
    /** What the renderer sends main for the picker it shows: its number taken before the dialog opens. */
    const ask = async () => {
      const chooser = (await shown())!
      return chooseBrowserViewFiles({ threadId: THREAD, viewId: view, holdId, multiple: chooser.multiple, ...(chooser.site ? { site: chooser.site } : {}), chooserId: chooser.id }, 'threadId', deps)
    }

    await send(press(60, 12))
    await expect.poll(shown, { timeout: 5_000 }).toBeDefined()
    const first = (await shown())!
    expect(first.id).toEqual(expect.any(Number))
    // The pushed update told the same picker, with its number.
    await expect.poll(() => events.some((event) => event.chooser && (event.chooser as { id?: number }).id === first.id), { timeout: 5_000 }).toBe(true)

    // Cancelled in the dialog: nothing is asked of the browser.
    const cancelled = ask()
    await expect.poll(() => dialog !== undefined).toBe(true)
    dialog!.resolve(null)
    expect(await cancelled).toEqual({ cancelled: true })
    expect(requests).toHaveLength(0)

    // The dialog waits while that picker closes and another opens, alike in site and kind: the late answer is refused.
    dialog = undefined
    const late = ask()
    await expect.poll(() => dialog !== undefined).toBe(true)
    expect(await send([{ kind: 'files' }])).toEqual(['applied'])
    await expect.poll(shown, { timeout: 5_000 }).toBeUndefined()
    await send(press(60, 12))
    await expect.poll(shown, { timeout: 5_000 }).toBeDefined()
    const second = (await shown())!
    expect(second.id).not.toBe(first.id)
    expect({ multiple: second.multiple, site: second.site }).toEqual({ multiple: first.multiple, site: first.site })
    dialog!.resolve([sample])
    expect(await late).toMatchObject({ refused: expect.stringContaining('no longer asking') })
    expect(requests.at(-1)).toMatchObject({ chooserId: first.id })
    // The person's view checked the picker before files were kept: a remote device's staged copy would not be made.
    expect(() => views.checkFiles(THREAD, view, holdId, 1, conn, { chooser: first.id })).toThrow(/no longer asking/)

    // For the picker shown now: the file reaches the page.
    dialog = undefined
    const now = ask()
    await expect.poll(() => dialog !== undefined).toBe(true)
    dialog!.resolve([sample])
    const answer = await now as { token: string }
    expect(answer.token).toEqual(expect.any(String))
    expect(await send([{ kind: 'files', token: answer.token }])).toEqual(['applied'])
  }, 90_000)
})
