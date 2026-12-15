/**
 * A watched pilot browser's capture and its last page, on real managed Chromium against a local fixture site (skipped
 * without it): a still page watched passively costs the worker only a few waits (its requests continue from the last
 * answer, never from the start again), a last page that closes for good empties every view at once (no tab, picture or
 * hold of it stays) while a run's grant keeps the browser, and a page opened afterwards is named to the views with or
 * before its first picture.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { CdpConnection } from '../src/browser-worker/cdp/connection'
import { HostViewSessions } from '../src/mms/browser/host/hostAdapters'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-77777777777e'
const THREAD = 'pilot-watch'
const VIEW = 'view-desk'
const CONNECTION = 'local-desk'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-watch-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const site = await startFixtureSite()
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
    installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: (id) => id === THREAD, createManagedBackend: () => broker,
    views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
  cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
  const counts = { next: 0, fromStart: 0, refused: 0 }
  const call = broker.call.bind(broker)
  broker.call = async (request, ...rest) => {
    if (request.method !== 'frame.next') return call(request, ...rest)
    counts.next += 1
    if (!(request.params as { afterState?: number }).afterState) counts.fromStart += 1
    const answer = await call(request, ...rest)
    if (!answer.ok) counts.refused += 1
    return answer
  }
  return { browser, views: browser.views, site, counts }
}

describe.skipIf(!chrome.ok)('a watched pilot browser', () => {
  it('watched passively on a still page, asks the worker only a few times and never from the start again', async () => {
    const { views, site, counts } = await harness()
    const opened = await views.tab(THREAD, VIEW, { op: 'new', url: `${site.origin}/form.html` }, CONNECTION)
    await views.hold(THREAD, VIEW, { op: 'release', holdId: opened.hold!.id }, CONNECTION)
    const events: ThreadBrowserFrameEvent[] = []
    // A passive view in another window: it never chose a tab, so the browser's own page is the one it sees.
    await views.watch(THREAD, 'w1', { width: 720, fps: 15, connectionId: 'other-window', viewId: 'other-view', emit: async (event) => void events.push(event) })
    await expect.poll(() => events.some((event) => event.frame), { timeout: 15_000 }).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const before = { ...counts }
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(counts.next - before.next).toBeLessThanOrEqual(5)
    expect(counts.fromStart - before.fromStart).toBe(0)
    expect(counts.refused).toBe(0)
  }, 60_000)

  it('empties every view at once when the last page closes for good, keeps the browser for a run, and names the next page first', async () => {
    const { browser, views, site } = await harness()
    const owner = browser.hostOwnerOf(THREAD)!
    // A run holds a grant: the browser stays for it after the last page closes.
    browser.hostTabs!.beginRun(owner, { runId: 'run-a', threadId: THREAD })
    const opened = await views.tab(THREAD, VIEW, { op: 'new', url: `${site.origin}/form.html` }, CONNECTION)
    const first = opened.browser.tabId!
    const events: ThreadBrowserFrameEvent[] = []
    const other: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w1', { width: 720, fps: 15, connectionId: CONNECTION, viewId: VIEW, emit: async (event) => void events.push(event) })
    await views.watch(THREAD, 'w2', { width: 720, fps: 15, connectionId: 'other-window', viewId: 'other-view', emit: async (event) => void other.push(event) })
    await expect.poll(() => events.some((event) => event.frame), { timeout: 15_000 }).toBe(true)
    const inventory = () => browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' })
    expect(inventory().safeTabClose).toBe(true)
    const started = Date.now()
    const before = { events: events.length, other: other.length }
    await views.tab(THREAD, VIEW, { op: 'close', tabId: first }, CONNECTION)
    // Every view hears at once that no tab is open: no waiting for its next watch.
    const emptyAt = (stream: ThreadBrowserFrameEvent[], from: number) => stream.findIndex((event, index) => index >= from && Array.isArray(event.tabs) && event.tabs.length === 0)
    await expect.poll(() => [emptyAt(events, before.events) >= 0, emptyAt(other, before.other) >= 0], { timeout: 1_500 }).toEqual([true, true])
    expect(Date.now() - started).toBeLessThan(1_500)
    const empty = await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })
    expect(empty.tabs ?? []).toEqual([])
    expect(empty.frame).toBeUndefined()
    expect(empty.hold).toBeUndefined()
    expect(inventory().running).toBe(true)
    // Each stream from its own empty on: no late picture of the closed page reaches either view.
    const marks = { events: emptyAt(events, before.events), other: emptyAt(other, before.other) }
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(events.slice(marks.events).filter((event) => event.frame)).toEqual([])
    expect(other.slice(marks.other).filter((event) => event.frame)).toEqual([])
    // A new page: in each stream its id comes with or before its first picture, which shows it.
    const reopened = await views.tab(THREAD, VIEW, { op: 'new', url: `${site.origin}/forms.html` }, CONNECTION)
    const second = reopened.browser.tabId!
    expect(second).not.toBe(first)
    for (const [stream, from] of [[events, marks.events], [other, marks.other]] as const) {
      await expect.poll(() => stream.slice(from).some((event) => event.frame), { timeout: 10_000 }).toBe(true)
      const after = stream.slice(from)
      const firstPicture = after.findIndex((event) => event.frame)
      const named = after.findIndex((event) => event.tabId === second)
      expect(named).toBeGreaterThanOrEqual(0)
      expect(named).toBeLessThanOrEqual(firstPicture)
      expect(JSON.parse(after[firstPicture]!.frame!.pageKey!)[0]).toBe(second)
    }
  }, 90_000)

  it.each([1, 5])('a passive watch of a moving page builds no tab list per picture (%i pages)', async (pages) => {
    const { browser, views, site, counts } = await harness()
    for (let i = 0; i < pages; i++) {
      const opened = await views.tab(THREAD, VIEW, { op: 'new', url: `${site.origin}${i === 0 ? '/animating.html' : '/form.html'}` }, CONNECTION)
      await views.hold(THREAD, VIEW, { op: 'release', holdId: opened.hold!.id }, CONNECTION)
    }
    const tabs = browser.hostTabs!
    // An older worker paints only the tab in front: a page behind it never moves. Only a worker with a window per tab
    // shows the first page moving while others are open.
    if (pages > 1 && !tabs.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).independentTabs) return
    let lists = 0
    const inventory = tabs.inventory.bind(tabs)
    tabs.inventory = (...args) => { lists += 1; return inventory(...args) }
    let frames = 0
    await views.watch(THREAD, 'w-cost', { width: 720, fps: 15, connectionId: 'other-window', viewId: 'other-view', emit: async (event) => { if (event.frame) frames += 1 } })
    await expect.poll(() => frames, { timeout: 10_000 }).toBeGreaterThan(3)
    const [at, requests] = [frames, counts.next]
    lists = 0
    await expect.poll(() => frames - at, { interval: 10, timeout: 15_000 }).toBeGreaterThanOrEqual(20)
    // The pictures come, each from one worker wait at most, and no list of the tabs is built for them.
    expect(lists).toBe(0)
    expect(counts.next - requests).toBeLessThanOrEqual(frames - at + 2)
  }, 60_000)

  it('a passive watch follows the next first page when the first closes, even when that page\'s first answer has no picture', async () => {
    const { browser, views, site } = await harness()
    const owner = browser.hostOwnerOf(THREAD)!
    const desk = { owner, clientKey: 'desk', access: 'control' as const }
    // A moving page, then a still one, opened by the host alone (no view held or showed the second).
    const a = await browser.hostTabs!.openTab(desk, { url: `${site.origin}/animating.html` })
    const b = await browser.hostTabs!.openTab(desk, { url: `${site.origin}/form.html` })
    expect(browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).safeTabClose).toBe(true)
    // The browser's pictures are held back for a moment after the first page closes: the second page's first answer to
    // the watch is then its state alone, with no picture.
    let gate = false
    const held: Array<() => void> = []
    const emit = CdpConnection.prototype.emit
    CdpConnection.prototype.emit = function (name: string | symbol, ...args: unknown[]) {
      if (gate && name === 'Page.screencastFrame') { held.push(() => emit.call(this, name, ...args)); return true }
      return emit.call(this, name, ...args)
    }
    cleanups.push(async () => { CdpConnection.prototype.emit = emit })
    const next = HostViewSessions.prototype.viewerNext
    HostViewSessions.prototype.viewerNext = async function (this: HostViewSessions, ...args: Parameters<HostViewSessions['viewerNext']>) {
      const update = await next.apply(this, args)
      if (gate && update.tabId === b.id) { gate = false; for (const go of held.splice(0)) go() }
      return update
    }
    cleanups.push(async () => { HostViewSessions.prototype.viewerNext = next })
    const seen: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w-implicit', { width: 720, fps: 15, connectionId: 'other-window', viewId: 'other-view', emit: async (event) => void seen.push(event) })
    const pictured = (from: number, tabId: string) => seen.slice(from).filter((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === tabId).length
    // Many pictures of the first page: its counters are well past the second page's.
    await expect.poll(() => pictured(0, a.id), { timeout: 10_000 }).toBeGreaterThan(12)
    const mark = seen.length
    gate = true
    await browser.hostTabs!.closeTab(desk, a.id)
    await expect.poll(() => pictured(mark, b.id), { interval: 20, timeout: 4_000 }).toBeGreaterThan(0)
  }, 60_000)

  it('rapid last closes and reopens on one passive view keep nothing per watch', async () => {
    const { browser, views, site } = await harness()
    const owner = browser.hostOwnerOf(THREAD)!
    if (!browser.hostTabs) return
    const desk = { owner, clientKey: 'desk', access: 'control' as const }
    const seen: ThreadBrowserFrameEvent[] = []
    let page = await browser.hostTabs.openTab(desk, { url: `${site.origin}/animating.html` })
    expect(browser.hostTabs.inventory({ owner, clientKey: 'check', access: 'read' }).safeTabClose).toBe(true)
    await views.watch(THREAD, 'w-cycle', { width: 720, fps: 15, connectionId: 'other-window', viewId: 'other-view', emit: async (event) => void seen.push(event) })
    for (let cycle = 0; cycle < 5; cycle++) {
      await expect.poll(() => seen.some((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === page.id), { timeout: 10_000 }).toBe(true)
      await browser.hostTabs.closeTab(desk, page.id)
      page = await browser.hostTabs.openTab(desk, { url: `${site.origin}/animating.html?${cycle}` })
    }
    // The view still follows the newest page; the adapter keeps no per-watch record to grow.
    await expect.poll(() => seen.some((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === page.id), { timeout: 10_000 }).toBe(true)
    const adapters = [...((views as unknown as { hosted: Map<string, Map<string, { host: object }>> }).hosted.get(THREAD)?.values() ?? [])].map((state) => state.host)
    for (const adapter of adapters) expect(Object.values(adapter).filter((value) => value instanceof Map)).toEqual([])
  }, 90_000)
})
