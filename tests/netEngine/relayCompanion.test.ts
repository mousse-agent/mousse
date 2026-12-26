/**
 * A relay connection's bulk companion (`relay_bulk`). The caller's helper dials it by itself for large streams and its
 * app is never told, so no hello comes on it: it is served on the hello of the connection it belongs to. Before, the
 * owner refused every thread, message and file read on it a minute after it came up.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { computerForbidden, translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { helloGateDeadlineMs } from '../../src/mms/netEngine/session/helloGate'
import { Channel, fromWireError, type EngineConnection } from '../../src/mms/netEngine/session/transport'
import { ClientView } from '../../src/mms/netEngine/session/view'
import { EngineSessions } from '../../src/mms/netEngine/sessions'
import { isLiveRefusal } from '../../src/shared/bridge/liveReader'
import type { NodeId } from '../../src/shared/net'
import { fakeLink, sayHello } from './fakeLink'

const CALLER = 'nod_0000000000000000000000000a' as NodeId
const OWNER = 'nod_0000000000000000000000000b' as NodeId
const ENDPOINT = 'a'.repeat(64)

const limits = engineLimits()
const deadline = limits.helloDeadlineMs
const open: EngineSessions[] = []
afterEach(() => {
  limits.helloDeadlineMs = deadline
  for (const sessions of open.splice(0)) sessions.closeAll('test_over')
})

function owner() {
  const served: string[] = []
  const sessions = new EngineSessions({
    host: {
      caller: () => ({ source: 'engine', node: CALLER, grant: '1' }),
      revoked: () => new AbortController().signal,
      now: () => Date.now(),
      name: () => 'Owner',
      allowed: () => ({ level: 'full', isMe: true }),
      rpc: {
        dispatch: async (method: string) => {
          served.push(method)
          return { ok: method }
        }
      }
    } as never,
    client: {} as never,
    name: () => 'Owner',
    hooks: { onClientReady: () => undefined, onClientClosed: () => undefined } as never
  })
  open.push(sessions)
  /** A connection from the caller, over the relay or as its bulk companion; the caller's side of it. */
  const dial = (cls: 'relay' | 'relay_bulk', from: { endpoint?: string; grant?: string } = {}): EngineConnection => {
    const link = fakeLink({ ownerOnCaller: OWNER, callerOnOwner: CALLER, grant: from.grant ?? '1', endpoint: from.endpoint ?? ENDPOINT })
    Object.assign(link.inbound, { route: { kind: 'relay', class: cls } })
    void sessions.attach(link.inbound)
    return link.outbound
  }
  return { served, dial }
}

let calls = 0
function read(connection: EngineConnection): Promise<Record<string, unknown>> {
  const channel = new Channel(connection.open('mousse.rpc'))
  const answer = new Promise<Record<string, unknown>>((resolve) => {
    channel.onMessage((message) => resolve(message.header))
    channel.onEnd((reason) => resolve({ ended: reason ?? 'fin' }))
  })
  channel.send({ t: 'call', id: `rpc_${String(++calls).padStart(26, '0')}`, method: 'routed.thread.snapshot', params: null, deadline: 5_000 })
  return answer
}
const past = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, helloGateDeadlineMs() + 100))

describe('a relay connection’s bulk companion', () => {
  it('is still served after the hello deadline, though no hello ever comes on it', async () => {
    limits.helloDeadlineMs = 50
    const { served, dial } = owner()
    await sayHello(dial('relay'))
    const bulk = dial('relay_bulk')
    expect(await read(bulk)).toMatchObject({ result: { ok: 'routed.thread.snapshot' } })
    await past()
    expect(await read(bulk)).toMatchObject({ result: { ok: 'routed.thread.snapshot' } })
    expect(served).toHaveLength(2)
  })

  it('that came up first waits for the hello of its connection, then runs what waited', async () => {
    const { served, dial } = owner()
    const main = dial('relay')
    const waiting = read(dial('relay_bulk'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(served).toEqual([])
    await sayHello(main)
    expect(await waiting).toMatchObject({ result: { ok: 'routed.thread.snapshot' } })
  })

  it.each([
    ['another endpoint', { endpoint: 'c'.repeat(64) }],
    ['another grant', { grant: '2' }]
  ])('made by %s is never served on that hello, and the refusal says why', async (_name, from) => {
    limits.helloDeadlineMs = 50
    const { served, dial } = owner()
    await sayHello(dial('relay'))
    const answer = await read(dial('relay_bulk', from))
    expect(answer).toMatchObject({ t: 'error', error: { code: 'forbidden', reason: 'not_greeted' } })
    expect(served).toEqual([])
  })

  it('never stands in for a hello itself: an ordinary connection still needs its own', async () => {
    limits.helloDeadlineMs = 50
    const { served, dial } = owner()
    await sayHello(dial('relay'))
    dial('relay_bulk')
    const answer = await read(dial('relay'))
    expect(answer).toMatchObject({ t: 'error', error: { code: 'forbidden', reason: 'not_greeted' } })
    expect(served).toEqual([])
    const computer = { node: OWNER, name: 'Studio' }
    const shown = translateNetError(fromWireError(answer.error), computer, 'thread.snapshot')
    expect(shown?.message).toBe(computerForbidden(computer, 'not_greeted').message)
    expect(shown?.message).not.toMatch(/refused this request/)
  })

  it('that nothing greeted ends a live view as a lost connection does, so what is kept of the thread stays and it is asked for again', async () => {
    limits.helloDeadlineMs = 50
    const link = owner().dial('relay')
    const ended = () => new Promise<string>((resolve) => {
      const on = { after: () => undefined, batch: () => undefined, notice: () => undefined, ended: (error: { code: string }) => resolve(error.code) }
      new ClientView({ kind: 'thread', threadId: 'thread-1' }, on, () => undefined).start(link)
    })
    // One that waited for the hello, and one opened after nothing came.
    for (const code of [await ended(), await ended()]) {
      expect(code).toBe('peer_offline')
      expect(isLiveRefusal(code)).toBe(false)
    }
  })
})
