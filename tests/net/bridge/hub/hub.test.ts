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

it('delivers the first turn of a remote thread when the hub attaches after the send has started', async () => {
  const f = await fixture()
  // The turn runs on the profile's default model, a pi instance over a scripted adapter.
  f.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture' } })
  scriptTurns(f.mms, async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    return 'first reply'
  })
  const adapter = f.makeAdapter()
  await f.connect(adapter.store)
  const created = (await executeBridgeHubLocal(f.hub(), 'bridge.hub.create', {
      target: f.targetNode,
      name: 'Attach after'
    })) as { thread: { id: string } },
    ref = { nodeId: f.targetNode, entityId: created.thread.id },
    updates: any[] = [],
    errors: string[] = []
  const sending = executeBridgeHubLocal(f.hub(), 'bridge.hub.send', {
    ref,
    content: 'Hello from the first turn',
    options: { id: newId('rpc') }
  })
  await executeBridgeHubLocal(
    f.hub(),
    'bridge.hub.attach',
    { ref },
    {
      owner: 'trusted-gui-connection',
      thread: (event: unknown) => updates.push(event),
      error: (_ref: unknown, code: string) => errors.push(code)
    }
  )
  await vi.waitFor(() =>
    expect(updates.some((event) => event.update?.kind === 'snapshot')).toBe(true)
  )
  const before = 0
  const text = () => JSON.stringify(updates.slice(before))
  await vi.waitFor(() => expect(text()).toContain('Hello from the first turn'))
  await vi.waitFor(() => expect(text()).toContain('first reply'), { timeout: 5000 })
  await sending
  expect(errors).toEqual([])
})

it('keeps GUI and CLI attachment ownership separate across detach and authenticated reconnect', async () => {
  const f = await fixture(),
    thread = f.mms.threads.createThread('Shared display'),
    adapter = f.makeAdapter()
  await f.connect(adapter.store)
  const ref = { nodeId: f.targetNode, entityId: thread.id },
    gui: unknown[] = [],
    cli: unknown[] = [],
    errors: string[] = []
  const guiEvents = {
      owner: 'trusted-gui-connection',
      thread: (event: unknown) => gui.push(event),
      error: (_ref: unknown, code: string) => errors.push(code)
    },
    cliEvents = {
      owner: 'trusted-cli-connection',
      thread: (event: unknown) => cli.push(event),
      error: (_ref: unknown, code: string) => errors.push(code)
    }
  await executeBridgeHubLocal(f.hub(), 'bridge.hub.attach', { ref }, guiEvents)
  await vi.waitFor(() => expect(gui.length).toBeGreaterThan(0))
  await executeBridgeHubLocal(f.hub(), 'bridge.hub.attach', { ref }, cliEvents)
  expect(cli.length).toBeGreaterThan(0)
  await executeBridgeHubLocal(f.hub(), 'bridge.hub.detach', { ref }, cliEvents)
  const cliCount = cli.length,
    guiCount = gui.length
  f.mms.orchestrator.enqueueForThread(thread.id, { content: 'Only GUI remains' })
  await vi.waitFor(() => expect(gui.length).toBeGreaterThan(guiCount))
  expect(cli).toHaveLength(cliCount)
  f.caller().close()
  f.target().close()
  const fresh = f.makeAdapter()
  await f.connect(fresh.store)
  await f.hub().reconnect(f.targetNode)
  await vi.waitFor(() => expect(f.callerStore().cursor(fresh.activate(thread.id).id).epoch).toBe(2))
  expect(errors).toEqual([])
  f.hub().detachOwner(guiEvents.owner)
  const stopped = gui.length
  f.mms.orchestrator.enqueueForThread(thread.id, { content: 'Detached GUI' })
  await new Promise((resolve) => setImmediate(resolve))
  expect(gui).toHaveLength(stopped)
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
