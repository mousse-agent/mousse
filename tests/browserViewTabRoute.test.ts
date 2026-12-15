/**
 * A view's tab operation on a thread agent's browser (`browser.view.tab`), through the handler the desktop app's window
 * calls on this computer, down to the real thread browsers: Show and Close act under the hold's rules, a new tab stays
 * refused here (this host does not advertise it), malformed requests and any caller but the window never reach the
 * browser, and another view's hold is never taken by a tab operation. A view lists only the operations its host names
 * (`tabOperations`); a host that names none keeps its tabs read-only.
 */
import { describe, expect, it } from 'vitest'
import { registerBrowserViewMethods } from '../src/mms/browser/viewer/registerBrowserViewMethods'
import { ThreadBrowsers, type ThreadBrowserService } from '../src/mms/browser/viewer/ThreadBrowsers'
import type { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import { BROWSER_VIEW_CAPABILITY, type ThreadBrowserView } from '../src/shared/browser/threadView'
import { offeredTabOperations, type WatchedBrowserView } from '../src/shared/browser/watched'
import type { BrowserSessionRecord } from '../src/shared/browser/types'
import type { BrowserToolContext, BrowserToolResult } from '../src/shared/browser/automation'

const profileId = '55555555-5555-4555-8555-555555555555'
const THREAD = 'thread_1'

/** A thread whose managed browser has two tabs, and what reached its sessions. */
async function setup(offered?: Array<'show' | 'new' | 'close'>) {
  const calls: string[] = []
  let lifecycle: BrowserSessionRecord['lifecycle'] = 'agent-controlled'
  const record = (): BrowserSessionRecord => ({ id: 'sess_a', profileId, threadId: THREAD, persistent: false, backend: 'managed-chromium', browserVersion: 'x', generation: 1, lifecycle, controlLeaseId: 'lease_1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' })
  let tabs = ['tab_1', 'tab_2']
  const sessions = {
    listThreadSessions: () => [record()],
    trustedSessionScope: () => ({ threadId: THREAD, record: record() }),
    viewerNext: async () => new Promise(() => undefined),
    viewerStop: async () => undefined,
    viewerTabs: async () => tabs.map((id) => ({ id, url: `https://example.test/${id}`, title: id })),
    control: async (_context: unknown, _sessionId: string, owner: 'agent' | 'human', options: { tabId?: string } = {}) => {
      calls.push(`control:${owner}:${options.tabId ?? ''}`)
      lifecycle = owner === 'human' ? 'human-controlled' : 'agent-controlled'
      return { session: record() }
    },
    ownerCloseTab: async (_context: unknown, sessionId: string, tabId: string) => {
      calls.push(`ownerCloseTab:${sessionId}:${tabId}`)
      tabs = tabs.filter((id) => id !== tabId)
      return { tabs: tabs.map((id) => ({ id, url: `https://example.test/${id}`, title: id })) }
    }
  }
  const views = new ThreadBrowsers({ profileId, browser: () => ({ sessions } as unknown as ThreadBrowserService), threadExists: (threadId) => threadId === THREAD, computerName: 'Test' })
  // The host's offer, as a later service change sets it for pilot owners: read from the view the handler checks.
  if (offered) {
    const read = views.view.bind(views)
    views.view = async (...args: Parameters<typeof read>) => ({ ...await read(...args), tabOperations: [...offered] })
  }
  // The thread's agent opened the browser here, as `browser_open` does.
  await views.agentCall({ execution: { threadId: THREAD, turnId: 'turn_1' } } as unknown as BrowserToolContext, 'browser_open', {}, async () => ({ ok: true, value: { session: record() } }) as unknown as BrowserToolResult)
  const domains = new DomainHandlerRegistry()
  registerBrowserViewMethods(domains, () => ({ views } as unknown as MmsBrowserService))
  domains.seal()
  const context = (connection: Record<string, unknown>) => ({ connection: { binding: { profileId, epoch: 1 }, capabilities: new Set([BROWSER_VIEW_CAPABILITY]), emitConnectionEvent: async () => undefined, ...connection } }) as unknown as HandlerContext
  const windowA = context({ id: 'conn-a', clientType: 'gui' })
  const windowB = context({ id: 'conn-b', clientType: 'gui' })
  const call = (ctx: HandlerContext, method: string, params: Record<string, unknown>) => domains.dispatch(ctx, method, params) as Promise<{ browser: ThreadBrowserView; hold?: { id: string } }>
  return { views, calls, call, windowA, windowB, context }
}

describe('a view\'s tab operations on a thread\'s browser, through the registered handler', () => {
  it('a host that offers no tab operations changes nothing: Show, Close and New are refused before the browser is touched', async () => {
    const { views, calls, call, windowA } = await setup()
    for (const request of [{ op: 'show', tabId: 'tab_2' }, { op: 'close', tabId: 'tab_2' }, { op: 'new' }])
      await expect(call(windowA, 'browser.view.tab', { threadId: THREAD, viewId: 'view_a', request }), request.op).rejects.toMatchObject({ code: 'unsupported' })
    expect(calls).toEqual([])
    const after = await call(windowA, 'browser.view.get', { threadId: THREAD, viewId: 'view_a' })
    expect(after.browser).toMatchObject({ tabs: [{ id: 'tab_1' }, { id: 'tab_2' }] })
    expect(after.browser.tabId).not.toBe('tab_2')
    expect(after.browser.tabOperations).toBeUndefined()
    views.dispose()
  })

  it('a pilot host: shows and closes what it offers, and refuses what it does not before anything changes', async () => {
    const { views, calls, call, windowA } = await setup(['show', 'close'])
    const shown = await call(windowA, 'browser.view.tab', { threadId: THREAD, viewId: 'view_a', request: { op: 'show', tabId: 'tab_2' } })
    expect(shown.browser).toMatchObject({ open: true, tabId: 'tab_2' })
    // Nobody holds the browser: showing a tab follows it for the views, and takes nothing over.
    expect(calls).toEqual([])
    // New is not offered: refused, nothing opened.
    await expect(call(windowA, 'browser.view.tab', { threadId: THREAD, viewId: 'view_a', request: { op: 'new', url: 'https://example.test/' } })).rejects.toMatchObject({ code: 'unsupported' })
    expect(calls).toEqual([])
    const closed = await call(windowA, 'browser.view.tab', { threadId: THREAD, viewId: 'view_a', request: { op: 'close', tabId: 'tab_2' } })
    expect(calls).toEqual(['ownerCloseTab:sess_a:tab_2'])
    expect(closed.browser.tabs?.map((tab) => tab.id)).toEqual(['tab_1'])
    views.dispose()
  })

  it('a host that offers Show alone never closes a tab', async () => {
    const { views, calls, call, windowA } = await setup(['show'])
    await expect(call(windowA, 'browser.view.tab', { threadId: THREAD, viewId: 'view_a', request: { op: 'close', tabId: 'tab_1' } })).rejects.toMatchObject({ code: 'unsupported' })
    expect(calls).toEqual([])
    views.dispose()
  })

  it('refuses malformed requests before the browser is reached', async () => {
    const { views, calls, call, windowA } = await setup(['show', 'new', 'close'])
    for (const params of [
      { threadId: THREAD, viewId: 'view_a', request: { op: 'steal', tabId: 'tab_1' } },
      { threadId: THREAD, viewId: 'view_a', request: { op: 'close' } },
      { threadId: THREAD, viewId: 'view_a', request: { op: 'close', tabId: 'tab 1' } },
      { threadId: THREAD, viewId: 'view_a', request: { op: 'show', tabId: 'tab_1', force: true } },
      { threadId: THREAD, viewId: 'view_a', request: { op: 'new', url: 'javascript:alert(1)' } },
      { threadId: THREAD, viewId: 'view_a', request: { op: 'new', platform: 'amiga' } },
      { threadId: THREAD, request: { op: 'close', tabId: 'tab_1' } },
      { threadId: THREAD, viewId: 'view_a', request: { op: 'close', tabId: 'tab_1' }, sessionId: 'sess_a' }
    ]) await expect(call(windowA, 'browser.view.tab', params), JSON.stringify(params)).rejects.toMatchObject({ code: expect.stringMatching(/^(invalid_params|unknown_field)$/) })
    expect(calls).toEqual([])
    views.dispose()
  })

  it('never takes another view\'s hold: its Show and Close are refused, and the holder keeps the tab', async () => {
    const { views, calls, call, windowA, windowB } = await setup(['show', 'close'])
    const held = await call(windowA, 'browser.view.hold', { threadId: THREAD, viewId: 'view_a', request: { op: 'take' } })
    expect(held.hold).toBeDefined()
    calls.length = 0
    for (const request of [{ op: 'show', tabId: 'tab_2' }, { op: 'close', tabId: 'tab_1' }, { op: 'close', tabId: 'tab_2' }])
      await expect(call(windowB, 'browser.view.tab', { threadId: THREAD, viewId: 'view_b', request })).rejects.toMatchObject({ code: 'held_elsewhere' })
    expect(calls).toEqual([])
    expect((await call(windowA, 'browser.view.get', { threadId: THREAD, viewId: 'view_a' })).browser).toMatchObject({ holder: 'this-view', tabs: [{ id: 'tab_1' }, { id: 'tab_2' }] })
    views.dispose()
  })

  it('refuses every caller but this computer\'s window, and a thread of another profile', async () => {
    const { views, calls, call, context, windowA } = await setup(['show', 'close'])
    const request = { threadId: THREAD, viewId: 'view_a', request: { op: 'close', tabId: 'tab_1' } }
    for (const connection of [
      { id: 'cli', clientType: 'cli' },
      { id: 'routed', clientType: 'gui', bridgeCaller: { deviceId: 'other' } },
      { id: 'bridge', clientType: 'bridge' },
      { id: 'blind', clientType: 'gui', emitConnectionEvent: undefined }
    ]) await expect(call(context(connection), 'browser.view.tab', request), connection.id).rejects.toMatchObject({ code: 'unsupported' })
    await expect(call(windowA, 'browser.view.tab', { ...request, threadId: 'thread_other' })).rejects.toBeDefined()
    expect(calls).toEqual([])
    views.dispose()
  })
})

describe('the tab operations a view offers', () => {
  it('offers only what the host names and the route carries, and keeps an older host read-only', () => {
    const view = (tabOperations?: unknown): WatchedBrowserView => ({ open: true, control: 'bot', ...(tabOperations !== undefined ? { tabOperations } : {}) }) as WatchedBrowserView
    expect([...offeredTabOperations(view(), true)]).toEqual([])
    expect([...offeredTabOperations(undefined, true)]).toEqual([])
    expect([...offeredTabOperations(view(['show', 'close']), true)]).toEqual(['show', 'close'])
    expect([...offeredTabOperations(view(['show', 'new', 'close']), false)]).toEqual([])
    // Unknown names from a newer or a hostile host are dropped, and a malformed field offers nothing.
    expect([...offeredTabOperations(view(['close', 'takeover', 'new', 'new']), true)]).toEqual(['new', 'close'])
    expect([...offeredTabOperations(view('show'), true)]).toEqual([])
  })

  it('survives the wire: the field goes as JSON and back unchanged', () => {
    const sent: ThreadBrowserView = { open: true, control: 'bot', tabs: [{ id: 'tab_1', url: 'https://example.test/', title: 'A' }], tabOperations: ['show', 'close'] }
    expect(JSON.parse(JSON.stringify({ browser: sent }))).toEqual({ browser: sent })
  })
})
