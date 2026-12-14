/**
 * Host browser tabs pilot (#3182) through the profile's browser service (`MmsBrowserService.hostTabs`), its backend
 * router and a worker: a scripted worker that holds control per tab (`independentTabs`), and the real managed worker on
 * Chromium (skipped without it), which does not yet.
 *
 * Inputs listed: an owner outside the pilot; two runs at once; a client that only watches; a person holding a tab; a
 * close retried; the last tab closed; a worker that lost the browser (restart), then an explicit reopen; a reference
 * from before the page was replaced; ending one run while the other works.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import type { BrowserBackendPort } from '../src/mms/browser/BrowserBackendRouter'
import type { HostTabPrincipal } from '../src/mms/browser/host/HostBrowserTabs'
import type { BrowserWorkerRequest, BrowserWorkerResponse } from '../src/shared/browser/types'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const profileId = '77777777-7777-4777-8777-777777777777'
const OWNER = { ownerId: 'pilot-owner', threadId: 'thread-home' }
const desk: HostTabPrincipal & { kind: 'client' } = { kind: 'client', ownerId: OWNER.ownerId, clientKey: 'desk-1', access: 'control' }
const phone: HostTabPrincipal & { kind: 'client' } = { kind: 'client', ownerId: OWNER.ownerId, clientKey: 'phone-1', access: 'read' }
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** A worker holding control per tab, as the `independentTabs` contract says. */
class ScriptedWorker implements BrowserBackendPort {
  readonly calls: BrowserWorkerRequest[] = []
  sessions = new Map<string, { tabs: Map<string, { url: string; holder?: string }> }>()
  opened = 0
  private next = 0
  async call(request: BrowserWorkerRequest): Promise<BrowserWorkerResponse> {
    this.calls.push(request)
    const ok = (result?: unknown): BrowserWorkerResponse => ({ version: 1, id: request.id, ok: true, ...(result === undefined ? {} : { result }) })
    const fail = (code: string, message: string): BrowserWorkerResponse => ({ version: 1, id: request.id, ok: false, error: { code, message } as never })
    const p = request.params as Record<string, string | undefined>
    if (request.method === 'session.open') {
      this.opened += 1
      const id = `s${++this.next}`
      const tab = `t${++this.next}`
      this.sessions.set(id, { tabs: new Map([[tab, { url: p.url ?? 'about:blank' }]]) })
      const now = new Date().toISOString()
      return ok({ session: { id, profileId: request.profileId, backend: 'managed-chromium', threadId: p.threadId, persistent: false, browserVersion: '1', generation: 1, lifecycle: 'ready', createdAt: now, updatedAt: now }, independentTabs: true })
    }
    const session = this.sessions.get(p.sessionId ?? '')
    if (!session) return fail('session_closed', 'Unknown browser session')
    switch (request.method) {
      case 'session.close': this.sessions.delete(p.sessionId!); return ok({})
      case 'tabs.list': return ok({ tabs: [...session.tabs].map(([id, tab]) => ({ id, title: id, url: tab.url })) })
      case 'tabs.new': { const id = `t${++this.next}`; session.tabs.set(id, { url: p.url ?? 'about:blank' }); return ok({ id, title: id, url: p.url ?? 'about:blank' }) }
      case 'tabs.close': if (!session.tabs.delete(p.tabId!)) return fail('invalid_action', 'Unknown tab'); return ok()
      case 'control.take': { const tab = session.tabs.get(p.tabId!); if (!tab) return fail('invalid_action', 'Unknown tab'); tab.holder = `lease${++this.next}`; return ok({ controlLeaseId: tab.holder, lifecycle: 'human-controlled' }) }
      case 'control.release': { const tab = [...session.tabs.values()].find((t) => t.holder === p.controlLeaseId); if (!tab) return fail('human_controlled', 'Control lease was replaced'); tab.holder = undefined; return ok({ ok: true }) }
      case 'observe': case 'act': case 'human.input': case 'frame': {
        const tab = session.tabs.get(p.tabId!)
        if (!tab) return fail('invalid_action', 'Unknown tab')
        if (request.method === 'act' && tab.holder) return fail('human_controlled', 'A person holds this tab')
        return ok({ tabId: p.tabId, url: tab.url })
      }
      default: return fail('unsupported', 'Unsupported method')
    }
  }
  /** The worker restarted: every browser it had is gone. */
  restart(): void { this.sessions.clear() }
}

async function service(backend: BrowserBackendPort, pilot: ((ownerId: string) => boolean) | null = (id) => id === OWNER.ownerId) {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-tabs-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT,
    threadExists: () => true, createManagedBackend: () => backend, ...(pilot ? { hostBrowserPilot: { isPilotOwner: pilot } } : {}) })
  cleanups.push(async () => { await browser.dispose(); await rm(root, { force: true, recursive: true }) })
  return browser
}

describe('host browser tabs through the browser service', () => {
  it('is off unless the service is given the pilot, and refuses owners the pilot does not admit', async () => {
    expect((await service(new ScriptedWorker(), null)).hostTabs).toBeUndefined()
    const worker = new ScriptedWorker()
    const browser = await service(worker, () => false)
    expect(() => browser.hostTabs!.beginRun(OWNER, 'run-a')).toThrow(/not in the host browser pilot/)
    expect(worker.opened).toBe(0)
  })

  it('starts one browser lazily, gives two runs distinct default tabs, and keeps the other run going when one ends', async () => {
    const worker = new ScriptedWorker()
    const tabs = (await service(worker)).hostTabs!
    tabs.beginRun(OWNER, 'run-a')
    tabs.beginRun(OWNER, 'run-b')
    expect(worker.opened).toBe(0)
    const [a, b] = await Promise.all([tabs.agentTab('run-a', { url: 'http://127.0.0.1/a' }), tabs.agentTab('run-b', { url: 'http://127.0.0.1/b' })])
    expect(worker.opened).toBe(1)
    expect(a.id).not.toBe(b.id)
    expect(await tabs.agentTab('run-a')).toMatchObject({ id: a.id })
    expect(tabs.inventory({ kind: 'run', runId: 'run-a' }).tabs.map((tab) => tab.id)).toEqual([a.id])
    await expect(tabs.agentCall('run-a', b.id, 'observe')).rejects.toMatchObject({ code: 'policy_denied' })
    expect(await tabs.agentCall('run-a', a.id, 'observe')).toMatchObject({ url: 'http://127.0.0.1/a' })
    expect(await tabs.agentCall('run-b', b.id, 'act', { action: { type: 'press' } })).toMatchObject({ url: 'http://127.0.0.1/b' })

    await tabs.endRun('run-a')
    await expect(tabs.agentCall('run-a', a.id, 'observe')).rejects.toMatchObject({ code: 'policy_denied' })
    expect(await tabs.agentCall('run-b', b.id, 'observe')).toMatchObject({ url: 'http://127.0.0.1/b' })
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id).sort()).toEqual([a.id, b.id].sort())
    expect(worker.sessions.size).toBe(1)
  })

  it('holds control per tab: a person on A blocks the run on A only; watching takes nothing; selections stay per client', async () => {
    const worker = new ScriptedWorker()
    const tabs = (await service(worker)).hostTabs!
    tabs.beginRun(OWNER, 'run-a')
    const agent = await tabs.agentTab('run-a')
    const person = await tabs.openTab(desk, { url: 'http://127.0.0.1/a' })
    tabs.shareTab('run-a', person.id)
    const before = tabs.inventory(desk).revision
    await tabs.takeControl(desk, person.id)
    expect(tabs.inventory(desk).revision).toBeGreaterThan(before)
    await expect(tabs.agentCall('run-a', person.id, 'act', {})).rejects.toMatchObject({ code: 'human_controlled' })
    await expect(tabs.agentCall('run-a', agent.id, 'act', {})).resolves.toBeDefined()
    await expect(tabs.takeControl(phone, person.id)).rejects.toMatchObject({ code: 'policy_denied' })
    await expect(tabs.personInput(phone, person.id, { input: { kind: 'key' } })).rejects.toMatchObject({ code: 'human_controlled' })
    await expect(tabs.viewCall(phone, person.id, 'frame')).resolves.toBeDefined()
    tabs.select(desk, person.id)
    tabs.select(phone, agent.id)
    expect([tabs.selection(desk), tabs.selection(phone)]).toEqual([person.id, agent.id])
    await tabs.releaseControl(desk, person.id)
    await expect(tabs.agentCall('run-a', person.id, 'act', {})).resolves.toBeDefined()
  })

  it('closes the actual tab once, answers a retry the same, and stops the browser after the last tab and run', async () => {
    const worker = new ScriptedWorker()
    const tabs = (await service(worker)).hostTabs!
    tabs.beginRun(OWNER, 'run-a')
    const first = await tabs.agentTab('run-a')
    const second = await tabs.openTab({ kind: 'run', runId: 'run-a' }, { openerId: first.id })
    expect(second.openerId).toBe(first.id)
    await expect(tabs.closeTab(phone, first.id)).rejects.toMatchObject({ code: 'policy_denied' })
    await tabs.closeTab(desk, first.id)
    await tabs.closeTab(desk, first.id)
    expect(worker.calls.filter((call) => call.method === 'tabs.close')).toHaveLength(1)
    await tabs.closeTab({ kind: 'run', runId: 'run-a' }, second.id)
    expect(tabs.inventory(desk)).toMatchObject({ tabs: [], running: true })
    await tabs.endRun('run-a')
    expect(tabs.inventory(desk)).toMatchObject({ tabs: [], running: false })
    expect(worker.sessions.size).toBe(0)
  })

  it('marks pages interrupted when the worker loses the browser, never replays them, and reopens one under the next generation', async () => {
    const worker = new ScriptedWorker()
    const tabs = (await service(worker)).hostTabs!
    tabs.beginRun(OWNER, 'run-a')
    const tab = await tabs.agentTab('run-a', { url: 'http://127.0.0.1/a' })
    worker.restart()
    await expect(tabs.agentCall('run-a', tab.id, 'observe')).rejects.toBeDefined()
    expect(tabs.inventory(desk).tabs).toMatchObject([{ id: tab.id, status: 'interrupted', generation: 1 }])
    await expect(tabs.agentCall('run-a', tab.id, 'observe')).rejects.toMatchObject({ code: 'session_closed' })
    const opensBefore = worker.opened
    const reopened = await tabs.reopenTab(desk, tab.id)
    expect(reopened).toMatchObject({ id: tab.id, status: 'live', generation: 2 })
    expect(worker.opened).toBe(opensBefore + 1)
    await expect(tabs.agentCall('run-a', tab.id, 'observe', {}, { generation: 1 })).rejects.toMatchObject({ code: 'stale_tab' })
    expect(await tabs.agentCall('run-a', tab.id, 'observe', {}, { generation: 2 })).toMatchObject({ url: 'http://127.0.0.1/a' })
  })
})

const chrome = await ensureManagedChrome()
describe.skipIf(!chrome.ok)('host browser tabs on the real managed worker', () => {
  it('two runs work on their own pages of one browser; ending one and closing its page leaves the other page', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-tabs-real-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await startFixtureSite()
    cleanups.push(async () => { await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const browser = await service(broker)
    const tabs = browser.hostTabs!
    tabs.beginRun(OWNER, 'run-a')
    tabs.beginRun(OWNER, 'run-b')
    const a = await tabs.agentTab('run-a', { url: `${site.origin}/form.html` })
    const b = await tabs.agentTab('run-b', { url: `${site.origin}/login` })
    const [seenA, seenB] = await Promise.all([
      tabs.agentCall('run-a', a.id, 'observe', { includeScreenshot: false }) as Promise<{ url: string }>,
      tabs.agentCall('run-b', b.id, 'observe', { includeScreenshot: false }) as Promise<{ url: string }>
    ])
    expect(new URL(seenA.url).pathname).toBe('/form.html')
    expect(new URL(seenB.url).pathname).toBe('/login')

    await tabs.endRun('run-a')
    await tabs.closeTab(desk, a.id)
    const stillB = await tabs.agentCall('run-b', b.id, 'observe', { includeScreenshot: false }) as { url: string }
    expect(new URL(stillB.url).pathname).toBe('/login')
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id)).toEqual([b.id])
    expect((await tabs.reconcile(OWNER.ownerId)).tabs).toMatchObject([{ id: b.id, status: 'live' }])

    await tabs.closeTab(desk, b.id)
    await tabs.endRun('run-b')
    expect(tabs.inventory(desk)).toMatchObject({ running: false, tabs: [] })
  }, 60_000)
})
