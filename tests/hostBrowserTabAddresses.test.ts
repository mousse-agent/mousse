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
})
