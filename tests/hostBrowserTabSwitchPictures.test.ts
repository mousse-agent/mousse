/**
 * A pilot view that moves between tabs quickly, on real managed Chromium (skipped without it): what it is told never
 * puts one tab's picture under another tab's selection, in replies (`browser.view.tab` answers, which carry the last
 * picture) or in queued watch updates, and the selected tab's own picture does arrive. Covered while watching only and
 * while holding (Show moves the hold too).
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
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../src/shared/browser/threadView'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-777777777779'
const THREAD = 'pilot-switch'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const tabOf = (frame: { pageKey?: string } | undefined): string | undefined => frame?.pageKey ? (JSON.parse(frame.pageKey) as string[])[0] : undefined

describe.skipIf(!chrome.ok)('a pilot view switching tabs', () => {
  for (const held of [false, true]) {
    it(`never shows one tab's picture as another's (${held ? 'holding' : 'watching only'})`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'mousse-host-switch-'))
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
      const conn = 'local-desk'
      const view = 'view-desk'
      const tab = (request: Parameters<typeof views.tab>[2]) => views.tab(THREAD, view, request, conn)

      const opened = await tab({ op: 'new', url: `${site.origin}/form.html` })
      const pageA = opened.browser.tabId!
      await views.hold(THREAD, view, { op: 'release', holdId: opened.hold!.id }, conn)
      const next = await tab({ op: 'new', url: `${site.origin}/forms.html` })
      const pageB = next.browser.tabId!
      await views.hold(THREAD, view, { op: 'release', holdId: next.hold!.id }, conn)
      await tab({ op: 'show', tabId: pageA })
      // The updates as the view gets them, each read against the tab it was last told it follows.
      const events: ThreadBrowserFrameEvent[] = []
      await views.watch(THREAD, 'w1', { width: 800, fps: 15, connectionId: conn, viewId: view, emit: async (event) => void events.push(event) })
      await expect.poll(() => events.some((event) => tabOf(event.frame) === pageA), { timeout: 15_000 }).toBe(true)
      if (held) await views.hold(THREAD, view, { op: 'take', platform: 'other' }, conn)
      const replies: ThreadBrowserView[] = []
      // Fast switches: no wait between them.
      for (const id of [pageB, pageA, pageB, pageA, pageB, pageA]) replies.push((await tab({ op: 'show', tabId: id })).browser)
      for (const reply of replies) {
        const pictured = tabOf(reply.frame)
        if (pictured !== undefined) expect(pictured).toBe(reply.tabId)
      }
      expect(replies.at(-1)!.tabId).toBe(pageA)
      // The selected tab's own picture arrives.
      await expect.poll(() => tabOf(events.filter((event) => event.frame).at(-1)?.frame), { timeout: 15_000 }).toBe(pageA)
      // No queued update put a picture under another tab: each picture matches the tab the view was told before it.
      let selected: string | undefined = pageA
      for (const event of events) {
        if (event.tabId !== undefined) selected = event.tabId
        const pictured = tabOf(event.frame)
        if (pictured !== undefined) expect(pictured, `picture after tab ${selected}`).toBe(selected)
      }
      const holders = browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).tabs
      if (held) expect(holders.find((row) => row.id === pageA)?.holder?.kind).toBe('person')
      else expect(holders.every((row) => row.holder === undefined)).toBe(true)
    }, 90_000)
  }

  it('New while holding and watching moves the same hold to the new page: nothing is given back, old-page input is refused', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-newheld-'))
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
    const conn = 'local-desk'
    const view = 'view-desk'
    const holders = () => Object.fromEntries(browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).tabs.map((row) => [row.id, row.holder?.kind ?? 'none']))
    const first = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/form.html` }, conn)
    const pageA = first.browser.tabId!
    const events: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'w1', { width: 800, fps: 15, connectionId: conn, viewId: view, emit: async (event) => void events.push(event) })
    await expect.poll(() => events.some((event) => tabOf(event.frame) === pageA), { timeout: 15_000 }).toBe(true)
    const pictureOfA = events.filter((event) => tabOf(event.frame) === pageA).at(-1)!.frame!.id!

    if (!browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).independentTabs) {
      // An older worker opens nothing while a person holds a page: New is refused, and the hold is kept, not given back.
      await expect(views.tab(THREAD, view, { op: 'new', url: `${site.origin}/forms.html` }, conn)).rejects.toMatchObject({ code: 'human_controlled' })
      expect((await views.hold(THREAD, view, { op: 'renew', holdId: first.hold!.id }, conn)).hold?.id).toBe(first.hold!.id)
      return
    }
    const second = await views.tab(THREAD, view, { op: 'new', url: `${site.origin}/forms.html` }, conn)
    const pageB = second.browser.tabId!
    // The same hold, now on B; A is let go; the view was never told its hold ended.
    expect(second.hold?.id).toBe(first.hold!.id)
    expect(second.browser.tabId).toBe(pageB)
    expect(holders()).toMatchObject({ [pageA]: 'none', [pageB]: 'person' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(events.some((event) => (event as { holdEnded?: unknown }).holdEnded)).toBe(false)
    // A click made on A's picture is refused; input on the hold lands on B, not A.
    const stale = await views.send(THREAD, view, first.hold!.id, [{ seq: 1, picture: pictureOfA, input: { kind: 'pointer', type: 'down', x: 10, y: 10, button: 'left', buttons: 1, clicks: 1 } }], conn)
    expect(stale.acks.map((ack) => ack.status)).not.toContain('applied')
    const moved = await views.send(THREAD, view, first.hold!.id, [{ seq: 2, input: { kind: 'navigate', url: `${site.origin}/forms.html?held=1` } }], conn)
    expect(moved.acks.map((ack) => ack.status)).toEqual(['applied'])
    await expect.poll(async () => (await views.view(THREAD, { viewId: view, connectionId: conn })).tab?.url, { timeout: 10_000 }).toContain('held=1')
    const listed = (await views.view(THREAD, { viewId: view, connectionId: conn })).tabs!
    expect(listed.find((row) => row.id === pageA)?.url).not.toContain('held=1')
    // No page state of A is told under B.
    let selected: string | undefined = pageA
    for (const event of events) {
      if (event.tabId !== undefined) selected = event.tabId
      if (event.frame) expect(tabOf(event.frame)).toBe(selected)
    }
  }, 90_000)
})
