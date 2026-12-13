/**
 * A thread address `<computer id>:<thread>` whose computer id this computer has never heard of (copied from another
 * computer, or made up) is refused as an unknown computer, not as an offline one, and nothing is sent.
 */
import { describe, expect, it, vi } from 'vitest'
import { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import type { HandlerContext } from '../../../../src/mms/protocol/handlers'
import { newId, type NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'

const SELF = newId('node')
const PAIRED = newId('node')
const cli = {
  mms: {} as never,
  globalSequence: () => 0,
  connection: { id: 'cli-1', clientType: 'cli', capabilities: new Set() }
} as unknown as HandlerContext

function router(devices: NodeId[] | undefined, pairings: NodeId[] = []) {
  const call = vi.fn(async () => ({}))
  const routed = new ThreadRouter({
    services: {} as never,
    net: { runtime: () => ({ identity: { self: () => ({ node: SELF }) } }) } as never,
    // Nothing is connected: before this fix every unknown id fell through to "offline".
    peers: {
      client: () => ({}) as never,
      computers: () => [],
      online: () => false,
      name: () => 'the other computer',
      accountDevices: () => devices,
      isEngine: (node: NodeId) => pairings.includes(node)
    },
    enabled: () => true,
    hub: {} as never,
    signal: new AbortController().signal,
    client: { call } as never
  })
  return { routed, call }
}

describe('a thread address on a computer this one does not know', () => {
  it('is refused as unknown, names the id and how to list ids here, and sends nothing', async () => {
    const stranger = newId('node')
    const { routed, call } = router([PAIRED])
    await expect(routed.dispatch(cli, 'workspace.getStatus', { threadId: qualifyId(stranger, 't1') })).rejects.toMatchObject({
      code: 'unknown_computer',
      message: expect.stringContaining('mousse-cli bridge nodes'),
      details: { node: stranger }
    })
    expect(call).not.toHaveBeenCalled()
  })

  it('is not held in view either, and letting go of it still works', async () => {
    const stranger = newId('node')
    const { routed } = router([PAIRED])
    const window = { ...cli, connection: { ...cli.connection, id: 'gui-1', clientType: 'gui' } } as unknown as HandlerContext
    await expect(routed.focus(window, qualifyId(stranger, 't1'), true)).rejects.toMatchObject({ code: 'unknown_computer' })
    expect(routed.inViewOf('gui-1', qualifyId(stranger, 't1'))).toBe(false)
    await expect(routed.focus(window, qualifyId(stranger, 't1'), false)).resolves.toMatchObject({ focused: false })
  })

  it('still goes to a paired computer', async () => {
    const { routed, call } = router([PAIRED])
    await routed.dispatch(cli, 'threads.get', { threadId: qualifyId(PAIRED, 't1') })
    expect(call).toHaveBeenCalledWith(PAIRED, 'threads.get', expect.objectContaining({ threadId: 't1' }), expect.any(Object))
  })

  it('is not called unknown for a pairing that is not serving now (its key was replaced)', async () => {
    const replaced = newId('node')
    const { routed, call } = router([PAIRED], [replaced])
    await routed.dispatch(cli, 'threads.get', { threadId: qualifyId(replaced, 't1') })
    expect(call).toHaveBeenCalled()
  })

  it('is not called unknown while the list of devices cannot be read', async () => {
    const { routed, call } = router(undefined)
    await routed.dispatch(cli, 'threads.get', { threadId: qualifyId(newId('node'), 't1') })
    expect(call).toHaveBeenCalled()
  })
})
