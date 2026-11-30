import { afterEach, describe, expect, it, vi } from 'vitest'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItems, trackReplyPromises } from '../../src/mms/bots/memory/items'
import { OwnerAsks } from '../../src/mms/bots/ownerAsks'
import { BotStore } from '../../src/mms/bots/store/BotStore'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import type { Thread } from '../../src/shared/types'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../bots/botFixture'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'

let fixture: BotFixture | undefined
afterEach(() => fixture?.close())

describe('personal bot owner asks', () => {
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
      expect(after.reserve({ ...request, from: 'chat-replay', payload: { title: 'Reworded' } })).toEqual(intent)
      expect(() => after.reserve({ ...request, retryFrom: intent.key })).toThrow('must know the previous attempt has ended')
      expect(after.reserve({ ...request, ask: asks[1]!.ask }).key).not.toBe(intent.key)
    } finally {
      reopened.close()
    }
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
    const sent = vi.fn(async () => ({ runId: 'follow-up', sequence: 1, queued: false, replayed: false }))
    const { host } = fakeAppToolHost({
      botRole: (id) => f.bots.roleOf(id),
      listProjects: () => [{ id: 'project', name: 'Mousse' }],
      threadMeta: (id) => id === priorThread
        ? { id, name: notice, projectId: 'project' } as Thread
        : undefined,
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
      expect(refusalOf(await fromNotice('thread_create', {
        kind: 'thread', title: 'Another title', message: text, projectId: 'project'
      }))).toBeTruthy()
      expect(refusalOf(await fromNotice('thread_create', { ...launch, clientRequestId: 'different-call' }))).toBeTruthy()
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
    expect(JSON.parse(replay.text)).toMatchObject({ threadId: 'thread-1', replayed: true })
    const update = await fromOwner('item_save', { ask: ask.ask, text: 'Reworded item', state: 'building' })
    expect(JSON.parse(update.text)).toMatchObject({ id: 'i1', open: 1 })
    expect(await fromOwner('item_save', { text: 'Another way to word this owner ask' })).toMatchObject({ isError: true })
    await finish(f, noticeTurn.payload, 'completed', { text: 'I’ll build the requested feature in a new thread.' })
    const noticeReply = f.journal.find((row) => row.activationId === noticeTurn.payload.activationId && row.kind === 'bot_msg')
    expect(noticeReply).toBeDefined()
    memory.append(noticeReply!)
    expect(trackReplyPromises(memory, botId, { activationId: noticeTurn.payload.activationId })).toBe(0)
    expect(started.size).toBe(1)
    expect(f.store.jobsOfOwnerAsk(botId, ask.ask)).toHaveLength(1)
    expect(botItems(memory, botId)).toMatchObject([{ id: 'i1', ownerAsk: ask.ask, links: ['mousse://thread/thread-1'] }])
  })
})
