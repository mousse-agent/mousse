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
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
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
import { MANAGED_BROWSER_ROOT, ensureManagedChrome } from './fixtures/browser/harness'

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
    policy: { id: 'policy-1', profileId, allowedTools: options.tools ?? [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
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
  /** What the worker says of itself at open: the current contract (`safe`), per-tab control only, or neither (an older worker). */
  variant: 'safe' | 'independent' | 'legacy' = 'safe'
  /** How a close is answered (default: the page closed). */
  closeAnswer: (tabId: string) => unknown = () => ({ closed: true })
  /** A take of this tab is refused (a page that cannot be held now). */
  refuseTake?: (tabId: string) => boolean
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
      return ok({ session: { id, profileId: request.profileId, backend: 'managed-chromium', threadId: p.threadId, persistent: this.badIdentity, browserVersion: '1', generation: 1, lifecycle: 'ready', createdAt: now, updatedAt: now },
        ...(this.variant !== 'legacy' ? { independentTabs: true } : {}), ...(this.variant === 'safe' ? { safeTabClose: true } : {}) })
    }
    const session = this.sessions.get(p.sessionId ?? '')
    if (!session) return fail('session_closed', 'Unknown browser session')
    const tab = p.tabId ? session.tabs.get(p.tabId) : undefined
    switch (request.method) {
      case 'session.close': this.sessions.delete(p.sessionId!); return ok({})
      case 'tabs.list': return ok({ tabs: [...session.tabs].map(([id, t]) => ({ id, title: id, url: t.url })) })
      case 'tabs.new': { const id = `t${++this.next}`; session.tabs.set(id, { url: p.url ?? 'about:blank' }); return ok({ id, title: id, url: p.url ?? 'about:blank' }) }
      case 'tabs.close': {
        if (!session.tabs.has(p.tabId!)) return fail('stale_ref', 'Unknown tab')
        const answer = this.closeAnswer(p.tabId!) as { closed?: unknown }
        if (answer?.closed === true) session.tabs.delete(p.tabId!)
        return ok(answer)
      }
      case 'control.take': if (!tab) return fail('stale_ref', 'Unknown tab'); if (this.refuseTake?.(p.tabId!)) return fail('human_controlled', 'Take failed'); tab.holder = `lease${++this.next}`; return ok({ controlLeaseId: tab.holder, lifecycle: 'human-controlled' })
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

async function service(backend: BrowserBackendPort, pilot: ((ownerId: string) => boolean) | null = (id) => id === OWNER.ownerId || id === `thread_${OWNER.threadId}`) {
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

describe('host browser tabs: closes only what the page confirms', () => {
  it('every close needs a browser that confirms closes: an older worker, or one with per-tab control alone, refuses', async () => {
    for (const variant of ['legacy', 'independent'] as const) {
      const worker = new ScriptedWorker()
      worker.variant = variant
      const { tabs } = await service(worker)
      tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
      const own = await tabs.agentTab(ctx('run-a'))
      const page = await tabs.openTab(desk)
      expect(tabs.inventory(desk).safeTabClose).toBe(false)
      await expect(tabs.closeTab(desk, page.id)).rejects.toMatchObject({ code: 'unsupported' })
      await expect(tabs.agentCloseTab(ctx('run-a'), own.id)).rejects.toMatchObject({ code: 'unsupported' })
      expect(worker.count('tabs.close')).toBe(0)
      await tabs.endRun('run-a')
    }
  })

  it('a page that asks to stay is kept, with why, and the hold stays where it was; Stay keeps it, Leave closes it unheld', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    const page = await tabs.openTab(desk, { url: 'http://127.0.0.1/draft' })
    const other = await tabs.openTab(desk, { url: 'http://127.0.0.1/other' })
    const { holdToken } = await tabs.takeControl(desk, page.id)
    worker.closeAnswer = () => ({ closed: false, reason: 'beforeunload' })
    const first = await tabs.closeTab(desk, page.id) as { closed: false; promptId: string }
    expect(first).toMatchObject({ closed: false, reason: 'beforeunload', promptId: expect.any(String) })
    expect(tabs.inventory(desk).tabs.find((tab) => tab.id === page.id)).toMatchObject({ closePrompt: { reason: 'beforeunload' }, holder: { kind: 'person', clientKey: desk.clientKey } })
    expect(tabs.inventory(desk).tabs.find((tab) => tab.id === other.id)?.holder).toBeUndefined()
    await tabs.releaseControl(desk, page.id, holdToken)
    // Stay, with no hold: the page stays, asked no more.
    // Only the closing view, with the prompt it was told: another view, or a made-up prompt, is refused and nothing is sent.
    await expect(tabs.answerClosePrompt(desk2, page.id, first.promptId, false)).rejects.toMatchObject({ code: 'stale_prompt' })
    await expect(tabs.answerClosePrompt(desk, page.id, 'prompt_other', false)).rejects.toMatchObject({ code: 'stale_prompt' })
    expect(worker.count('human.input')).toBe(0)
    await expect(tabs.answerClosePrompt(desk, page.id, first.promptId, false)).resolves.toMatchObject({ closed: false })
    // The answered prompt is stale now.
    await expect(tabs.answerClosePrompt(desk, page.id, first.promptId, true)).rejects.toMatchObject({ code: 'stale_prompt' })
    expect(tabs.inventory(desk).tabs.find((tab) => tab.id === page.id)?.closePrompt).toBeUndefined()
    expect(worker.calls.filter((call) => call.method === 'human.input').map((call) => (call.params as { input: unknown }).input)).toEqual([{ kind: 'dialog', accept: false }])
    // Asked again, Leave: the page goes once the worker no longer has it.
    const second = await tabs.closeTab(desk, page.id) as { promptId: string }
    expect(second.promptId).not.toBe(first.promptId)
    worker.pageClosed(worker.workerTabOf('http://127.0.0.1/draft'))
    await expect(tabs.answerClosePrompt(phone, page.id, second.promptId, true)).rejects.toMatchObject({ code: 'policy_denied' })
    worker.calls.length = 0
    await expect(tabs.answerClosePrompt(desk, page.id, second.promptId, true)).rejects.toBeDefined()
    expect(tabs.inventory(desk).tabs.map((tab) => tab.id)).toEqual([other.id])
  })

  it('stalled, cancelled and unconfirmed answers keep the page; only closed: true removes it', async () => {
    for (const answer of [{ closed: false, reason: 'stalled' }, { closed: false, reason: 'cancelled' }, {}, { ok: true }, { closed: false, reason: 'weird' }]) {
      const worker = new ScriptedWorker()
      const { tabs } = await service(worker)
      const page = await tabs.openTab(desk)
      worker.closeAnswer = () => answer
      const result = tabs.closeTab(desk, page.id)
      if ('reason' in answer && answer.reason !== 'weird') {
        const got = await result
        expect(got).toMatchObject({ closed: false, reason: answer.reason })
        // Nothing to answer: no prompt id.
        expect('promptId' in got).toBe(false)
      }
      else await expect(result).rejects.toMatchObject({ code: 'worker_disconnected' })
      expect(tabs.inventory(desk)).toMatchObject({ running: true, tabs: [{ id: page.id, status: 'live' }] })
    }
  })

  it('a run does not close a page of its own that a person holds', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const own = await tabs.agentTab(ctx('run-a'))
    const { holdToken } = await tabs.takeControl(desk, own.id)
    await expect(tabs.agentCloseTab(ctx('run-a'), own.id)).rejects.toMatchObject({ code: 'human_controlled' })
    expect(worker.count('tabs.close')).toBe(0)
    await tabs.releaseControl(desk, own.id, holdToken)
    await expect(tabs.agentCloseTab(ctx('run-a'), own.id)).resolves.toMatchObject({ closed: true })
  })
})

describe('host browser tabs: the views of a pilot thread', () => {
  it('a close prompt is told to the closing view only, on its reads; Stay and Leave need its exact prompt', async () => {
    const worker = new ScriptedWorker()
    const { browser } = await service(worker)
    const views = browser.views
    const opened = await views.tab(OWNER.threadId, 'v1', { op: 'new', url: 'http://127.0.0.1/draft' }, 'conn-1')
    const page = opened.browser.tabId!
    worker.closeAnswer = () => ({ closed: false, reason: 'beforeunload' })
    const closing = await views.tab(OWNER.threadId, 'v1', { op: 'close', tabId: page }, 'conn-1')
    const prompt = (closing.browser as { closePrompt?: { tabId: string; reason: string; promptId?: string } }).closePrompt!
    expect(prompt).toMatchObject({ tabId: page, reason: 'beforeunload', promptId: expect.any(String) })
    // Its later reads say so too; another view's do not.
    expect((await views.view(OWNER.threadId, { viewId: 'v1', connectionId: 'conn-1' }) as { closePrompt?: unknown }).closePrompt).toEqual(prompt)
    expect((await views.view(OWNER.threadId, { viewId: 'v2', connectionId: 'conn-2' }) as { closePrompt?: unknown }).closePrompt).toBeUndefined()
    const answer = (promptId: string, leave: boolean, viewId = 'v1', connection = 'conn-1') => views.tab(OWNER.threadId, viewId, { op: 'close', tabId: page, answer: { promptId, leave } } as never, connection)
    await expect(answer('prompt_wrong', true)).rejects.toMatchObject({ code: 'stale_prompt' })
    await expect(answer(prompt.promptId!, true, 'v2', 'conn-2')).rejects.toMatchObject({ code: 'stale_prompt' })
    // A wrong answer never turned into an ordinary close.
    expect(worker.count('tabs.close')).toBe(1)
    const stayed = await answer(prompt.promptId!, false)
    expect((stayed.browser as { closePrompt?: unknown }).closePrompt).toBeUndefined()
    // A stalled close has nothing to answer.
    worker.closeAnswer = () => ({ closed: false, reason: 'stalled' })
    const stalled = await views.tab(OWNER.threadId, 'v1', { op: 'close', tabId: page }, 'conn-1')
    expect((stalled.browser as { closePrompt?: unknown }).closePrompt).toEqual({ tabId: page, reason: 'stalled' })
  })

  it('New while holding moves the same hold; if the new page cannot be taken, the hold stays on the old page, followed', async () => {
    const worker = new ScriptedWorker()
    const { browser } = await service(worker)
    const views = browser.views
    const holders = () => Object.fromEntries(browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(OWNER.threadId)!, clientKey: 'check', access: 'read' }).tabs.map((row) => [row.id, row.holder?.kind ?? 'none']))
    const first = await views.tab(OWNER.threadId, 'v1', { op: 'new', url: 'http://127.0.0.1/a' }, 'conn-1')
    const pageA = first.browser.tabId!
    const moved = await views.tab(OWNER.threadId, 'v1', { op: 'new', url: 'http://127.0.0.1/b' }, 'conn-1')
    const pageB = moved.browser.tabId!
    expect(moved.hold?.id).toBe(first.hold!.id)
    expect(holders()).toMatchObject({ [pageA]: 'none', [pageB]: 'person' })
    // The old page's lease was let go there (its held keys with it).
    expect(worker.count('control.release')).toBe(1)
    worker.refuseTake = () => true
    const failed = await views.tab(OWNER.threadId, 'v1', { op: 'new', url: 'http://127.0.0.1/c' }, 'conn-1')
    expect(failed.hold?.id).toBe(first.hold!.id)
    expect(failed.browser.tabId).toBe(pageB)
    expect(failed.browser.tabs).toHaveLength(3)
    expect(holders()[pageB]).toBe('person')
    // A real takeover still ends the hold: another view takes B.
    worker.refuseTake = undefined
    await views.view(OWNER.threadId, { viewId: 'v2', connectionId: 'conn-2' })
    await views.tab(OWNER.threadId, 'v2', { op: 'show', tabId: pageB }, 'conn-2')
    await views.hold(OWNER.threadId, 'v2', { op: 'take', platform: 'other' }, 'conn-2')
    await expect.poll(() => views.hold(OWNER.threadId, 'v1', { op: 'renew', holdId: first.hold!.id }, 'conn-1').then(() => 'held', () => 'ended')).toBe('ended')
  })

  it('a view\'s list read while a page opens never doubles or drops that page', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    const first = await tabs.openTab(desk, { url: 'http://127.0.0.1/a' })
    // The browser reads its list before the next page opens, and its answer arrives after.
    const release = deferred(); const reached = deferred()
    const answer = worker.call.bind(worker)
    worker.call = async (request) => {
      const result = await answer(request)
      if (request.method === 'tabs.list') { reached.resolve(); await release.promise }
      return result
    }
    const listing = tabs.freshInventory(phone)
    await reached.promise
    const second = await tabs.openTab(desk, { url: 'http://127.0.0.1/b' })
    release.resolve()
    const listed = await listing
    expect(listed.tabs.map((tab) => tab.id).sort()).toEqual([first.id, second.id].sort())
    expect(tabs.inventory(desk).tabs).toHaveLength(2)
    // The list read once, for the viewer's titles.
    expect(worker.calls.filter((call) => call.method === 'tabs.list' && (call.params as { viewer?: boolean }).viewer === true)).toHaveLength(1)
  })

  it.each([
    ['before', ['http://127.0.0.1/two']],
    ['after', ['http://127.0.0.1/two']],
    ['after, then back', ['http://127.0.0.1/two', 'http://127.0.0.1/one']]
  ] as const)('a list read older than a picture\'s address never takes the tab back (navigation %s the read)', async (order, moves) => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    const first = await tabs.openTab(desk, { url: 'http://127.0.0.1/one' })
    const workerTab = worker.workerTabOf('http://127.0.0.1/one')
    // The browser reads its list, and its answer arrives late.
    const go = deferred(); const captured = deferred()
    const call = worker.call.bind(worker)
    worker.call = async (request) => {
      const answer = await call(request)
      if (request.method === 'tabs.list') { captured.resolve(); await go.promise }
      return answer
    }
    const navigate = async () => {
      for (const url of moves) {
        ;[...worker.sessions.values()][0]!.tabs.get(workerTab)!.url = url
        await tabs.viewCall(desk, first.id, 'frame')
      }
    }
    if (order === 'before') await navigate()
    const pending = tabs.freshInventory(phone)
    await captured.promise
    if (order !== 'before') await navigate()
    go.resolve()
    const latest = moves.at(-1)!
    // A→B→A: the read said A, the pictures said B then A; what the pictures said last stands either way.
    expect((await pending).tabs[0]!.url).toBe(latest)
    expect(tabs.inventory(desk).tabs[0]!.url).toBe(latest)
    worker.call = call
    expect((await tabs.freshInventory(phone)).tabs[0]!.url).toBe(latest)
  })

  it('a page first found by a view\'s list keeps its person\'s title from agents', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    await tabs.openTab(desk, { url: 'http://127.0.0.1/one' })
    ;[...worker.sessions.values()][0]!.tabs.set('popup', { url: 'http://127.0.0.1/popup' })
    const call = worker.call.bind(worker)
    worker.call = async (request) => {
      const answer = await call(request)
      if (request.method === 'tabs.list' && (request.params as { viewer?: boolean }).viewer && answer.ok) for (const tab of (answer.result as { tabs: Array<{ id: string; title: string }> }).tabs) if (tab.id === 'popup') tab.title = 'Window title'
      return answer
    }
    const listed = await tabs.freshInventory(phone)
    expect(listed.tabs.find((tab) => tab.url.endsWith('/popup'))?.title).toBe('Window title')
    expect(tabs.agentInventory(ctx('run-a')).tabs.find((tab) => tab.url.endsWith('/popup'))?.title).not.toBe('Window title')
  })

  it('the last page closing for good empties every watching view at once, while a run\'s grant keeps the browser', async () => {
    const worker = new ScriptedWorker()
    const { browser, tabs } = await service(worker)
    const views = browser.views
    const owner = browser.hostOwnerOf(OWNER.threadId)!
    tabs.beginRun(owner, { runId: 'run-a', threadId: OWNER.threadId })
    const opened = await views.tab(OWNER.threadId, 'v1', { op: 'new', url: 'http://127.0.0.1/a' }, 'conn-1')
    const seen: Array<{ tabs?: unknown[] }> = []
    const other: Array<{ tabs?: unknown[] }> = []
    await views.watch(OWNER.threadId, 'w1', { width: 400, fps: 5, connectionId: 'conn-1', viewId: 'v1', emit: async (event) => void seen.push(event) })
    await views.watch(OWNER.threadId, 'w2', { width: 400, fps: 5, connectionId: 'conn-2', viewId: 'v2', emit: async (event) => void other.push(event) })
    await views.tab(OWNER.threadId, 'v1', { op: 'close', tabId: opened.browser.tabId! }, 'conn-1')
    const empty = (events: Array<{ tabs?: unknown[] }>) => events.some((event) => Array.isArray(event.tabs) && event.tabs.length === 0)
    await expect.poll(() => [empty(seen), empty(other)], { timeout: 1_000 }).toEqual([true, true])
    const view = await views.view(OWNER.threadId, { viewId: 'v1', connectionId: 'conn-1' })
    expect(view.tabs ?? []).toEqual([])
    expect(view.hold).toBeUndefined()
    expect(tabs.inventory({ owner, clientKey: 'check', access: 'read' })).toMatchObject({ running: true, tabs: [] })
    // The browser is still there for a new page: it opens without starting another.
    const opens = worker.opened
    await views.tab(OWNER.threadId, 'v1', { op: 'new', url: 'http://127.0.0.1/b' }, 'conn-1')
    expect(worker.opened).toBe(opens)
  })

  it('asks for a person: in order across pages, on the page a run used last (New and switch count), never dropped, never moved', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    tabs.beginRun(OWNER, { runId: 'run-b', threadId: OWNER.threadId })
    const a = await tabs.agentTab(ctx('run-a'))
    const b = await tabs.agentTab(ctx('run-b'))
    const asks = () => tabs.inventory(desk).tabs.flatMap((tab) => (tab.asks ?? []).map((ask) => ({ tabId: tab.id, ...ask }))).sort((x, y) => x.seq - y.seq)
    // B asks first, then A: the order is the asking order, whatever the pages' order.
    const onB = tabs.requestHuman(ctx('run-b'), { reason: 'B' })
    const onA = tabs.requestHuman(ctx('run-a'), { reason: 'A' })
    expect(asks().map((ask) => [ask.tabId, ask.requestId])).toEqual([[b.id, onB.requestId], [a.id, onA.requestId]])
    // A New page is the one the run uses now; so is a page it switches to; a refused use moves nothing.
    const fresh = await tabs.agentOpenTab(ctx('run-a'))
    expect(tabs.requestHuman(ctx('run-a'), { reason: 'new' }).tabId).toBe(fresh.id)
    tabs.agentSelect(ctx('run-a'), a.id)
    expect(tabs.requestHuman(ctx('run-a'), { reason: 'switched' }).tabId).toBe(a.id)
    expect(() => tabs.agentSelect(ctx('run-a'), b.id)).toThrow()
    await expect(tabs.agentCall(ctx('run-a'), b.id, 'observe')).rejects.toBeDefined()
    expect(tabs.requestHuman(ctx('run-a'), { reason: 'still A' }).tabId).toBe(a.id)
    // The page the run used last closed: no other page is asked about in its place.
    const gone = await tabs.agentOpenTab(ctx('run-a'))
    await tabs.agentCloseTab(ctx('run-a'), gone.id)
    expect(() => tabs.requestHuman(ctx('run-a'), { reason: 'gone' })).toThrow(/Open a page first/)
  })

  it('a page takes 16 open asks and a browser 64: more are refused, none is dropped, and an answer frees room', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const page = await tabs.agentTab(ctx('run-a'))
    const ids = Array.from({ length: 16 }, (_, i) => tabs.requestHuman(ctx('run-a'), { reason: `ask ${i}` }).requestId)
    expect(() => tabs.requestHuman(ctx('run-a'), { reason: 'one too many' })).toThrow(expect.objectContaining({ code: 'too_many_asks' }))
    const open = () => tabs.inventory(desk).tabs.flatMap((tab) => tab.asks ?? []).map((ask) => ask.requestId)
    expect(open()).toEqual(ids)
    // The oldest is still there to answer, and answering it frees room for one more.
    const { holdToken } = await tabs.takeControl(desk, page.id)
    tabs.resumeAsk(desk, page.id, ids[0]!, holdToken)
    expect(() => tabs.requestHuman(ctx('run-a'), { reason: 'now fits' })).not.toThrow()
    await tabs.releaseControl(desk, page.id, holdToken)
    // Across pages: 64 open at most.
    for (let p = 0; p < 3; p++) {
      await tabs.agentOpenTab(ctx('run-a'))
      for (let i = 0; i < 16; i++) tabs.requestHuman(ctx('run-a'), { reason: `p${p} ${i}` })
    }
    expect(open()).toHaveLength(64)
    await tabs.agentOpenTab(ctx('run-a'))
    expect(() => tabs.requestHuman(ctx('run-a'), { reason: 'over the browser' })).toThrow(expect.objectContaining({ code: 'too_many_asks' }))
    expect(open()).toHaveLength(64)
  })

  it('an ask ends with its page\'s confirmed close, and stays when the page asks to Stay', async () => {
    const worker = new ScriptedWorker()
    const { tabs } = await service(worker)
    tabs.beginRun(OWNER, { runId: 'run-a', threadId: OWNER.threadId })
    const page = await tabs.agentTab(ctx('run-a'))
    tabs.requestHuman(ctx('run-a'), { reason: 'check' })
    worker.closeAnswer = () => ({ closed: false, reason: 'beforeunload' })
    await tabs.closeTab(desk, page.id)
    expect(tabs.inventory(desk).tabs[0]?.asks).toHaveLength(1)
    worker.closeAnswer = () => ({ closed: true })
    await tabs.closeTab(desk, page.id)
    expect(tabs.inventory(desk).tabs.flatMap((tab) => tab.asks ?? [])).toEqual([])
  })

  it('keeps at most 32 views of a thread: with all of them busy, a new view is refused', async () => {
    const worker = new ScriptedWorker()
    const { browser } = await service(worker)
    const views = browser.views
    for (let i = 0; i < 32; i++) await views.tab(OWNER.threadId, `v${i}`, { op: 'new' }, `conn-${i}`)
    await expect(views.view(OWNER.threadId, { viewId: 'v-extra', connectionId: 'conn-extra' })).rejects.toMatchObject({ code: 'browser_busy' })
  })
})

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)

/** A page with a field that records what is typed, and on `?draft` a leave-page check once something was typed. */
async function draftSite() {
  const typed = new Map<string, string>()
  const inputs = new Map<string, number>()
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/page.html') {
      res.setHeader('content-type', 'text/html')
      res.end(`<!doctype html><title>Page ${url.search}</title><body style="margin:0"><input aria-label="Entry" style="width:400px;height:90px" oninput="${url.search === '?draft' ? 'window.onbeforeunload=(e)=>{e.preventDefault();e.returnValue=\'\'};' : ''}window.inputs=(window.inputs||0)+1;fetch('/typed?page=${url.search.slice(1)}&amp;n='+window.inputs+'&amp;value='+encodeURIComponent(this.value))"></body>`)
      return
    }
    // Reports arrive in any order (each is its own request): the page numbers its inputs, and the latest in the page's
    // own order stands, whichever report came last.
    if (url.pathname === '/typed') {
      const page = url.searchParams.get('page') ?? ''
      const n = Number(url.searchParams.get('n') ?? 0)
      if (n > (inputs.get(page) ?? 0)) {
        inputs.set(page, n)
        typed.set(page, url.searchParams.get('value') ?? '')
      }
    }
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { origin, typed, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

describe.skipIf(!chrome.ok)('host browser tabs on the real managed worker', () => {
  it('a person and a run type in their own pages; a close follows what the page says (a draft keeps even the last page until Leave)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-tabs-real-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await draftSite()
    cleanups.push(async () => { await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const { tabs } = await service(broker)
    const draft = await tabs.openTab(desk, { url: `${site.origin}/page.html?draft` })
    tabs.beginRun(OWNER, { runId: 'run-b', threadId: OWNER.threadId })
    const own = await tabs.agentTab(ctx('run-b'), { url: `${site.origin}/page.html?agent` })
    const hold = await tabs.takeControl(desk, draft.id)
    const { spot } = await tabs.viewCall(desk, draft.id, 'frame') as { spot: unknown }
    await tabs.personInput(desk, draft.id, { holdToken: hold.holdToken, generation: hold.tab.generation, params: { inputs: [{ input: { kind: 'click', x: 50, y: 30 }, spot }, { input: { kind: 'type', text: 'person' } }] } })
    await tabs.releaseControl(desk, draft.id, hold.holdToken)
    const found = await tabs.agentCall(ctx('run-b'), own.id, 'find', { text: 'Entry' }) as { controlLeaseId: string; generation: number; observationId: string; elements: Array<{ ref: string }> }
    const field = found.elements[0]!
    await tabs.agentCall(ctx('run-b'), own.id, 'act', { requestId: 'act_b', generation: found.generation, observationId: found.observationId, controlLeaseId: found.controlLeaseId, timeoutMs: 10_000, action: { type: 'type', target: { kind: 'ref', ref: field.ref }, text: 'agent' } })
    await expect.poll(() => Object.fromEntries(site.typed), { timeout: 10_000 }).toEqual({ draft: 'person', agent: 'agent' })

    if (!tabs.inventory(desk).safeTabClose) {
      // An older worker closes a page without asking it: no pilot close goes through.
      await expect(tabs.closeTab(desk, draft.id)).rejects.toMatchObject({ code: 'unsupported' })
      await expect(tabs.agentCloseTab(ctx('run-b'), own.id)).rejects.toMatchObject({ code: 'unsupported' })
      expect(tabs.inventory(desk).tabs).toHaveLength(2)
      return
    }
    await expect(tabs.agentCloseTab(ctx('run-b'), own.id)).resolves.toMatchObject({ closed: true })
    await tabs.endRun('run-b')
    // The last page has a draft: the close is refused by the page, the browser keeps running, the page stays.
    const asked = await tabs.closeTab(desk, draft.id) as { promptId: string }
    expect(asked).toMatchObject({ closed: false, reason: 'beforeunload' })
    expect(tabs.inventory(desk)).toMatchObject({ running: true, tabs: [{ id: draft.id, closePrompt: { reason: 'beforeunload' } }] })
    // Stay, unheld: the page is still there and takes typing.
    await expect(tabs.answerClosePrompt(desk, draft.id, asked.promptId, false)).resolves.toMatchObject({ closed: false })
    const again = await tabs.takeControl(desk, draft.id)
    await tabs.personInput(desk, draft.id, { holdToken: again.holdToken, generation: again.tab.generation, params: { input: { kind: 'type', text: 'X' } } })
    await expect.poll(() => site.typed.get('draft'), { timeout: 5_000 }).toBe('personX')
    await tabs.releaseControl(desk, draft.id, again.holdToken)
    // Leave: the page goes, and with it the browser.
    const leave = await tabs.closeTab(desk, draft.id) as { promptId: string }
    expect(leave).toMatchObject({ closed: false, reason: 'beforeunload' })
    await tabs.answerClosePrompt(desk, draft.id, leave.promptId, true).catch(() => undefined)
    await expect.poll(async () => { await tabs.reconcile(OWNER.ownerId); return tabs.inventory(desk).tabs.length }, { timeout: 10_000 }).toBe(0)
    expect(tabs.inventory(desk).running).toBe(false)
  }, 90_000)
})
