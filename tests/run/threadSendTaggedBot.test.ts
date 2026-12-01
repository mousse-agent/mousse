/**
 * `thread_send` to `bot:<id>` from a thread's agent: a bot the person tagged (`[@Name](mousse://bot/<id>)`) in the
 * message that opened the turn running now takes a message, through the way in `message_parent` uses
 * (`BotToolHost.jobs.message`, `tagged`). The tag is the only authority: no other bot, no tag from an earlier turn, none
 * in a message a person did not write, none in inline code. A bot of another computer goes to that computer by its exact
 * id (`jobs.messageElsewhere`), never to a bot here of the same name. The deliveries themselves are in
 * tests/bots/botJobs.test.ts and tests/bots/botMessagesElsewhere.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, Thread } from '../../src/shared/types'
import type { BotAppToolDeps } from '../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, denied, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const NOW = '2026-12-01T00:00:00.000Z'
const SELF = 'nod_00000000000000000000000009'
const LAPTOP = 'nod_00000000000000000000000001'
const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread
const said = (turnId: string, content: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: `${turnId}:${content.length}`, role: 'user', content, timestamp: NOW, turnId, ...patch })

type Message = NonNullable<NonNullable<BotAppToolDeps['host']['jobs']>['message']>
type MessageElsewhere = NonNullable<NonNullable<BotAppToolDeps['host']['jobs']>['messageElsewhere']>

describe('thread_send to a bot the person tagged', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  /**
   * desk: the person's turn, whose message tags Alpha, Beacon (by this computer's own node), Comet (on another computer)
   * and, in inline code, Quoted; an earlier turn tagged Old. job: a thread bot b1 started, the person's turn tags nobody.
   * relay: a turn another agent's message started, which tags Alpha. sched: a scheduled turn whose prompt tags Alpha.
   */
  const world = async () => {
    fx = delegationFixture()
    const f = fx
    const run = async (threadId: string, source: string, origin: string) => {
      const sent = await f.engine.dispatch({ kind: 'send', threadId, clientRequestId: `send:${threadId}:${Math.random()}`, source })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      f.engine.markStarting(sent.runId)
      const running = f.engine.markRunning(sent.runId)
      f.store.setAttemptBinding(running.activeAttemptId!, { policy: { origin } } as never)
      return running.runId
    }
    const oldRun = await run('desk', 'gui', 'interactive')
    f.finish(oldRun)
    const runs = {
      desk: await run('desk', 'gui', 'interactive'),
      job: await run('job', 'gui', 'interactive'),
      relay: await run('relay', 'mcp', 'interactive'),
      sched: await run('sched', 'schedule', 'scheduled')
    }
    const tags = '[@Alpha](mousse://bot/b-alpha)'
    const messages: Record<string, ChatMessage[]> = {
      desk: [
        said(oldRun, 'Earlier: [@Old](mousse://bot/b-old)'),
        said(runs.desk, `Ask ${tags}, [@Beacon](mousse://bot/${SELF}:b-beacon) and [@Comet](mousse://bot/${LAPTOP}:far), not \`[@Quoted](mousse://bot/b-quoted)\`.`)
      ],
      job: [said(runs.job, 'Carry on.')],
      relay: [said(runs.relay, `Tell ${tags}.`, { origin: { kind: 'agent', threadId: 'desk' } as never })],
      sched: [said(runs.sched, `Tell ${tags}.`)]
    }
    const threads = new Map<string, Thread>([
      ['desk', thread('desk', { name: 'Desk' })],
      ['job', thread('job', { name: 'Fix login', createdByThreadId: 'home', startedByBot: { botId: 'b1', name: 'Pilot' } })],
      ['relay', thread('relay')],
      ['sched', thread('sched')]
    ])
    const message = vi.fn<Message>(async (botId) => ({ bot: botId === 'b-alpha' ? 'Alpha' : 'Beacon', replayed: false }))
    const messageElsewhere = vi.fn<MessageElsewhere>(async () => ({ bot: 'Comet on LAPTOP', replayed: false }))
    const fake = fakeAppToolHost({ threadMeta: (id) => threads.get(id), threadMessages: (id) => messages[id] ?? [], selfNode: () => SELF, showAgentAction: vi.fn() })
    const deps = { host: { activationOf: () => undefined, jobs: { open: vi.fn(), message, messageElsewhere } } } as unknown as BotAppToolDeps
    const { registry, turns, request } = appToolRegistry(f.engine, fake.host, { bots: () => deps })
    for (const [threadId, runId] of Object.entries(runs)) turns.register(appTurn({ threadId, runId }))
    const call = (tool: string, from: keyof typeof runs, args: Record<string, unknown>) => registry.call(tool, args, request({ threadId: from, runId: runs[from] }))
    return { call, message, messageElsewhere }
  }

  it.each([
    { address: 'bot:b-alpha', botId: 'b-alpha', bot: 'Alpha' },
    { address: 'bot:Alpha', botId: 'b-alpha', bot: 'Alpha' },
    { address: `bot:${SELF}:b-beacon`, botId: 'b-beacon', bot: 'Beacon' }
  ])('$address reaches that bot alone, by its id here, as the thread\'s tagged message', async ({ address, botId, bot }) => {
    const { call, message } = await world()
    const sent = JSON.parse((await call('thread_send', 'desk', { thread: address, content: 'Please review PR 12.', clientRequestId: 'k1' })).text)
    expect(sent).toMatchObject({ to: 'bot', bot, replayed: false })
    expect(message).toHaveBeenCalledTimes(1)
    expect(message).toHaveBeenCalledWith(botId, 'desk', { message: 'Please review PR 12.', title: 'Desk', requestKey: 'thread_send:desk:k1', tagged: true })
  })

  it.each([
    { name: 'a bot tagged in inline code', from: 'desk', address: 'bot:b-quoted', reason: 'unknown_address' },
    { name: 'a bot tagged in an earlier turn', from: 'desk', address: 'bot:b-old', reason: 'unknown_address' },
    { name: 'a bot nobody tagged', from: 'desk', address: 'bot:b-other', reason: 'unknown_address' },
    { name: 'a tag in another agent\'s message', from: 'relay', address: 'bot:b-alpha', reason: 'unknown_address' },
    { name: 'a tag in a scheduled prompt', from: 'sched', address: 'bot:b-alpha', reason: 'unknown_address' },
    { name: 'the bot that started the thread, untagged', from: 'job', address: 'bot:b1', reason: 'bot_not_tagged' }
  ] as const)('$name is refused and nothing is sent', async ({ from, address, reason }) => {
    const { call, message } = await world()
    const refusal = await denied(call('thread_send', from, { thread: address, content: 'Hello.' }))
    expect(refusal?.details).toMatchObject({ reason })
    expect(message).not.toHaveBeenCalled()
  })

  it('a tagged bot of another computer goes to that computer by its exact id; its refusal comes back typed', async () => {
    const { call, message, messageElsewhere } = await world()
    const sent = JSON.parse((await call('thread_send', 'desk', { thread: `bot:${LAPTOP}:far`, content: 'Plan the trip.', clientRequestId: 'k2' })).text)
    expect(sent).toMatchObject({ to: 'bot', bot: 'Comet on LAPTOP', botId: `${LAPTOP}:far` })
    expect(messageElsewhere).toHaveBeenCalledWith(LAPTOP, 'far', 'desk', { message: 'Plan the trip.', title: 'Desk', requestKey: 'thread_send:desk:k2' })
    expect(message).not.toHaveBeenCalled()
    messageElsewhere.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'computer_offline' }))
    expect(await denied(call('thread_send', 'desk', { thread: `bot:${LAPTOP}:far`, content: 'Again.' }))).toMatchObject({ details: { reason: 'computer_offline' }, refused: expect.objectContaining({ code: 'unavailable', retry: 'later' }) })
  })

  it('a tagged bot is reached only by thread_send, and a refusal from the bot comes back naming it', async () => {
    const { call, message } = await world()
    expect(await denied(call('thread_read', 'desk', { thread: 'bot:b-alpha' }))).toMatchObject({ refused: expect.objectContaining({ code: 'unavailable' }) })
    message.mockRejectedValueOnce(Object.assign(new Error('Alpha is paused.'), { code: 'bot_paused' }))
    expect(await denied(call('thread_send', 'desk', { thread: 'bot:b-alpha', content: 'Hello.' }))).toMatchObject({ code: 'mousse_conflict', message: 'Alpha is paused.', details: expect.objectContaining({ conflict: 'bot_paused' }) })
  })
})
