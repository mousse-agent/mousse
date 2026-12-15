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
    if (!inventory().safeTabClose) return
    const mark = [events.length, other.length]
    const started = Date.now()
    await views.tab(THREAD, VIEW, { op: 'close', tabId: first }, CONNECTION)
    // Every view hears at once that no tab is open: no waiting for its next watch.
    await expect.poll(() => [events.slice(mark[0]).some((event) => Array.isArray(event.tabs) && event.tabs.length === 0), other.slice(mark[1]).some((event) => Array.isArray(event.tabs) && event.tabs.length === 0)], { timeout: 1_500 }).toEqual([true, true])
    expect(Date.now() - started).toBeLessThan(1_500)
    const empty = await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })
    expect(empty.tabs ?? []).toEqual([])
    expect(empty.frame).toBeUndefined()
    expect(empty.hold).toBeUndefined()
    expect(inventory().running).toBe(true)
    // No late picture of the closed page reaches a view.
    const afterClose = events.length
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(events.slice(afterClose).filter((event) => event.frame)).toEqual([])
    // A new page: its id comes to the watching views with or before its first picture.
    const reopened = await views.tab(THREAD, VIEW, { op: 'new', url: `${site.origin}/forms.html` }, CONNECTION)
    const second = reopened.browser.tabId!
    expect(second).not.toBe(first)
    await expect.poll(() => other.slice(afterClose).find((event) => event.frame)?.frame?.pageKey, { timeout: 10_000 }).toBeDefined()
    const firstPicture = other.slice(afterClose).findIndex((event) => event.frame)
    const named = other.slice(afterClose).findIndex((event) => event.tabId === second)
    expect(named).toBeGreaterThanOrEqual(0)
    expect(named).toBeLessThanOrEqual(firstPicture)
    expect(JSON.parse(other.slice(afterClose)[firstPicture]!.frame!.pageKey!)[0]).toBe(second)
  }, 90_000)
})
