/**
 * Updating another computer (`net.update.there`) and opening an editor connection to it go through its one status, as
 * every routed call does (`RoutedClient.reach`). Connecting, they wait for the status to change and go once it is online.
 * Offline, cut off for its version, or no longer letting this computer in, they fail at once with that kind and the
 * computer's name, and nothing is sent. A computer cut off for its version is not updated over the link: no step
 * reaches it (its row offers SSH or updating it there). An editor refusal keeps the tunnel's fixed words.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoutedClient } from '../../src/mms/bridge/routed/RoutedClient'
import { NetEngineService } from '../../src/mms/netEngine/NetEngineService'
import { reachForEditor } from '../../src/mms/netEngine/gatedCalls'
import { TunnelError } from '../../src/mms/net/editor/tunnel'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { computerFailureKind } from '../../src/shared/bridge/computerErrors'
import { NetError, type NodeId } from '../../src/shared/net'
import type { ComputerStatus, ComputerStatusKind } from '../../src/shared/netEngine/computerStatus'
import type { UpdateThereParams } from '../../src/mms/updates/askUpdate'

const node = 'nod_0123456789abcdefghjkmnpqrs' as NodeId

afterEach(() => vi.useRealTimers())

const statusOf = (kind: ComputerStatusKind): ComputerStatus =>
  ({
    kind,
    since: 0,
    revision: 1,
    lastSeenAt: undefined,
    links: { out: kind === 'online' ? 'ready' : 'down', in: false },
    facts: { calls: true, accepted: kind !== 'denied' },
    ...(kind === 'update' ? { side: 'there' } : {})
  }) as ComputerStatus

/**
 * A pairing whose status is `kind`, behind an engine service wired as the app wires it (the router's `RoutedClient` is
 * the gate). Its link is there only while the status is online; `answer` is what it does with a request. Only a change
 * of the status ends a wait, unless `deadlines` lets the connect wait run out (the clock moves on at once).
 */
function computer(kind: ComputerStatusKind, options: { deadlines?: boolean; answer?: (method: string) => Promise<unknown> } = {}) {
  let current = kind
  const sent: string[] = []
  let heard: Array<() => void> = []
  vi.useFakeTimers({ toFake: ['Date'] })
  const link = {
    state: () => 'open',
    rpc: async (method: string) => {
      sent.push(method)
      return options.answer ? options.answer(method) : { job: 'job-1', phase: 'preparing', percent: 0, runningTurns: 0 }
    }
  }
  const routed = new RoutedClient({
    session: () => {
      if (current !== 'online') throw new NetError('peer_offline')
      return link as never
    },
    status: () => statusOf(current),
    changed: (_node, signal) =>
      new Promise<void>((resolve) => {
        heard.push(resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal,
    delay: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (!options.deadlines) return signal.addEventListener('abort', () => resolve(), { once: true })
        setImmediate(() => {
          if (!signal.aborted) vi.setSystemTime(Date.now() + ms)
          resolve()
        })
      })
  })
  const engine = new NetEngineService({
    profileDir: 'unused',
    profileId: 'p1',
    net: { onSetAside: () => undefined } as never,
    bridge: () => ({ router: { client: routed } }) as never
  })
  return {
    engine,
    routed,
    sent,
    heardCount: () => heard.length,
    becomes: (next: ComputerStatusKind) => {
      current = next
      for (const resolve of heard.splice(0)) resolve()
    }
  }
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (caught: unknown) => caught as Error & { code?: string; details?: Record<string, unknown> })
const prepare: UpdateThereParams = { node, step: 'prepare', version: '1.2.3' }

describe('updating another computer (net.update.there)', () => {
  it('waits while its connection comes up, then sends the step once it is online', async () => {
    const c = computer('connecting')
    const step = c.engine.updateThere(prepare)
    await vi.waitFor(() => expect(c.heardCount()).toBe(1))
    expect(c.sent).toEqual([])
    c.becomes('online')
    await expect(step).resolves.toMatchObject({ job: 'job-1', phase: 'preparing' })
    expect(c.sent).toEqual(['update.prepare'])
  })

  it('is "still connecting", naming the computer, when the connection is not up after the wait', async () => {
    const c = computer('connecting', { deadlines: true })
    const started = Date.now()
    const error = await failure(c.engine.updateThere(prepare))
    expect(computerFailureKind(error)).toBe('connecting')
    expect(error?.details?.name).toBe('ANIMATRIX')
    expect(Date.now() - started).toBeGreaterThanOrEqual(engineLimits().connectWaitMs)
    expect(c.sent).toEqual([])
  })

  // Each kind a step cannot go to, and every step: refused before anything is sent, with the kind and the name.
  const refused: Array<[ComputerStatusKind, string]> = [
    ['offline', 'offline'],
    ['update', 'update'],
    ['denied', 'denied']
  ]
  const steps: UpdateThereParams[] = [
    { node, step: 'version' },
    { node, step: 'refresh' },
    prepare,
    { node, step: 'status', job: 'job-1' },
    { node, step: 'install', job: 'job-1', runningTurns: 0 },
    { node, step: 'cancel', job: 'job-1' }
  ]
  for (const [status, kind] of refused)
    for (const params of steps)
      it(`refuses ${params.step} to a computer that is ${status}, sending nothing`, async () => {
        const c = computer(status)
        const error = await failure(c.engine.updateThere(params))
        expect(computerFailureKind(error)).toBe(kind)
        expect(error?.details?.name).toBe('ANIMATRIX')
        expect(c.sent).toEqual([])
      })

  it('says the computer went offline, by name, when its link is lost during a step', async () => {
    const c = computer('online', {
      answer: async () => {
        throw new NetError('peer_offline')
      }
    })
    const error = await failure(c.engine.updateThere({ node, step: 'status', job: 'job-1' }))
    expect(error?.code).toBe('computer_offline')
    expect(error?.details?.name).toBe('ANIMATRIX')
  })

  it('still answers a Full control refusal as a failed status the window words', async () => {
    const c = computer('online', {
      answer: async () => {
        throw new NetError('forbidden')
      }
    })
    await expect(c.engine.updateThere(prepare)).resolves.toMatchObject({ phase: 'failed', error: 'forbidden' })
  })
})

describe('an editor connection to another computer', () => {
  it('waits while its connection comes up, then goes on once it is online', async () => {
    const c = computer('connecting')
    let done = false
    const reached = reachForEditor(c.routed, node).then(() => {
      done = true
    })
    await vi.waitFor(() => expect(c.heardCount()).toBe(1))
    expect(done).toBe(false)
    c.becomes('online')
    await reached
    expect(done).toBe(true)
  })

  // The tunnel word each refused kind becomes (what the window's editor flow reads a refused routed call as), and the
  // words the person reads, with the computer's name.
  const refusals: Array<{ status: ComputerStatusKind; deadlines?: boolean; reason: string; words: RegExp }> = [
    { status: 'connecting', deadlines: true, reason: 'offline', words: /ANIMATRIX is still connecting/ },
    { status: 'offline', reason: 'offline', words: /ANIMATRIX is offline/ },
    { status: 'update', reason: 'unsupported', words: /ANIMATRIX needs a Mousse update/ },
    { status: 'denied', reason: 'blocked', words: /ANIMATRIX refused this device/ }
  ]
  for (const row of refusals)
    it(`is refused as ${row.reason} when the computer is ${row.status}${row.deadlines ? ' after the wait' : ''}`, async () => {
      const c = computer(row.status, { deadlines: row.deadlines })
      const error = await failure(reachForEditor(c.routed, node))
      expect(error).toBeInstanceOf(TunnelError)
      expect((error as TunnelError).reason).toBe(row.reason)
      expect(error?.message).toMatch(row.words)
      expect(c.sent).toEqual([])
    })
})
