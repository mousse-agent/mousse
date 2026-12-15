/**
 * The host browser pilot (#3182) off: a thread's agent and its person's views run exactly as before, on the real managed
 * worker and a localhost page (skipped without managed Chromium). Rows: a profile with no pilot at all, and a thread the
 * pilot does not name in a profile where it names another.
 *
 * What is checked for each: no host tabs or pilot owner; the agent's calls open and use the thread's own managed session
 * (never the host's), and the runtime reports that session's target and capabilities; the views list the session's
 * tabs with none of the pilot's fields (`tabOperations`, `tabRevision`, `hostAsks`, `ask`), in answers and updates alike.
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
const profileId = '99999999-9999-4999-8999-999999999990'
const PLAIN = 'plain-thread'
const PILOT = 'pilot-thread'
const VIEW = 'view-desk'
const CONNECTION = 'local-desk'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })
const PILOT_FIELDS = ['tabOperations', 'tabRevision', 'hostAsks', 'ask', 'closePrompt'] as const

async function setup(env: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'mousse-pilot-off-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const site = await startFixtureSite()
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
    installationBrowserRoot: MANAGED_BROWSER_ROOT, tabWait: { timeoutMs: 0 }, threadExists: (id) => id === PLAIN || id === PILOT, createManagedBackend: () => broker,
    views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv(env) })
  cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
  return { browser, url: `${site.origin}/form.html` }
}

describe.skipIf(!chrome.ok)('the host browser pilot off', () => {
  it.each([
    ['a profile with no pilot', {}],
    ['a thread the pilot does not name', { MOUSSE_HOST_BROWSER_PILOT_THREADS: PILOT }]
  ] as const)('%s: its agent and views use its own managed session, with no pilot field', async (_row, env) => {
    const { browser, url } = await setup(env)
    if (!('MOUSSE_HOST_BROWSER_PILOT_THREADS' in env)) expect(browser.hostTabs).toBeUndefined()
    expect(browser.hostOwnerOf(PLAIN)).toBeUndefined()
    const execution = { profileId, threadId: PLAIN, runId: 'run-1', turnId: 'run-1', actor: { kind: 'main' as const }, source: 'cli' as const, policySnapshotId: policy.id, cancellationId: 'run-1' }
    expect(browser.hostAdmits(execution)).toBe(false)
    expect(browser.runtimeTarget(execution)).toEqual({ backend: 'managed-chromium' })
    // A window's turn with no in-app tab is told to open one, as before.
    expect(() => browser.runtimeTarget({ ...execution, source: 'gui' })).toThrow(expect.objectContaining({ code: 'setup_required' }))
    const context: BrowserToolContext = { execution, policy, target: { backend: 'managed-chromium' } }
    const opened = await browser.dispatch(context, 'browser_open', { url })
    expect(opened.ok).toBe(true)
    const sessionId = (opened as { value: { session: { id: string } } }).value.session.id
    expect(sessionId).not.toBe(HOST_BROWSER_SESSION_ID)
    const session = browser.sessions.listThreadSessions({ profileId, threadId: PLAIN }).find((entry) => entry.id === sessionId)!
    expect(session.backend).toBe('managed-chromium')
    expect(browser.runtimeCapabilities(execution)).toEqual(session.capabilities)
    // The person's views: the session's tabs, and nothing of the pilot.
    const updates: Array<Record<string, unknown>> = []
    const watched = await browser.views.watch(PLAIN, 'w', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => void updates.push(event as Record<string, unknown>) }) as unknown as Record<string, unknown>
    const read = await browser.views.view(PLAIN, { viewId: VIEW, connectionId: CONNECTION }) as unknown as Record<string, unknown> & { tabs?: unknown[] }
    expect(read.open).toBe(true)
    expect(read.tabs?.length).toBe(1)
    await expect.poll(() => updates.some((event) => event.frame !== undefined), { timeout: 10_000 }).toBe(true)
    for (const answer of [watched, read, ...updates]) for (const field of PILOT_FIELDS) expect(answer, field).not.toHaveProperty(field)
    expect(browser.views.tabOperations(PLAIN)).toBeUndefined()
    browser.views.unwatch(PLAIN, 'w', CONNECTION)
  }, 60_000)
})
