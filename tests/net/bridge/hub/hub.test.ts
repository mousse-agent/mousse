import { afterEach, expect, it, vi } from 'vitest'
import { NetError, newId } from '../../../../src/shared/net'
import { executeBridgeHubLocal } from '../../../../src/mms/bridge/hub'
import { fixture, cleanup, scriptTurns } from './fixture'
afterEach(cleanup)

it('recovers a lost post-effect response over actual TLS after caller SQLite restart using rpc.result only', async () => {
  const f = await fixture(),
    first = await f.connect(),
    id = newId('rpc'),
    alias = newId('rpc'),
    hub = f.hub()
  let executions = 0
  const dispatch = f.targetRpc.dispatch.bind(f.targetRpc)
  f.targetRpc.dispatch = async (...args) => {
    const result = await dispatch(...args)
    executions++
    first.transport.cut()
    return result
  }
  hub.prepare(
    f.targetNode,
    'threads.create',
    { name: 'Exactly one actual thread' },
    { id, idem: 'lost-create', deadlineMs: 2000 }
  )
  hub.prepare(
    f.targetNode,
    'threads.create',
    { name: 'Exactly one actual thread' },
    { id: alias, idem: 'lost-create', deadlineMs: 2000 }
  )
  await expect(hub.submit(alias)).rejects.toBeDefined()
  expect(hub.status(id).state).toBe('unknown')
  expect(f.mms.threads.listAllThreads()).toHaveLength(1)
  expect(executions).toBe(1)
  await f.restartCaller()
  expect(await f.hub().query(alias)).toMatchObject({
    thread: { name: 'Exactly one actual thread' }
  })
  expect(f.hub().status(alias)).toMatchObject({ original: id, state: 'completed' })
  expect(executions).toBe(1)
  expect(await f.hub().submit(alias)).toMatchObject({
    thread: { name: 'Exactly one actual thread' }
  })
  expect(executions).toBe(1)
  expect(f.mms.threads.listAllThreads()).toHaveLength(1)
})

it('enforces current same-user capabilities for cached results and denies invalid local DTOs before effects', async () => {
  const f = await fixture(['read'])
  await f.connect()
  expect(
    await executeBridgeHubLocal(f.hub(), 'bridge.hub.threads', { target: f.targetNode })
  // Thread lists carry the answering daemon's list version (#819), so a window can drop an older one.
  ).toEqual({ threads: [], version: { epoch: expect.any(String), seq: expect.any(Number) } })
  await expect(
    executeBridgeHubLocal(f.hub(), 'bridge.hub.send', {
      ref: { nodeId: f.targetNode, entityId: 'thread' },
      content: 'deny',
      options: { id: newId('rpc') }
    })
  ).rejects.toMatchObject({ code: 'forbidden' })
  await expect(
    executeBridgeHubLocal(f.hub(), 'bridge.hub.threads', {
      target: f.targetNode,
      provider: 'attacker'
    })
  ).rejects.toMatchObject({ code: 'bad_request' })
  const id = f.hub().prepare(f.targetNode, 'projects.list', {})
  await f.hub().submit(id)
  f.targetIdentity.revoke(f.callerNode)
  f.callerIdentity().acceptRoster(f.targetIdentity.roster()!, f.targetKeys.rootKey()!)
  await expect(f.hub().query(id)).rejects.toMatchObject({ code: 'revoked' })
  expect(f.mms.threads.listAllThreads()).toHaveLength(0)
})

it('cancels an admitted original request through its durable alias and bounds active requests', async () => {
  const f = await fixture()
  await f.connect()
  let runSignal: AbortSignal | undefined
  f.backend.run = async (_thread, _content, control) => {
    runSignal = control.signal
    await new Promise<void>((resolve) =>
      control.signal.addEventListener('abort', () => resolve(), { once: true })
    )
    throw new NetError('cancelled')
  }
  const id = newId('rpc'),
    alias = newId('rpc'),
    hub = f.hub()
  hub.prepare(
    f.targetNode,
    'orchestrator.send',
    { threadId: 'owned', content: 'prompt' },
    { id, idem: 'owned-run', deadlineMs: 3000 }
  )
  hub.prepare(
    f.targetNode,
    'orchestrator.send',
    { threadId: 'owned', content: 'prompt' },
    { id: alias, idem: 'owned-run', deadlineMs: 3000 }
  )
  const pending = hub.submit(id).catch((error) => error)
  await vi.waitFor(() => expect(runSignal).toBeDefined())
  await hub.cancel(alias)
  await vi.waitFor(() => expect(runSignal!.aborted).toBe(true))
  expect(await pending).toMatchObject({ code: 'cancelled' })
  await hub.drain()
  expect(hub.activeCount()).toBe(0)
  const unopened = newId('rpc')
  hub.prepare(f.targetNode, 'threads.create', { name: 'cancel-before-send' }, { id: unopened })
  await hub.cancel(unopened)
  await expect(hub.submit(unopened)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  expect(f.mms.threads.listAllThreads()).toHaveLength(0)
})

it('journals cancellation while offline so a reconnect cannot execute a previously prepared mutation', async () => {
  const f = await fixture()
  await f.connect()
  const id = f.hub().prepare(f.targetNode, 'threads.create', { name: 'offline cancellation' })
  f.caller().close()
  f.target().close()
  await expect(f.hub().cancel(id)).rejects.toMatchObject({ code: 'peer_offline' })
  expect(f.hub().status(id).state).toBe('cancelRequested')
  await f.connect()
  await expect(f.hub().submit(id)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  expect(f.mms.threads.listAllThreads()).toHaveLength(0)
})
