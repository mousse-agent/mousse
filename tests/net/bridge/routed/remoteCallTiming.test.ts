/**
 * A call to another computer that takes two seconds or more leaves one line in the service log naming what it waited
 * for on this computer; a quick one leaves none, and one that is long by design only when it waited.
 *
 * The calls go through a real `RoutedClient` and `EngineClient` over a fake link to a real `EngineHost`. The clock moves
 * only where a test says time passes.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../../src/shared/net'
import { busyError } from '../../../../src/shared/net/busy'
import { routedVersions } from '../../../../src/shared/bridge/routed'
import type { ComputerStatus } from '../../../../src/shared/netEngine/computerStatus'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { resetRemoteCallLog } from '../../../../src/mms/diagnostics/remoteCallTiming'
import { setDiagSink } from '../../../../src/mms/log/diag'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import type { EngineConnection, EngineStream } from '../../../../src/mms/netEngine/session/transport'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

const pass = (ms: number) => void vi.advanceTimersByTime(ms)

let lines: Array<Record<string, unknown>>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  resetRemoteCallLog()
  lines = []
  setDiagSink((_level, line) => {
    if (line.startsWith('[remote-call] ')) lines.push(JSON.parse(line.slice('[remote-call] '.length)))
  })
})
afterEach(() => {
  setDiagSink(null)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** A computer that runs each call through `work`, and refuses a stream for want of a place while `full()` says so. */
function computer(options: { work?: (method: string) => unknown; full?: () => boolean; connecting?: () => boolean } = {}) {
  const caller = newId('node') as NodeId
  const node = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const inbound: EngineConnection = Object.create(link.inbound)
  // A real connection tells of a refusal from its own socket, outside the call that is waiting.
  const outside = AsyncLocalStorage.snapshot()
  // A second and a half passes before the call asks again.
  const refuse = (stream: EngineStream) => {
    stream.reset('refused_stream')
    setImmediate(() => pass(1_500))
  }
  inbound.onStream = (listener: (stream: EngineStream) => void) =>
    link.inbound.onStream((stream) =>
      stream.label !== 'mousse.hello' && options.full?.() ? outside(() => refuse(stream)) : listener(stream))
  new EngineHost(inbound, {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    check: () => undefined,
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {},
    rpc: {
      dispatch: async (method: string) => {
        if (method === 'net.info') return { routed: routedVersions(), bots: {} }
        return { ok: true, result: (await options.work?.(method)) ?? {} }
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  helloFirst(link.outbound)
  const session = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
  // The bytes of a large value take six seconds to arrive.
  session.putStaged = async (_stage, offset, bytes) => {
    pass(6_000)
    return offset + bytes.length
  }
  const routed = new RoutedClient({
    session: () => session,
    status: () => ({ kind: options.connecting?.() ? 'connecting' : 'online' }) as ComputerStatus,
    changed: () => new Promise(() => undefined),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal,
    // A wait passes on the clock at once.
    delay: async (ms) => pass(ms)
  })
  return { node, routed }
}

const send = { threadId: 't1', content: 'hello' }

describe('a slow call to another computer', () => {
  it('names the wait for a place the other computer refused, however often', async () => {
    let refusals = 2
    const c = computer({ full: () => refusals-- > 0 })
    await c.routed.call(c.node, 'orchestrator.send', send)
    // The versions are read first, so that is the request that met a full connection: both waits say so.
    expect(lines).toEqual([
      { to: c.node, method: 'orchestrator.send', threadId: 't1', ms: 3_000, outcome: 'ok', waits: { placeThere: 3_000, versions: 3_000 } }
    ])
  })

  it('names the wait for the message sent before it to the same thread', async () => {
    let first = true
    const c = computer({
      work: () => {
        if (first) pass(4_000)
        first = false
      }
    })
    await Promise.all([c.routed.call(c.node, 'orchestrator.send', send), c.routed.call(c.node, 'orchestrator.send', send)])
    expect(lines).toEqual([
      { to: c.node, method: 'orchestrator.send', threadId: 't1', ms: 4_000, outcome: 'ok', waits: {} },
      { to: c.node, method: 'orchestrator.send', threadId: 't1', ms: 4_000, outcome: 'ok', waits: { order: 4_000 } }
    ])
  })

  it('names the wait for a computer that is connecting, and for one that says it is busy', async () => {
    let looks = 0
    const connecting = computer({ connecting: () => looks++ === 0 })
    await connecting.routed.call(connecting.node, 'threads.rename', { threadId: 't1', name: 'New name' })
    const busy = computer({
      work: () => {
        throw busyError({ limit: 'routedLargeReadsPerCaller', value: 2, side: 'this_computer' })
      }
    })
    await busy.routed.call(busy.node, 'pullRequests.list', {}).catch(() => undefined)
    expect(lines).toMatchObject([
      { method: 'threads.rename', outcome: 'ok', waits: { connect: engineLimits().connectWaitMs } },
      { method: 'pullRequests.list', outcome: 'rate_limited', waits: { busy: engineLimits().busyRetryMs } }
    ])
  })

  it('names the time a large message took to arrive there, apart from the call itself', async () => {
    const c = computer({
      work: (method) => {
        if (method.endsWith('send.open')) return { state: 'receiving', items: [{ stage: `stg_${'1'.repeat(32)}`, received: 0 }] }
        pass(1_000)
      }
    })
    await c.routed.call(c.node, 'orchestrator.send', { ...send, content: 'x'.repeat(60_000) })
    expect(lines).toMatchObject([{ method: 'orchestrator.send', ms: 7_000, outcome: 'ok', waits: { upload: 6_000 } }])
  })

  it('is not logged when it was quick, or long by design without waiting', async () => {
    const c = computer({ work: (method) => pass(method.endsWith('runs.wait') ? 40_000 : 500) })
    await c.routed.call(c.node, 'orchestrator.send', send)
    await c.routed.call(c.node, 'runs.wait', { threadId: 't1', runId: 'r1' })
    expect(lines).toEqual([])
  })

  it('has one line per method for a burst of reads, which counts the rest, and one for every write', async () => {
    const c = computer({ work: () => pass(2_000) })
    for (let i = 0; i < 6; i += 1) await c.routed.call(c.node, 'pullRequests.list', {})
    expect(lines).toMatchObject([{ ms: 2_000 }, { ms: 2_000, unlogged: 4 }])
    lines.length = 0
    for (let i = 0; i < 2; i += 1) await c.routed.call(c.node, 'threads.rename', { threadId: 't1', name: 'New name' })
    expect(lines).toMatchObject([{ ms: 2_000 }, { ms: 2_000 }])
  })
})
