import { afterEach, describe, expect, it, vi } from 'vitest'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItems } from '../../src/mms/bots/memory/items'
import { OwnerAsks } from '../../src/mms/bots/ownerAsks'
import { McpToolError, type AgentThreadRequest } from '../../src/mms/run/mcp/appTools'
import { questionAsksOf } from '../../src/shared/bots/personal/questions'
import { BotStore } from '../../src/mms/bots/store/BotStore'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import type { Thread } from '../../src/shared/types'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../bots/botFixture'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'

let fixture: BotFixture | undefined
afterEach(() => fixture?.close())

describe('personal bot owner asks', () => {
  it('continues the owner’s No project request after allowing use your threads', async () => {
    const f = fixture = botFixture()
    const memory = new BotMemoryStore({ db: f.store.db })
    f.host.ownerAskMemory = memory
    await f.bots.reconcileOnStartup()
    const { botId } = await createBot(f, { name: 'Funbo', reply: 'Hello.' })
    const text = 'Open a thread in No project and have it say hello.'
    const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: 'open-standalone' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const before = await start(f, activation.id)
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: activation.id, sourceKey: `bm:${message.id}`, text })

    const createThread = vi.fn(async (input: AgentThreadRequest) => ({
      threadId: 'standalone-worker', title: input.title!, projectId: input.projectId, workspace: input.workspace,
      runsIn: 'own_folder' as const, permissionMode: 'full' as const, model: null, replayed: false,
      firstMessage: { sent: true as const, runId: 'standalone-run', sequence: 1, queued: false, replayed: false }
    }))
    const { host } = fakeAppToolHost({
      botRole: (id) => f.bots.roleOf(id),
      listThreads: () => [],
      listProjects: () => [{ id: 'p1', name: 'Mousse' }],
      createThread
    })
    const { registry, turns, request } = appToolRegistry(f.runs, host, {
      bots: () => ({ host: f.bots.tools }),
      botMemory: () => ({ memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks })
    })
    const bind = ({ payload, prepared }: typeof before) => {
      turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
      const lookup = (name: string) => registry.listForThread(payload.threadId, payload.runId).find((tool) => tool.name === name)
      return { lookup, call: (name: string, args: Record<string, unknown>) => registry.call(name, args, request(payload)) }
    }
    const first = bind(before)
    expect(first.lookup('thread_create')?.inputSchema.properties).not.toHaveProperty('projectId')
    const asked = await first.call('permission_ask', { permission: { tool: 'threads' }, reason: 'Open the thread you asked for.' })
    expect(asked.isError, asked.text).toBeFalsy()
    await finish(f, before.payload, 'completed', { text: 'I asked to use your threads.' })
    const permission = f.store.openAsks(botId)[0]!
    expect(permission.title).toBe('use your threads')
    await f.bots.service.answer(botId, permission.id, 'allow')

    const after = await start(f, activation.id, 2)
    expect(after.payload.threadId).toBe(before.payload.threadId)
    const resumed = bind(after)
    expect(resumed.lookup('thread_create')?.inputSchema.properties).toHaveProperty('projectId')
    const projects = await resumed.call('thread_list', { scope: 'all', limit: 1 })
    expect(projects.isError, projects.text).toBeFalsy()
    expect(JSON.parse(projects.text.split('\n').slice(1, -1).join('\n')).projects).toEqual([{ id: 'p1', name: 'Mousse' }])
    const saved = await resumed.call('asks_save', { asks: [text] })
    expect(saved.isError, saved.text).toBeFalsy()
    const [{ ask }] = JSON.parse(saved.text).asks
    const launch = { kind: 'thread', projectId: null, hidden: false, title: 'Say hello', message: 'Say hello.', ask }
    const created = await resumed.call('thread_create', launch)
    expect(created.isError, created.text).toBeFalsy()
    expect(JSON.parse(created.text)).toMatchObject({ project: null, link: 'mousse://thread/standalone-worker' })
    expect(createThread).toHaveBeenCalledWith(expect.objectContaining({ projectId: null, hidden: false, firstMessage: launch.message }), expect.anything())

    const repeated = await resumed.call('thread_create', launch)
    expect(JSON.parse(repeated.text)).toMatchObject({ threadId: 'standalone-worker', replayed: true })
    expect(createThread).toHaveBeenCalledTimes(1)
    expect(f.store.jobsOfOwnerAsk(botId, ask)).toHaveLength(1)
  })


  it('carries a saved ask through a clarification and fences off its old worker after retry', async () => {
    const f = fixture = botFixture()
    const memory = new BotMemoryStore({ db: f.store.db })
    f.host.ownerAskMemory = memory
    await f.bots.reconcileOnStartup()
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const post = await f.bots.service.chatSend({ botId, text: 'Start the project job.', clientRequestId: 'ask-project' })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const initial = await start(f, owner.id)
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: owner.id, sourceKey: `bm:${post.message.id}`, text: post.message.text })
    const policy = f.bots.tools.ownerAsks!
    const [ask, otherAsk] = policy.save(botId, owner.id, ['Start the project job', 'Review a separate change'], memory)
    const question = questionAsksOf({ question: 'Which project?', choices: ['A', 'B'], other: false, ask: ask!.ask })
    if ('problem' in question) throw new Error(question.problem)
    const q = f.bots.askOwner(botId, owner.id, question)
    expect(q.asked).toBe(true)
    await finish(f, initial.payload, 'completed', { text: 'Which project?' })
    await f.bots.service.answerQuestion({ botId, questionId: q.questionIds![0]!, choice: 'A', clientRequestId: 'project-answer' })
    const tap = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.provenance === 'owner_tap')!
    const answer = await start(f, tap.id)
    const launchInput = { ask: ask!.ask, kind: 'remote' as const, destination: 'laptop', payload: { title: 'Project work' } }
    const launch = policy.reserve(botId, tap.id, answer.payload.threadId, launchInput)!
    const thread = 'nod_laptop:worker-a'
    const job = policy.settle(botId, tap.id, launch, { threadId: thread, runId: 'run-a', sent: 'Build it.', title: 'Project work' })!
    policy.remoteEnded(botId, thread, 'another-run', 'done')
    expect(f.store.job(job.jobId)?.state).toBe('running')
    policy.remoteEnded(botId, thread, 'run-a', 'done')
    await flush()
    expect(f.store.job(job.jobId)?.state).toBe('done')
    await finish(f, answer.payload, 'completed', { text: 'The work ran in project A.' })
    await f.bots.service.chatSend({ botId, text: 'Please retry that job.', clientRequestId: 'retry-project' })
    const retry = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey === 'chat:retry-project')!
    const second = policy.reserve(botId, retry.id, initial.payload.threadId, { ...launchInput, retryFrom: launch.key })!
    expect(second.key).not.toBe(launch.key)
    expect(f.bots.ownerAskLaunchAllowed(botId, retry.id, launch.key)).toBe(false)
    expect(f.bots.ownerAskLaunchAllowed(botId, retry.id, second.key)).toBe(true)
    const completion = f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith(`job:${job.jobId}:`))!
    expect(() => policy.checkThread(botId, completion.id, thread)).toThrow('earlier attempt')
    const separate = policy.reserve(botId, retry.id, initial.payload.threadId, {
      ask: otherAsk!.ask, kind: 'send', destination: thread, payload: { content: 'Review the other change.' }
    })!
    policy.settle(botId, retry.id, separate, { threadId: thread, runId: 'run-b', sent: 'Review the other change.' })
    // The old notice is a turn the owner set in motion: it acts on the other ask that took the thread over too.
    expect(() => policy.checkThread(botId, completion.id, thread)).not.toThrow()
    expect(policy.item(botId, completion.id, { ask: otherAsk!.ask })).toBe(otherAsk!.item)
  })

  it('a remote thread two asks share ends each ask\'s job by its own run', async () => {
    const f = fixture = botFixture()
    const memory = new BotMemoryStore({ db: f.store.db })
    f.host.ownerAskMemory = memory
    await f.bots.reconcileOnStartup()
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const post = await f.bots.service.chatSend({ botId, text: 'Two jobs on the laptop thread.', clientRequestId: 'two-jobs' })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const turn = await start(f, owner.id)
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: owner.id, sourceKey: `bm:${post.message.id}`, text: post.message.text })
    const policy = f.bots.tools.ownerAsks!
    const [first, second] = policy.save(botId, owner.id, ['Fix login', 'Write docs'], memory)
    const thread = 'nod_laptop:shared'
    const send = (ask: string, runId: string) => {
      const launch = policy.reserve(botId, owner.id, turn.payload.threadId, { ask, kind: 'send', destination: thread, payload: { content: 'Work.' } })!
      return policy.settle(botId, owner.id, launch, { threadId: thread, runId, sent: 'Work.' })!
    }
    const a = send(first!.ask, 'run-a')
    // The second ask's job is the thread's newest.
    f.clock.now += 1000
    const b = send(second!.ask, 'run-b')
    expect(a.jobId).not.toBe(b.jobId)
    policy.remoteEnded(botId, thread, 'run-a', 'done')
    await flush()
    expect([f.store.job(a.jobId)?.state, f.store.job(b.jobId)?.state]).toEqual(['done', 'running'])
    policy.remoteEnded(botId, thread, 'run-b', 'done')
    await flush()
    expect(f.store.job(b.jobId)?.state).toBe('done')
  })

  it('reopens the committed list and frozen launches after the store restarts', () => {
    const f = fixture = botFixture()
    const botId = 'example'
    const memory = new BotMemoryStore({ db: f.store.db })
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:message', text: 'Review the two changes.' })
    const first = new OwnerAsks(f.store)
    const asks = first.save(botId, 'message', 'chat', ['Review change', 'Review change'], memory)
    expect(new Set(asks.map((ask) => ask.item)).size).toBe(2)
    const request = { botId, ask: asks[0]!.ask, from: 'chat', caller: 'home', kind: 'thread' as const, destination: 'project', payload: { title: 'First change' }, mayStart: true, workEnded: () => false }
    const intent = first.reserve(request)
    first.settle(botId, intent.key, { threadId: 'created-but-unconfirmed', uncertain: true })
    const reopened = new BotStore({ profileHome: f.profile })
    try {
      const after = new OwnerAsks(reopened)
      const reopenedMemory = new BotMemoryStore({ db: reopened.db })
      expect(after.save(botId, 'message', 'chat-replay', ['Reworded', 'Third ask'], reopenedMemory)).toEqual(asks)
      // The same frozen launch, now a replay: only the call that reserved it is `fresh`.
      const { fresh, ...frozen } = intent
      expect(fresh).toBe(true)
      expect(after.reserve({ ...request, from: 'chat-replay', payload: { title: 'Reworded' } })).toEqual(frozen)
      expect(() => after.reserve({ ...request, retryFrom: intent.key })).toThrow('must know the previous attempt has ended')
      const other = after.reserve({ ...request, ask: asks[1]!.ask })
      expect(other.key).not.toBe(intent.key)
      after.settle(botId, other.key, { failure: 'refused' })
      expect(after.currentLaunch(other.key)).toBeUndefined()
      expect(after.reserve({ ...request, ask: asks[1]!.ask, payload: { title: 'Corrected after refusal' } }))
        .toMatchObject({ key: expect.not.stringMatching(other.key), payload: { title: 'Corrected after refusal' } })
    } finally {
      reopened.close()
    }
  })

  it('a continuation waits while another ask\'s send to the same thread is not confirmed, as a first launch does', () => {
    const f = fixture = botFixture()
    const botId = 'example'
    const memory = new BotMemoryStore({ db: f.store.db })
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:message', text: 'Two things.' })
    const ledger = new OwnerAsks(f.store)
    const [login, docs] = ledger.save(botId, 'message', 'chat', ['Fix login', 'Write docs'], memory)
    const send = (ask: string, from: string) => ({ botId, ask, from, caller: 'home', kind: 'send' as const, destination: 'thread-1', payload: { content: 'Work.' }, mayStart: true, workEnded: () => false })
    const first = ledger.reserve(send(login!.ask, 'chat'))
    ledger.settle(botId, first.key, { threadId: 'thread-1', runId: 'run-1', sent: 'Work.' })
    // Another ask's send there, not confirmed yet (as the ledger alone allows once the first send settled).
    const other = ledger.reserve(send(docs!.ask, 'chat-2'))
    ledger.settle(botId, other.key, { threadId: 'thread-1', uncertain: true })
    expect(() => ledger.reserve({ ...send(login!.ask, 'notice'), operation: 'continue' })).toThrow('Another ask has a pending send to this thread.')
    // Once it is confirmed, the continuation goes.
    ledger.settle(botId, other.key, { threadId: 'thread-1', runId: 'run-2', sent: 'Work.' })
    expect(ledger.reserve({ ...send(login!.ask, 'notice'), operation: 'continue' })).toMatchObject({ ask: login!.ask, operation: 'continue', fresh: true })
  })

  it.each([
    ['Add ChatGPT usage through CLIProxyAPI like Claude.', 'Nightly PC and laptop tests finished.', 'job', false],
    ['Show web images inline in bot chats.', 'Check whether the Mac updated.', 'wake', true]
  ] as const)('tracks one job while an unrelated notice overlaps: %s', async (text, notice, trigger, loseFirstReply) => {
    const f = fixture = botFixture()
    const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
    f.host.ownerAskMemory = memory
    await f.bots.reconcileOnStartup()
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const entry = f.bots.get(botId)
    const saved = f.bots.save({
      ...entry.draft,
      permissions: { ...entry.published!.permissions, appTools: [...entry.published!.permissions.appTools, BOT_THREADS_PERMISSION] }
    }, entry.draftHash)
    f.bots.approve(botId, botManifestDigest(f.bots.publish(botId, saved.draftHash).permissions))

    const old = await f.bots.service.chatSend({ botId, text: notice, clientRequestId: 'old-request' })
    const earlier = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
    const priorThread = 'earlier-work'
    const job = trigger === 'job'
      ? f.bots.openJob(botId, earlier.payload.activationId, { threadId: priorThread, title: notice, sent: notice })
      : undefined
    const wake = trigger === 'wake'
      ? await f.bots.addWake(botId, earlier.payload.activationId, { brief: notice, dueAt: new Date(f.clock.now + 60_000).toISOString() })
      : undefined
    expect(old.message.id).toBeTruthy()
    await finish(f, earlier.payload, 'completed', { text: 'I’ll check.' })

    const owner = await f.bots.service.chatSend({ botId, text, clientRequestId: 'new-request' })
    const ownerTurn = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
    const source = memory.append({
      botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: ownerTurn.payload.activationId,
      sourceKey: `bm:${owner.message.id}`, text
    })!
    if (job) {
      f.host.jobThread = () => ({ status: 'done', title: notice, result: notice })
      f.bots.threadRunEnded(priorThread)
    } else {
      if (!wake || 'held' in wake) throw new Error('Expected a saved wake')
      f.clock.now = Date.parse(wake.dueAt)
      await f.bots.maintain()
    }
    await flush()
    const noticeRow = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith(`${trigger}:`))!
    const noticeTurn = await start(f, noticeRow.id)

    let finishFirst!: () => void
    const firstMessage = new Promise<void>((resolve) => { finishFirst = resolve })
    const started = new Map<string, string>()
    const remote = vi.fn(async () => ({
      status: 'launched' as const, threadId: 'nod_laptop:remote-job', computer: 'Laptop', title: 'Remote job',
      permissionMode: 'ask' as const, model: null, runId: 'remote-run', firstMessage: 'sent' as const, replayed: false
    }))
    const sent = vi.fn(async (threadId: string) => {
      if (threadId === 'full-thread') throw new McpToolError('mousse_conflict', 'Thread is above the device limit.', { conflict: 'device_limit', noEffect: true })
      return { runId: 'follow-up', sequence: 1, queued: false, replayed: false }
    })
    const { host } = fakeAppToolHost({
      botRole: (id) => f.bots.roleOf(id),
      listProjects: () => [{ id: 'project', name: 'Mousse' }],
      threadMeta: (id) => id === priorThread || id === 'full-thread'
        ? { id, name: notice, projectId: 'project' } as Thread
        : undefined,
      createRemoteThread: remote,
      createThread: async (request, { clientRequestId }) => {
        const existing = started.get(clientRequestId)
        if (!existing) started.set(clientRequestId, `thread-${started.size + 1}`)
        await firstMessage
        if (!existing && loseFirstReply) throw new Error('Create and first send completed before the connection closed.')
        return {
          threadId: started.get(clientRequestId)!, title: request.title!, projectId: request.projectId,
          workspace: 'project', runsIn: 'project_folder', permissionMode: 'full', model: null,
          replayed: existing !== undefined, firstMessage: { sent: true, runId: 'project-run', sequence: 1 }
        }
      },
      sendToThread: sent
    })
    const { registry, turns, request } = appToolRegistry(f.runs, host, {
      bots: () => ({ host: f.bots.tools }),
      botMemory: () => ({ memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks })
    })
    const bind = ({ payload, prepared }: typeof ownerTurn) => {
      turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
      return (tool: string, args: Record<string, unknown>) =>
        registry.call(tool, args, request({ threadId: payload.threadId, runId: payload.runId }))
    }
    const fromOwner = bind(ownerTurn)
    const fromNotice = bind(noticeTurn)
    const planned = await fromOwner('asks_save', { asks: [text] })
    expect(planned.isError).toBeFalsy()
    const [ask] = JSON.parse(planned.text).asks
    expect(ask.item).toBe('i1')
    const launch = { kind: 'thread', ask: ask.ask, title: text, message: text, projectId: 'project' }
    const first = fromOwner('thread_create', { ...launch, clientRequestId: 'first-call' })
    try {
      await flush()
      expect(started.size).toBe(1)
      expect(await fromNotice('item_save', { text: 'A newly worded item', source: `j${source}` })).toMatchObject({ isError: true })
      expect(await fromNotice('asks_save', { asks: [text] })).toMatchObject({ isError: true })
      if (job) {
        const followUp = await fromNotice('thread_send', { threadId: priorThread, content: 'Please save the test result.' })
        expect(followUp.isError).toBeFalsy()
        expect(sent).toHaveBeenCalledTimes(1)
      }
    } finally {
      finishFirst()
    }
    const initial = await first
    if (loseFirstReply) expect(initial.isError).toBe(true)
    else expect(JSON.parse(initial.text)).toMatchObject({ threadId: 'thread-1' })
    expect(JSON.parse((await fromOwner('asks_save', { asks: ['Reworded ask', 'New slot on replay'] })).text).asks).toEqual([ask])
    const replay = await fromOwner('thread_create', { ...launch, title: 'Reworded title', clientRequestId: 'other-call' })
    // The same job as the first call opened, even when its reply was lost.
    expect(JSON.parse(replay.text)).toMatchObject({ threadId: 'thread-1', replayed: true, job: { jobId: f.store.jobsOfOwnerAsk(botId, ask.ask)[0]!.id } })
    const update = await fromOwner('item_save', { ask: ask.ask, text: 'Reworded item', state: 'building' })
    expect(JSON.parse(update.text)).toMatchObject({ id: 'i1', open: 1 })
    expect(await fromOwner('item_save', { text: 'Another way to word this owner ask' })).toMatchObject({ isError: true })
    expect(refusalOf(await fromOwner('thread_send', { threadId: priorThread, ask: ask.ask, content: text }))).toBeTruthy()
    expect(started.size).toBe(1)
    expect(f.store.jobsOfOwnerAsk(botId, ask.ask)).toHaveLength(1)
    expect(botItems(memory, botId)).toMatchObject([{ id: 'i1', ownerAsk: ask.ask, links: ['mousse://thread/thread-1'] }])
    if (trigger === 'wake') {
      await finish(f, ownerTurn.payload, 'completed', { text: 'Started.' })
      const followUp = await f.bots.service.chatSend({
        botId, text: 'Give the old thread a separate job.', clientRequestId: 'existing-thread-request'
      })
      const next = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey === 'chat:existing-thread-request')!
      const nextTurn = await start(f, next.id)
      memory.append({
        botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: next.id,
        sourceKey: `bm:${followUp.message.id}`, text: followUp.message.text
      })
      const toExisting = bind(nextTurn)
      const [plan, remotePlan] = JSON.parse((await toExisting('asks_save', { asks: ['Give the old thread a separate job', 'Do another job on the laptop'] })).text).asks
      expect(await toExisting('thread_send', { threadId: 'full-thread', ask: plan.ask, content: 'Start now.' })).toMatchObject({ isError: true })
      const handoff = await toExisting('thread_send', { threadId: priorThread, ask: plan.ask, content: 'Start now.' })
      expect(handoff.isError).toBeFalsy()
      const again = await toExisting('thread_send', { threadId: priorThread, ask: plan.ask, content: 'Different wording.' })
      expect(JSON.parse(again.text)).toMatchObject({ threadId: priorThread, runId: 'follow-up', replayed: true })
      expect(sent.mock.calls.map(([threadId]) => threadId)).toEqual(['full-thread', priorThread])
      expect(f.store.jobsOfOwnerAsk(botId, plan.ask)).toHaveLength(1)
      const startRemote = () => toExisting('thread_create', {
        kind: 'thread', computer: 'Laptop', title: 'Remote job', message: 'Do another job on the laptop.', ask: remotePlan.ask
      })
      expect(JSON.parse((await startRemote()).text)).toMatchObject({ runId: 'remote-run' })
      expect(JSON.parse((await startRemote()).text)).toMatchObject({ runId: 'remote-run', replayed: true })
      expect(remote).toHaveBeenCalledTimes(1)
      expect(botItems(memory, botId).find((item) => item.id === plan.item)?.links).toEqual([`mousse://thread/${priorThread}`])
    }
  })
})
