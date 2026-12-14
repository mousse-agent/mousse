/**
 * A thread agent's in-app tab (`electron-attached`), as the thread's browser views see it (`ThreadBrowsers`): a view on
 * another computer or a phone follows it, watches it at the size its window gives it, and takes it over; the app's own
 * window on this computer never gets it as a second view (it shows the tab itself).
 */
import { describe, expect, it } from 'vitest'
import { ThreadBrowsers, type ThreadBrowserService } from '../src/mms/browser/viewer/ThreadBrowsers'
import { REMOTE_VIEW_CONNECTION_PREFIX } from '../src/shared/browser/threadView'
import type { BrowserSessionRecord, BrowserViewerUpdate } from '../src/shared/browser/types'

const profileId = 'prof_1'
const THREAD = 'thread_1'
const REMOTE = `${REMOTE_VIEW_CONNECTION_PREFIX}phone`

function fake(backend: BrowserSessionRecord['backend'] = 'electron-attached', options: { personWaitMs?: number } = {}) {
  const calls: string[] = []
  let lifecycle: BrowserSessionRecord['lifecycle'] = 'agent-controlled'
  const record = (): BrowserSessionRecord => ({ id: 'sess_a', profileId, threadId: THREAD, persistent: false, backend, browserVersion: 'x', generation: 1, lifecycle, controlLeaseId: 'lease_1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' })
  const update: BrowserViewerUpdate = { tabId: 'tab_1', url: 'https://example.test/', title: 'Example', page: 'doc_1', viewport: { width: 800, height: 600 }, behind: false, frameSeq: 1, stateSeq: 1,
    picture: { data: 'AAAA', width: 800, height: 600, at: 1, sharp: true, spot: { documentId: 'doc_1', scrollX: 0, scrollY: 0 } } }
  let polls = 0
  const sessions = {
    listThreadSessions: () => [record()],
    trustedSessionScope: () => ({ threadId: THREAD, record: record() }),
    viewerNext: async (_context: unknown, input: { sessionId: string }) => {
      calls.push(`viewerNext:${input.sessionId}`)
      polls += 1
      if (polls > 1) await new Promise((resolve) => setTimeout(resolve, 50))
      return polls === 1 ? update : { ...update, picture: undefined, idle: true as const }
    },
    viewerStop: async () => { calls.push('viewerStop') },
    viewerTabs: async () => [{ id: 'tab_1', url: 'https://example.test/', title: 'Example' }],
    resizePage: async () => { calls.push('resizePage'); return { width: 800, height: 600, scale: 1 } },
    control: async (_context: unknown, _sessionId: string, owner: 'agent' | 'human', options: { tabId?: string } = {}) => {
      calls.push(`control:${owner}:${options.tabId ?? ''}`)
      lifecycle = owner === 'human' ? 'human-controlled' : 'agent-controlled'
      return { session: record() }
    },
    humanInputs: async () => { calls.push('humanInputs'); return [{ applied: true }] }
  }
  const views = new ThreadBrowsers({ profileId, browser: () => ({ sessions } as unknown as ThreadBrowserService), threadExists: (threadId) => threadId === THREAD, computerName: 'Test', ...(options.personWaitMs !== undefined ? { personWaitMs: options.personWaitMs } : {}) })
  return { views, calls }
}

describe('a thread\'s in-app tab, seen from elsewhere', () => {
  it('a view on this computer never follows the in-app tab: the window shows it itself', async () => {
    const { views, calls } = fake()
    expect((await views.view(THREAD, { connectionId: 'local_1' })).open).toBe(false)
    await views.watch(THREAD, 'w_local', { width: 960, fps: 15, connectionId: 'local_1', emit: async () => {} })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(calls.filter((call) => call.startsWith('viewerNext'))).toEqual([])
    views.dispose()
  })

  it('a view on a phone follows the in-app tab, watches it at its own size, and takes it over on the tab it shows', async () => {
    const { views, calls } = fake()
    expect((await views.view(THREAD, { connectionId: REMOTE })).open).toBe(true)
    const frames: unknown[] = []
    await views.watch(THREAD, 'w_phone', { width: 400, fps: 15, connectionId: REMOTE, viewId: 'view_phone', page: { width: 400, height: 800, scale: 2 }, emit: async (event) => { if (event.frame) frames.push(event.frame) } })
    for (let i = 0; i < 40 && !frames.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(frames.length).toBeGreaterThan(0)
    expect(calls).toContain('viewerNext:sess_a')
    // Its window gives the tab its size: a phone's view never resizes it.
    expect(calls).not.toContain('resizePage')
    const held = await views.hold(THREAD, 'view_phone', { op: 'take', platform: 'other' }, REMOTE)
    expect(held.hold).toBeDefined()
    expect(calls).toContain('control:human:tab_1')
    views.dispose()
  })

  it('lists tabs and lets a remote view switch or close a tab', async () => {
    const calls: string[] = []
    let tabs = [
      { id: 'tab_1', url: 'https://one.example/', title: 'One' },
      { id: 'tab_2', url: 'https://two.example/', title: 'Two' }
    ]
    const record: BrowserSessionRecord = { id: 'sess_a', profileId, threadId: THREAD, persistent: false, backend: 'electron-attached', browserVersion: 'x', generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
    const sessions = {
      listThreadSessions: () => [record],
      trustedSessionScope: () => ({ threadId: THREAD, record }),
      viewerTabs: async () => tabs,
      ownerCloseTab: async (_context: unknown, _sessionId: string, tabId: string) => {
        calls.push(`closeTab:${tabId}`)
        tabs = tabs.filter((tab) => tab.id !== tabId)
        return { closed: true }
      }
    }
    const views = new ThreadBrowsers({ profileId, browser: () => ({ sessions } as unknown as ThreadBrowserService), threadExists: (threadId) => threadId === THREAD, computerName: 'Test' })
    const initial = await views.view(THREAD, { connectionId: REMOTE })
    expect(initial.tabs).toEqual(tabs)
    const shown = await views.tab(THREAD, 'view_1', { op: 'show', tabId: 'tab_2' }, REMOTE)
    expect(shown.browser.tabId).toBe('tab_2')
    const closed = await views.tab(THREAD, 'view_1', { op: 'close', tabId: 'tab_2' }, REMOTE)
    expect(calls).toContain('closeTab:tab_2')
    expect(closed.browser.tabs).toEqual([{ id: 'tab_1', url: 'https://one.example/', title: 'One' }])
    views.dispose()
  })

  it('opens an on-demand viewer session for a thread-owned in-app tab and yields it to an agent browser_open', async () => {
    const calls: string[] = []
    const liveSessions = new Map<string, BrowserSessionRecord>()
    let nextId = 0
    const sessions = {
      listThreadSessions: () => [...liveSessions.values()],
      trustedSessionScope: (_scope: unknown) => {
        const record = [...liveSessions.values()][0]
        return { threadId: THREAD, record }
      },
      viewerTabs: async () => [{ id: 'tab_1', url: 'https://en.wikipedia.org/', title: 'Wikipedia' }],
      control: async (_context: unknown, sessionId: string, owner: 'agent' | 'human') => {
        const record = liveSessions.get(sessionId)!
        record.lifecycle = owner === 'human' ? 'human-controlled' : 'agent-controlled'
        return { session: record }
      },
      close: async (_context: unknown, sessionId: string) => {
        calls.push(`close:${sessionId}`)
        liveSessions.delete(sessionId)
      }
    }
    const service: ThreadBrowserService = {
      sessions: sessions as unknown as ThreadBrowserService['sessions'],
      windowPresent: () => true,
      threadOwnedTabs: (threadId) => (threadId === THREAD ? ['ui_tab_1'] : []),
      dispatch: async (context, name) => {
        calls.push(`dispatch:${name}:${context.target?.backend === 'electron-attached' ? context.target.uiTabId : ''}`)
        const id = `sess_${++nextId}`
        const record: BrowserSessionRecord = {
          id, profileId, threadId: THREAD, persistent: false, backend: 'electron-attached', browserVersion: 'x',
          generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z'
        }
        liveSessions.set(id, record)
        return { ok: true, value: { session: record } }
      }
    }
    const views = new ThreadBrowsers({ profileId, browser: () => service, threadExists: (threadId) => threadId === THREAD, computerName: 'Test', personWaitMs: 10 })

    // Local window still never sees a duplicate view of the in-app tab.
    expect((await views.view(THREAD, { connectionId: 'local_1' })).open).toBe(false)
    expect(calls).toEqual([])

    // Remote device sees the owned in-app tab even with no agent session running.
    const remote = await views.view(THREAD, { connectionId: REMOTE })
    expect(remote.open).toBe(true)
    expect(calls).toContain('dispatch:browser_open:ui_tab_1')

    // While a remote person holds the tab, an agent's browser_open on it waits and is refused.
    const taken = await views.hold(THREAD, 'view_remote', { op: 'take', platform: 'other' }, REMOTE)
    const heldCall = await views.agentCall(
      {
        execution: { profileId, threadId: THREAD, turnId: 'turn_1', actor: { kind: 'main' }, policySnapshotId: 'p', source: 'gui', cancellationId: 'c' },
        policy: {} as never,
        target: { backend: 'electron-attached', uiTabId: 'ui_tab_1' }
      },
      'browser_open',
      {},
      async () => ({ ok: true, value: {} })
    )
    expect(heldCall.ok).toBe(false)
    if (!heldCall.ok) expect(heldCall.error.code).toBe('human_controlled')

    // Once released, the agent's browser_open yields the viewer session cleanly and proceeds.
    await views.hold(THREAD, 'view_remote', { op: 'release', holdId: taken.hold!.id }, REMOTE)
    let agentInvoked = false
    const okCall = await views.agentCall(
      {
        execution: { profileId, threadId: THREAD, turnId: 'turn_2', actor: { kind: 'main' }, policySnapshotId: 'p', source: 'gui', cancellationId: 'c' },
        policy: {} as never,
        target: { backend: 'electron-attached', uiTabId: 'ui_tab_1' }
      },
      'browser_open',
      {},
      async () => {
        agentInvoked = true
        return { ok: true, value: {} }
      }
    )
    expect(okCall.ok).toBe(true)
    expect(agentInvoked).toBe(true)
    expect(calls).toContain('close:sess_1')
    views.dispose()
  })

  it('coordinates agent calls on an electron-attached session with a remote person hold', async () => {
    const { views } = fake('electron-attached', { personWaitMs: 10 })
    const taken = await views.hold(THREAD, 'view_phone', { op: 'take', platform: 'other' }, REMOTE)
    let invoked = false
    const refused = await views.agentCall(
      {
        execution: { profileId, threadId: THREAD, turnId: 'turn_1', actor: { kind: 'main' }, policySnapshotId: 'p', source: 'gui', cancellationId: 'c' },
        policy: {} as never,
        target: { backend: 'electron-attached', uiTabId: 'ui_tab_1' }
      },
      'browser_act',
      { sessionId: 'sess_a', action: { type: 'click', target: { kind: 'ref', ref: 'e1' } } },
      async () => {
        invoked = true
        return { ok: true, value: {} }
      }
    )
    expect(invoked).toBe(false)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error.code).toBe('human_controlled')

    // Once released, the agent call runs normally and updates the followed tab.
    await views.hold(THREAD, 'view_phone', { op: 'release', holdId: taken.hold!.id }, REMOTE)
    const ok = await views.agentCall(
      {
        execution: { profileId, threadId: THREAD, turnId: 'turn_1', actor: { kind: 'main' }, policySnapshotId: 'p', source: 'gui', cancellationId: 'c' },
        policy: {} as never,
        target: { backend: 'electron-attached', uiTabId: 'ui_tab_1' }
      },
      'browser_act',
      { sessionId: 'sess_a', action: { type: 'click', target: { kind: 'ref', ref: 'e1' } } },
      async () => {
        invoked = true
        return { ok: true, value: { action: { observation: { tabId: 'tab_2' } } } as never }
      }
    )
    expect(invoked).toBe(true)
    expect(ok.ok).toBe(true)
    expect((await views.view(THREAD, { connectionId: REMOTE })).tabId).toBe('tab_2')
    views.dispose()
  })

})
