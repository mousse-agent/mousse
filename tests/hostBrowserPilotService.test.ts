/**
 * The host browser tabs pilot (#3182) through the profile browser service's own entry points, on the real managed worker
 * and a localhost page, with no window: the agent's tools (`MmsBrowserService.dispatch`, with the run's policy) and the
 * person's view (`ThreadBrowsers` view, watch, tab, hold, send), as `browser.view.*` calls them.
 *
 * The sequence: a person opens A before any run; a run finds A and fills a field there, and opens B without moving the
 * person's view; a second run gets its own default tab and cannot use the first run's; the person watches A, takes it,
 * navigates it and lets go; agents never close the person's page; a run closes its own page; ending one run leaves the
 * other working. Skipped without managed Chromium.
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
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext, type BrowserToolResult } from '../src/shared/browser/automation'
import type { BrowserObservation } from '../src/shared/browser/types'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const profileId = '88888888-8888-4888-8888-888888888888'
const THREAD = 'pilot-thread'
const OTHER = 'plain-thread'
const VIEW = 'view-desk'
const CONNECTION = 'local-desk'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })
function run(runId: string, threadId = THREAD): BrowserToolContext {
  return { execution: { profileId, threadId, runId, turnId: `${runId}-turn`, actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: runId }, policy, target: { backend: 'managed-chromium' } }
}
function value(result: BrowserToolResult) {
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
  return result.value
}

describe('pilot activation', () => {
  it('is off unless the environment lists threads, and then admits only those (a bot home by its thread)', () => {
    expect(hostBrowserPilotFromEnv({})).toEqual({})
    const pilot = hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: ' t1, t2 ' }).hostBrowserPilot!
    expect([pilot.isPilotOwner('thread_t1'), pilot.isPilotOwner('bot_t2'), pilot.isPilotOwner('thread_t3')]).toEqual([true, true, false])
  })
})

describe.skipIf(!chrome.ok)('host browser pilot through the service entry points', () => {
  it('a person and two runs share one browser by logical tabs without moving each other', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-pilot-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await startFixtureSite()
    const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
    const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT,
      threadExists: (threadId) => threadId === THREAD || threadId === OTHER, createManagedBackend: () => broker,
      views: { computerName: 'Studio', personWaitMs: 300 },
      ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
    cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const views = browser.views
    const A = `${site.origin}/form.html`
    const B = `${site.origin}/forms.html`

    // Other threads are unchanged: no pilot, no tab operations.
    expect(browser.hostView(OTHER)).toBeUndefined()
    expect(views.tabOperations(OTHER)).toBeUndefined()

    // 1. The person opens A before any run: the browser starts, and their view shows A.
    const opened = await views.tab(THREAD, VIEW, { op: 'new', url: A }, CONNECTION)
    const pageA = opened.browser.tabId!
    expect(opened.browser.tabs?.map((tab) => tab.id)).toEqual([pageA])
    // This worker cannot confirm a page's close: the views are offered New only.
    expect(views.tabOperations(THREAD)).toEqual(['new'])
    const shown: ThreadBrowserFrameEvent[] = []
    await views.watch(THREAD, 'watch-1', { width: 800, fps: 5, connectionId: CONNECTION, viewId: VIEW, emit: async (event) => void shown.push(event) })
    await expect.poll(() => shown.some((event) => event.frame), { timeout: 15_000 }).toBe(true)

    // 2. A run finds A and fills a field there.
    const first = value(await browser.dispatch(run('run-1'), 'browser_open', {}))
    expect(first.session?.id).toBe(HOST_BROWSER_SESSION_ID)
    const ownTab = first.observation!.tabId
    expect(ownTab).not.toBe(pageA)
    const listed = value(await browser.dispatch(run('run-1'), 'browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID }))
    expect(listed.tabs?.map((tab) => tab.id).sort()).toEqual([pageA, ownTab].sort())
    const found = value(await browser.dispatch(run('run-1'), 'browser_find', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageA, query: 'Name' }))
    const field = (found.matches as Array<{ ref: string; role?: string }>).find((match) => match.role === 'textbox')!
    value(await browser.dispatch(run('run-1'), 'browser_act', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageA, generation: found.generation, observationId: found.observationId, controlLeaseId: found.controlLeaseId,
      action: { type: 'fill', target: { kind: 'ref', ref: field.ref }, text: 'Ada' } }))
    const seenA = value(await browser.dispatch(run('run-1'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageA })).observation as BrowserObservation
    expect(seenA.tabId).toBe(pageA)
    expect(JSON.stringify(seenA.elements)).toContain('Ada')

    // 3. It opens B: the person's view stays on A.
    const pageB = value(await browser.dispatch(run('run-1'), 'browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'new', url: B })).tab!.id
    expect((await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })).tabId).toBe(pageA)

    // 4. A second run gets its own default tab, may use the person's page, never the first run's.
    const second = value(await browser.dispatch(run('run-2'), 'browser_open', {}))
    expect([pageA, pageB, ownTab]).not.toContain(second.observation!.tabId)
    await expect(browser.dispatch(run('run-2'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageB })).resolves.toMatchObject({ ok: false, error: { code: 'policy_denied' } })
    await expect(browser.dispatch(run('run-2'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageA })).resolves.toMatchObject({ ok: true })
    // Agents never close the person's page.
    await expect(browser.dispatch(run('run-1'), 'browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'close', tabId: pageA })).resolves.toMatchObject({ ok: false, error: { code: 'policy_denied' } })

    // 5. The person takes A, navigates it from their view, and lets go: the input lands on A, not B.
    const { hold } = await views.hold(THREAD, VIEW, { op: 'take', platform: 'other' }, CONNECTION)
    expect(browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).tabs.find((tab) => tab.id === pageA)?.holder).toMatchObject({ kind: 'person' })
    await expect(browser.dispatch(run('run-1'), 'browser_act', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageA, generation: found.generation, observationId: found.observationId, controlLeaseId: found.controlLeaseId, action: { type: 'reload' } }))
      .resolves.toMatchObject({ ok: false, error: { code: 'human_controlled' } })
    const acks = (await views.send(THREAD, VIEW, hold!.id, [{ seq: 1, input: { kind: 'navigate', url: `${A}?person=1` } }], CONNECTION)).acks
    expect(acks.map((ack) => ack.status)).toEqual(['applied'])
    await views.hold(THREAD, VIEW, { op: 'release', holdId: hold!.id }, CONNECTION)
    const afterA = value(await browser.dispatch(run('run-2'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageA })).observation as BrowserObservation
    expect(afterA.url).toContain('person=1')
    const afterB = value(await browser.dispatch(run('run-1'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: pageB })).observation as BrowserObservation
    expect(new URL(afterB.url).pathname).toBe('/forms.html')

    // 6. The person cannot close a page this worker would close without asking it; the run closes its own B.
    await expect(views.tab(THREAD, VIEW, { op: 'close', tabId: pageA }, CONNECTION)).rejects.toMatchObject({ code: 'unsupported' })
    value(await browser.dispatch(run('run-1'), 'browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'close', tabId: pageB }))

    // 7. Run 1 ends: its access goes, its pages stay; run 2 goes on.
    await browser.runEnded('run-1')
    await expect(browser.dispatch(run('run-1'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: ownTab })).resolves.toMatchObject({ ok: false })
    await expect(browser.dispatch(run('run-2'), 'browser_observe', { sessionId: HOST_BROWSER_SESSION_ID, tabId: ownTab })).resolves.toMatchObject({ ok: true })
    const tabs = (await views.view(THREAD, { viewId: VIEW, connectionId: CONNECTION })).tabs?.map((tab) => tab.id) ?? []
    expect(tabs).toEqual(expect.arrayContaining([pageA, ownTab, second.observation!.tabId]))
    expect(tabs).not.toContain(pageB)
  }, 120_000)
})
