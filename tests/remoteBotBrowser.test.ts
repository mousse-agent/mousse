import { describe, expect, it, vi } from 'vitest'
import { parseRemoteBrowserControlAction } from '../src/shared/bots/personal/remoteBrowser'
import { BotRouter } from '../src/mms/bridge/routed/BotRouter'
import { RoutedClient } from '../src/mms/bridge/routed/RoutedClient'
import { keepsResponseForReplay } from '../src/mms/protocol/replayCache'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { newId, NetError } from '../src/shared/net'
import { qualifyId } from '../src/shared/threadRef'
import { Channel } from '../src/mms/netEngine/session/transport'
import { fakeLink, helloFirst } from './netEngine/fakeLink'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
/** The bot's browser as its computer tells a view of it. */
const BROWSER = { open: true, control: 'bot', holder: 'bot', tabId: 'tab-1', tabs: [{ id: 'tab-1', url: 'https://example.org/', title: 'Remote' }], tabOperations: ['show', 'close'] }

describe('control of a remote browser', () => {
  it('rejects malformed control actions', () => {
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take', input: { kind: 'key', key: 'Enter' } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 0, documentVersion: 1, op: 'take' })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'click', x: 1.5, y: 0.5 } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'key', key: 'F12' } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'text', text: '' } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'click', x: 0.5, y: 0.5 } })).toEqual({
      tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'click', x: 0.5, y: 0.5 }
    })
  })
})

describe('replay cache exclusion', () => {
  it('never caches or replays bots.remote.browserView or bots.remote.browserControl', () => {
    expect(keepsResponseForReplay('bots.remote.browserView')).toBe(false)
    expect(keepsResponseForReplay('bots.remote.browserControl')).toBe(false)
  })
})

describe('BotRouter remote browser routing', () => {
  const peer = newId('node')
  const self = newId('node')
  const botId = 'bot-123456789abc'
  const q = qualifyId(peer, botId)

  function makeRouter(opts?: {
    enabled?: boolean
    hasRow?: boolean
    versions?: Record<string, number> | Error
    /** The other computer refuses the view for this reason. */
    refuses?: string
  }) {
    const callBot = vi.fn(async (_node: unknown, method: string, _params: unknown, _options: unknown) => {
      if (method === 'bots.browser.resume') return { browser: { ...BROWSER, control: 'owner', holder: 'this-view' } }
      return { browser: { ...BROWSER, control: 'owner', holder: 'this-view' }, hold: { id: 'hold_2', lastSeq: 0 } }
    })
    const link = fakeLink({ ownerOnCaller: peer, callerOnOwner: self, grant: '1', endpoint: 'e' })
    helloFirst(link.outbound)
    link.inbound.onStream((stream) => {
      if (stream.label !== 'mousse.botview') return
      const channel = new Channel(stream)
      channel.onMessage(({ header }) => {
        if (header.t !== 'watch') return
        if (opts?.refuses) {
          channel.send({ t: 'end', reason: opts.refuses })
          return channel.end()
        }
        channel.send({ t: 'view', acks: true, browser: BROWSER })
        channel.send({ t: 'update', n: 1, pieces: 1, event: { watchId: header.watchId, frame: { mimeType: 'image/jpeg', width: 20, height: 10, id: 1, pageKey: 'tab-1.4' } } }, [JPEG])
      })
    })
    const openBrowserView = vi.fn(() => link.outbound.open('mousse.botview'))
    const botVersions = vi.fn(async () => {
      if (opts?.versions instanceof Error) throw opts.versions
      return opts?.versions ?? { 'bots.browser.hold': 1 }
    })
    const router = new BotRouter({
      client: {
        callBot,
        botVersions,
        takesBotSends: async () => false,
        sendToBot: async () => ({})
      },
      registry: {
        row: (node, id) => (opts?.hasRow === false ? undefined : node === peer && id === botId ? ({ botId: id, node, id: q } as never) : undefined),
        rows: () => [],
        onChange: () => () => {},
        chats: { open: () => ({} as never), messages: () => [] }
      },
      openBrowserView,
      online: () => true,
      name: () => 'Mac mini',
      self: () => self,
      enabled: () => opts?.enabled ?? true,
      emit: () => {}
    })
    return { router, callBot, openBrowserView }
  }

  const guiCtx = (): HandlerContext => ({
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { clientType: 'gui', capabilities: new Set() } as HandlerContext['connection']
  })
  const cliCtx = (): HandlerContext => ({
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { clientType: 'cli', capabilities: new Set() } as HandlerContext['connection']
  })
  const bridgeCtx = (): HandlerContext => ({
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { clientType: 'gui', bridgeCaller: {} as never, capabilities: new Set() } as HandlerContext['connection']
  })

  it('permits only qualified remote bot IDs through an authenticated local window', async () => {
    const { router, callBot, openBrowserView } = makeRouter()
    await expect(router.browserView(cliCtx(), q)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserView(bridgeCtx(), q)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserView(guiCtx(), botId)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(router.browserView(guiCtx(), qualifyId(self, botId))).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(router.browserControl(cliCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserControl(bridgeCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserControl(guiCtx(), { botId, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(openBrowserView).not.toHaveBeenCalled()

    // Direct dispatch of bots.browser.* is refused so callers cannot hit durable/retry paths.
    await expect(router.dispatch(guiCtx(), 'bots.browser.get', { botId: q })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(router.dispatch(guiCtx(), 'bots.browser.hold', { botId: q, viewId: 'v1', request: { op: 'take' } })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(callBot).not.toHaveBeenCalled()
  })

  it('shows the live view’s picture, and sends control once: write:false, noRetry:true and no idem key', async () => {
    const { router, callBot } = makeRouter()
    const view = await router.browserView(guiCtx(), q)
    expect(view.tabs).toEqual([{ id: 'tab-1', title: 'Remote' }])
    expect(view.frame).toMatchObject({ tabId: 'tab-1', data: JPEG.toString('base64'), control: { held: false } })
    expect(callBot).not.toHaveBeenCalled()

    const ctrl = await router.browserControl(guiCtx(), { botId: q, tabId: 'tab-1', epoch: view.frame!.control!.epoch, documentVersion: view.frame!.documentVersion, op: 'take' })
    expect(ctrl.held).toBe(true)
    expect(callBot.mock.calls).toEqual([[peer, 'bots.browser.hold', { botId, viewId: expect.any(String), request: { op: 'take', force: true } }, expect.objectContaining({ write: false, noRetry: true })]])
    expect(callBot.mock.calls[0]![3]).not.toHaveProperty('idem')
    router.close()
  })

  it('surfaces loss of access, and refuses outdated peers', async () => {
    const denied = makeRouter({ refuses: 'forbidden' })
    await expect(denied.router.browserView(guiCtx(), q)).rejects.toMatchObject({ code: 'computer_forbidden' })

    const outdated = makeRouter({ versions: {} })
    await expect(outdated.router.browserView(guiCtx(), q)).rejects.toMatchObject({ code: 'computer_outdated' })
    await expect(outdated.router.browserControl(guiCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'computer_outdated' })
    expect(outdated.openBrowserView).not.toHaveBeenCalled()
  })

  it('gates bots.remote.browserView and bots.remote.browserControl handlers to local GUI only', async () => {
    const { router } = makeRouter()
    const mms = { botRouter: router } as unknown as HandlerContext['mms']
    const run = (connection: HandlerContext['connection'], method: string, params: unknown) =>
      dispatchMethod({ mms, globalSequence: () => 0, connection }, method, params)

    await expect(run({ clientType: 'cli', capabilities: new Set() } as never, 'bots.remote.browserView', { botId: q })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(run({ clientType: 'gui', bridgeCaller: {} as never, capabilities: new Set() } as never, 'bots.remote.browserControl', { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(run({ clientType: 'gui', capabilities: new Set() } as never, 'bots.remote.browserView', { botId: q, extra: 1 })).rejects.toMatchObject({ code: 'invalid_params' })

    const view = await run({ clientType: 'gui', capabilities: new Set() } as never, 'bots.remote.browserView', { botId: q }) as { tabs: unknown[]; frame: { control: { epoch: number } } }
    expect(view.tabs).toEqual([{ id: 'tab-1', title: 'Remote' }])

    // Both remote browserControl handlers accept { op: 'resume', requestId } through rejectUnknownKeys.
    await expect(run({ clientType: 'gui', capabilities: new Set() } as never, 'bots.remote.browserControl', {
      botId: q, tabId: 'tab-1', epoch: view.frame.control.epoch, documentVersion: 1, op: 'resume', requestId: 'ask_1'
    })).resolves.toMatchObject({ epoch: expect.any(Number) })
    router.close()
    const threadControl = vi.fn(async () => ({ epoch: 3, held: false }))
    const threadMms = { threadRouter: { dispatch: async () => undefined, browserControl: threadControl } } as unknown as HandlerContext['mms']
    await expect(dispatchMethod({ mms: threadMms, globalSequence: () => 0, connection: { clientType: 'gui', capabilities: new Set() } as never }, 'threads.remote.browserControl', {
      threadId: qualifyId(peer, 'thr-1'), tabId: 'tab-1', epoch: 2, documentVersion: 1, op: 'resume', requestId: 'ask_2'
    })).resolves.toEqual({ epoch: 3, held: false })
    expect(threadControl).toHaveBeenCalledWith(expect.anything(), {
      threadId: qualifyId(peer, 'thr-1'), tabId: 'tab-1', epoch: 2, documentVersion: 1, op: 'resume', requestId: 'ask_2'
    })
  })
})

describe('RoutedClient noRetry', () => {
  it('never retries ephemeral calls on rate_limited or link loss and sends no idem key', async () => {
    const peer = newId('node')
    let errorToThrow: NetError = new NetError('rate_limited')
    const rpc = vi.fn(async (_method: string, _params: unknown, options: { idem?: string }) => {
      expect(options.idem).toBeUndefined()
      throw errorToThrow
    })
    const session = {
      state: () => 'open' as const,
      rpc,
      rpcResult: vi.fn()
    }
    const client = new RoutedClient({
      session: () => session as never,
      computer: (node) => ({ node, name: 'Remote PC' }),
      signal: new AbortController().signal,
      onStatusChange: () => () => {}
    })

    await expect(client.callBot(peer, 'bots.browser.send', { botId: 'b', viewId: 'v1', holdId: 'hold_1', inputs: [{ seq: 1, skip: true }] }, { write: true, noRetry: true }))
      .rejects.toMatchObject({ code: 'rate_limited' })
    expect(rpc).toHaveBeenCalledTimes(1)

    rpc.mockClear()
    errorToThrow = new NetError('peer_offline')
    await expect(client.callBot(peer, 'bots.browser.send', { botId: 'b', viewId: 'v1', holdId: 'hold_1', inputs: [{ seq: 1, skip: true }] }, { write: true, noRetry: true }))
      .rejects.toMatchObject({ code: 'computer_offline' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(session.rpcResult).not.toHaveBeenCalled()
  })
})
