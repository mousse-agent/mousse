import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { FileBlobStore } from '../../../../src/mms/net/store/blobs'
import { SqliteExecutionLedger } from '../../../../src/mms/net/store/executions'
import { DurableRpcDispatcher } from '../../../../src/mms/net/sync/rpcDispatcher'
import { NetSyncSession } from '../../../../src/mms/net/sync/session'
import { NodeStreamAuthority } from '../../../../src/mms/net/sync/nodeAuthority'
import { openSecureChannel } from '../../../../src/mms/net/link/secureChannel'
import { fingerprint } from '../../../../src/mms/net/link/selfSignedCert'
import type { Clock, StreamStore } from '../../../../src/mms/net/contracts'
import { systemClock } from '../../../../src/mms/net/clock'
import { RemoteApi, MmsRemoteBackend, ThreadStreamAdapter, type ThreadSourceEvent, type ThreadSourcePort } from '../../../../src/mms/bridge/remote'
import { newId, type NodeDelegation } from '../../../../src/shared/net'
import { memoryPair } from '../../harness/MemoryTransport'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { PI, piAdapter } from '../../../run/phase6Fixture'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../../../src/mms/queue/ThreadExecutionLease'

const resources: Array<() => void | Promise<void>> = [],
  paths: string[] = []
afterEach(async () => {
  for (const dispose of resources.splice(0).reverse()) await dispose()
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true })
})
function temp() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bridge-q-')))
  paths.push(path)
  return path
}

async function setup(caps: NodeDelegation['caps'] = ['read', 'chat', 'write'], homeDir = temp()) {
  const mms = await MousseMainService.create({ homeDir, headless: true, ownerKind: 'test' })
  await mms.start()
  resources.push(() => mms.stop())
  const aPath = mms.getProfileHomeDir(),
    bPath = temp(),
    aDb = new NetDatabase({ profileDir: aPath }),
    bDb = new NetDatabase({ profileDir: bPath })
  resources.push(
    () => aDb.close(),
    () => bDb.close()
  )
  const aKeys = new FileKeyStore(aPath),
    bKeys = new FileKeyStore(bPath),
    aIdentity = new NetIdentityService({
      database: aDb.database,
      keys: aKeys,
      clock: systemClock,
      coordinator: aDb
    })
  await aIdentity.bootstrapAuthority('Bridge source')
  await bKeys.initialize({ asAuthority: false })
  const node = newId('node'),
    user = aIdentity.self()!.user
  aIdentity.issueNodeDelegation({ node, keys: bKeys.nodeKeys(), name: 'Phone', caps })
  const bIdentity = new NetIdentityService({
    database: bDb.database,
    keys: bKeys,
    clock: systemClock,
    coordinator: bDb,
    self: { user, node }
  })
  bIdentity.pinUser(user, aKeys.rootKey()!)
  bIdentity.acceptRoster(aIdentity.roster()!, aKeys.rootKey()!)
  const aStore = new SqliteStreamStore(aDb),
    bStore = new SqliteStreamStore(bDb),
    aBlobs = new FileBlobStore(aDb)
  resources.push(
    () => aStore.close(),
    () => bStore.close(),
    () => aBlobs.close()
  )
  const dispatcher = new DurableRpcDispatcher({
      db: aDb,
      executions: new SqliteExecutionLedger(aDb),
      identity: aIdentity,
      clock: systemClock
    }),
    api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
  api.register(dispatcher)
  resources.push(() => api.close())
  async function connect(
    store: StreamStore = aStore,
    presence = false,
    latestDeltas?: ConstructorParameters<typeof NetSyncSession>[0]['latestDeltas']
  ) {
    const transport = memoryPair(),
      [aChannel, bChannel] = await Promise.all([
        openSecureChannel(transport.b, {
          role: 'server',
          credentials: aKeys.tlsCredentials(),
          deadlineMs: 2000
        }),
        openSecureChannel(transport.a, {
          role: 'client',
          credentials: bKeys.tlsCredentials(),
          expectedPeerFingerprint: fingerprint(
            Buffer.from(aKeys.nodeKeys().transport, 'base64url')
          ),
          deadlineMs: 2000
        })
      ])
    const a = new NetSyncSession({
        channel: aChannel,
        identity: aIdentity,
        store,
        authority: new NodeStreamAuthority(aIdentity, store, aBlobs, systemClock),
        blobs: aBlobs,
        rpc: dispatcher,
        capabilities: ['streams.v1', 'rpc.v1', 'blobs.v1', 'presence.v1'],
        verifyPresence: () => false,
        ...(latestDeltas ? { latestDeltas } : {})
      }),
      b = new NetSyncSession({
        channel: bChannel,
        identity: bIdentity,
        store: bStore,
        capabilities: [
          'streams.v1',
          'rpc.v1',
          'blobs.v1',
          ...(presence ? ['presence.v1' as const] : [])
        ],
        ...(presence ? { verifyPresence: () => false } : {})
      })
    resources.push(
      () => a.close(),
      () => b.close(),
      () => transport.cut()
    )
    await Promise.all([a.opened, b.opened])
    return { a, b }
  }
  return { mms, aDb, aStore, bStore, aKeys, aIdentity, connect, dispatcher }
}

/** A clock whose timers run only when the test flushes them. */
function manualClock(): Clock & { flush(): void; pending(): number } {
  let timers: Array<{ run: () => void; cancelled: boolean }> = []
  return {
    now: () => Date.now(),
    monotonic: () => performance.now(),
    setTimeout(callback) {
      const timer = { run: callback, cancelled: false }
      timers.push(timer)
      return { cancel: () => (timer.cancelled = true) }
    },
    flush() {
      const due = timers
      timers = []
      for (const timer of due) if (!timer.cancelled) timer.run()
    },
    pending: () => timers.filter((timer) => !timer.cancelled).length
  }
}

const rpc = (idem?: string) => ({ id: newId('rpc'), deadlineMs: 2000, ...(idem ? { idem } : {}) })

describe('remote pending questions', () => {
  it('lists, answers and dismisses only questions that belong to the named thread', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Asks'),
      other = p.mms.threads.createThread('Other')
    const answered = p.mms.questions.requestAnswers(
      [{ id: 'q1', prompt: 'Pick one', options: [{ id: 'a', label: 'Alpha' }] }],
      thread.id
    )
    const { pending } = (await b.rpc(
      'orchestrator.pendingQuestions',
      { threadId: thread.id },
      rpc()
    )) as { pending: Array<{ requestId: string; threadId: string }> }
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ threadId: thread.id, questions: [{ id: 'q1' }] })
    const requestId = pending[0].requestId
    expect(await b.rpc('orchestrator.pendingQuestions', { threadId: other.id }, rpc())).toEqual({
      pending: []
    })
    // Naming another thread never settles the question.
    expect(
      await b.rpc(
        'orchestrator.answerQuestions',
        { threadId: other.id, requestId, answers: { q1: 'a' } },
        rpc('wrong-thread')
      )
    ).toEqual({ ok: false })
    expect(
      await b.rpc(
        'orchestrator.dismissQuestions',
        { threadId: other.id, requestId },
        rpc('wrong-thread-dismiss')
      )
    ).toEqual({ ok: false })
    expect(p.mms.questions.getPending(requestId)).not.toBeNull()
    for (const answers of [
      [],
      { q1: 5 },
      { q1: ['x'.repeat(1025)] },
      Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['k' + i, 'v']))
    ])
      await expect(
        b.rpc(
          'orchestrator.answerQuestions',
          { threadId: thread.id, requestId, answers },
          rpc('bad-' + newId('rpc'))
        )
      ).rejects.toMatchObject({ code: 'bad_request' })
    expect(
      await b.rpc(
        'orchestrator.answerQuestions',
        { threadId: thread.id, requestId, answers: { q1: 'a' } },
        rpc('answer')
      )
    ).toEqual({ ok: true })
    await expect(answered).resolves.toEqual({ q1: 'a' })
    expect(
      p.mms.orchestrator
        .getMessages(thread.id)
        .some((message) => message.role === 'user' && message.content.includes('Alpha'))
    ).toBe(true)

    const dismissed = p.mms.questions
      .requestAnswers([{ id: 'q2', prompt: 'Again?', options: [] }], thread.id)
      .then(
        () => 'answered',
        (error: Error) => error.message
      )
    const next = p.mms.questions.listPendingForThread(thread.id)[0].requestId
    expect(
      await b.rpc(
        'orchestrator.dismissQuestions',
        { threadId: thread.id, requestId: next },
        rpc('dismiss')
      )
    ).toEqual({ ok: true })
    await expect(dismissed).resolves.toMatch(/dismissed/)
  })

  it('lets a read-only phone see questions but not answer them', async () => {
    const p = await setup(['read']),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Read only')
    void p.mms.questions
      .requestAnswers([{ id: 'q', prompt: 'Yes?', options: [] }], thread.id)
      .catch(() => undefined)
    const requestId = p.mms.questions.listPendingForThread(thread.id)[0].requestId
    expect(
      await b.rpc('orchestrator.pendingQuestions', { threadId: thread.id }, rpc())
    ).toMatchObject({ pending: [{ requestId }] })
    for (const [method, params] of [
      ['orchestrator.answerQuestions', { threadId: thread.id, requestId, answers: { q: 'y' } }],
      ['orchestrator.dismissQuestions', { threadId: thread.id, requestId }]
    ] as const)
      await expect(b.rpc(method, params, rpc('denied-' + method))).rejects.toMatchObject({
        code: 'forbidden'
      })
    expect(p.mms.questions.getPending(requestId)).not.toBeNull()
  })
})

describe('remote approval requests (SPEC §17)', () => {
  const question = [{ id: 'permission', prompt: 'Allow Claude Code to run a command (Bash)?\nnpm test', options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }] }]
  const tag = {
    action: 'command' as const,
    permissionKey: 'claude:command',
    options: [{ id: 'allow', decision: 'allow' as const, scope: 'once' as const }, { id: 'reject', decision: 'reject' as const }],
    tool: { name: 'Bash', input: { command: 'npm test' } }
  }
  const ask = (mms: MousseMainService, threadId: string) => {
    const outcome = mms.questions.requestAnswers(question, threadId, { approval: tag }).then((value) => value, (error: Error) => error.message)
    return { outcome, requestId: mms.questions.listPendingForThread(threadId)[0]!.requestId }
  }
  const answer = (b: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['connect']>>['b'], threadId: string, requestId: string, answers: Record<string, string>, idem = 'a-' + newId('rpc')) =>
    b.rpc('orchestrator.answerQuestions', { threadId, requestId, answers }, rpc(idem))

  it('a phone\'s message while a request waits never answers it: the request stays pending and listed for the phone', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Waits'),
      { outcome, requestId } = ask(p.mms, thread.id)
    // Any turn in this fixture uses the scripted adapter.
    const pi = piAdapter(() => 'ok')
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    p.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture' } })
    let settled = false
    void outcome.then(() => { settled = true })
    await b.rpc('orchestrator.send', { threadId: thread.id, content: 'no, skip it' }, rpc('phone-send'))
    const { pending } = (await b.rpc('orchestrator.pendingQuestions', { threadId: thread.id }, rpc())) as { pending: Array<{ requestId: string }> }
    expect(pending).toEqual([expect.objectContaining({ requestId })])
    expect(p.mms.runEngine.approvals.get(requestId)).toMatchObject({ status: 'pending', decision: null })
    expect(settled).toBe(false)
  }, 60_000)

  it('holds a steer while a turn started by the phone waits for an answer', async () => {
    const p = await setup()
    const { b } = await p.connect()
    const thread = p.mms.threads.createThread('Remote turn with a card')
    const asked = Promise.withResolvers<string>()
    const received: string[] = []
    const pi = piAdapter(() => 'ok', { humanSteerMode: 'native', interrupt: true })
    const start = pi.startTurn.bind(pi)
    pi.startTurn = async (input, sink, { delivery, ...control }, host) => {
      const { outcome, requestId } = ask(p.mms, thread.id)
      const unregister = delivery.register({
        offer: (batch) => {
          received.push(batch.text)
          delivery.consumed(batch.token)
        }
      })
      try {
        asked.resolve(requestId)
        await outcome
        await delivery.atBoundary()
        return await start(input, sink, { delivery, ...control }, host)
      } finally {
        unregister()
      }
    }
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    p.mms.orchestrator.setThreadModelOverride(thread.id, PI)
    const send = { ...rpc('start-phone-turn'), deadlineMs: 15_000 }
    const sending = b.rpc('orchestrator.send', { threadId: thread.id, content: 'Start a scripted turn' }, send)
    try {
      const requestId = await Promise.race([asked.promise, sending.then(() => { throw new Error('Turn ended before asking') })])
      const text = 'Send this after the card'
      expect(await b.rpc('orchestrator.steer', { threadId: thread.id, run: send.id, text }, rpc('steer-while-waiting'))).toMatchObject({ ok: true })
      expect(received).toEqual([])
      expect(p.mms.questions.getPending(requestId)).not.toBeNull()
      expect(await answer(b, thread.id, requestId, { permission: 'reject' })).toMatchObject({ ok: true })
      expect(await sending).toMatchObject({ text: 'ok' })
      expect(received).toEqual([text])
    } finally {
      p.mms.questions.dismissAllForThread(thread.id)
      await sending.catch(() => undefined)
    }
  }, 60_000)

  async function restartWithApproval() {
    const homeDir = temp()
    const first = await MousseMainService.create({ homeDir, headless: true, ownerKind: 'test' })
    await first.start()
    const thread = first.threads.createThread('Restored approval')
    let requestId: string
    try {
      first.orchestrator.setThreadModelOverride(thread.id, PI)
      const run = await first.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'before-restart', source: 'gui' })
      if (run.status !== 'accepted') throw new Error('Could not start the scripted run')
      first.runEngine.markStarting(run.runId)
      first.runEngine.markRunning(run.runId)
      first.runEngine.recordExecutionBinding(run.runId, {
        instanceId: PI.instanceId, driver: 'pi', accountGeneration: 0, homeId: 'default', configRevision: 0, model: PI.model,
        policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode: 'accept_edits' }
      })
      requestId = ask(first, thread.id).requestId
    } finally {
      await first.stop()
    }
    return { ...await setup(undefined, homeDir), thread, requestId }
  }

  it.each(['the person', 'the person while another process owns the lease', 'an agent'] as const)('delivers a phone message once after a restored approval answered by %s', async (actor) => {
    const p = await restartWithApproval()
    const { thread, requestId } = p
    const { b } = await p.connect()
    const message = 'Please skip the sample action'
    const delivered = Promise.withResolvers<void>()
    const pi = piAdapter(input => {
      if (input.prompt.endsWith(message)) delivered.resolve()
      return 'ok'
    })
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    expect(p.mms.runEngine.approvals.get(requestId)).toMatchObject({ status: 'pending', answerPath: 'continue' })
    expect(p.mms.orchestrator.isTurnActive(thread.id)).toBe(false)

    const params = { threadId: thread.id, content: message }
    const sent = await b.rpc('orchestrator.send', params, rpc('phone-after-restart'))
    expect(sent).toMatchObject({ status: 'queued' })
    expect(await b.rpc('orchestrator.send', params, rpc('phone-after-restart'))).toEqual(sent)
    expect(pi.turns).toEqual([])
    expect(await b.rpc('queue.list', { threadId: thread.id }, rpc())).toMatchObject({ items: [{ content: message }] })
    expect(p.mms.runEngine.approvals.get(requestId)).toMatchObject({ status: 'pending', decision: null })

    const peerLease = actor === 'the person while another process owns the lease'
    const lease = peerLease ? tryAcquireExecutionLease(p.mms.threads.getThreadDir(thread.id), { source: 'test-peer' }) : null
    try {
      if (peerLease) expect(lease).not.toBeNull()
      if (actor === 'an agent') {
        p.mms.runEngine.delegations.createLineage({ threadId: thread.id, parentThreadId: 'parent-thread', parentRunId: 'parent-run', relationship: 'subagent' })
        expect(p.mms.questions.settle(requestId, { permission: 'reject' }, {
          kind: 'agent', threadId: 'parent-thread', runId: 'parent-run', permissionMode: 'full'
        })).toMatchObject({ ok: true })
      } else {
        expect(await answer(b, thread.id, requestId, { permission: 'reject' })).toMatchObject({ ok: true })
      }
      if (lease) {
        await vi.waitFor(() => expect(p.mms.runEngine.queue.list(thread.id).map(item => item.content))
          .toEqual(['Continue where you left off.', message]))
        expect(pi.turns).toEqual([])
      }
    } finally {
      if (lease) releaseExecutionLeaseHandle(lease)
    }
    await delivered.promise
    expect(pi.turns.map(turn => turn.prompt)).toEqual(actor === 'an agent'
      ? [expect.stringMatching(/denied:[\s\S]*Please skip the sample action$/)]
      : [expect.stringContaining('Continue where you left off.'), message])
    expect(p.mms.orchestrator.getMessages(thread.id).filter(row => row.role === 'user' && row.content === message)).toHaveLength(1)
  }, 60_000)

  it.each([false, true])('only acknowledges input saved during shutdown (cancel first: %s)', async (cancelFirst) => {
    const p = await setup()
    const { a } = await p.connect()
    const thread = p.mms.threads.createThread('Phone send during shutdown')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pi = piAdapter(() => 'ok')
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    p.mms.orchestrator.setThreadModelOverride(thread.id, PI)
    const gate = vi.spyOn(p.mms.orchestrator, 'waitForThreadFolders').mockImplementationOnce(async (_threadId, _folders, signal) => {
      entered.resolve()
      await release.promise
      return signal?.aborted ? 'aborted' : 'ready'
    })
    const signal = new AbortController()
    const params = { threadId: thread.id, content: 'Send during setup' }
    const context = { id: newId('rpc'), caller: a.peer, signal: signal.signal, deadlineAt: Date.now() + 15_000, progress: () => undefined }
    const sent = p.dispatcher.dispatch('orchestrator.send', params, 'send-during-shutdown', context)
    const settled = sent.catch((error: unknown) => error)
    try {
      await Promise.race([entered.promise, sent.then(() => { throw new Error('Turn ended before setup') })])
      if (cancelFirst) signal.abort()
      p.mms.beginShutdown()
      if (!cancelFirst) signal.abort()
      release.resolve()
      const result = await settled
      if (cancelFirst) {
        expect(result).toBeInstanceOf(Error)
        expect(p.mms.runEngine.queue.list(thread.id)).toEqual([])
      } else {
        expect(result).toMatchObject({ status: 'queued' })
        expect(await p.dispatcher.dispatch('orchestrator.send', params, 'send-during-shutdown', {
          ...context, id: newId('rpc'), signal: new AbortController().signal
        })).toEqual(result)
        expect(p.mms.runEngine.queue.list(thread.id)).toMatchObject([{ content: params.content }])
      }
      expect(pi.turns).toEqual([])
    } finally {
      release.resolve()
      await settled
      gate.mockRestore()
    }
  }, 60_000)

  it.each(['cancelled before the queue write', 'cancelled after the queue write', 'queue write fails'] as const)('settles a phone message when %s', async (when) => {
    const p = await restartWithApproval()
    const { a } = await p.connect()
    const signal = new AbortController()
    const params = { threadId: p.thread.id, content: 'Keep this message' }
    const context = { id: newId('rpc'), caller: a.peer, signal: signal.signal, deadlineAt: Date.now() + 5_000, progress: () => undefined }
    const send = () => p.dispatcher.dispatch('orchestrator.send', params, 'send-before-answer', context)
    if (when === 'cancelled before the queue write') {
      const dispatch = p.mms.runEngine.dispatch.bind(p.mms.runEngine)
      const hook = vi.spyOn(p.mms.runEngine, 'dispatch').mockImplementationOnce((...args) => {
        signal.abort()
        return dispatch(...args)
      })
      try {
        await expect(send()).rejects.toBeInstanceOf(Error)
      } finally {
        hook.mockRestore()
      }
      expect(p.mms.runEngine.queue.list(p.thread.id)).toEqual([])
    } else if (when === 'cancelled after the queue write') {
      p.mms.orchestrator.once('queue-updated', () => signal.abort())
      const result = await send()
      expect(signal.signal.aborted).toBe(true)
      expect(result).toMatchObject({ status: 'queued' })
      expect(await p.dispatcher.dispatch('orchestrator.send', params, 'send-before-answer', {
        ...context, id: newId('rpc'), signal: new AbortController().signal
      })).toEqual(result)
      expect(p.mms.runEngine.queue.list(p.thread.id)).toMatchObject([{ content: params.content }])
    } else {
      const mutate = p.mms.runEngine.queue.mutate.bind(p.mms.runEngine.queue)
      const hook = vi.spyOn(p.mms.runEngine.queue, 'mutate').mockImplementation((threadId, change, options) =>
        mutate(threadId, (items) => {
          const next = change(items)
          if (next.some(item => item.content === params.content)) throw new Error('Fixture queue write failure')
          return next
        }, options)
      )
      try {
        await expect(send()).resolves.toEqual({ text: '', silent: false, error: 'Fixture queue write failure' })
      } finally {
        hook.mockRestore()
      }
      expect(p.mms.runEngine.queue.list(p.thread.id)).toEqual([])
      expect(p.mms.runEngine.store.listQueuedRuns(p.thread.id)).toEqual([])
    }
    expect(p.mms.questions.getPending(p.requestId)).not.toBeNull()
    expect(p.mms.orchestrator.isTurnActive(p.thread.id)).toBe(false)
  }, 60_000)

  it('a phone is not offered "Always for this thread" and cannot make a rule: it can allow once, and it has no way to list or revoke rules', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Always'),
      sent = await p.mms.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'always-run', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    p.mms.runEngine.markStarting(sent.runId)
    const run = p.mms.runEngine.markRunning(sent.runId)
    p.mms.runEngine.recordExecutionBinding(run.runId, {
      instanceId: 'claude-subscription', driver: 'claude-code', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'sonnet',
      policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode: 'ask' }
    } as never)
    const exact = { ...tag, tool: { name: 'Bash', input: { command: 'npm test' }, cwd: '/work/app' } }
    const outcome = p.mms.questions.requestAnswers(question, thread.id, { approval: exact }).then((value) => value, (error: Error) => error.message)
    const requestId = p.mms.questions.listPendingForThread(thread.id)[0]!.requestId
    // The app still sees the option; the phone's views do not.
    expect(p.mms.questions.listPendingForThread(thread.id)[0]!.questions[0]!.options.map((option) => option.id)).toEqual(['allow', 'allow_always', 'reject'])
    type Views = { pending: Array<{ questions: Array<{ options: Array<{ id: string }> }> }> }
    const { pending } = (await b.rpc('orchestrator.pendingQuestions', { threadId: thread.id }, rpc())) as Views
    expect(pending[0]!.questions[0]!.options.map((option) => option.id)).toEqual(['allow', 'reject'])

    // Answered anyway, it is refused and nothing is allowed or recorded; the request stays pending.
    expect(await answer(b, thread.id, requestId, { permission: 'allow_always' })).toEqual({ ok: false })
    expect(p.mms.runEngine.approvals.get(requestId)!.status).toBe('pending')
    expect(p.mms.runEngine.approvals.listRules(thread.id)).toEqual([])
    // Allowing once works.
    expect(await answer(b, thread.id, requestId, { permission: 'allow' })).toEqual({ ok: true })
    await expect(outcome).resolves.toEqual({ permission: 'allow' })
    expect(p.mms.runEngine.approvals.get(requestId)).toMatchObject({ decision: 'allow', decisionScope: 'once', answeredBy: { kind: 'user', via: 'bridge' } })
    expect(p.mms.runEngine.approvals.listRules(thread.id)).toEqual([])

    // The phone has no way to list or revoke rules.
    for (const method of ['threads.approvalRules', 'threads.clearApprovalRules'])
      await expect(b.rpc(method, { threadId: thread.id }, rpc(`no-${method}`))).rejects.toBeTruthy()
  })
})

describe('remote display deltas', () => {
  function fakeSource(threadId: string) {
    let emit!: (event: ThreadSourceEvent) => void
    const source: ThreadSourcePort = {
      snapshot: (id) => ({ thread: { id }, messages: [] }),
      onThread: (id, listener) => {
        expect(id).toBe(threadId)
        emit = listener
        return () => undefined
      }
    }
    return { source, emit: (event: ThreadSourceEvent) => emit(event) }
  }
  const message = (id: string, content: string, streaming = true) => ({
    threadId: 't1',
    message: { id, role: 'assistant', content, timestamp: '2026-10-21T00:00:00.000Z', streaming }
  })

  /** A phone-side session subscribed to every stream, collecting what arrives in wire order. */
  async function subscribed(
    p: Awaited<ReturnType<typeof setup>>,
    adapter: ThreadStreamAdapter,
    threads: string[]
  ) {
    const descriptors = threads.map((id) => adapter.activate(id))
    for (const descriptor of descriptors) p.bStore.createStream(descriptor, 1)
    const live = await p.connect(adapter.store, true),
      seen: string[] = []
    live.b.onEphemeral((message) => {
      const body = (message as { data?: { threadId?: string; type?: string; data?: unknown } }).data
      seen.push(
        body?.type === 'questions.updated'
          ? `questions:${body.threadId}`
          : `delta:${(body?.data as { message?: { content?: string } })?.message?.content?.slice(0, 3)}`
      )
    })
    for (const descriptor of descriptors)
      await new Promise<void>((resolve, reject) =>
        live.b.subscribe(descriptor.id, {
          onRecord: () => seen.push('record'),
          onCaughtUp: () => resolve(),
          onSnapshotInstalled: () => resolve(),
          onError: (code) => reject(new Error(code))
        })
      )
    seen.length = 0
    return { live, descriptors, seen }
  }
  const multiSource = () => {
    const listeners = new Map<string, (event: ThreadSourceEvent) => void>(),
      source: ThreadSourcePort = {
        snapshot: (id) => ({ thread: { id }, messages: [] }),
        onThread: (id, listener) => {
          listeners.set(id, listener)
          return () => undefined
        }
      }
    return { source, emit: (id: string, event: ThreadSourceEvent) => listeners.get(id)!(event) }
  }

  it('never delivers a streaming delta after the settled record of the same message', async () => {
    const p = await setup(),
      clock = manualClock(),
      { source, emit } = multiSource()
    let session: Awaited<ReturnType<typeof subscribed>>['live']['a'] | undefined
    const adapter = new ThreadStreamAdapter({
      db: p.aDb,
      store: p.aStore,
      generations: p.aStore,
      identity: p.aIdentity,
      keys: p.aKeys,
      clock,
      source,
      onDelta: (stream, body, key) => session!.publishDelta(stream, body, key),
      onDeltaDiscard: (stream, matches) => session!.discardDeltas(stream, matches),
      onRecord: (stream, record) => void session?.publishRecord(stream, record)
    })
    resources.push(() => adapter.close())
    const { live, seen } = await subscribed(p, adapter, ['t1'])
    session = live.a
    const streaming = (content: string) => ({
      type: 'thread.message-updated' as const,
      data: message('m1', content),
      ephemeral: true as const
    })
    // 'Hel' and the questions update wait behind the delta being written when m1 settles.
    emit('t1', streaming('Hxx'))
    clock.flush()
    emit('t1', {
      type: 'questions.updated',
      data: { threadId: 't1', pending: [] },
      ephemeral: true
    })
    emit('t1', streaming('Hel'))
    clock.flush()
    emit('t1', { type: 'thread.message-updated', data: message('m1', 'Hello!', false) })
    emit('t1', {
      type: 'questions.updated',
      data: { threadId: 't1', pending: [] },
      ephemeral: true
    })
    clock.flush()
    await vi.waitFor(() => expect(seen).toContain('record'))
    // Wire order is FIFO, so once a marker queued after the record arrives, no stale delta is left.
    emit('t1', {
      type: 'questions.updated',
      data: { threadId: 't1', pending: [] },
      ephemeral: true
    })
    clock.flush()
    await vi.waitFor(() =>
      expect(seen.lastIndexOf('questions:t1')).toBeGreaterThan(seen.indexOf('record'))
    )
    expect(seen.filter((entry) => entry === 'delta:Hel')).toEqual([])
    expect(seen.indexOf('delta:Hxx')).toBeLessThan(seen.indexOf('record'))
    expect(live.a.state()).toBe('open')
  })
})

describe('a phone reading a long thread', () => {
  it('gives a phone every older message of a long thread, page by page, from where its snapshot stops', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Long thread')
    const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString()
    const image = { name: 'shot.png', mimeType: 'image/png', data: 'A'.repeat(100 * 1024) }
    // Oldest first: many small messages, one larger than an RPC reply, one with an image, then 9 MiB of newest
    // messages, so a phone's snapshot (40 messages within 256 KiB) leaves the rest on the computer.
    const messages = [
      ...Array.from({ length: 400 }, (_, n) => ({ id: `old${n}`, role: 'assistant' as const, content: `old ${n} `.repeat(200), timestamp: at(n) })),
      { id: 'large', role: 'assistant' as const, content: 'L'.repeat(200 * 1024), timestamp: at(400) },
      { id: 'pictured', role: 'user' as const, content: 'see this', images: [image], timestamp: at(401) },
      ...Array.from({ length: 9 }, (_, n) => ({ id: `new${n}`, role: 'assistant' as const, content: 'N'.repeat(1024 * 1024), timestamp: at(402 + n) }))
    ]
    p.mms.threads.mutateThreadData(thread.id, () => ({ messages }))
    const call = (method: string, params: unknown) => b.rpc(method, params, { id: newId('rpc'), deadlineMs: 10_000 })
    // What the phone does: a reply too large for one RPC reply comes as `{ paged }`, fetched with `reply.page`.
    const read = async (params: unknown) => {
      const reply = (await call('thread.messages', params)) as Record<string, any>
      if (!reply.paged) return reply
      const parts: Buffer[] = []
      for (let index = 0; index < reply.paged.pages; index++)
        parts.push(Buffer.from(((await call('reply.page', { id: reply.paged.id, index })) as { data: string }).data, 'base64'))
      return JSON.parse(Buffer.concat(parts).toString('utf8'))
    }
    const walk = async (loaded: boolean) => {
      const snapshot = new MmsRemoteBackend(p.mms).snapshot(thread.id) as { messages: typeof messages; earlier?: { before: string; count: number } }
      expect(snapshot.earlier?.count).toBeGreaterThan(400)
      // Not loaded: the pages come from thread.db, and reading them does not load the thread.
      if (!loaded) expect(p.mms.orchestrator.releaseIfIdle(thread.id)).toBe(true)
      let shown = snapshot.messages
      let earlier = snapshot.earlier
      let pages = 0
      while (earlier) {
        const page = await read({ threadId: thread.id, before: earlier.before })
        expect(page.messages.length).toBeGreaterThan(0)
        shown = [...page.messages, ...shown]
        earlier = page.earlier
        pages++
      }
      expect(pages).toBeGreaterThan(1)
      expect(shown.map((message) => message.id)).toEqual(messages.map((message) => message.id))
      expect(shown.find((message) => message.id === 'large')?.content).toBe(messages[400].content)
      expect(shown.find((message) => message.id === 'pictured')?.images).toEqual([image])
      expect(p.mms.orchestrator.hasSession(thread.id)).toBe(loaded)
    }
    await walk(false)
    // Loaded (a turn ran since): the same pages, from memory.
    await walk(true)
    // A transcript never goes to net.db: the pages run outside the request ledger.
    const kept = p.aDb.database
      .prepare("SELECT COUNT(*) AS n FROM net_executions WHERE target IN ('thread.messages','reply.page')")
      .get() as { n: number }
    expect(kept.n).toBe(0)
    // A cursor the thread no longer has asks the phone to start again from a snapshot.
    await expect(call('thread.messages', { threadId: thread.id, before: 'gone' })).rejects.toMatchObject({ code: 'snapshot_required' })
  }, 60_000)

  it('opens a long thread on a phone with only the newest 40 messages, within 256 KiB, and pages back to the first', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Many messages')
    const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString()
    const many = Array.from({ length: 120 }, (_, n) => ({ id: `m${n}`, role: 'assistant' as const, content: `m ${n}`, timestamp: at(n) }))
    p.mms.threads.mutateThreadData(thread.id, () => ({ messages: many }))
    const snapshot = new MmsRemoteBackend(p.mms).snapshot(thread.id) as { messages: typeof many; earlier?: { before: string; count: number } }
    expect(snapshot.messages.map((m) => m.id)).toEqual(many.slice(80).map((m) => m.id))
    expect(snapshot.earlier).toEqual({ before: 'm80', count: 80 })
    let shown = snapshot.messages
    let earlier = snapshot.earlier
    while (earlier) {
      const page = (await b.rpc('thread.messages', { threadId: thread.id, before: earlier.before }, { id: newId('rpc'), deadlineMs: 10_000 })) as { messages: typeof many; earlier?: { before: string; count: number } }
      expect(page.messages.length).toBeGreaterThan(0)
      shown = [...page.messages, ...shown]
      earlier = page.earlier
    }
    expect(shown.map((m) => m.id)).toEqual(many.map((m) => m.id))

    // Large messages: the byte cap, not the count, ends the snapshot; the newest one always comes.
    const big = p.mms.threads.createThread('Large messages')
    const large = Array.from({ length: 10 }, (_, n) => ({ id: `l${n}`, role: 'assistant' as const, content: 'L'.repeat(100 * 1024), timestamp: at(n) }))
    p.mms.threads.mutateThreadData(big.id, () => ({ messages: large }))
    const capped = new MmsRemoteBackend(p.mms).snapshot(big.id) as { messages: typeof large; earlier?: { before: string; count: number } }
    expect(capped.messages.at(-1)?.id).toBe('l9')
    expect(capped.messages.length).toBeLessThan(3)
    expect(Buffer.byteLength(JSON.stringify(capped.messages))).toBeLessThanOrEqual(256 * 1024)
    expect(capped.earlier).toEqual({ before: capped.messages[0].id, count: 10 - capped.messages.length })
  }, 60_000)
})
