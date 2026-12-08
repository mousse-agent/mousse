/**
 * A stream the other computer refused before reading it (no room for another ordinary stream on the connection yet:
 * `HelperConnection.incoming` resets it as `refused`, which crosses as `refused_stream`) says nothing about the
 * connection. Nothing ran there, so the call opens again; one still refused when its time runs out is busy, never
 * offline (`peer_offline` is what a person is told as "<computer> is offline."). A subscription refused so ends busy
 * too. Bot calls have places of their own.
 */
import { describe, expect, it } from 'vitest'
import { newId, type NodeId, type StreamId } from '../../src/shared/net'
import { NetError } from '../../src/shared/net/errors'
import { translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { computerFailureKindOfCode } from '../../src/shared/bridge/computerErrors'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import type { EngineConnection, EngineLabel, EngineStream } from '../../src/mms/netEngine/session/transport'
import { fakeLink } from './fakeLink'

/**
 * `refuse` says, for each stream the caller opens, whether the owner refuses it as a full connection does; `deny` makes
 * the owner refuse the call itself, as one this device has no right to make.
 */
function pair(refuse: (label: EngineLabel) => boolean, deny = false) {
  const caller = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const dispatched: string[] = []
  const inbound: EngineConnection = Object.create(link.inbound)
  inbound.onStream = (listener: (stream: EngineStream) => void) =>
    link.inbound.onStream((stream) => (refuse(stream.label) ? stream.reset('refused_stream') : listener(stream)))
  new EngineHost(inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {},
    rpc: {
      dispatch: async (method: string) => {
        dispatched.push(method)
        if (deny) throw new NetError('forbidden')
        return { ok: method }
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  // A subscription asks the store only for where it left off.
  const store = { cursor: () => ({ epoch: 1, seq: 0 }) }
  const client = new EngineClient(link.outbound, { store: store as never, verify: () => undefined })
  return { client, dispatched }
}

describe('a stream the other computer refused', () => {
  it('opens again once there is room, and the call runs once', async () => {
    let left = 2
    const { client, dispatched } = pair(() => left-- > 0)
    await expect(client.rpc('pullRequests.list', {}, { id: newId('rpc'), deadlineMs: 5_000 })).resolves.toEqual({ ok: 'pullRequests.list' })
    expect(dispatched).toEqual(['pullRequests.list'])
    expect(client.state()).toBe('open')
  })

  it('with every ordinary place taken, says busy for a thread call while a bot call still runs', async () => {
    const { client, dispatched } = pair((label) => label === 'mousse.rpc')
    await expect(client.rpc('bots.get', { botId: 'b1' }, { id: newId('rpc'), deadlineMs: 5_000 })).resolves.toEqual({ ok: 'bots.get' })
    const error = await client.rpc('pullRequests.list', {}, { id: newId('rpc'), deadlineMs: 400 }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NetError)
    expect((error as NetError).code).toBe('rate_limited')
    expect(dispatched).toEqual(['bots.get'])
    expect(client.state()).toBe('open')
    // What the person reads for it.
    expect(translateNetError(error, { node: 'nod_a' as NodeId, name: 'ANIMATRIX' }, 'pullRequests.list')?.message).toBe('ANIMATRIX is busy. Try again in a moment.')
  })

  it('ends a subscription the other computer refused for want of room as busy, never offline', async () => {
    const { client } = pair((label) => label === 'mousse.sub')
    const code = await new Promise((resolve) =>
      client.subscribe(newId('str') as StreamId, {
        onRecord: () => undefined,
        onCaughtUp: () => undefined,
        onSnapshotInstalled: () => undefined,
        onError: resolve
      })
    )
    expect(code).toBe('rate_limited')
    expect(computerFailureKindOfCode(code as string)).toBe('busy')
    expect(client.state()).toBe('open')
  })

  it('says busy once refused for refusedStreamWaitMs, long before a long deadline, and a refusal of the call stays denied', async () => {
    const wait = engineLimits().refusedStreamWaitMs
    const { client } = pair((label) => label === 'mousse.rpc')
    const start = Date.now()
    const error = await client.rpc('pullRequests.list', {}, { id: newId('rpc'), deadlineMs: 60_000 }).catch((caught: unknown) => caught)
    const took = Date.now() - start
    expect((error as NetError).code).toBe('rate_limited')
    expect(computerFailureKindOfCode((error as NetError).code)).toBe('busy')
    expect(took).toBeGreaterThanOrEqual(wait - 50)
    expect(took).toBeLessThan(wait + 1_000)
    expect(client.state()).toBe('open')

    const denied = pair(() => false, true)
    const refusal = await denied.client.rpc('pullRequests.list', {}, { id: newId('rpc'), deadlineMs: 60_000 }).catch((caught: unknown) => caught)
    expect((refusal as NetError).code).toBe('forbidden')
    expect(computerFailureKindOfCode((refusal as NetError).code)).toBe('denied')
  })
})
