import { expect, it, vi } from 'vitest'
import { RoutedClient } from '../src/mms/bridge/routed/RoutedClient'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { newId, NetError } from '../src/shared/net'
import { qualifyId } from '../src/shared/threadRef'

it('shows and drives the browser of a bot of another computer only from a window on this one', async () => {
  const botRouter = { dispatch: async () => undefined, browserView: vi.fn(), browserControl: vi.fn() }
  const botId = qualifyId(newId('node'), 'bot-123456789abc')
  for (const caller of [{ clientType: 'cli' }, { clientType: 'gui', bridgeCaller: {} }]) {
    const run = (method: string, params: unknown) =>
      dispatchMethod({ mms: { botRouter }, globalSequence: () => 0, connection: { ...caller, capabilities: new Set() } } as unknown as HandlerContext, method, params)
    await expect(run('bots.remote.browserView', { botId })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(run('bots.remote.browserControl', { botId, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
  }
  expect(botRouter.browserView).not.toHaveBeenCalled()
  expect(botRouter.browserControl).not.toHaveBeenCalled()
})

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
