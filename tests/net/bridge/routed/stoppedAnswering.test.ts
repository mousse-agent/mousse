/**
 * The helper closes a link whose other computer stopped answering (`conn.down` reason `unresponsive`: a call waited
 * and nothing at all came back in time). The call in flight is told so at once instead of waiting for the link to come
 * back: a read has no answer, a write may or may not have happened. A link that closed for any other reason is still a
 * link loss: the call waits for the link and is "offline" when it does not come back.
 *
 * The calls go through a real `EngineClient` over a fake link to a real `EngineHost` whose handler never answers, so
 * the close reason travels the same way the helper's does.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import { computerFailureKind } from '../../../../src/shared/bridge/computerErrors'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))

afterEach(() => vi.useRealTimers())

/** A computer reached over one link; its handler answers `net.info` and holds every other call. */
function computer() {
  vi.useFakeTimers({ toFake: ['Date'] })
  const caller = newId('node') as NodeId
  const node = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const held: string[] = []
  new EngineHost(link.inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {},
    rpc: {
      dispatch: (method: string) => {
        if (method === 'net.info') return Promise.resolve({ routed: versions, bots: { 'bots.list': 1 } })
        held.push(method)
        return new Promise(() => undefined)
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  helloFirst(link.outbound)
  const session = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
  const lookups: number[] = []
  const routed = new RoutedClient({
    // After the link closed there is no session: a lookup is what a wait for the link does.
    session: () => {
      lookups.push(Date.now())
      if (session.state() === 'open') return session
      throw new NetError('peer_offline')
    },
    changed: () => new Promise(() => undefined),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal,
    // A wait for the link to come back runs out at once: its time passes on the clock, nothing comes back.
    delay: async (ms) => {
      vi.setSystemTime(Date.now() + ms)
    }
  })
  return { node, routed, link, held, lookups }
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (caught: unknown) => caught as DomainRpcError)

/** The call starts, reaches the handler there, and the link closes with `reason` while it waits. */
async function cutWhileWaiting(call: (c: ReturnType<typeof computer>) => Promise<unknown>, reason: string) {
  const c = computer()
  const outcome = failure(call(c))
  await vi.waitFor(() => expect(c.held.length).toBe(1))
  const before = c.lookups.length
  c.link.cut(reason)
  const error = await outcome
  return { error, waitedForTheLink: c.lookups.length > before }
}

const read = (c: ReturnType<typeof computer>) => c.routed.call(c.node, 'pullRequests.list', { projectId: 'p1' })
const write = (c: ReturnType<typeof computer>) => c.routed.call(c.node, 'threads.rename', { threadId: 't1', name: 'New name' })
const botRead = (c: ReturnType<typeof computer>) => c.routed.callBot(c.node, 'bots.list', {}, { write: false })

describe('a call whose computer stopped answering', () => {
  it.each([
    // [what, the helper's close reason, the kind a window shows, whether it waited for the link, the call]
    ['a read', 'unresponsive', 'no_answer', false, read],
    ['a write', 'unresponsive', 'uncertain', false, write],
    ['a bot read', 'unresponsive', 'no_answer', false, botRead],
    ['a read', 'connection_dropped', 'offline', true, read],
    ['a read', 'idle_timeout', 'offline', true, read]
  ] as const)('%s on a link closed as %s ends as %s', async (_what, reason, kind, waited, call) => {
    const { error, waitedForTheLink } = await cutWhileWaiting(call, reason)
    expect(computerFailureKind(error)).toBe(kind)
    expect(waitedForTheLink).toBe(waited)
  })

  it('says the computer stopped answering', async () => {
    const { error } = await cutWhileWaiting(read, 'unresponsive')
    expect(error?.message).toBe('ANIMATRIX stopped answering.')
  })
})
