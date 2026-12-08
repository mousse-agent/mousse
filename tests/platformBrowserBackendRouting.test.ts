import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserBackendRouter, type BrowserBackendPort } from '../src/mms/browser/BrowserBackendRouter'
import { BrowserSessionManager, readSessionStates } from '../src/mms/browser/automation/BrowserSessionManager'
import { BrowserToolDispatcher } from '../src/mms/browser/automation/BrowserToolDispatcher'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import type { BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../src/shared/browser/types'

const profileId = '11111111-1111-4111-8111-111111111111'
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

function request(method: BrowserWorkerRequest['method'], params: Record<string, unknown>): BrowserWorkerRequest {
  return { version: 1, id: 'command_1', profileId, method, params }
}
function backend(kind: BrowserSessionRecord['backend']) {
  let sequence = 0
  const call = vi.fn<BrowserBackendPort['call']>(async (req) => ({ version: 1, id: req.id, ok: true,
    result: req.method === 'session.open' ? { session: { id: `session_${kind}_${++sequence}`, profileId: req.profileId,
      threadId: req.params.threadId, runId: req.params.runId, backend: kind, persistent: false, browserVersion: 'fixture', generation: 1,
      lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: '2026-09-11T00:00:00Z', updatedAt: '2026-09-11T00:00:00Z' } } : { tabs: [] } }))
  return { call }
}
function context(source: 'gui' | 'cli' = 'gui'): BrowserToolContext {
  return { execution: { profileId, threadId: 'thread_1', runId: 'run_1', turnId: 'turn_1', actor: { kind: 'main' },
    policySnapshotId: 'policy_1', source, cancellationId: 'cancel_1' },
    policy: { version: 1, id: 'policy_1', profileId, allowedTools: BROWSER_AUTOMATION_TOOLS,
      allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract'], allowedEffects: ['read', 'write', 'external'],
      approvalEffects: [], maxToolCalls: 100, maxElapsedMs: 60_000, maxArtifactBytes: 1024 * 1024 } }
}
async function manager(router: BrowserBackendRouter) {
  const root = await mkdtemp(join(tmpdir(), 'mousse-browser-routing-'))
  roots.push(root)
  return new BrowserSessionManager({ profileId, profileRoot: root, broker: router })
}

describe('host-selected browser backend routing', () => {
  it('operates the selected attached tab through the real tool dispatcher and retains its backend', async () => {
    const managed = backend('managed-chromium'), attached = backend('electron-attached')
    const router = new BrowserBackendRouter({ profileId, managed, attached })
    const sessions = await manager(router), tools = new BrowserToolDispatcher({ sessions })
    const owner = { ...context(), target: { backend: 'electron-attached' as const, uiTabId: 'existing_tab' } }
    const opened = await tools.invoke('browser_open', {}, owner)
    expect(opened.ok).toBe(true)
    if (!opened.ok) throw new Error('open failed')
    expect(attached.call.mock.calls[0][0]).toMatchObject({ method: 'session.open', params: { uiTabId: 'existing_tab', threadId: 'thread_1', runId: 'run_1' } })
    expect(attached.call.mock.calls[0][0].params).not.toHaveProperty('url')
    expect(attached.call.mock.calls[0][0].params).not.toHaveProperty('backend')
    await tools.invoke('browser_tabs', { sessionId: opened.value.session!.id }, { ...owner, target: { backend: 'managed-chromium' } })
    expect(attached.call.mock.calls[1][0].method).toBe('tabs.list')
    expect(managed.call).not.toHaveBeenCalled()
    await expect(sessions.tabs({ ...owner, execution: { ...owner.execution, runId: 'other_run' } }, opened.value.session!.id, {})).rejects.toMatchObject({ code: 'profile_mismatch' })
    expect(attached.call).toHaveBeenCalledTimes(2)
  })

  it('requires explicit GUI target selection while CLI defaults to managed Chromium', async () => {
    const managed = backend('managed-chromium'), router = new BrowserBackendRouter({ profileId, managed })
    const sessions = await manager(router)
    await expect(sessions.open(context(), {})).rejects.toMatchObject({ code: 'setup_required' })
    expect(managed.call).not.toHaveBeenCalled()
    expect((await sessions.open(context('cli'), {})).session?.backend).toBe('managed-chromium')
    expect((await sessions.open({ ...context(), target: { backend: 'managed-chromium' } }, {})).session?.backend).toBe('managed-chromium')
  })

  it('never falls back when the selected in-app backend is unavailable or disconnects', async () => {
    const managed = backend('managed-chromium')
    const params = { backend: 'electron-attached', uiTabId: 'existing_tab', threadId: 'thread_1' }
    const unavailable = new BrowserBackendRouter({ profileId, managed })
    expect(await unavailable.call(request('session.open', params))).toMatchObject({ ok: false, error: { code: 'setup_required' } })
    const attached = backend('electron-attached')
    attached.call.mockRejectedValue(new Error('GUI disconnected'))
    const router = new BrowserBackendRouter({ profileId, managed, attached })
    await expect(router.call(request('session.open', params))).rejects.toThrow('GUI disconnected')
    expect(managed.call).not.toHaveBeenCalled()
  })

  it('rejects cross-profile, storage substitution, and conflicting target fields before dispatch', async () => {
    const managed = backend('managed-chromium'), attached = backend('electron-attached')
    const router = new BrowserBackendRouter({ profileId, managed, attached })
    const open = request('session.open', { backend: 'electron-attached', uiTabId: 'existing_tab' })
    expect(await router.call({ ...open, profileId: 'another_profile' })).toMatchObject({ error: { code: 'profile_mismatch' } })
    expect(await router.call({ ...open, params: { ...open.params, persistent: true } })).toMatchObject({ error: { code: 'invalid_action' } })
    expect(await router.call(request('session.open', { backend: 'managed-chromium', uiTabId: 'existing_tab' }))).toMatchObject({ error: { code: 'invalid_action' } })
    expect(managed.call).not.toHaveBeenCalled()
    expect(attached.call).not.toHaveBeenCalled()
  })

  it('opening the same in-app tab again in the same run reopens its session; another backend’s id is still refused', async () => {
    const managed = backend('managed-chromium'), attached = backend('electron-attached')
    const router = new BrowserBackendRouter({ profileId, managed, attached })
    const sessions = await manager(router), tools = new BrowserToolDispatcher({ sessions })
    const owner = { ...context(), target: { backend: 'electron-attached' as const, uiTabId: 'existing_tab' } }
    const first = await tools.invoke('browser_open', {}, owner)
    if (!first.ok) throw new Error('open failed')
    const id = first.value.session!.id
    // The in-app backend gives the tab's session back, as it does for a tab its session already drives.
    attached.call.mockImplementationOnce(async (req) => ({ version: 1, id: req.id, ok: true, result: { session: { ...first.value.session!, capabilities: undefined } } }))
    const again = await tools.invoke('browser_open', { url: 'https://example.com/' }, owner)
    expect(again.ok && again.value.session!.id).toBe(id)
    expect(await router.call(request('tabs.list', { sessionId: id }))).toMatchObject({ ok: true })
    // A managed session's id handed back by the in-app backend, or the other way round, is a substitution.
    const managedOpen = await router.call(request('session.open', { backend: 'managed-chromium', threadId: 'thread_1', runId: 'run_1' }))
    const managedSession = (managedOpen.result as { session: BrowserSessionRecord }).session
    attached.call.mockImplementationOnce(async (req) => ({ version: 1, id: req.id, ok: true, result: { session: { ...managedSession, backend: 'electron-attached' } } }))
    expect(await router.call(request('session.open', { backend: 'electron-attached', uiTabId: 'existing_tab', threadId: 'thread_1', runId: 'run_1' }))).toMatchObject({ error: { code: 'worker_disconnected' } })
    managed.call.mockImplementationOnce(async (req) => ({ version: 1, id: req.id, ok: true, result: { session: { ...managedSession } } }))
    expect(await router.call(request('session.open', { backend: 'managed-chromium', threadId: 'thread_1', runId: 'run_1' }))).toMatchObject({ error: { code: 'worker_disconnected' } })
  })

  it('rejects backend/session response substitution and command replay after close', async () => {
    const managed = backend('managed-chromium'), attached = backend('electron-attached')
    const router = new BrowserBackendRouter({ profileId, managed, attached })
    const open = request('session.open', { backend: 'electron-attached', uiTabId: 'existing_tab', threadId: 'thread_1' })
    attached.call.mockImplementationOnce(managed.call)
    expect(await router.call(open)).toMatchObject({ error: { code: 'worker_disconnected' } })
    const response = await router.call(open), id = (response.result as { session: BrowserSessionRecord }).session.id
    expect(await router.call(request('tabs.list', { sessionId: id, backend: 'managed-chromium' }))).toMatchObject({ error: { code: 'invalid_action' } })
    await router.call(request('session.close', { sessionId: id }))
    const count = attached.call.mock.calls.length
    expect(await router.call(request('tabs.list', { sessionId: id }))).toMatchObject({ error: { code: 'session_closed' } })
    expect(attached.call).toHaveBeenCalledTimes(count)
  })

  it('retains a pending backend operation across caller cancellation and shutdown timeout', async () => {
    let settle!: (response: BrowserWorkerResponse) => void
    const managed = backend('managed-chromium')
    managed.call.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve }))
    const router = new BrowserBackendRouter({ profileId, managed })
    const controller = new AbortController()
    const pending = router.call(request('session.open', { backend: 'managed-chromium', threadId: 'thread_1' }), { signal: controller.signal })
    controller.abort()
    expect(managed.call.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(router.getActiveCount()).toBe(1)
    await expect(router.shutdown({ timeoutMs: 5 })).rejects.toMatchObject({ code: 'profile_busy' })
    expect(router.getActiveCount()).toBe(1)
    expect(() => router.call(request('tabs.list', { sessionId: 'session_1' }))).toThrow('shutting down')
    settle({ version: 1, id: 'command_1', ok: false, error: { code: 'cancelled', message: 'Underlying command settled' } })
    await pending
    await router.shutdown({ timeoutMs: 50 })
    expect(router.getActiveCount()).toBe(0)
  })

  it('does not dispatch a pre-cancelled operation or accept a mismatched response ID', async () => {
    const managed = backend('managed-chromium'), router = new BrowserBackendRouter({ profileId, managed })
    const open = request('session.open', { backend: 'managed-chromium', threadId: 'thread_1' })
    expect(await router.call(open, { signal: AbortSignal.abort() })).toMatchObject({ error: { code: 'cancelled' } })
    expect(managed.call).not.toHaveBeenCalled()
    managed.call.mockResolvedValueOnce({ version: 1, id: 'another_command', ok: true, result: {} })
    expect(await router.call(open)).toMatchObject({ error: { code: 'worker_disconnected' } })
  })

  it('rejects hostile open observations and malformed restored session identities', async () => {
    const managed = backend('managed-chromium')
    managed.call.mockResolvedValueOnce({
      version: 1, id: 'command_1', ok: true,
      result: {
        session: {
          id: 'session_hostile', profileId, threadId: 'thread_1', backend: 'managed-chromium',
          persistent: false, browserVersion: 'fixture', generation: 2, lifecycle: 'ready',
          createdAt: '2026-09-11T00:00:00Z', updatedAt: '2026-09-11T00:00:00Z'
        },
        observation: { sessionId: 'another_session', generation: 2, tabId: 'tab_1', observationId: 'obs_1', documentId: 'doc_1' }
      }
    })
    const router = new BrowserBackendRouter({ profileId, managed })
    expect(await router.call(request('session.open', { backend: 'managed-chromium', threadId: 'thread_1' }))).toMatchObject({ error: { code: 'worker_disconnected' } })

    const root = await mkdtemp(join(tmpdir(), 'mousse-browser-routing-'))
    roots.push(root)
    const stateDir = join(root, 'browser')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'automation-sessions.json'), JSON.stringify([{
      record: { id: 'restored', profileId, threadId: 'thread_1', runId: 'run_1', backend: 'spoofed', persistent: false, browserVersion: 'fixture', generation: 1, lifecycle: 'ready', createdAt: '2026-09-11T00:00:00Z', updatedAt: '2026-09-11T00:00:00Z' },
      owner: { threadId: 'thread_1', runId: 'run_1' }
    }]))
    expect(() => new BrowserSessionManager({ profileId, profileRoot: root, broker: router })).toThrow('inventory is corrupt')

    await writeFile(join(stateDir, 'automation-sessions.json'), JSON.stringify([{
      record: { id: 'restored', profileId, threadId: 'thread_1', runId: 'run_1', backend: 'electron-attached', persistent: true, browserVersion: 'fixture', generation: 4, lifecycle: 'agent-controlled', controlLeaseId: 'lease_old', createdAt: '2026-09-11T00:00:00Z', updatedAt: '2026-09-11T00:00:00Z' },
      owner: { threadId: 'thread_1', runId: 'run_1' }
    }]))
    const restored = new BrowserSessionManager({ profileId, profileRoot: root, broker: router })
    expect(restored.list(context())).toMatchObject([{ id: 'restored', backend: 'electron-attached', generation: 4, lifecycle: 'disconnected' }])
  })

  it('reports which sessions are open and their thread, in memory and from the persisted inventory', async () => {
    const managed = backend('managed-chromium'), router = new BrowserBackendRouter({ profileId, managed })
    const root = await mkdtemp(join(tmpdir(), 'mousse-browser-open-'))
    roots.push(root)
    expect([...readSessionStates(root, profileId)]).toEqual([])
    const sessions = new BrowserSessionManager({ profileId, profileRoot: root, broker: router })
    const owner = context('cli')
    const first = await sessions.open(owner, {}), second = await sessions.open(owner, {})
    const [a, b] = [first.session!.id, second.session!.id]
    expect(sessions.sessionStates()).toEqual(new Map([[a, { open: true, threadId: 'thread_1' }], [b, { open: true, threadId: 'thread_1' }]]))
    await sessions.close(owner, a)
    expect(sessions.sessionStates()).toEqual(new Map([[a, { open: false, threadId: 'thread_1' }], [b, { open: true, threadId: 'thread_1' }]]))
    expect(readSessionStates(root, profileId)).toEqual(sessions.sessionStates())
    // A restart leaves the survivor disconnected, which is still open.
    const restarted = new BrowserSessionManager({ profileId, profileRoot: root, broker: router })
    expect(restarted.sessionStates().get(b)).toEqual({ open: true, threadId: 'thread_1' })
    await writeFile(join(root, 'browser', 'automation-sessions.json'), '{"unexpected":true}')
    expect(() => readSessionStates(root, profileId)).toThrow('inventory is corrupt')
  })

  it('counts a session disconnected since before the cutoff as closed, and a recently disconnected one as open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-browser-stale-'))
    roots.push(root)
    await mkdir(join(root, 'browser'), { recursive: true })
    const record = (id: string, updatedAt: string, lifecycle: string) => ({
      record: { id, profileId, threadId: 'thread_1', runId: 'run_1', backend: 'managed-chromium', persistent: false, browserVersion: 'fixture', generation: 1, lifecycle, createdAt: '2026-01-01T00:00:00Z', updatedAt },
      owner: { threadId: 'thread_1', runId: 'run_1' }
    })
    const fresh = new Date().toISOString()
    await writeFile(join(root, 'browser', 'automation-sessions.json'), JSON.stringify([record('crashed', '2026-01-02T00:00:00Z', 'agent-controlled'), record('recent', fresh, 'agent-controlled'), record('shut', '2026-01-02T00:00:00Z', 'closed')]))
    const cutoff = Date.now() - 30 * 86_400_000
    const expected = new Map([['crashed', { open: false, threadId: 'thread_1' }], ['recent', { open: true, threadId: 'thread_1' }], ['shut', { open: false, threadId: 'thread_1' }]])
    expect(readSessionStates(root, profileId, cutoff)).toEqual(expected)
    const sessions = new BrowserSessionManager({ profileId, profileRoot: root, broker: new BrowserBackendRouter({ profileId, managed: backend('managed-chromium') }) })
    expect(sessions.sessionStates(cutoff)).toEqual(expected)
    expect(sessions.sessionStates().get('crashed')).toEqual({ open: true, threadId: 'thread_1' }) // Without a cutoff it is still not closed.
  })

  it('treats a worker that no longer knows the session as having closed it, and any other failure as a disconnect', async () => {
    const managed = backend('managed-chromium'), router = new BrowserBackendRouter({ profileId, managed })
    const root = await mkdtemp(join(tmpdir(), 'mousse-browser-unknown-'))
    roots.push(root)
    const sessions = new BrowserSessionManager({ profileId, profileRoot: root, broker: router })
    const owner = context('cli')
    const [a, b] = [(await sessions.open(owner, {})).session!.id, (await sessions.open(owner, {})).session!.id]
    const original = managed.call.getMockImplementation()!
    const failClose = (code: string, message: string) => managed.call.mockImplementation(async (req, options) => req.method === 'session.close'
      ? { version: 1, id: req.id, ok: false, error: { code, message } } as BrowserWorkerResponse : original(req, options))
    failClose('session_closed', 'Unknown browser session')
    await sessions.close(owner, a)
    expect(sessions.sessionStates().get(a)).toMatchObject({ open: false })
    await sessions.closeAll()
    expect(sessions.sessionStates().get(b)).toMatchObject({ open: false })
    // A different failure leaves the session disconnected, which is still open.
    const c = (await sessions.open(owner, {})).session!.id
    failClose('worker_disconnected', 'Browser worker request failed')
    await sessions.closeAll()
    expect(sessions.sessionStates().get(c)).toMatchObject({ open: true })
    expect(sessions.list(owner).find((entry) => entry.id === c)?.lifecycle).toBe('disconnected')
  })

  it('closes a backend session that succeeds after router shutdown began', async () => {
    let settleOpen!: (response: BrowserWorkerResponse) => void
    const managed = backend('managed-chromium')
    managed.call.mockImplementationOnce(() => new Promise((resolve) => { settleOpen = resolve }))
    const router = new BrowserBackendRouter({ profileId, managed })
    const pending = router.call(request('session.open', { backend: 'managed-chromium', threadId: 'thread_1' }))
    router.beginShutdown()
    settleOpen({ version: 1, id: 'command_1', ok: true, result: { session: {
      id: 'late_session', profileId, threadId: 'thread_1', backend: 'managed-chromium', persistent: false,
      browserVersion: 'fixture', generation: 1, lifecycle: 'ready', createdAt: '2026-09-11T00:00:00Z', updatedAt: '2026-09-11T00:00:00Z'
    } } })
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(managed.call.mock.calls[1][0]).toMatchObject({ method: 'session.close', params: { sessionId: 'late_session' } })
    await router.shutdown({ timeoutMs: 100 })
    expect(router.getActiveCount()).toBe(0)
  })

  it('rejects attached host targets for unattended sources', async () => {
    const attached = backend('electron-attached')
    const sessions = await manager(new BrowserBackendRouter({ profileId, managed: backend('managed-chromium'), attached }))
    await expect(sessions.open({ ...context('cli'), target: { backend: 'electron-attached', uiTabId: 'existing_tab' } }, {})).rejects.toMatchObject({ code: 'invalid_action' })
    expect(attached.call).not.toHaveBeenCalled()
  })
})
