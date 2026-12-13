/**
 * A Bridge Hub request to another computer on the engine link (the CLI's `bridge` commands, usage and storage, open
 * project, composer options, dispatch) goes through the one call path: the computer's status gates it as it gates a
 * routed call, and an error on the way is told with the same kind. Connecting, it waits for the status to change and
 * goes once online; offline, outdated or refusing, it fails at once with that kind and nothing is sent; a link lost
 * mid-request is "offline" for that computer, not a bare Net code. The window and the CLI get the kind, the computer
 * named in the details.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import { NET_LOCAL_CAPABILITY } from '../../../../src/shared/net/local'
import { computerFailureKind } from '../../../../src/shared/bridge/computerErrors'
import type { ComputerStatus, ComputerStatusKind } from '../../../../src/shared/netEngine/computerStatus'
import { executeBridgeHubLocal } from '../../../../src/mms/bridge/hub'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { registerBridgeMethods } from '../../../../src/mms/bridge/registerMethods'
import { DomainHandlerRegistry, type HandlerContext } from '../../../../src/mms/protocol/domainRegistry'
import type { BridgeClient } from '../../../../src/mms/bridge/peers'
import type { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { bridgeCliFailure } from '../../../../src/cli/commands/bridge'
import { failureJson } from '../../../../src/cli/output'
import { busyError } from '../../../../src/shared/net/busy'
import { fixture, cleanup } from './fixture'

afterEach(cleanup)

const statusOf = (kind: ComputerStatusKind): ComputerStatus =>
  ({
    kind,
    since: 0,
    revision: 1,
    lastSeenAt: undefined,
    links: { out: kind === 'online' ? 'ready' : 'down', in: false },
    facts: { calls: true, accepted: kind !== 'denied' },
    ...(kind === 'update' ? { side: 'here' } : {})
  }) as ComputerStatus

/**
 * A Hub whose target is an engine pairing with status `kind`, reached through a `RoutedClient` as the app wires it.
 * `answer` is what the pairing's link does with a request.
 */
async function engineHub(kind: ComputerStatusKind, answer: (method: string) => Promise<unknown> = async () => ({ ok: true, result: { projects: [] } })) {
  let current = kind
  let heard: Array<() => void> = []
  const sent: string[] = []
  const link = {
    state: () => 'open',
    rpc: async (method: string) => {
      sent.push(method)
      return answer(method)
    },
    rpcResult: async () => ({ ok: true, result: {} }),
    rpcCancel: async () => undefined
  } as unknown as BridgeClient
  const stop = new AbortController()
  let target = '' as NodeId
  const routed = new RoutedClient({
    session: () => {
      if (current !== 'online') throw new NetError('peer_offline')
      return link
    },
    status: () => statusOf(current),
    changed: (_node, signal) =>
      new Promise<void>((resolve) => {
        heard.push(resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    computer: (node) => ({ node, name: 'ANIMATRIX' }),
    signal: stop.signal,
    // Only a change of the status ends a wait here.
    delay: (_ms, signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  const f = await fixture(['read', 'chat', 'write'], undefined, {
    client: () => link,
    engine: {
      isEngine: (node) => node === target,
      bind: () => undefined,
      verifyStream: () => undefined,
      reach: (node, signal) => routed.reach(node, signal),
      explain: (error, node, method) => routed.explain(error, node, method)
    }
  })
  await f.connect()
  target = f.targetNode
  return {
    f,
    target,
    sent,
    heardCount: () => heard.length,
    becomes: (next: ComputerStatusKind) => {
      current = next
      for (const resolve of heard.splice(0)) resolve()
    },
    close: () => stop.abort()
  }
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (caught: unknown) => caught as { code?: string; message?: string; details?: Record<string, unknown> })

describe('a Hub request to a computer whose connection is coming up', () => {
  it('waits for its status to change, sending nothing, and goes once it is online', async () => {
    const h = await engineHub('connecting')
    const listed = executeBridgeHubLocal(h.f.hub(), 'bridge.hub.projects', { target: h.target })
    await expect.poll(() => h.heardCount()).toBe(1)
    expect(h.sent).toEqual([])
    h.becomes('online')
    await expect(listed).resolves.toEqual({ projects: [] })
    expect(h.sent).toEqual(['routed.projects.list'])
  })

  it('waits the same way for a journaled request (open project)', async () => {
    const h = await engineHub('connecting', async () => ({ ok: true, result: { ok: true, project: { id: 'p1', path: '/x' } } }))
    const opened = executeBridgeHubLocal(h.f.hub(), 'bridge.hub.openProject', { target: h.target, path: '/x', options: { id: newId('rpc') } })
    await expect.poll(() => h.heardCount()).toBe(1)
    expect(h.sent).toEqual([])
    h.becomes('online')
    await expect(opened).resolves.toMatchObject({ ok: true, project: { id: 'p1' } })
  })

  it('fails with the new status when it turns offline, sending nothing', async () => {
    const h = await engineHub('connecting')
    const listed = failure(executeBridgeHubLocal(h.f.hub(), 'bridge.hub.projects', { target: h.target }))
    await expect.poll(() => h.heardCount()).toBe(1)
    h.becomes('offline')
    expect(await listed).toMatchObject({ code: 'computer_offline', details: { node: h.target, name: 'ANIMATRIX' } })
    expect(h.sent).toEqual([])
  })
})

describe('a Hub request to a computer whose status is not callable', () => {
  it.each([
    ['offline', 'computer_offline', 'offline'],
    ['update', 'computer_needs_update', 'update'],
    ['denied', 'computer_forbidden', 'denied']
  ] as const)('fails at once when %s with that kind, and sends nothing', async (kind, code, failureKind) => {
    const h = await engineHub(kind)
    for (const request of [
      executeBridgeHubLocal(h.f.hub(), 'bridge.hub.projects', { target: h.target }),
      executeBridgeHubLocal(h.f.hub(), 'bridge.hub.openProject', { target: h.target, path: '/x', options: { id: newId('rpc') } })
    ]) {
      const error = await failure(request)
      expect(error?.code).toBe(code)
      expect(computerFailureKind(error)).toBe(failureKind)
    }
    expect(h.sent).toEqual([])
    expect(h.heardCount()).toBe(0)
  })
})

describe('a Hub request whose link is lost on the way', () => {
  it('is offline for that computer, not a bare Net code', async () => {
    const h = await engineHub('online', async () => {
      throw new NetError('peer_offline')
    })
    const error = await failure(executeBridgeHubLocal(h.f.hub(), 'bridge.hub.projects', { target: h.target }))
    expect(error).toMatchObject({ code: 'computer_offline', details: { node: h.target, name: 'ANIMATRIX' } })
  })

  it('keeps a refusal the other computer worded as its own words', async () => {
    const h = await engineHub('online', async () => ({ ok: false, error: { code: 'not_found', message: 'That folder does not exist on this computer.' } }))
    const error = await failure(executeBridgeHubLocal(h.f.hub(), 'bridge.hub.openProject', { target: h.target, path: '/x' }))
    expect(error).toBeInstanceOf(NetError)
    expect(error?.message).toBe('That folder does not exist on this computer.')
  })
})

describe('what the window and the CLI are told', () => {
  function bridgeMethods(hub: unknown) {
    const registry = new DomainHandlerRegistry()
    const service = { bridgeOn: () => true, hub } as unknown as BridgeProfileService
    registerBridgeMethods(registry, () => service)
    const context = {
      connection: { id: 'c1', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set([NET_LOCAL_CAPABILITY]) }
    } as unknown as HandlerContext
    return (method: string, params: unknown) => registry.dispatch(context, method, params)
  }

  it('gets the kind, the computer in the details and words naming it', async () => {
    const h = await engineHub('update')
    const error = await failure(bridgeMethods(h.f.hub())('bridge.hub.projects', { target: h.target }))
    expect(error).toMatchObject({
      code: 'computer_needs_update',
      message: 'Update Mousse here to use ANIMATRIX.',
      details: { node: h.target, name: 'ANIMATRIX' }
    })
  })

  it('the CLI prints the kind and the words naming the computer, not an internal error', async () => {
    const h = await engineHub('offline')
    const error = await failure(bridgeMethods(h.f.hub())('bridge.hub.projects', { target: h.target }))
    expect(bridgeCliFailure(error)).toEqual({ code: 'computer_offline', error: 'ANIMATRIX is offline.', exitCode: 1 })
  })

  it('the CLI prints which limit refused a busy request, its value and which computer refused', async () => {
    // What the link answers when the other computer refused the call by its own limit (`fromWireError`).
    const h = await engineHub('online', async () => {
      throw busyError({ limit: 'routedLargeReadsPerCaller', value: 2, side: 'other_computer' })
    })
    const error = await failure(bridgeMethods(h.f.hub())('bridge.hub.projects', { target: h.target }))
    const printed = JSON.parse(failureJson(bridgeCliFailure(error), error)) as Record<string, unknown>
    expect(printed).toMatchObject({
      code: 'rate_limited',
      error: 'ANIMATRIX is busy. Try again in a moment.',
      details: { limit: 'routedLargeReadsPerCaller', value: 2, side: 'other_computer' }
    })
  })

  it("still gets this computer's own Net errors with their fixed words", async () => {
    const h = await engineHub('online')
    const error = await failure(bridgeMethods(h.f.hub())('bridge.hub.result', { id: newId('rpc') }))
    expect(error?.code).toBe('bad_request')
  })
})
