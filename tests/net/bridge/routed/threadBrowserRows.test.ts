/**
 * The rows another computer or a released phone uses for a thread's browser here (`browser.view.get`, `hold`, `tab`,
 * `send`), through the routed family's own checks to the layer over the native browser host (`LegacyThreadBrowsers`).
 * A device reaches only that thread's own tabs, and never a thread this computer does not share.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { LegacyThreadBrowsers } from '../../../../src/mms/bridge/remote/legacyBotBrowser'
import type { RpcCaller } from '../../../../src/mms/net/contracts'
import { cleanup } from '../hub/fixture'
import { nativeHost } from '../remote/legacyFakes'
import { routedOwner } from './routedFixture'

afterEach(cleanup)

async function owner() {
  const host = nativeHost()
  let routes: Awaited<ReturnType<typeof routedOwner>>['routes'] | undefined
  const views = new LegacyThreadBrowsers({
    source: () => host.source,
    admit: (caller, threadId) => routes!.admitThreadView(caller as RpcCaller, threadId),
    mayUse: (caller) => routes!.mayUseThreadBrowser(caller as RpcCaller),
    shared: (threadId) => routes!.sharesThread(threadId),
    computer: () => 'Desk'
  })
  const t = await routedOwner({ threadBrowsers: views })
  routes = t.routes
  const thread = t.thread()
  // The thread's own tab, and another thread's that it never reaches.
  host.pages[0]!.threadId = thread.id
  return { t, host, views, thread }
}

describe("the rows of a thread's browser", () => {
  it('answer with the thread’s own tabs only, take its tab for the calling device and give it back', async () => {
    const { t, host, thread } = await owner()
    const got = await t.ok('browser.view.get', { threadId: thread.id, viewId: 'view-1' }) as { browser: Record<string, unknown> }
    expect(got.browser).toMatchObject({ open: true, control: 'bot', holder: 'bot', tabId: 'tab-a', tab: { pageKey: 'tab-a.3' }, tabOperations: ['show', 'new', 'close'] })
    expect(got.browser.tabs).toEqual([{ id: 'tab-a', url: 'https://example.org/a', title: 'A' }])
    const taken = await t.ok('browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'take', platform: 'other' } }) as { hold: { id: string }; browser: Record<string, unknown> }
    expect(taken.browser).toMatchObject({ control: 'owner', holder: 'this-view' })
    const control = host.controls.get('tab-a')!.current
    expect(control.kind).toBe('human')
    expect(taken.hold.id).toBe(`hold_${control.epoch}`)
    await t.ok('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'show', tabId: 'tab-a' } })
    // Another thread's tab is not this thread's to show: refused as a tab that is gone.
    expect(await t.call('browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'show', tabId: 'tab-x' } })).toMatchObject({ ok: false, error: { code: 'stale_ref' } })
    await t.ok('browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'release', holdId: taken.hold.id } })
    expect(host.controls.get('tab-a')!.current.kind).toBe('idle')
    // A released hold is stale: its input is refused, and nothing is typed.
    expect(await t.call('browser.view.send', { threadId: thread.id, viewId: 'view-1', holdId: taken.hold.id, inputs: [{ seq: 1, input: { kind: 'type', text: 'x' } }] }))
      .toMatchObject({ ok: false, error: { code: 'hold_ended' } })
    expect(host.typed).toEqual([])
  })

  it('check every value first, and never reach a private thread, a bot’s or one that is not here', async () => {
    const { t, thread, host } = await owner()
    for (const [method, params] of [
      ['browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'steal' } }],
      ['browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'new', url: 'javascript:alert(1)' } }],
      ['browser.view.send', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', inputs: [{ seq: 1, input: { kind: 'files', token: 'files_abcdefgh' } }] }],
      ['browser.view.send', { threadId: thread.id, viewId: 'view 1', holdId: 'hold_1', inputs: [] }]
    ] as const) expect(await t.call(method, params), method).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    const secret = t.f.mms.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    const bot = t.f.mms.threads.ensureExecutionThread('bot:b1', 'Alpha bot', undefined, undefined, { botOwned: true })
    host.pages[1]!.threadId = secret.id
    for (const threadId of [secret.id, bot.id, 'missing'])
      expect(await t.call('browser.view.get', { threadId, viewId: 'view-1' }), threadId).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(host.controls.get('tab-x')).toBeUndefined()
  }, 60_000)

  it('routes browser.view.resume through OwnerRoutes and maps hold_ended and stale_ask codes', async () => {
    const { t, host, thread } = await owner()
    const control = host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Check the box')
    const askId = control.openAsk!.askId
    expect(await t.call('browser.view.resume', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', requestId: askId }))
      .toMatchObject({ ok: false, error: { code: 'hold_ended' } })
    const taken = await t.ok('browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'take' } }) as { hold: { id: string } }
    expect(await t.call('browser.view.resume', { threadId: thread.id, viewId: 'view-1', holdId: taken.hold.id, requestId: 'ask_wrong' }))
      .toMatchObject({ ok: false, error: { code: 'stale_ask' } })
    const resumed = await t.ok('browser.view.resume', { threadId: thread.id, viewId: 'view-1', holdId: taken.hold.id, requestId: askId }) as { browser: Record<string, unknown> }
    expect(resumed.browser.holder).toBe('this-view')
    expect(resumed.browser.ask).toBeUndefined()
    await t.ok('browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'release', holdId: taken.hold.id } })
    expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })
})
