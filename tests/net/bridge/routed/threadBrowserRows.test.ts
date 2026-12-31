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
})
