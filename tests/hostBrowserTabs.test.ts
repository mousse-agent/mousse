/**
 * Host browser tabs pilot (#3182) through the profile's browser service (`MmsBrowserService.hostTabs`), its backend
 * router and a worker: a scripted worker that holds control per tab (`independentTabs`), and the real managed worker on
 * Chromium (skipped without it), which does not yet.
 *
 * Inputs listed: pilot off; an owner outside the pilot; two runs at once; a run whose policy denies the tool; a client
 * that only watches; a person holding a tab, taking it again from the same view, and a stale token; input for a replaced
 * page; a client opening the first tab with no run; an open queued behind a launch when its run ends, and at shutdown; a
 * person closing a run's default tab; a page closing on its own; a close retried; the last tab closed; a reconcile with
 * no change; a worker that lost the browser, then an explicit reopen; a long action on one tab while another is used;
 * a worker answering a wrong session identity; an address the browser may not open.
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
import type { HostBrowserTabs, HostTabClient } from '../src/mms/browser/host/HostBrowserTabs'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import type { BrowserWorkerRequest, BrowserWorkerResponse } from '../src/shared/browser/types'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const profileId = '77777777-7777-4777-8777-777777777777'
const OWNER = { ownerId: 'pilot-owner', threadId: 'thread-home' }
const desk: HostTabClient = { owner: OWNER, clientKey: 'desk-1', access: 'control' }
const desk2: HostTabClient = { owner: OWNER, clientKey: 'desk-2', access: 'control' }
const phone: HostTabClient = { owner: OWNER, clientKey: 'phone-1', access: 'read' }
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function ctx(runId: string, options: { threadId?: string; tools?: readonly string[] } = {}): BrowserToolContext {
  return {
    execution: { profileId, threadId: options.threadId ?? OWNER.threadId, runId, turnId: 'turn-1', cancellationId: 'c', policySnapshotId: 'policy-1', source: 'gui' },
    policy: { id: 'policy-1', profileId, allowedTools: options.tools ?? [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract'],
      allowedEffects: ['read', 'external'], approvalEffects: [], maxElapsedMs: 30_000 }
  } as unknown as BrowserToolContext
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  return { promise: new Promise<void>((r) => { resolve = r }), resolve }
}

/** A worker holding control per tab, as the `independentTabs` contract says. */
class ScriptedWorker implements BrowserBackendPort {
  readonly calls: BrowserWorkerRequest[] = []
  sessions = new Map<string, { tabs: Map<string, { url: string; holder?: string }> }>()
  opened = 0
  /** Holds the next call of this method until released. */
  gate?: { method: string; until: Promise<void>; reached: () => void }
  badIdentity = false
  private next = 0
  async call(request: BrowserWorkerRequest): Promise<BrowserWorkerResponse> {
    this.calls.push(request)
    if (this.gate?.method === request.method) { const gate = this.gate; this.gate = undefined; gate.reached(); await gate.until }
    const ok = (result?: unknown): BrowserWorkerResponse => ({ version: 1, id: request.id, ok: true, ...(result === undefined ? {} : { result }) })
    const fail = (code: string, message: string): BrowserWorkerResponse => ({ version: 1, id: request.id, ok: false, error: { code, message } as never })
    const p = request.params as Record<string, string | undefined>
    if (request.method === 'session.open') {
      this.opened += 1
      const id = `s${++this.next}`
      const tab = `t${++this.next}`
      this.sessions.set(id, { tabs: new Map([[tab, { url: p.url ?? 'about:blank' }]]) })
      const now = new Date().toISOString()
      return ok({ session: { id, profileId: request.profileId, backend: 'managed-chromium', threadId: p.threadId, persistent: this.badIdentity, browserVersion: '1', generation: 1, lifecycle: 'ready', createdAt: now, updatedAt: now }, independentTabs: true })
    }
    const session = this.sessions.get(p.sessionId ?? '')
    if (!session) return fail('session_closed', 'Unknown browser session')
    const tab = p.tabId ? session.tabs.get(p.tabId) : undefined
    switch (request.method) {
      case 'session.close': this.sessions.delete(p.sessionId!); return ok({})
      case 'tabs.list': return ok({ tabs: [...session.tabs].map(([id, t]) => ({ id, title: id, url: t.url })) })
      case 'tabs.new': { const id = `t${++this.next}`; session.tabs.set(id, { url: p.url ?? 'about:blank' }); return ok({ id, title: id, url: p.url ?? 'about:blank' }) }
      case 'tabs.close': if (!session.tabs.delete(p.tabId!)) return fail('stale_ref', 'Unknown tab'); return ok()
      case 'control.take': if (!tab) return fail('stale_ref', 'Unknown tab'); tab.holder = `lease${++this.next}`; return ok({ controlLeaseId: tab.holder, lifecycle: 'human-controlled' })
      case 'control.release': { const held = [...session.tabs.values()].find((t) => t.holder === p.controlLeaseId); if (!held) return fail('human_controlled', 'Control lease was replaced'); held.holder = undefined; return ok({ ok: true }) }
      case 'observe': case 'act': case 'human.input': case 'frame':
        if (!tab) return fail('stale_ref', 'Unknown tab')
        if (request.method === 'act' && tab.holder) return fail('human_controlled', 'A person holds this tab')
        if (request.method === 'human.input' && tab.holder !== p.controlLeaseId) return fail('human_controlled', 'Control lease was replaced')
        return ok({ tabId: p.tabId, url: tab.url })
      default: return fail('unsupported', 'Unsupported method')
    }
  }
  /** The worker restarted: every browser it had is gone. */
  restart(): void { this.sessions.clear() }
  /** One page closed on its own (`window.close()`). */
  pageClosed(workerTabId: string): void { for (const session of this.sessions.values()) session.tabs.delete(workerTabId) }
  workerTabOf(url: string): string { for (const session of this.sessions.values()) for (const [id, t] of session.tabs) if (t.url === url) return id; throw new Error('no tab') }
  count(method: string): number { return this.calls.filter((call) => call.method === method).length }
}

async function service(backend: BrowserBackendPort, pilot: ((ownerId: string) => boolean) | null = (id) => id === OWNER.ownerId) {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-tabs-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
  const changes: number[] = []
  const closedForRun: Array<[string, string]> = []
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT,
    threadExists: () => true, createManagedBackend: () => backend,
    ...(pilot ? { hostBrowserPilot: { isPilotOwner: pilot, onChanged: (_owner: string, revision: number) => void changes.push(revision), onRunTabClosed: (runId: string, tabId: string) => void closedForRun.push([runId, tabId]) } } : {}) })
  cleanups.push(async () => { await browser.dispose(); await rm(root, { force: true, recursive: true }) })
  return { browser, tabs: browser.hostTabs as HostBrowserTabs, changes, closedForRun }
}

describe('host browser tabs through the browser service', () => {
  it('is off unless the service is given the pilot, and refuses owners the pilot does not admit', async () => {
    expect((await service(new ScriptedWorker(), null)).browser.hostTabs).toBeUndefined()
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker, () => false)
    expect(() => tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })).toThrow(/not in the host browser pilot/)
    await expect(tabs.openTab(desk)).rejects.toMatchObject({ code: 'unsupported' })
    expect(worker.opened).toBe(0)
  })

  it('starts one browser lazily, gives two runs distinct default tabs, and keeps the other run going when one ends', async () => {
    const worker = new ScriptedWorker()
    const { tabs, changes } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    tabs.beginRun(OWNER, { runId: 'run-b', threadId: 'thread-work' })
    expect(worker.opened).toBe(0)
    const [a, b] = await Promise.all([tabs.agentTab(ctx('run-a'), { url: 'http://127.0.0.1/a' }), tabs.agentTab(ctx('run-b', { threadId: 'thread-work' }), { url: 'http://127.0.0.1/b' })])
    expect(worker.opened).toBe(1)
    expect(a.id).not.toBe(b.id)
    // The change notice already shows whose default tab it is.
    expect(tabs.inventory(desk).tabs.find((tab) => tab.id === a.id)?.defaultFor).toBe('run-a')
    await expect(tabs.agentCall(ctx('run-a'), b.id, 'observe')).rejects.toMatchObject({ code: 'policy_denied' })
    await expect(tabs.agentCall(ctx('run-a', { threadId: 'thread-other' }), a.id, 'observe')).rejects.toMatchObject({ code: 'policy_denied' })
    await expect(tabs.agentCall(ctx('run-a', { tools: ['browser_observe'] }), a.id, 'act', {})).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/browser_act/) })
    expect(await tabs.agentCall(ctx('run-b', { threadId: 'thread-work' }), b.id, 'act', {})).toMatchObject({ url: 'http://127.0.0.1/b' })

    const before = changes.length
    await tabs.endRun('run-a')
    expect(changes.length).toBeGreaterThan(before)
    expect(tabs.inventory(desk).tabs.find((tab) => tab.id === a.id)?.defaultFor).toBeUndefined()
    await expect(tabs.agentCall(ctx('run-a'), a.id, 'observe')).rejects.toMatchObject({ code: 'policy_denied' })
    expect(await tabs.agentCall(ctx('run-b', { threadId: 'thread-work' }), b.id, 'observe')).toMatchObject({ url: 'http://127.0.0.1/b' })
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id).sort()).toEqual([a.id, b.id].sort())
    expect(worker.sessions.size).toBe(1)
  })

  it('refuses addresses the browser may not open, and a worker answering another session identity', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    await expect(tabs.openTab(desk, { url: 'file:///etc/passwd' })).rejects.toThrow()
    expect(worker.opened).toBe(0)
    worker.badIdentity = true
    await expect(tabs.openTab(desk)).rejects.toMatchObject({ code: 'worker_disconnected' })
    expect(worker.sessions.size).toBe(0)
  })

  it('lets a window open the first tab with no run, which a run then finds and uses', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    const tab = await tabs.openTab(desk, { url: 'http://127.0.0.1/a' })
    expect(tabs.inventory(phone)).toMatchObject({ running: true, tabs: [{ id: tab.id }] })
    await expect(tabs.openTab(phone)).rejects.toMatchObject({ code: 'policy_denied' })
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    expect(tabs.agentInventory(ctx('run-a')).tabs.map((row) => row.id)).toEqual([tab.id])
    await expect(tabs.agentCall(ctx('run-a'), tab.id, 'observe')).resolves.toMatchObject({ url: 'http://127.0.0.1/a' })
  })

  it('holds control per tab with a hold token: only the current holder releases or types, even after the same view takes it again', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const agent = await tabs.agentTab(ctx('run-a'))
    const page = await tabs.openTab(desk, { url: 'http://127.0.0.1/a' })
    const first = await tabs.takeControl(desk, page.id)
    const second = await tabs.takeControl(desk, page.id)
    expect(second.holdToken).not.toBe(first.holdToken)
    await expect(tabs.releaseControl(desk, page.id, first.holdToken)).rejects.toMatchObject({ code: 'human_controlled' })
    await expect(tabs.personInput(desk, page.id, { holdToken: first.holdToken, generation: 1, params: { input: { kind: 'key' } } })).rejects.toMatchObject({ code: 'human_controlled' })
    await expect(tabs.releaseControl(desk2, page.id, second.holdToken)).rejects.toMatchObject({ code: 'human_controlled' })
    await expect(tabs.releaseControl(phone, page.id, second.holdToken)).rejects.toMatchObject({ code: 'policy_denied' })
    await expect(tabs.personInput(phone, page.id, { holdToken: second.holdToken, generation: 1, params: {} })).rejects.toMatchObject({ code: 'policy_denied' })
    await expect(tabs.personInput(desk, page.id, { holdToken: second.holdToken, generation: 0, params: {} })).rejects.toMatchObject({ code: 'stale_tab' })
    await expect(tabs.personInput(desk, page.id, { holdToken: second.holdToken, generation: 1, params: { input: { kind: 'key' } } })).resolves.toBeDefined()
    // Another tab is not held: the run acts there.
    await expect(tabs.agentCall(ctx('run-a'), agent.id, 'act', {})).resolves.toBeDefined()
    await expect(tabs.viewCall(phone, page.id, 'frame')).resolves.toBeDefined()
    // A second window takes over: the first's token no longer works.
    const taken = await tabs.takeControl(desk2, page.id)
    await expect(tabs.releaseControl(desk, page.id, second.holdToken)).rejects.toMatchObject({ code: 'human_controlled' })
    await tabs.releaseControl(desk2, page.id, taken.holdToken)
    expect(tabs.inventory(desk).tabs.find((tab) => tab.id === page.id)?.holder).toBeUndefined()
  })

  it('a long action on one tab does not hold up the person or the run on another tab', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const agent = await tabs.agentTab(ctx('run-a'))
    const page = await tabs.openTab(desk)
    const release = deferred()
    const reached = deferred()
    worker.gate = { method: 'act', until: release.promise, reached: reached.resolve }
    const slow = tabs.agentCall(ctx('run-a'), agent.id, 'act', {})
    await reached.promise
    const { holdToken } = await tabs.takeControl(desk, page.id)
    await tabs.personInput(desk, page.id, { holdToken, generation: 1, params: {} })
    await tabs.closeTab(desk, page.id)
    await expect(tabs.agentCall(ctx('run-a'), agent.id, 'observe')).resolves.toBeDefined()
    release.resolve()
    await slow
  })

  it('an open queued behind a launch gets nothing once its run ends, and the late page is closed', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    tabs.beginRun(OWNER, { runId: 'run-b', threadId: OWNER.threadId })
    const release = deferred()
    const reached = deferred()
    worker.gate = { method: 'session.open', until: release.promise, reached: reached.resolve }
    const firstOpen = tabs.agentTab(ctx('run-a'))
    await reached.promise
    const queued = tabs.agentTab(ctx('run-b'))
    // The grant goes at once; the browser's own stop waits its turn behind the launch.
    const ending = tabs.endRun('run-b')
    release.resolve()
    await ending
    await firstOpen
    await expect(queued).rejects.toMatchObject({ code: 'policy_denied' })
    expect(worker.count('tabs.new')).toBe(0)
    expect(tabs.inventory(desk).tabs).toHaveLength(1)

    // A launch still under way when its only run ends: the browser it started is closed again.
    const w2 = new ScriptedWorker()
    const { tabs: t2 } = await service(w2)
    t2.beginRun(OWNER, { runId: 'run-c', threadId: OWNER.threadId })
    const r2 = deferred(); const g2 = deferred()
    w2.gate = { method: 'session.open', until: r2.promise, reached: g2.resolve }
    const late = t2.agentTab(ctx('run-c'))
    await g2.promise
    const ended = t2.endRun('run-c')
    r2.resolve()
    await ended
    await expect(late).rejects.toMatchObject({ code: 'policy_denied' })
    expect(w2.sessions.size).toBe(0)
    expect(t2.inventory(desk)).toMatchObject({ running: false, tabs: [] })
  })

  it('a launch under way at shutdown is closed and answers nothing', async () => {
    const worker = new ScriptedWorker()
    const { browser, tabs } = await service(worker)
    const release = deferred(); const reached = deferred()
    worker.gate = { method: 'session.open', until: release.promise, reached: reached.resolve }
    const open = tabs.openTab(desk)
    await reached.promise
    const disposing = browser.dispose()
    release.resolve()
    await expect(open).rejects.toThrow()
    await disposing
    expect(worker.sessions.size).toBe(0)
  })

  it('a run whose default tab a person closed is told and gets no new tab by itself', async () => {
    const worker = new ScriptedWorker()
    const { tabs, closedForRun } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const a = await tabs.agentTab(ctx('run-a'))
    await tabs.closeTab(desk, a.id)
    expect(closedForRun).toEqual([['run-a', a.id]])
    const opens = worker.opened + worker.count('tabs.new')
    await expect(tabs.agentTab(ctx('run-a'))).rejects.toMatchObject({ code: 'tab_closed' })
    expect(worker.opened + worker.count('tabs.new')).toBe(opens)
    const own = await tabs.agentOpenTab(ctx('run-a'))
    expect(tabs.agentInventory(ctx('run-a')).tabs.map((tab) => tab.id)).toEqual([own.id])
  })

  it('a page that closed on its own leaves the list and its run is told; a reconcile with no change emits nothing', async () => {
    const worker = new ScriptedWorker()
    const { tabs, changes, closedForRun } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const a = await tabs.agentTab(ctx('run-a'), { url: 'http://127.0.0.1/a' })
    const b = await tabs.openTab(desk, { url: 'http://127.0.0.1/b' })
    const count = changes.length
    await tabs.reconcile(OWNER.ownerId)
    expect(changes.length).toBe(count)
    worker.pageClosed(worker.workerTabOf('http://127.0.0.1/a'))
    await expect(tabs.agentCall(ctx('run-a'), a.id, 'observe')).rejects.toMatchObject({ code: 'stale_ref' })
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id)).toEqual([b.id])
    expect(closedForRun).toEqual([['run-a', a.id]])
    worker.pageClosed(worker.workerTabOf('http://127.0.0.1/b'))
    await tabs.reconcile(OWNER.ownerId)
    expect(tabs.inventory(desk).tabs).toEqual([])
  })

  it('closes the actual tab once, answers a retry the same, and stops the browser after the last tab and run', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const first = await tabs.agentTab(ctx('run-a'))
    const second = await tabs.agentOpenTab(ctx('run-a'), { openerId: first.id })
    expect(second.openerId).toBe(first.id)
    await expect(tabs.closeTab(phone, first.id)).rejects.toMatchObject({ code: 'policy_denied' })
    await Promise.all([tabs.closeTab(desk, first.id), tabs.closeTab(desk, first.id)])
    await tabs.closeTab(desk, first.id)
    expect(worker.count('tabs.close')).toBe(1)
    await tabs.agentCloseTab(ctx('run-a'), second.id)
    expect(tabs.inventory(desk)).toMatchObject({ tabs: [], running: true })
    await tabs.endRun('run-a')
    expect(tabs.inventory(desk)).toMatchObject({ tabs: [], running: false })
    expect(worker.sessions.size).toBe(0)
  })

  it('marks pages interrupted when the worker loses the browser, never replays them, and reopens one only by control', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const tab = await tabs.agentTab(ctx('run-a'), { url: 'http://127.0.0.1/a' })
    worker.restart()
    await expect(tabs.agentCall(ctx('run-a'), tab.id, 'observe')).rejects.toBeDefined()
    expect(tabs.inventory(desk).tabs).toMatchObject([{ id: tab.id, status: 'interrupted', generation: 1 }])
    await expect(tabs.agentCall(ctx('run-a'), tab.id, 'observe')).rejects.toMatchObject({ code: 'session_closed' })
    const opensBefore = worker.opened
    await expect(tabs.reopenTab(phone, tab.id)).rejects.toMatchObject({ code: 'policy_denied' })
    expect(worker.opened).toBe(opensBefore)
    const reopened = await tabs.reopenTab(desk, tab.id)
    expect(reopened).toMatchObject({ id: tab.id, status: 'live', generation: 2 })
    expect(worker.opened).toBe(opensBefore + 1)
    await expect(tabs.agentCall(ctx('run-a'), tab.id, 'observe', {}, { generation: 1 })).rejects.toMatchObject({ code: 'stale_tab' })
    expect(await tabs.agentCall(ctx('run-a'), tab.id, 'observe', {}, { generation: 2 })).toMatchObject({ url: 'http://127.0.0.1/a' })
  })
})

describe('host browser tabs: who may use and close which page, and late work', () => {
  it('a run uses a person\'s page but never closes it, and never uses another run\'s page; an ended run\'s pages become shared', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    const person = await tabs.openTab(desk, { url: 'http://127.0.0.1/a' })
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    tabs.beginRun(OWNER, { runId: 'run-b', threadId: OWNER.threadId })
    const a = await tabs.agentTab(ctx('run-a'))
    expect(tabs.agentInventory(ctx('run-a')).tabs.map((tab) => tab.id).sort()).toEqual([person.id, a.id].sort())
    await expect(tabs.agentCall(ctx('run-a'), person.id, 'act', {})).resolves.toBeDefined()
    await expect(tabs.agentCloseTab(ctx('run-a'), person.id)).rejects.toMatchObject({ code: 'policy_denied' })
    await expect(tabs.agentCall(ctx('run-b'), a.id, 'observe')).rejects.toMatchObject({ code: 'policy_denied' })
    await tabs.endRun('run-a')
    await expect(tabs.agentCall(ctx('run-b'), a.id, 'observe')).resolves.toBeDefined()
    await expect(tabs.agentCloseTab(ctx('run-b'), a.id)).rejects.toMatchObject({ code: 'policy_denied' })
  })

  it('a run\'s close that waited behind its action is refused once the run ended', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const a = await tabs.agentTab(ctx('run-a'))
    const release = deferred(); const reached = deferred()
    worker.gate = { method: 'act', until: release.promise, reached: reached.resolve }
    const acting = tabs.agentCall(ctx('run-a'), a.id, 'act', {})
    await reached.promise
    const closing = tabs.agentCloseTab(ctx('run-a'), a.id)
    const ending = tabs.endRun('run-a')
    release.resolve()
    await acting
    await ending
    await expect(closing).rejects.toMatchObject({ code: 'policy_denied' })
    expect(worker.count('tabs.close')).toBe(0)
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id)).toEqual([a.id])
  })

  it('a take or an open still under way when the view loses access gets nothing: the hold is given back, the page closed', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    const page = await tabs.openTab(desk)
    let release = deferred(); let reached = deferred()
    worker.gate = { method: 'control.take', until: release.promise, reached: reached.resolve }
    const taking = tabs.takeControl(desk, page.id)
    await reached.promise
    const revoking = tabs.revokeClient(OWNER.ownerId, desk.clientKey)
    release.resolve()
    await expect(taking).rejects.toMatchObject({ code: 'policy_denied' })
    await revoking
    expect(tabs.inventory(desk).tabs[0]?.holder).toBeUndefined()
    expect(worker.count('control.release')).toBe(1)

    release = deferred(); reached = deferred()
    worker.gate = { method: 'tabs.new', until: release.promise, reached: reached.resolve }
    const opening = tabs.openTab(desk)
    await reached.promise
    await tabs.revokeClient(OWNER.ownerId, desk.clientKey)
    release.resolve()
    await expect(opening).rejects.toMatchObject({ code: 'policy_denied' })
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id)).toEqual([page.id])
    expect([...worker.sessions.values()][0]!.tabs.size).toBe(1)
    // The view connects again: it works.
    await expect(tabs.openTab(desk)).resolves.toBeDefined()
  })

  it('the last page closing itself stops the browser; a page a page opened joins the list as shared', async () => {
    const worker = new ScriptedWorker()
    const { tabs, changes } = await service(worker)
    const page = await tabs.openTab(desk, { url: 'http://127.0.0.1/a' })
    const session = [...worker.sessions.values()][0]!
    session.tabs.set('popup-1', { url: 'http://127.0.0.1/popup' })
    const before = changes.length
    await tabs.reconcile(OWNER.ownerId)
    expect(changes.length).toBe(before + 1)
    const popup = tabs.inventory(desk).tabs.find((tab) => tab.url === 'http://127.0.0.1/popup')!
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    await expect(tabs.agentCall(ctx('run-a'), popup.id, 'observe')).resolves.toBeDefined()
    await expect(tabs.agentCloseTab(ctx('run-a'), popup.id)).rejects.toMatchObject({ code: 'policy_denied' })
    await tabs.endRun('run-a')
    worker.pageClosed('popup-1')
    worker.pageClosed(worker.workerTabOf('http://127.0.0.1/a'))
    await tabs.reconcile(OWNER.ownerId)
    expect(tabs.inventory(desk)).toMatchObject({ running: false, tabs: [] })
    expect(worker.sessions.size).toBe(0)
    void page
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
    const { tabs } = await service(broker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    tabs.beginRun(OWNER, { runId: 'run-b', threadId: OWNER.threadId })
    const a = await tabs.agentTab(ctx('run-a'), { url: `${site.origin}/form.html` })
    const b = await tabs.agentTab(ctx('run-b'), { url: `${site.origin}/login` })
    const [seenA, seenB] = await Promise.all([
      tabs.agentCall(ctx('run-a'), a.id, 'observe', { includeScreenshot: false }) as Promise<{ url: string }>,
      tabs.agentCall(ctx('run-b'), b.id, 'observe', { includeScreenshot: false }) as Promise<{ url: string }>
    ])
    expect(new URL(seenA.url).pathname).toBe('/form.html')
    expect(new URL(seenB.url).pathname).toBe('/login')

    await tabs.endRun('run-a')
    // This worker closes a page without asking it first: a person's close is refused rather than lose a draft.
    await expect(tabs.closeTab(desk, a.id)).rejects.toMatchObject({ code: 'unsupported' })
    // The ended run's page is shared now: run B uses it, and does not close it.
    expect(new URL((await tabs.agentCall(ctx('run-b'), a.id, 'observe', { includeScreenshot: false }) as { url: string }).url).pathname).toBe('/form.html')
    await expect(tabs.agentCloseTab(ctx('run-b'), a.id)).rejects.toMatchObject({ code: 'policy_denied' })
    // A page that closes itself leaves the list once the worker no longer has it.
    const closing = await tabs.agentOpenTab(ctx('run-b'), { url: `${site.origin}/closes-itself.html` })
    await expect.poll(async () => { await tabs.reconcile(OWNER.ownerId); return tabs.inventory(desk).tabs.some((tab) => tab.id === closing.id) }, { timeout: 15_000 }).toBe(false)
    const stillB = await tabs.agentCall(ctx('run-b'), b.id, 'observe', { includeScreenshot: false }) as { url: string }
    expect(new URL(stillB.url).pathname).toBe('/login')
    await tabs.agentCloseTab(ctx('run-b'), b.id)
    await tabs.endRun('run-b')
    expect(tabs.inventory(desk)).toMatchObject({ running: true, tabs: [{ id: a.id, status: 'live' }] })
  }, 60_000)
})
