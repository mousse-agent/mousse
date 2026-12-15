/**
 * The addresses and titles a pilot browser lists for its tabs, on real managed Chromium against a local fixture site
 * (skipped without it): a tab opened blank and then navigated is listed at the address its page committed, in the
 * opening view's answers, another window's list and a renewed watch, whether or not the person waited for its picture.
 *
 * Inputs listed: New with an address (direct); New blank, then navigate, after its picture came (watched); New blank,
 * then navigate, with no wait (fast); a second tab, and Show back to the first.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-77777777777c'
const THREAD = 'pilot-addresses'
const VIEW = 'view-desk'
const CONNECTION = 'local-desk'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

describe.skipIf(!chrome.ok)('a pilot browser\'s tab addresses', () => {
  it.each(['direct', 'watched', 'fast'] as const)('follow what each page committed (%s)', async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-addresses-'))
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
    const A = `${site.origin}/form.html?alpha`
    const B = `${site.origin}/input-lab.html?beta`
    // Another window's list, read as its view reads it.
    const other = browser.hostView(THREAD, 'other-window')!
    const list = async () => (await other.viewerTabs()).map((tab) => tab.url)
    const events: ThreadBrowserFrameEvent[] = []
    const watch = () => views.watch(THREAD, 'w1', { width: 720, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => void events.push(event) })
    const pictured = (url: string) => events.some((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[1] === url)

    const opened = await views.tab(THREAD, VIEW, { op: 'new', ...(mode === 'direct' ? { url: A } : {}) }, CONNECTION)
    const tabA = opened.browser.tabId!
    await watch()
    if (mode !== 'direct') expect((await views.send(THREAD, VIEW, opened.hold!.id, [{ seq: 1, input: { kind: 'navigate', url: A } }], CONNECTION)).acks[0]!.status).toBe('applied')
    if (mode !== 'fast') await expect.poll(() => pictured(A), { timeout: 12_000 }).toBe(true)
    // An older worker opens nothing while a page is held: the first is let go of first.
    await views.hold(THREAD, VIEW, { op: 'release', holdId: opened.hold!.id }, CONNECTION)
    const second = await views.tab(THREAD, VIEW, { op: 'new', ...(mode === 'fast' ? {} : { url: B }) }, CONNECTION)
    if (mode === 'fast') expect((await views.send(THREAD, VIEW, second.hold!.id, [{ seq: second.hold!.lastSeq + 1, input: { kind: 'navigate', url: B } }], CONNECTION)).acks[0]!.status).toBe('applied')
    // Another window lists both at their own addresses, never the blank page they opened on.
    expect(await list()).toEqual(expect.arrayContaining([A, B]))
    const back = await views.tab(THREAD, VIEW, { op: 'show', tabId: tabA }, CONNECTION)
    expect(back.browser.tabs?.find((tab) => tab.id === tabA)?.url).toBe(A)
    await expect.poll(async () => (await views.view(THREAD, { connectionId: CONNECTION, viewId: VIEW })).tab?.url, { timeout: 6_000 }).toBe(A)
    // A renewed watch lists the same.
    const renewed = await watch()
    expect(renewed.tabs?.map((tab) => tab.url)).toEqual(expect.arrayContaining([A, B]))
    expect(renewed.tabs?.some((tab) => tab.url === 'about:blank')).toBe(false)
  }, 60_000)

  it.each(['fixed', 'changed'] as const)('a redirect and a %s title are listed as the page shows them, with no list read per picture', async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-titles-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
      installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
      views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
    cleanups.push(async () => { await browser.dispose(); await broker.close(); await rm(root, { force: true, recursive: true }) })
    // A redirect to a page that paints all the time, titled Alpha (and, changed, Beta half a second later).
    const server = createServer((req, res) => {
      if (req.url === '/begin') { res.writeHead(302, { location: '/committed' }); res.end(); return }
      if (req.url !== '/committed') { res.writeHead(404); res.end(); return }
      res.setHeader('Content-Type', 'text/html')
      res.end(`<!DOCTYPE html><title>Alpha</title><body style="font-size:55px"><div id="n">0</div><script>let i=0;setInterval(()=>{n.textContent=++i;document.body.style.background=i%2?"#dff":"#fed"},40);${mode === 'changed' ? 'setTimeout(()=>document.title="Beta",500)' : ''}</script>`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const committed = `${origin}/committed`
    const title = mode === 'fixed' ? 'Alpha' : 'Beta'
    const views = browser.views
    const start = await views.tab(THREAD, VIEW, { op: 'new' }, CONNECTION)
    const counts: Record<string, number> = {}
    const call = broker.call.bind(broker)
    vi.spyOn(broker, 'call').mockImplementation(async (request, ...rest) => {
      counts[request.method] = (counts[request.method] ?? 0) + 1
      return call(request, ...rest)
    })
    const reads = () => counts['tabs.list'] ?? 0
    const events: ThreadBrowserFrameEvent[] = []
    const watch = () => views.watch(THREAD, 'w1', { width: 720, fps: 24, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => void events.push(event) })
    await watch()
    expect((await views.send(THREAD, VIEW, start.hold!.id, [{ seq: 1, input: { kind: 'navigate', url: `${origin}/begin` } }], CONNECTION)).acks[0]!.status).toBe('applied')
    const pictures = () => events.filter((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[1] === committed).length
    await expect.poll(pictures, { timeout: 12_000 }).toBeGreaterThan(1)
    await new Promise((resolve) => setTimeout(resolve, 900))
    /** Pictures and list reads over a steady second: many pictures, no list read for them. */
    const steady = async () => {
      const [shown, read] = [pictures(), reads()]
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      return { pictures: pictures() - shown, reads: reads() - read }
    }
    const first = await steady()
    expect(first.pictures).toBeGreaterThan(5)
    expect(first.reads).toBe(0)
    // Another window lists the page at its redirected address and title; ten lists at once share one read.
    const other = browser.hostView(THREAD, 'other-window')!
    const before = reads()
    const rows = await Promise.all(Array.from({ length: 10 }, () => other.viewerTabs()))
    expect(reads() - before).toBe(1)
    for (const row of rows) expect([...row]).toEqual([{ id: start.browser.tabId, url: committed, title }])
    // The watch goes on after that list: still no reads, and its renewal lists the same title (no flicker back).
    const later = await steady()
    expect(later.pictures).toBeGreaterThan(5)
    expect(later.reads).toBe(0)
    const renewed = await watch()
    expect(renewed.tabs?.find((tab) => tab.id === start.browser.tabId)).toMatchObject({ url: committed, title })
    // Once the page's title is listed, the watch never flips it back to an older one.
    const titles = events.filter((event) => event.tabs).map((event) => event.tabs!.find((tab) => tab.id === start.browser.tabId)?.title)
    const from = titles.indexOf(title)
    expect(from).toBeGreaterThanOrEqual(0)
    expect(titles.slice(from).every((seen) => seen === title)).toBe(true)
    // An agent's list keeps its own titles (the person's titles are a view's): it reads no viewer list.
    const tools = [...BROWSER_AUTOMATION_TOOLS]
    const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: tools, allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 50, maxElapsedMs: 60_000 })
    const agent: BrowserToolContext = { execution: { profileId, threadId: THREAD, runId: 'run-a', turnId: 't', actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: 'run-a' }, policy, target: { backend: 'managed-chromium' } }
    browser.hostTabs!.beginRun(browser.hostOwnerOf(THREAD)!, { runId: 'run-a', threadId: THREAD })
    const listedForAgent = browser.hostTabs!.agentInventory(agent).tabs.find((tab) => tab.id === start.browser.tabId)
    expect(listedForAgent?.url).toBe(committed)
    expect(listedForAgent?.title).not.toBe(title)
  }, 60_000)
})
