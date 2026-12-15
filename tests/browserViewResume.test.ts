/**
 * Resume: the person lets the agent (or a bot) go on from its ask on the page they hold (`browser.view.resume`,
 * `bots.browser.resume`), through the registered handlers on this computer and the device routes of another. Only the
 * ask the view was shown on its own page (`ask.requestId`), only under the view's own hold, only where the host has
 * Resume; anything else is refused before the host is reached. A device that may not use the browser is told no ask.
 */
import { describe, expect, it } from 'vitest'
import { registerBrowserViewMethods } from '../src/mms/browser/viewer/registerBrowserViewMethods'
import { registerBotBrowserMethods } from '../src/mms/bots/browser/registerBotBrowserMethods'
import { RemoteThreadBrowsers, type RemoteThreadBrowsersPort } from '../src/mms/bridge/remote/RemoteThreadBrowsers'
import { RemoteBotBrowsers, type RemoteBrowsersPort } from '../src/mms/bridge/remote/RemoteBotBrowsers'
import type { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import type { BotTabs } from '../src/mms/bots/browser/BotTabs'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import type { RpcCaller } from '../src/mms/net/contracts'
import { NetError } from '../src/shared/net'
import { BROWSER_VIEW_CAPABILITY } from '../src/shared/browser/threadView'
import { BOTS_BROWSER_HOLD_CAPABILITY } from '../src/shared/bots/personal/browser'

const profileId = '55555555-5555-4555-8555-555555555555'
const HELD = { open: true, control: 'owner', holder: 'this-view', hold: { id: 'hold_1', lastSeq: 0, computer: 'Owner' }, ask: { tabId: 'tab_1', requestId: 'ask_1' }, hostAsks: [{ requestId: 'ask_0', tabId: 'tab_2', reason: 'Older' }, { requestId: 'ask_1', tabId: 'tab_1', reason: 'Check the form' }] }

/** A host's views: their state as `view` answers it, and the Resumes that reached it (none when it has no Resume). */
function host(state: Record<string, unknown> = HELD, options: { resume?: boolean } = {}) {
  const reached: string[] = []
  const views: Record<string, unknown> = { view: async () => state }
  views.resumeAsk = async (owner: string, viewId: string, holdId: string, requestId: string, connectionId: string) => {
    // A browser that is not the pilot's refuses, as the host's ThreadBrowsers does.
    if (options.resume === false) throw Object.assign(new Error('This browser resumes its agent as before.'), { code: 'unsupported' })
    reached.push(`${owner} ${viewId} ${holdId} ${requestId} ${connectionId}`)
    return { browser: { open: true, control: 'bot', holder: 'bot' } }
  }
  return { views, reached }
}

const RESUME = { viewId: 'view-1', holdId: 'hold_1', requestId: 'ask_1' }
const window = (connection: Record<string, unknown> = {}) => ({ connection: { id: 'conn-1', clientType: 'gui', binding: { profileId, epoch: 1 }, capabilities: new Set([BROWSER_VIEW_CAPABILITY, BOTS_BROWSER_HOLD_CAPABILITY]), emitConnectionEvent: async () => undefined, ...connection } }) as unknown as HandlerContext

describe('Resume from this computer\'s window', () => {
  for (const kind of ['thread', 'bot'] as const) {
    const dispatch = (views: Record<string, unknown>, params: Record<string, unknown>, context = window()) => {
      const domains = new DomainHandlerRegistry()
      if (kind === 'thread') registerBrowserViewMethods(domains, () => ({ views } as unknown as MmsBrowserService))
      else registerBotBrowserMethods(domains, () => views as unknown as BotTabs)
      domains.seal()
      return kind === 'thread'
        ? domains.dispatch(context, 'browser.view.resume', { threadId: 'thread-1', ...params })
        : domains.dispatch(context, 'bots.browser.resume', { botId: 'helper', ...params })
    }

    it(`${kind}: lets it go on from the ask shown on the held page, as this window's view`, async () => {
      const { views, reached } = host()
      await expect(dispatch(views, RESUME)).resolves.toMatchObject({ browser: { holder: 'bot' } })
      expect(reached).toEqual([`${kind === 'thread' ? 'thread-1' : 'helper'} view-1 hold_1 ask_1 conn-1`])
    })

    it(`${kind}: refuses another page's ask, an answered one, another hold, a host without Resume, and malformed or foreign calls`, async () => {
      const { views, reached } = host()
      await expect(dispatch(views, { ...RESUME, requestId: 'ask_0' })).rejects.toMatchObject({ code: 'stale_ask' })
      await expect(dispatch(views, { ...RESUME, holdId: 'hold_2' })).rejects.toMatchObject({ code: 'hold_ended' })
      const answered = host({ ...HELD, ask: undefined })
      await expect(dispatch(answered.views, RESUME)).rejects.toMatchObject({ code: 'stale_ask' })
      const unheld = host({ ...HELD, hold: undefined, holder: 'another-view' })
      await expect(dispatch(unheld.views, RESUME)).rejects.toMatchObject({ code: 'hold_ended' })
      const older = host(HELD, { resume: false })
      await expect(dispatch(older.views, RESUME)).rejects.toMatchObject({ code: 'unsupported' })
      for (const bad of [{ ...RESUME, requestId: 'ask 1' }, { ...RESUME, holdId: undefined }, { ...RESUME, requestId: undefined }, { ...RESUME, extra: true }])
        await expect(dispatch(views, bad as Record<string, unknown>), JSON.stringify(bad)).rejects.toMatchObject({ code: expect.stringMatching(/^(invalid_params|unknown_field)$/) })
      await expect(dispatch(views, RESUME, window({ clientType: 'cli' }))).rejects.toMatchObject({ code: 'unsupported' })
      await expect(dispatch(views, RESUME, window({ bridgeCaller: { deviceId: 'other' } }))).rejects.toMatchObject({ code: 'unsupported' })
      expect([...reached, ...answered.reached, ...unheld.reached]).toEqual([])
    })
  }
})

describe('Resume from another computer', () => {
  const caller = { node: 'node_device' } as unknown as RpcCaller

  it('a thread: only the shown ask under the device\'s own hold; refused when stale or unsupported', async () => {
    const { views, reached } = host()
    const routes = new RemoteThreadBrowsers({ browsers: () => views as unknown as RemoteThreadBrowsersPort, admit: () => undefined, mayUse: () => undefined })
    await routes.resume(caller, 'thread-1', 'view-1', 'hold_1', 'ask_1')
    expect(reached).toEqual(['thread-1 view-1 hold_1 ask_1 remote:node_device'])
    await expect(routes.resume(caller, 'thread-1', 'view-1', 'hold_1', 'ask_0')).rejects.toMatchObject({ code: 'stale_ask' })
    const older = host(HELD, { resume: false })
    const oldRoutes = new RemoteThreadBrowsers({ browsers: () => older.views as unknown as RemoteThreadBrowsersPort, admit: () => undefined, mayUse: () => undefined })
    await expect(oldRoutes.resume(caller, 'thread-1', 'view-1', 'hold_1', 'ask_1')).rejects.toMatchObject({ code: 'unsupported' })
    expect(reached).toHaveLength(1)
  })

  it('a thread: a device that may not use the browser is told no ask to answer', async () => {
    const { views } = host()
    let use = true
    const routes = new RemoteThreadBrowsers({ browsers: () => views as unknown as RemoteThreadBrowsersPort, admit: () => undefined, mayUse: () => { if (!use) throw new NetError('forbidden') } })
    expect((await routes.view(caller, 'thread-1', 'view-1')).browser.ask).toEqual({ tabId: 'tab_1', requestId: 'ask_1' })
    use = false
    const told = (await routes.view(caller, 'thread-1', 'view-1')).browser
    expect(told.ask).toBeUndefined()
    expect(told.hostAsks).toHaveLength(2)
  })

  it('a bot: only the shown ask under the device\'s own hold; refused when stale or unsupported', async () => {
    const { views, reached } = host()
    const routes = new RemoteBotBrowsers({ browsers: () => views as unknown as RemoteBrowsersPort } as never)
    await routes.resume('node_device', 'helper', 'view-1', 'hold_1', 'ask_1')
    expect(reached).toEqual(['helper view-1 hold_1 ask_1 remote:node_device'])
    await expect(routes.resume('node_device', 'helper', 'view-1', 'hold_2', 'ask_1')).rejects.toMatchObject({ code: 'hold_ended' })
    const older = host(HELD, { resume: false })
    const oldRoutes = new RemoteBotBrowsers({ browsers: () => older.views as unknown as RemoteBrowsersPort } as never)
    await expect(oldRoutes.resume('node_device', 'helper', 'view-1', 'hold_1', 'ask_1')).rejects.toMatchObject({ code: 'unsupported' })
  })
})
