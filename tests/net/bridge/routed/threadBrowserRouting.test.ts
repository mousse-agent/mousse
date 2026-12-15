/**
 * A window's calls about the browser of a thread on another computer (issue #2706): its watch opens a view stream of
 * its own there (never a call), its state, hold and input go as routed rows, and a computer with an older Mousse is
 * said to need an update before anything is opened. Files for a page there go as a row too, after the same check.
 */
import { describe, expect, it, vi } from 'vitest'
import { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import type { HandlerContext } from '../../../../src/mms/protocol/handlers'
import { newId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'

const SELF = newId('node')
const NODE = newId('node')
const emitted: unknown[] = []
const window = {
  mms: {} as never,
  globalSequence: () => 0,
  connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set(), emitConnectionEvent: async (type: string, data: unknown) => void emitted.push({ type, data }) }
} as unknown as HandlerContext

function router(versions: Record<string, number> | undefined, browser: Record<string, unknown> = { open: true, control: 'bot' }) {
  const call = vi.fn(async () => ({ browser }))
  const views = { watch: vi.fn(async () => ({ browser })), unwatch: vi.fn() }
  const routed = new ThreadRouter({
    services: {} as never,
    net: { runtime: () => ({ identity: { self: () => ({ node: SELF }) } }) } as never,
    peers: { client: () => ({}) as never, computers: () => [{ node: NODE, name: 'Studio' }], online: () => true, name: () => 'Studio' },
    enabled: () => true,
    hub: {} as never,
    signal: new AbortController().signal,
    client: { call, versionsOrRefusal: async () => versions } as never,
    views: views as never
  })
  return { routed, call, views }
}

const watch = { threadId: qualifyId(NODE, 't1'), watchId: 'w1', width: 1600, fps: 15, viewId: 'view-1', page: { width: 800, height: 600, scale: 2 } }

describe('the browser of a thread on another computer', () => {
  it('says a computer with an older Mousse needs an update, and opens nothing there', async () => {
    const { routed, views, call } = router({ 'thread.snapshot': 1 })
    await expect(routed.dispatch(window, 'browser.view.watch', watch)).rejects.toMatchObject({
      code: 'incompatible_peer',
      message: "Update Mousse on Studio to watch its threads' browsers here."
    })
    expect(views.watch).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })

  it('watches it on a view stream of the window\'s own, under the thread\'s id there, and lets it go', async () => {
    const { routed, views, call } = router({ 'browser.view.get': 1 })
    await expect(routed.dispatch(window, 'browser.view.watch', watch)).resolves.toEqual({ result: { browser: { open: true, control: 'bot' } } })
    expect(views.watch).toHaveBeenCalledWith(expect.objectContaining({ id: 'gui-1' }), NODE, 't1', { watchId: 'w1', width: 1600, fps: 15, viewId: 'view-1', page: { width: 800, height: 600, scale: 2 } })
    await routed.dispatch(window, 'browser.view.unwatch', { threadId: qualifyId(NODE, 't1'), watchId: 'w1' })
    expect(views.unwatch).toHaveBeenCalledWith('gui-1', NODE, 't1', 'w1')
    // A malformed watch never reaches that computer.
    await expect(routed.dispatch(window, 'browser.view.watch', { ...watch, fps: 0 })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(call).not.toHaveBeenCalled()
  })

  it('sends its state, hold and input as rows there, under the thread\'s own id', async () => {
    const { routed, call } = router({ 'browser.view.get': 1 })
    await routed.dispatch(window, 'browser.view.get', { threadId: qualifyId(NODE, 't1'), viewId: 'view-1' })
    await routed.dispatch(window, 'browser.view.hold', { threadId: qualifyId(NODE, 't1'), viewId: 'view-1', request: { op: 'take', platform: 'other' } })
    await routed.dispatch(window, 'browser.view.send', { threadId: qualifyId(NODE, 't1'), viewId: 'view-1', holdId: 'hold_1', inputs: [{ seq: 1, input: { kind: 'type', text: 'hi' } }] })
    expect(call.mock.calls.map(([node, method, params]) => [node, method, params])).toEqual([
      [NODE, 'browser.view.get', { threadId: 't1', viewId: 'view-1' }],
      [NODE, 'browser.view.hold', { threadId: 't1', viewId: 'view-1', request: { op: 'take', platform: 'other' } }],
      [NODE, 'browser.view.send', { threadId: 't1', viewId: 'view-1', holdId: 'hold_1', inputs: [{ seq: 1, input: { kind: 'type', text: 'hi' } }] }]
    ])
  })

  it('sends a tab operation as a row there, under the thread\'s own id', async () => {
    const { routed, call } = router({ 'browser.view.get': 1, 'browser.view.tab': 1 })
    await routed.dispatch(window, 'browser.view.tab', { threadId: qualifyId(NODE, 't1'), viewId: 'view-1', request: { op: 'close', tabId: 'tab_1' } })
    await routed.dispatch(window, 'browser.view.tab', { threadId: qualifyId(NODE, 't1'), viewId: 'view-1', request: { op: 'close', tabId: 'tab_1', answer: { promptId: 'prompt_1', leave: true } } })
    expect(call.mock.calls.map(([node, method, params]) => [node, method, params])).toEqual([
      [NODE, 'browser.view.tab', { threadId: 't1', viewId: 'view-1', request: { op: 'close', tabId: 'tab_1' } }],
      [NODE, 'browser.view.tab', { threadId: 't1', viewId: 'view-1', request: { op: 'close', tabId: 'tab_1', answer: { promptId: 'prompt_1', leave: true } } }]
    ])
  })

  it('sends files for a page there as a row, and to a computer with an older Mousse says to update it, uploading nothing', async () => {
    const files = { threadId: qualifyId(NODE, 't1'), viewId: 'view-1', holdId: 'hold_1', files: [{ name: 'note.txt', data: 'aGk=' }] }
    const older = router({ 'browser.view.get': 1 })
    await expect(older.routed.dispatch(window, 'browser.view.files', files)).rejects.toMatchObject({
      code: 'computer_outdated',
      message: 'Update Mousse on Studio to give its pages files.'
    })
    expect(older.call).not.toHaveBeenCalled()
    const newer = router({ 'browser.view.get': 1, 'browser.view.files': 2 })
    await newer.routed.dispatch(window, 'browser.view.files', files)
    expect(newer.call.mock.calls.map(([node, method, params]) => [node, method, params])).toEqual([
      [NODE, 'browser.view.files', { threadId: 't1', viewId: 'view-1', holdId: 'hold_1', files: [{ name: 'note.txt', data: 'aGk=' }] }]
    ])
  })

  it('offers no tab operation from a computer whose Mousse has no tab route, whatever its view names', async () => {
    const offering = { open: true, control: 'bot', tabs: [{ id: 'tab_1', url: 'https://example.test/', title: 'A' }], tabOperations: ['show', 'close'] }
    const thread = qualifyId(NODE, 't1')
    const older = router({ 'browser.view.get': 1 }, offering)
    expect(await older.routed.dispatch(window, 'browser.view.get', { threadId: thread, viewId: 'view-1' })).toMatchObject({ result: { browser: { tabOperations: [] } } })
    expect(await older.routed.dispatch(window, 'browser.view.watch', watch)).toMatchObject({ result: { browser: { tabOperations: [] } } })
    const current = router({ 'browser.view.get': 1, 'browser.view.tab': 1 }, offering)
    expect(await current.routed.dispatch(window, 'browser.view.get', { threadId: thread, viewId: 'view-1' })).toMatchObject({ result: { browser: { tabOperations: ['show', 'close'] } } })
    expect(await current.routed.dispatch(window, 'browser.view.watch', watch)).toMatchObject({ result: { browser: { tabOperations: ['show', 'close'] } } })
    // A view that names none stays as it is: an older host's tabs stay read-only, and nothing is added.
    const plain = router({ 'browser.view.get': 1 })
    expect(((await plain.routed.dispatch(window, 'browser.view.get', { threadId: thread, viewId: 'view-1' })) as { result: { browser: Record<string, unknown> } }).result.browser).not.toHaveProperty('tabOperations')
  })

  it('offers no ask to answer from a computer without Resume, and sends a Resume as a row there', async () => {
    const asking = { open: true, control: 'owner', ask: { tabId: 'tab_1', requestId: 'ask_1' } }
    const thread = qualifyId(NODE, 't1')
    const older = router({ 'browser.view.get': 1, 'browser.view.tab': 1 }, asking)
    expect(((await older.routed.dispatch(window, 'browser.view.get', { threadId: thread, viewId: 'view-1' })) as { result: { browser: Record<string, unknown> } }).result.browser).not.toHaveProperty('ask')
    expect(((await older.routed.dispatch(window, 'browser.view.watch', watch)) as { result: { browser: Record<string, unknown> } }).result.browser).not.toHaveProperty('ask')
    const current = router({ 'browser.view.get': 1, 'browser.view.resume': 1 }, asking)
    expect(await current.routed.dispatch(window, 'browser.view.get', { threadId: thread, viewId: 'view-1' })).toMatchObject({ result: { browser: { ask: { requestId: 'ask_1' } } } })
    await current.routed.dispatch(window, 'browser.view.resume', { threadId: thread, viewId: 'view-1', holdId: 'hold_1', requestId: 'ask_1' })
    expect(current.call.mock.calls.at(-1)!.slice(0, 3)).toEqual([NODE, 'browser.view.resume', { threadId: 't1', viewId: 'view-1', holdId: 'hold_1', requestId: 'ask_1' }])
  })
})
