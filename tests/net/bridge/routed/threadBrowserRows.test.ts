/**
 * The rows another computer uses for a thread agent's browser here (`browser.view.get`, `hold`, `send`): held to the
 * checks every routed row has, with no new one (a device that may view threads only is refused the hold and its input
 * in `accessClasses.test.ts`). The view's stream, which carries no call, is held to the get row's checks. A thread not
 * shared is never reached.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetError } from '../../../../src/shared/net'
import type { RpcCaller } from '../../../../src/mms/net/contracts'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

afterEach(cleanup)

function browsers() {
  const calls: string[] = []
  const callers: RpcCaller[] = []
  const requests: unknown[] = []
  const port = {
    view: async (caller: RpcCaller, threadId: string, viewId?: string) => {
      callers.push(caller)
      calls.push(`view ${threadId} ${viewId}`)
      return { browser: { open: true, control: 'bot' as const } }
    },
    hold: async (caller: RpcCaller, threadId: string, viewId: string, request: { op: string }) => {
      calls.push(`hold ${threadId} ${viewId} ${request.op}`)
      return { browser: { open: true, control: 'owner' as const }, hold: { id: 'hold_1', lastSeq: 0, computer: 'Owner' } }
    },
    tab: async (caller: RpcCaller, threadId: string, viewId: string, request: { op: string; tabId?: string; url?: string }) => {
      calls.push(`tab ${threadId} ${viewId} ${request.op} ${request.tabId ?? request.url ?? ''}`)
      requests.push(request)
      return { browser: { open: true, control: 'bot' as const } }
    },
    resume: async (caller: RpcCaller, threadId: string, viewId: string, holdId: string, requestId: string) => {
      calls.push(`resume ${threadId} ${viewId} ${holdId} ${requestId}`)
      return { browser: { open: true, control: 'bot' as const } }
    },
    send: async (caller: RpcCaller, threadId: string, viewId: string, holdId: string, inputs: Array<{ seq: number }>) => {
      calls.push(`send ${threadId} ${viewId} ${holdId} ${inputs.map((input) => input.seq).join(',')}`)
      return { acks: [], lastSeq: 0 }
    }
  }
  return { port, calls, callers, requests }
}

describe('the rows of a thread agent\'s browser', () => {
  it('reach its browser as the calling device, with every value checked first', async () => {
    const owned = browsers()
    const t = await routedOwner({ threadBrowsers: owned.port })
    const thread = t.thread()
    await expect(t.ok('browser.view.get', { threadId: thread.id, viewId: 'view-1' })).resolves.toMatchObject({ browser: { open: true } })
    await t.ok('browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'take', platform: 'other' } })
    await t.ok('browser.view.send', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', inputs: [{ seq: 1, input: { kind: 'type', text: 'hi' } }] })
    expect(owned.calls).toEqual([`view ${thread.id} view-1`, `hold ${thread.id} view-1 take`, `send ${thread.id} view-1 hold_1 1`])
    expect(owned.callers[0]!.node).toBe(t.f.callerNode)
    // Malformed values never reach the browser.
    for (const [method, params] of [
      ['browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'steal' } }],
      ['browser.view.send', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', inputs: [{ seq: 1, input: { kind: 'files', paths: ['/etc/passwd'] } }] }],
      ['browser.view.send', { threadId: thread.id, viewId: 'view 1', holdId: 'hold_1', inputs: [] }]
    ] as const) {
      const reply = await t.call(method, params)
      expect(reply, method).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    }
    expect(owned.calls).toHaveLength(3)
    // A thread that is not here is not reached.
    expect(await t.call('browser.view.get', { threadId: 'missing', viewId: 'view-1' })).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    // The view's stream is held to the same: this thread, as this device.
    expect(() => t.routes.admitThreadView(owned.callers[0]!, thread.id)).not.toThrow()
    expect(() => t.routes.admitThreadView(owned.callers[0]!, 'missing')).toThrow(expect.objectContaining({ code: 'stream_unknown' }))
  })

  it('holds the view’s stream to the get row’s own checks, and a hold to the hold row’s', async () => {
    const owned = browsers()
    const t = await routedOwner({ threadBrowsers: owned.port })
    const thread = t.thread()
    await t.ok('browser.view.get', { threadId: thread.id, viewId: 'view-1' })
    const caller = owned.callers[0]!
    const authorized = vi.spyOn(t.f.targetRpc, 'authorizedMethod')
    t.routes.admitThreadView(caller, thread.id)
    t.routes.mayUseThreadBrowser(caller)
    expect(authorized.mock.calls.map(([method]) => method)).toEqual(['routed.browser.view.get', 'routed.browser.view.hold'])
    // What the device may not do any more (blocked, its access changed) refuses the stream as it refuses the call.
    authorized.mockImplementation(() => { throw new NetError('forbidden') })
    expect(() => t.routes.admitThreadView(caller, thread.id)).toThrow(expect.objectContaining({ code: 'forbidden' }))
    expect(() => t.routes.mayUseThreadBrowser(caller)).toThrow(expect.objectContaining({ code: 'forbidden' }))
  })

  it('carries a device\'s tab operation to the browser, checked first, and never for a private or a bot\'s thread', async () => {
    const owned = browsers()
    const t = await routedOwner({ threadBrowsers: owned.port })
    const thread = t.thread()
    await t.ok('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'close', tabId: 'tab_1' } })
    await t.ok('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'show', tabId: 'tab_2' } })
    await t.ok('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'new', url: 'https://example.test/' } })
    expect(owned.calls).toEqual([`tab ${thread.id} view-1 close tab_1`, `tab ${thread.id} view-1 show tab_2`, `tab ${thread.id} view-1 new https://example.test/`])
    // A close that answers the page's question goes through whole; a malformed answer never reaches the browser.
    await t.ok('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'close', tabId: 'tab_1', answer: { promptId: 'prompt_1', leave: false } } })
    expect(owned.requests.at(-1)).toEqual({ op: 'close', tabId: 'tab_1', answer: { promptId: 'prompt_1', leave: false } })
    expect(await t.call('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'close', tabId: 'tab_1', answer: { promptId: 'prompt_1', leave: false, force: true } } })).toMatchObject({ ok: false })
    owned.calls.pop()
    for (const params of [
      { threadId: thread.id, viewId: 'view-1', request: { op: 'steal', tabId: 'tab_1' } },
      { threadId: thread.id, viewId: 'view-1', request: { op: 'close' } },
      { threadId: thread.id, viewId: 'view-1', request: { op: 'new', url: 'javascript:alert(1)' } },
      { threadId: thread.id, viewId: 'view 1', request: { op: 'close', tabId: 'tab_1' } }
    ]) {
      const reply = await t.call('browser.view.tab', params)
      expect(reply, JSON.stringify(params)).toMatchObject({ ok: false })
    }
    // A view id is required: the row refuses the call before any handler runs.
    await expect(t.call('browser.view.tab', { threadId: thread.id, request: { op: 'close', tabId: 'tab_1' } })).rejects.toMatchObject({ code: 'bad_request' })
    const secret = t.f.mms.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    const bot = t.f.mms.threads.ensureExecutionThread('bot:b1', 'Alpha bot', undefined, undefined, { botOwned: true })
    for (const threadId of [secret.id, bot.id, 'missing'])
      expect(await t.call('browser.view.tab', { threadId, viewId: 'view-1', request: { op: 'close', tabId: 'tab_1' } }), threadId).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(owned.calls).toHaveLength(3)
  }, 60_000)

  it('carries a device\'s Resume to the browser, checked first, and never for a private or a bot\'s thread', async () => {
    const owned = browsers()
    const t = await routedOwner({ threadBrowsers: owned.port })
    const thread = t.thread()
    await t.ok('browser.view.resume', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', requestId: 'ask_1' })
    expect(owned.calls).toEqual([`resume ${thread.id} view-1 hold_1 ask_1`])
    expect(await t.call('browser.view.resume', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', requestId: 'ask 1' })).toMatchObject({ ok: false })
    const secret = t.f.mms.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    expect(await t.call('browser.view.resume', { threadId: secret.id, viewId: 'view-1', holdId: 'hold_1', requestId: 'ask_1' })).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(owned.calls).toHaveLength(1)
  }, 60_000)
})
