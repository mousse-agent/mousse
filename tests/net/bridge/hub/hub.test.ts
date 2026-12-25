import { afterEach, expect, it, vi } from 'vitest'
import { executeBridgeHubLocal } from '../../../../src/mms/bridge/hub'
import { newId } from '../../../../src/shared/net'
import type { BridgeDispatchInput } from '../../../../src/shared/bridge'
import { routedOwner } from '../routed/routedFixture'
import { callerHub, cleanup } from './fixture'
afterEach(cleanup)

/** A computer with its routed methods, and the requests of the one that calls it; `paired` false removes their pairing. */
async function pair() {
  const { f } = await routedOwner()
  const link = { paired: true }
  const requests = await callerHub({
    engine: { isEngine: (node) => link.paired && node === f.targetNode },
    client: () => f.caller()
  })
  return { f, link, ...requests }
}

it('recovers a lost post-effect response after the caller restarts, by asking for the result only', async () => {
  const { f, hub, restart } = await pair(),
    id = newId('rpc'),
    alias = newId('rpc')
  let executions = 0
  const dispatch = f.targetRpc.dispatch.bind(f.targetRpc)
  f.targetRpc.dispatch = async (...args) => {
    const result = await dispatch(...args)
    executions++
    f.cut()
    return result
  }
  for (const each of [id, alias])
    hub().prepare(
      f.targetNode,
      'threads.create',
      { name: 'Exactly one actual thread' },
      { id: each, idem: 'lost-create', deadlineMs: 2000 }
    )
  await expect(hub().submit(alias)).rejects.toBeDefined()
  expect(hub().status(id).state).toBe('unknown')
  expect(f.mms.threads.listAllThreads()).toHaveLength(1)
  expect(executions).toBe(1)
  await restart()
  await f.reconnect()
  expect(await hub().query(alias)).toMatchObject({
    thread: { name: 'Exactly one actual thread' }
  })
  expect(hub().status(alias)).toMatchObject({ original: id, state: 'completed' })
  expect(executions).toBe(1)
  expect(await hub().submit(alias)).toMatchObject({
    thread: { name: 'Exactly one actual thread' }
  })
  expect(executions).toBe(1)
  expect(f.mms.threads.listAllThreads()).toHaveLength(1)
})

it('sends a read whose reply was lost again, and reads anew each time it is asked for', async () => {
  const { f, hub, restart } = await pair(),
    id = newId('rpc')
  f.mms.threads.createThread('First')
  let reads = 0
  const dispatch = f.targetRpc.dispatch.bind(f.targetRpc)
  f.targetRpc.dispatch = async (...args) => {
    const result = await dispatch(...args)
    if (args[0] === 'routed.threads.list' && ++reads === 1) f.cut()
    return result
  }
  hub().prepare(f.targetNode, 'threads.list', {}, { id, deadlineMs: 2000 })
  await expect(hub().submit(id)).rejects.toBeDefined()
  expect(hub().status(id).state).toBe('unknown')
  await restart()
  await f.reconnect()
  expect(await hub().query(id)).toMatchObject({ threads: [{ name: 'First' }] })
  f.mms.threads.createThread('Second')
  expect(((await hub().submit(id)) as { threads: unknown[] }).threads).toHaveLength(2)
  expect(reads).toBe(3)
})

it('holds a request to what the device may do there, denies invalid local DTOs before effects, and keeps no result once the pairing is removed', async () => {
  const { f, link, hub } = await pair()
  f.policy.set(f.callerNode, { work: false })
  expect(
    await executeBridgeHubLocal(hub(), 'bridge.hub.threads', { target: f.targetNode })
  // Thread lists carry the answering daemon's list version (#819), so a window can drop an older one.
  ).toEqual({ threads: [], version: { epoch: expect.any(String), seq: expect.any(Number) } })
  await expect(
    executeBridgeHubLocal(hub(), 'bridge.hub.send', {
      ref: { nodeId: f.targetNode, entityId: 'thread' },
      content: 'deny',
      options: { id: newId('rpc') }
    })
  ).rejects.toMatchObject({ code: 'policy_denied', details: { reason: 'work_off' } })
  await expect(
    executeBridgeHubLocal(hub(), 'bridge.hub.threads', {
      target: f.targetNode,
      provider: 'attacker'
    })
  ).rejects.toMatchObject({ code: 'bad_request' })
  const id = hub().prepare(f.targetNode, 'projects.list', {})
  await hub().submit(id)
  link.paired = false
  await expect(hub().query(id)).rejects.toMatchObject({ code: 'disabled' })
  expect(f.mms.threads.listAllThreads()).toHaveLength(0)
})

it('cancels an admitted original request through its durable alias and bounds active requests', async () => {
  const { f, hub } = await pair()
  let runSignal: AbortSignal | undefined
  f.targetRpc.register({
    method: 'bridge.dispatch',
    capability: 'write',
    mutating: true,
    handle: async (_params, context) => {
      runSignal = context.signal
      await new Promise<void>((resolve) =>
        context.signal.addEventListener('abort', () => resolve(), { once: true })
      )
      throw new Error('cancelled')
    }
  })
  const input: BridgeDispatchInput = {
    repoId: `repo_${'a'.repeat(64)}`,
    baseCommit: 'a'.repeat(40),
    agent: 'fixture',
    prompt: 'prompt',
    limits: { maxTurns: 1, maxToolCalls: 2, maxElapsedMs: 1000 }
  }
  const id = newId('rpc'),
    alias = newId('rpc')
  for (const each of [id, alias])
    hub().prepare(f.targetNode, 'bridge.dispatch', input, { id: each, idem: 'owned-run', deadlineMs: 3000 })
  const pending = hub().submit(id).catch((error) => error)
  await vi.waitFor(() => expect(runSignal).toBeDefined())
  await hub().cancel(alias)
  await vi.waitFor(() => expect(runSignal!.aborted).toBe(true))
  expect(await pending).toMatchObject({ code: 'cancelled' })
  await hub().drain()
  expect(hub().activeCount()).toBe(0)
  const unopened = newId('rpc')
  hub().prepare(f.targetNode, 'threads.create', { name: 'cancel-before-send' }, { id: unopened })
  await hub().cancel(unopened)
  await expect(hub().submit(unopened)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  expect(f.mms.threads.listAllThreads()).toHaveLength(0)
})

it('journals cancellation while offline so a reconnect cannot execute a previously prepared mutation', async () => {
  const { f, hub } = await pair()
  const id = hub().prepare(f.targetNode, 'threads.create', { name: 'offline cancellation' })
  f.cut()
  await expect(hub().cancel(id)).rejects.toMatchObject({ code: 'peer_offline' })
  expect(hub().status(id).state).toBe('cancelRequested')
  await f.reconnect()
  await expect(hub().submit(id)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  expect(f.mms.threads.listAllThreads()).toHaveLength(0)
})
