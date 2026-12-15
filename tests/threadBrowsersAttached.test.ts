/**
 * A thread agent's in-app tab (`electron-attached`), as the thread's browser views see it (`ThreadBrowsers`): a view on
 * another computer or a phone follows it, watches it at the size its window gives it, and takes it over; the app's own
 * window on this computer never gets it as a second view (it shows the tab itself).
 */
import { describe, expect, it } from 'vitest'
import { ThreadBrowsers, type ThreadBrowserService } from '../src/mms/browser/viewer/ThreadBrowsers'
import { REMOTE_VIEW_CONNECTION_PREFIX } from '../src/shared/browser/threadView'
import type { BrowserSessionRecord, BrowserViewerUpdate } from '../src/shared/browser/types'
import type { BrowserToolContext, BrowserToolResult } from '../src/shared/browser/automation'

const profileId = 'prof_1'
const THREAD = 'thread_1'
const REMOTE = `${REMOTE_VIEW_CONNECTION_PREFIX}phone`

function fake(backend: BrowserSessionRecord['backend'] = 'electron-attached', options: { tabs?: string[]; left?: string[]; ends?: boolean; refuse?: string; retitles?: boolean } = {}) {
  const calls: string[] = []
  const refused = options.refuse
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
      // A page that retitles itself at the same address (`retitles`): its next update says the new title.
      if (options.retitles) return polls === 1 ? update : polls === 2 ? { ...update, title: 'Updated', stateSeq: 2 } : { ...update, title: 'Updated', stateSeq: 2, picture: undefined, idle: true as const }
      return polls === 1 ? update : { ...update, picture: undefined, idle: true as const }
    },
    viewerStop: async () => { calls.push('viewerStop') },
    viewerTabs: async () => (options.tabs ?? ['tab_1']).map((id) => ({ id, url: 'https://example.test/', title: 'Example' })),
    resizePage: async () => { calls.push('resizePage'); return { width: 800, height: 600, scale: 1 } },
    control: async (_context: unknown, _sessionId: string, owner: 'agent' | 'human', options: { tabId?: string } = {}) => {
      calls.push(`control:${owner}:${options.tabId ?? ''}`)
      if (refused && options.tabId === refused) throw Object.assign(new Error('That tab is not this session\'s'), { code: 'stale_ref' })
      lifecycle = owner === 'human' ? 'human-controlled' : 'agent-controlled'
      return { session: record() }
    },
    humanInputs: async () => { calls.push('humanInputs'); return [{ applied: true }] },
    ownerCloseTab: async (_context: unknown, sessionId: string, tabId: string) => { calls.push(`ownerCloseTab:${sessionId}:${tabId}`); if (options.ends ?? !(options.left ?? []).length) lifecycle = 'closed'; return { tabs: (options.left ?? []).map((id) => ({ id, url: 'https://example.test/', title: 'Example' })) } }
  }
  const views = new ThreadBrowsers({ profileId, browser: () => ({ sessions } as unknown as ThreadBrowserService), threadExists: (threadId) => threadId === THREAD, computerName: 'Test' })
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

  // A bot's tab seen from the owner's other computer: its side panel lists the tabs, and Close (or dismissing the
  // floating preview) closes the tab as the owner, while nobody holds it.
  it('a view on another computer lists the in-app tabs and closes one as the owner', async () => {
    const { views, calls } = fake()
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).tabs).toEqual([{ id: 'tab_1', url: 'https://example.test/', title: 'Example' }])
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect(calls).toContain('ownerCloseTab:sess_a:tab_1')
    views.dispose()
  })

  it('closing the held tab moves the hold to the tab beside it while the session stays open', async () => {
    const { views, calls } = fake('electron-attached', { tabs: ['tab_1', 'tab_2'], left: ['tab_2'] })
    await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })
    expect((await views.hold(THREAD, 'view_laptop', { op: 'take', platform: 'other' }, REMOTE)).hold).toBeDefined()
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect(calls).toContain('control:human:tab_2')
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).holder).toBe('this-view')
    views.dispose()
  })

  it('closing the held tab that ends the session ends the hold, never moving it to a tab the session no longer has', async () => {
    const { views, calls } = fake('electron-attached', { tabs: ['tab_1', 'tab_2'], left: [] })
    await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })
    await views.hold(THREAD, 'view_laptop', { op: 'take', platform: 'other' }, REMOTE)
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect(calls).not.toContain('control:human:tab_2')
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).holder).not.toBe('this-view')
    views.dispose()
  })

  it('closing the held tab with no tab of the session beside it gives the browser back', async () => {
    const { views, calls } = fake('electron-attached', { tabs: ['tab_1'], left: ['tab_other'] })
    await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })
    await views.hold(THREAD, 'view_laptop', { op: 'take', platform: 'other' }, REMOTE)
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect(calls).toContain('control:agent:')
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).holder).not.toBe('this-view')
    views.dispose()
  })

  // A managed browser answers a tab's close with no tab list: whether the session ended is its record's to say.
  it('closing the held tab with another tab open moves the hold there, though the close answers no tab list', async () => {
    const { views, calls } = fake('electron-attached', { tabs: ['tab_1', 'tab_2'], left: [], ends: false })
    await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })
    await views.hold(THREAD, 'view_laptop', { op: 'take', platform: 'other' }, REMOTE)
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect(calls).toContain('control:human:tab_2')
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).holder).toBe('this-view')
    views.dispose()
  })

  it('closing the held tab next to a tab the session cannot hold ends the hold, and the close still answers', async () => {
    const { views, calls } = fake('electron-attached', { tabs: ['tab_1', 'tab_2'], left: ['tab_2'], refuse: 'tab_2' })
    await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })
    await views.hold(THREAD, 'view_laptop', { op: 'take', platform: 'other' }, REMOTE)
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect(calls).toContain('ownerCloseTab:sess_a:tab_1')
    expect(calls).toContain('control:agent:')
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).holder).not.toBe('this-view')
    views.dispose()
  })

  it('a browser given back after its held tab closed never follows that closed tab, though its agent used it last', async () => {
    const { views } = fake('electron-attached', { tabs: ['tab_1', 'tab_2'], left: ['tab_2'], refuse: 'tab_2' })
    await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })
    const context = { execution: { profileId, threadId: THREAD, turnId: 'turn_1' } } as unknown as BrowserToolContext
    await views.agentCall(context, 'browser_observe', { sessionId: 'sess_a' }, async () => ({ ok: true, value: { observation: { tabId: 'tab_1' } } }) as unknown as BrowserToolResult)
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).tabId).toBe('tab_1')
    await views.hold(THREAD, 'view_laptop', { op: 'take', platform: 'other' }, REMOTE)
    await views.tab(THREAD, 'view_laptop', { op: 'close', tabId: 'tab_1' }, REMOTE)
    expect((await views.view(THREAD, { connectionId: REMOTE, viewId: 'view_laptop' })).tabId).not.toBe('tab_1')
    views.dispose()
  })

})

describe('a thread agent\'s in-app tab that retitles itself', () => {
  it('lists its new title at the same address to a view elsewhere, as its pictures say it', async () => {
    const { views } = fake('electron-attached', { retitles: true })
    const events: Array<{ tab?: { title: string }; tabs?: Array<{ title: string }> }> = []
    try {
      const initial = await views.watch(THREAD, 'w_phone', { width: 400, fps: 15, connectionId: REMOTE, viewId: 'view_phone', emit: async (event) => void events.push(event as never) })
      await expect.poll(() => events.some((event) => event.tab?.title === 'Updated'), { timeout: 1_500 }).toBe(true)
      const titles = [initial.tabs?.[0]?.title, ...events.flatMap((event) => event.tabs?.map((tab) => tab.title) ?? [])]
      expect(titles.at(-1)).toBe('Updated')
    } finally {
      views.dispose()
    }
  })
})

