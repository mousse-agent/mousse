/**
 * A pilot thread's watching view while its agent works, on real managed Chromium against a local fixture site (skipped
 * without it): a tab the agent opens reaches the view's tab list, and the view always names the page it shows, so the
 * ask on that page is the view's own (after the agent opens a tab, and after another page with an ask closes). Every
 * tab list it is told carries the list's revision (`tabRevision`), so a view can drop an older one.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { HOST_BROWSER_SESSION_ID } from '../src/mms/browser/host/hostAdapters'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-777777777781'
const THREAD = 'pilot-thread'
const VIEW = 'view-panel'
const CONNECTION = 'gui-window'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-agent-tabs-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const site = await startFixtureSite()
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
    installationBrowserRoot: MANAGED_BROWSER_ROOT, tabWait: { timeoutMs: 0 }, threadExists: (id) => id === THREAD, createManagedBackend: () => broker,
    views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
  cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
  const run = (runId: string) => {
    const context: BrowserToolContext = { execution: { profileId, threadId: THREAD, runId, turnId: runId, actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: runId }, policy }
    return (tool: (typeof tools)[number], args: Record<string, unknown>) => browser.dispatch(context, tool, args)
  }
  const views = browser.views!
  // What the view's watchers were told, merged in order (as the pane keeps it).
  const seen: { tabId?: string; tabs?: Array<{ id: string }>; ask?: { tabId: string } | null } = {}
  const merge = (event: unknown) => {
    const e = event as typeof seen
    if (e.tabId !== undefined) seen.tabId = e.tabId
    if (e.tabs !== undefined) seen.tabs = e.tabs
    if (e.ask !== undefined) seen.ask = e.ask
  }
  // The watch's own answer first, then its updates (a full answer leaves out an ask it does not have).
  const watch = async () => merge(await views.watch(THREAD, 'panel', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => merge(event) }))
  return { browser, views, run, seen, watch, origin: site.origin }
}

const tabIdOf = (result: unknown) => { const r = result as { ok: boolean; value?: { observation?: { tabId?: string } } }; expect(r.ok).toBe(true); return r.value!.observation!.tabId! }
const ids = (tabs?: Array<{ id: string }>) => (tabs ?? []).map((tab) => tab.id)

describe.skipIf(!chrome.ok)('a pilot view while the thread\'s agent works', () => {
  for (const early of [false, true]) {
    it(`lists a tab the agent opens while it watches, and names the page it shows with that page's ask (${early ? 'watching before the browser starts' : 'watching after the first page'})`, async () => {
      const { views, run, seen, watch, origin } = await setup()
      if (early) await watch()
      const first = run('run-alpha')
      const alpha = tabIdOf(await first('browser_open', { url: `${origin}/form.html?alpha` }))
      expect(await first('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'alpha' })).toMatchObject({ ok: true })
      if (!early) await watch()
      await expect.poll(() => ids(seen.tabs), { timeout: 10_000 }).toEqual([alpha])
      await expect.poll(() => ({ tabId: seen.tabId, ask: seen.ask?.tabId }), { timeout: 5_000 }).toEqual({ tabId: alpha, ask: alpha })
      const second = run('run-beta')
      const beta = tabIdOf(await second('browser_open', { url: `${origin}/form.html?beta` }))
      expect(await second('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'beta' })).toMatchObject({ ok: true })
      await expect.poll(() => ids(seen.tabs), { timeout: 5_000 }).toEqual([alpha, beta])
      // The view names the page it shows, and the ask on it is that page's.
      await expect.poll(() => seen.tabId !== undefined && seen.ask?.tabId === seen.tabId, { timeout: 5_000 }).toBe(true)
      expect((await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })).tabId).toBe(seen.tabId)
      await views.unwatch(THREAD, 'panel', CONNECTION)
    }, 60_000)
  }

  it('names the page left after the shown page with an ask closes, with that page\'s ask (its answer, before any picture)', async () => {
    const { browser, views, run, origin } = await setup()
    const first = run('run-alpha')
    const alpha = tabIdOf(await first('browser_open', { url: `${origin}/form.html?alpha` }))
    await first('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'alpha' })
    const second = run('run-beta')
    const beta = tabIdOf(await second('browser_open', { url: `${origin}/form.html?beta` }))
    await second('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'beta' })
    // Closing a page needs a worker that confirms each close; without one, there is nothing to close here.
    if (!browser.hostTabs!.browserOf(`thread_${THREAD}`)?.safeTabClose) return
    // Not watched: nothing but the close tells the view which page it shows now.
    const shown = (await views.tab(THREAD, VIEW, { op: 'show', tabId: beta }, CONNECTION)).browser
    expect({ tabId: shown.tabId, ask: shown.ask?.tabId }).toEqual({ tabId: beta, ask: beta })
    const shut = await second('browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'close', tabId: beta })
    expect(shut, JSON.stringify(shut)).toMatchObject({ ok: true })
    const now = await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })
    expect({ tabs: ids(now.tabs), tabId: now.tabId, ask: now.ask?.tabId }).toEqual({ tabs: [alpha], tabId: alpha, ask: alpha })
  }, 60_000)

  // The tab list's revision (`tabRevision`): with every full answer and every update that lists the tabs, as the host
  // numbers its list, never moving back; an answer read before an agent opened a page carries the older revision.
  it('tells the tab list\'s revision with every list, and an answer read before a change carries the older one', async () => {
    const { browser, views, run, origin } = await setup()
    const owner = browser.hostOwnerOf(THREAD)!
    const hostRevision = () => browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).revision
    const first = run('run-alpha')
    const alpha = tabIdOf(await first('browser_open', { url: `${origin}/form.html?alpha` }))
    const lists: Array<{ tabs: string[]; revision?: number }> = []
    const watched = await views.watch(THREAD, 'panel', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => {
      if (event.tabs) lists.push({ tabs: ids(event.tabs), ...(event.tabRevision !== undefined ? { revision: event.tabRevision } : {}) })
    } })
    expect(ids(watched.tabs)).toEqual([alpha])
    expect(watched.tabRevision).toBe(hostRevision())
    // Read now, answered before the next page opens: what a late answer would bring.
    const before = await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })
    expect(before.tabRevision).toBe(hostRevision())
    const beta = tabIdOf(await run('run-beta')('browser_open', { url: `${origin}/form.html?beta` }))
    await expect.poll(() => lists.at(-1)?.tabs, { timeout: 5_000 }).toEqual([alpha, beta])
    const newer = lists.at(-1)!.revision!
    expect(newer).toBeGreaterThan(before.tabRevision!)
    // Every list told carries its revision, in order.
    expect(lists.every((list) => list.revision !== undefined)).toBe(true)
    expect(lists.map((list) => list.revision)).toEqual([...lists.map((list) => list.revision!)].sort((x, y) => x - y))
    // A full answer now has the newer one.
    expect((await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })).tabRevision).toBe(newer)
    await views.unwatch(THREAD, 'panel', CONNECTION)
  }, 60_000)
})
