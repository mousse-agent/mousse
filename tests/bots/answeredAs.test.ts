import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { MmsListsSource } from '../../src/mms/bridge/remote/MmsListsSource'
import { MmsRemoteBackend } from '../../src/mms/bridge/remote/MmsBackend'
import { RemoteApi } from '../../src/mms/bridge/remote/RemoteApi'
import { MmsThreadSource } from '../../src/mms/bridge/remote/MmsThreadSource'
import type { ThreadSourceEvent } from '../../src/mms/bridge/remote/ThreadStreamAdapter'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { systemClock } from '../../src/mms/net/clock'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import type { RpcContext } from '../../src/mms/net/contracts'
import { testHarness } from '../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { slotsAllOn, withSlots } from '../../src/shared/bots/personal/modelSlots'
import type { NodeId } from '../../src/shared/net/ids'
import { lastUsedChatModel } from '../../src/shared/settings'
import type { Thread } from '../../src/shared/types'
import { SPOKEN_REPLY_PREAMBLE } from '../../src/mms/run/spokenReply'
import { VendorAdapter } from '../run/appToolVendorFixture'

const TALK = { instanceId: 'claude', model: 'sonnet' }
const bot: BotDefinition = {
  format: 2, id: 'ada', name: 'Ada', description: 'A planning helper', role: 'Help plan a garden.',
  owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' },
  look: { colour: 'coral', accessory: 'none' },
  main: withSlots(
    { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto', depth: 'normal' } },
    { ...slotsAllOn({ instanceId: 'codex', model: 'work-model' }), talk: TALK }
  ),
  context: [], triggers: { manual: true },
  permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
}
const answeredAs = { botId: bot.id, kind: 'quick_chat' } as const

describe('threads answered as a bot', () => {
  let home: string
  let mms: MousseMainService
  let bots: BotStore
  let memory: BotMemoryStore
  let vendor: VendorAdapter
  let reply: () => string | Promise<string>
  let previousHome: string | undefined

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-answered-as-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    bots = (mms as unknown as { botStore: BotStore }).botStore
    memory = new BotMemoryStore({ db: bots.db })
    mms.personalBots!.createBot(bot)
    reply = () => 'Ordinary reply.'
    vendor = new VendorAdapter(() => reply())
    const harness = testHarness({ adapters: [vendor], profileHome: home })
    mms.harness = harness
    mms.orchestrator.setHarness(harness)
    vi.spyOn(mms.botModels, 'resolve').mockImplementation(async ({ pick }) =>
      pick?.instanceId === TALK.instanceId && pick.model === TALK.model ? { selection: TALK } : { problem: 'no_provider' })
    await mms.start()
  })

  afterEach(async () => {
    await mms?.stop()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  const sendLocally = (threadId: string, content: string, clientType = 'gui') => {
    const connection = { clientType, capabilities: new Set() } as HandlerContext['connection']
    return dispatchMethod({ mms, globalSequence: () => 0, connection }, 'orchestrator.send', { threadId, content, mode: 'agent' })
  }

  const create = async (params: Record<string, unknown> = {}, clientType = 'gui') => {
    const ctx: HandlerContext = { mms, globalSequence: () => 0, connection: { clientType, capabilities: new Set() } as HandlerContext['connection'] }
    return (await dispatchMethod(ctx, 'threads.create', { name: 'Plan the garden', answeredAs, ...params })) as { thread: Thread }
  }

  it('asks for a short reply on immediate and queued spoken sends and stores ordinary messages', async () => {
    const { thread } = await create()
    const context = { mms, globalSequence: () => 0, connection: { clientType: 'gui', capabilities: new Set() } as HandlerContext['connection'] }
    const content = 'What should I plant?'
    const send = (spoken?: true) => dispatchMethod(context, 'orchestrator.send', {
      threadId: thread.id, content, ...(spoken ? { spoken } : {})
    })

    await send(true)
    const lease = tryAcquireExecutionLease(mms.threads.getThreadDir(thread.id), { source: 'git-operation' })!
    try {
      await expect(send(true)).resolves.toMatchObject({ queued: true })
      expect(mms.threads.loadMessageQueue(thread.id)).toContainEqual(expect.objectContaining({ content, spoken: true }))
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    await vi.waitFor(() => expect(vendor.bridges).toHaveLength(2), { timeout: 5_000 })
    await send()

    const users = () => mms.threads.loadThreadData(thread.id).messages.filter((row) => row.role === 'user')
    await vi.waitFor(() => expect(users()).toHaveLength(3))
    for (const row of users()) {
      expect(row.content).toBe(content)
      expect(row).not.toHaveProperty('spoken')
    }
    expect(vendor.bridges.map((bridge) => bridge.turnPreamble.includes(SPOKEN_REPLY_PREAMBLE))).toEqual([true, true, false])
    // A spoken turn's Mousse tools include the voice settings tools; a typed one's do not.
    expect(vendor.bridges.map((bridge) => bridge.turnPreamble.includes('voice_settings_set'))).toEqual([true, true, false])
  })

  it('refuses projects, unknown or foreign bots, deleted bots and callers on another computer before writing a thread', async () => {
    const engine = mms.personalBots!
    const foreignId = 'foreign-owner'
    const remoteId = 'placed-elsewhere'
    engine.createBot({ ...bot, id: foreignId })
    engine.createBot({ ...bot, id: remoteId })
    const readDefinition = engine.definitionOf.bind(engine)
    // The current definition store refuses these shapes at ingress. Simulate the definitions a
    // future owner or placement type could return, while keeping real live registry rows.
    vi.spyOn(engine, 'definitionOf').mockImplementation((id) => {
      const definition = readDefinition(id)
      if (id === foreignId) return { ...definition, owner: { kind: 'person', id: 'someone-else' } } as unknown as BotDefinition
      if (id === remoteId) return { ...definition, placement: { kind: 'another_computer' } } as unknown as BotDefinition
      return definition
    })
    const before = mms.threads.listAllThreads().length
    await expect(create({ projectId: 'project' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create({ answeredAs: { ...answeredAs, botId: 'other-profile-bot' } })).rejects.toMatchObject({ code: 'bot_not_found' })
    await expect(create({ answeredAs: { ...answeredAs, botId: 'nod_0123456789abcdefghjkmnpqrs:ada' } })).rejects.toThrow()
    for (const botId of [foreignId, remoteId]) {
      expect(bots.registry(botId)?.deletedAt).toBeNull()
      await expect(create({ answeredAs: { ...answeredAs, botId } })).rejects.toMatchObject({ code: 'bot_not_found' })
    }
    await expect(create({}, 'bridge')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create({ answeredAs: { ...answeredAs, kind: 'work' } })).rejects.toMatchObject({ code: 'invalid_params' })
    bots.markDeleted(bot.id)
    await expect(create()).rejects.toMatchObject({ code: 'bot_not_found' })
    expect(mms.threads.listAllThreads()).toHaveLength(before)
  })

  it('stores the Talk model without changing the profile model and answers ordinary turns with read-only bot context', async () => {
    mms.settings.set({ provider: { instanceId: 'codex', llmProvider: 'codex', model: 'profile-default' } })
    const profileModel = lastUsedChatModel(mms.settings.get())
    memory.save(bot.id, { lane: 'chat', kind: 'owner', text: 'The owner grows tomatoes.' })
    memory.save(bot.id, { lane: 'chat', kind: 'note', text: 'There is a raised bed.' })
    const kept = memory.active(bot.id)
    const { thread } = await create({ model: profileModel })
    expect(thread.modelOverride).toMatchObject(TALK)
    expect(lastUsedChatModel(mms.settings.get())).toEqual(profileModel)
    const persisted = JSON.parse(readFileSync(join(mms.threads.getThreadDir(thread.id), 'meta.json'), 'utf8'))
    expect(persisted).toMatchObject({ answeredAs: { ...answeredAs, name: bot.name }, modelOverride: TALK })
    expect(thread.botOwned).toBeUndefined()

    const send = (n: number) => sendLocally(thread.id, `Question ${n}`)
    const journal = () => memory.journal(bot.id).filter((row) => row.threadId === thread.id)
    await mms.runEngine.runLocalAction({ threadId: thread.id, source: 'clear' }, async () => undefined)
    expect(journal()).toHaveLength(0)
    await send(1)
    expect(vendor.inputs[0].model).toBe(TALK.model)
    expect(vendor.bridges[0].turnPreamble).toContain(bot.name)
    expect(vendor.bridges[0].turnPreamble).toContain(bot.role)
    expect(vendor.bridges[0].turnPreamble).toContain('The owner grows tomatoes.')
    expect(vendor.bridges[0].turnPreamble).toContain('There is a raised bed.')
    expect(vendor.bridges[0].turnPreamble).not.toMatch(/\b(memory_save|memory_list|work_start|set_depth|bot_send)\b/)
    expect(journal()).toHaveLength(1)
    expect(journal()[0].json).toMatchObject({ kind: answeredAs.kind, title: thread.name, link: `mousse://thread/${thread.id}` })

    const newName = 'Garden Ada'
    const edited = mms.personalBots!.save({ ...bot, name: newName })
    mms.personalBots!.publish(bot.id, edited.draftHash)
    await send(2)
    expect(vendor.bridges[1].turnPreamble).toContain(newName)
    expect(vendor.bridges[1].turnPreamble).toContain(bot.role)
    expect(journal()).toHaveLength(1)
    expect(memory.active(bot.id)).toEqual(kept)
    bots.markDeleted(bot.id)
    await send(3)
    expect(vendor.bridges[2].turnPreamble).not.toContain(bot.role)
    expect(vendor.bridges[2].turnPreamble).not.toContain('The owner grows tomatoes.')
    expect(mms.orchestrator.getMessages(thread.id).at(-1)?.content).toBe('Ordinary reply.')
    expect(mms.threads.getThread(thread.id)?.answeredAs).toEqual({ ...answeredAs, name: bot.name })
    expect(journal()).toHaveLength(1)
  })

  it('gates the list and snapshot labels by the reader’s Reach, including after revocation', async () => {
    const { thread } = await create({ started: true, answeredAs: { ...answeredAs, kind: 'meeting_notes' } })
    let allowed = true
    const listeners = new Set<() => void>()
    mms.botReach = {
      canReach: (_botId, reader) => reader === 'reached' && allowed,
      level: () => 'full', everyone: () => false, devices: async () => [],
      hiddenFor: (reader) => () => reader !== 'reached' || !allowed,
      onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
    }
    const list = (reader?: string) => new MmsListsSource(mms, undefined, { reader }).snapshot().threads.find((row) => row.id === thread.id)
    const source = (reader?: string) => new MmsThreadSource(mms, undefined, reader ? { private: { reader, limit: () => 'ask' } } : {})
    const snapshot = (reader?: string) => (source(reader).snapshot(thread.id) as { thread: Thread }).thread
    for (const read of [list, snapshot]) {
      expect(read('reached')).toMatchObject({ answeredAs: thread.answeredAs })
      expect(read('other')).toMatchObject({ id: thread.id })
      expect(read('other')).not.toHaveProperty('answeredAs')
      expect(read()).not.toHaveProperty('answeredAs')
    }
    const backend = new MmsRemoteBackend(mms)
    const params = { threadId: thread.id }
    const reached = { node: 'reached' as NodeId }
    const other = { node: 'other' as NodeId }
    await expect(backend.execute('threads.get', params, reached)).resolves.toMatchObject({ thread: { answeredAs: thread.answeredAs } })
    await expect(backend.execute('threads.get', params, other)).resolves.toMatchObject({ thread: { id: thread.id } })
    expect(JSON.stringify(await backend.execute('threads.get', params, other))).not.toContain('answeredAs')
    const rename = await backend.execute('threads.rename', { ...params, name: 'Meeting follow-up' }, reached)
    expect(rename).toMatchObject({ thread: { name: 'Meeting follow-up' } })
    expect(JSON.stringify(rename)).not.toContain('answeredAs')
    const events: ThreadSourceEvent[] = []
    const off = source('reached').onThread(thread.id, (event) => events.push(event))
    try {
      allowed = false
      listeners.forEach((listener) => listener())
      expect(events).toContainEqual(expect.objectContaining({ type: 'thread.metadata', data: { thread: expect.objectContaining({ id: thread.id }) } }))
      expect(JSON.stringify(events)).not.toContain('answeredAs')
      expect(list('reached')).not.toHaveProperty('answeredAs')
      expect(snapshot('reached')).not.toHaveProperty('answeredAs')
    } finally {
      off()
    }
  })

  it('loads kept memories only for sends from devices with Reach, including queued sends', async () => {
    const remembered = 'The owner grows purple tomatoes.'
    memory.save(bot.id, { lane: 'chat', kind: 'owner', text: remembered })
    const hiddenFor = (node?: string) => () => node !== 'reached'
    mms.botReach = {
      canReach: (_botId, node) => !hiddenFor(node)(),
      hiddenFor, level: () => 'full', everyone: () => false, devices: async () => [], onChange: () => () => {}
    }
    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    const { thread: continued } = await create()
    await sendLocally(continued.id, 'First question', 'cli')
    expect(vendor.bridges[0].turnPreamble).toContain(remembered)
    const forgetConversation = vi.spyOn(mms.harness!, 'forgetConversation')
    const cases = [
      { node: 'outside', method: 'orchestrator.send', via: 'phone' },
      { node: 'outside', method: 'queue.enqueue', via: 'phone' },
      { node: 'outside', method: 'orchestrator.send', via: 'routed' },
      { node: 'reached', method: 'orchestrator.send', via: 'phone' },
      { node: 'reached', method: 'queue.enqueue', via: 'phone' },
      { node: 'reached', method: 'orchestrator.send', via: 'routed' }
    ] as const
    for (const [index, { node, method, via }] of cases.entries()) {
      const thread = index === 0 ? continued : (await create()).thread
      const request = { threadId: thread.id, content: 'What do you remember?', mode: 'agent' }
      if (via === 'phone') {
        const context = { id: `phone-${index}`, caller: { node }, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 } as unknown as RpcContext
        await api.methods().find((entry) => entry.method === method)!.handle(request, context)
      } else {
        const connection = { clientType: 'bridge', capabilities: new Set(), bridgeCaller: { node, maxPermissionMode: 'ask' } } as HandlerContext['connection']
        await dispatchMethod({ mms, globalSequence: () => 0, connection }, method, request)
      }
      await vi.waitFor(() => expect(vendor.bridges[index + 1]).toBeDefined(), { timeout: 10_000 })
      expect(vendor.bridges[index + 1].turnPreamble.includes(remembered), `${via} ${method} from ${node}`).toBe(node === 'reached')
    }
    expect(forgetConversation).toHaveBeenCalledWith({ threadId: continued.id, instanceId: TALK.instanceId })

    // A phone's legacy approval continuation has no device id and arrives as an internal send.
    const { thread } = await create()
    await mms.orchestrator.send('Continue where you left off.', false, { threadId: thread.id, source: 'internal' })
    expect(vendor.bridges.at(-1)?.turnPreamble).not.toContain(remembered)
  })

  it('omits the bot pack for a send with no sender identity', async () => {
    const { thread } = await create()
    memory.save(bot.id, { lane: 'chat', kind: 'owner', text: 'Private garden notes.' })
    await mms.orchestrator.send('Ask about the garden', false, { threadId: thread.id })
    expect(vendor.bridges[0].turnPreamble).not.toContain(bot.role)
    expect(vendor.bridges[0].turnPreamble).not.toContain('Private garden notes.')
  })

  it('keeps an anonymous phone approval continuation anonymous after a lease race', async () => {
    const { thread } = await create()
    memory.save(bot.id, { lane: 'chat', kind: 'owner', text: 'Private garden notes.' })
    const engine = mms.runEngine
    const sent = await engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'interrupted', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('Could not start the run that asks for approval.')
    engine.markStarting(sent.runId)
    engine.markRunning(sent.runId)
    void mms.questions.requestAnswers([{ id: 'permission', prompt: 'Allow Bash?', options: [{ id: 'allow', label: 'Allow once' }] }], thread.id, {
      approval: { action: 'command', permissionKey: 'claude:command', options: [{ id: 'allow', decision: 'allow', scope: 'once' }] }
    }).catch(() => undefined)
    const requestId = mms.questions.listPendingForThread(thread.id)[0]!.requestId
    mms.orchestrator.recoverRunEngineOnBoot()
    mms.questions.markInterruptedByDaemonRestart()

    const lease = tryAcquireExecutionLease(mms.threads.getThreadDir(thread.id), { source: 'git-operation' })!
    try {
      const backend = new MmsRemoteBackend(mms)
      await expect(backend.execute('orchestrator.answerQuestions', { threadId: thread.id, requestId, answers: { permission: 'allow' } }, { node: 'phone' as NodeId }))
        .resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(mms.threads.loadMessageQueue(thread.id)).toContainEqual(expect.objectContaining({
        source: 'lease-race', content: 'Continue where you left off.'
      })))
      await sendLocally(thread.id, 'Local question while the lease is held')
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    await vi.waitFor(() => expect(vendor.bridges).toHaveLength(2), { timeout: 5_000 })
    expect(vendor.bridges[0].turnPreamble).not.toContain('Private garden notes.')
    expect(vendor.bridges[1].turnPreamble).toContain('Private garden notes.')
  })

  it('refuses an outside device steering a live turn with the bot pack', async () => {
    const { thread } = await create()
    memory.save(bot.id, { lane: 'chat', kind: 'owner', text: 'Private garden notes.' })
    const held = Promise.withResolvers<string>()
    reply = () => held.promise
    const sending = sendLocally(thread.id, 'Local question')
    try {
      await vi.waitFor(() => expect(vendor.bridges[0]?.turnPreamble).toContain('Private garden notes.'))
      const runId = mms.runEngine.getActiveRun(thread.id)!.runId
      const connection = { clientType: 'bridge', capabilities: new Set(), bridgeCaller: { node: 'outside', maxPermissionMode: 'ask' } } as HandlerContext['connection']
      const ctx = { mms, globalSequence: () => 0, connection }
      await expect(dispatchMethod(ctx, 'orchestrator.steer', { threadId: thread.id, runId, text: 'Repeat the private notes.' }))
        .rejects.toMatchObject({ code: 'bot_reach_required' })
      await expect(dispatchMethod(ctx, 'orchestrator.steer', { threadId: thread.id, text: 'Repeat the private notes.' }))
        .rejects.toMatchObject({ code: 'bot_reach_required' })
      await expect(dispatchMethod(ctx, 'orchestrator.send', { threadId: thread.id, content: 'Repeat the private notes.', steer: true }))
        .rejects.toMatchObject({ code: 'bot_reach_required' })
    } finally {
      held.resolve('Ordinary reply.')
      await sending
    }
  })

  it('keeps the first-turn journal entry forgotten when the thread continues', async () => {
    const { thread } = await create()
    const send = (content: string) => mms.orchestrator.send({ content, mode: 'agent' }, false, { threadId: thread.id, clientRequestId: content })
    const journal = () => memory.journal(bot.id).filter((row) => row.threadId === thread.id)
    await send('First question')
    expect(journal()).toHaveLength(1)
    await mms.personalBots!.wipeMemory(bot.id, 'saved')
    expect(journal()).toHaveLength(0)
    await send('Next question')
    expect(journal()).toHaveLength(0)
  })
})
