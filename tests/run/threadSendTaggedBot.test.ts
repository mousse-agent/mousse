/**
 * `thread_send` to `bot:<name>` from a thread's agent reaches any of the owner's bots, tagged in that thread or not,
 * through the same port as `message_parent` (`BotToolHost.jobs.message`, `tagged`). A bot the owner doesn't have is
 * unknown, and work a webhook started reaches only a bot the person tagged (none in a message a person did not write,
 * none Markdown shows as text: code, fenced or inline, or escaped). A bot of another
 * computer goes to that computer by its exact id (`jobs.messageElsewhere`), never to a bot here of the same name. A turn
 * a person on another computer wrote names that computer (as the run's log recorded it) to the bot's computer, which
 * checks it; a remote device's turn that names none sends nothing. The deliveries themselves are in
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
const STUDIO = 'nod_00000000000000000000000002'
const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread
const said = (turnId: string, content: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: `${turnId}:${content.length}`, role: 'user', content, timestamp: NOW, turnId, ...patch })

type Message = NonNullable<NonNullable<BotAppToolDeps['host']['jobs']>['message']>
type MessageElsewhere = NonNullable<NonNullable<BotAppToolDeps['host']['jobs']>['messageElsewhere']>

describe('thread_send to one of the owner\'s bots', () => {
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
  const world = async (oldTagSource = 'gui') => {
    fx = delegationFixture()
    const f = fx
    const run = async (threadId: string, source: string, origin: string) => {
      const sent = await f.engine.dispatch({ kind: 'send', threadId, clientRequestId: `send:${threadId}:${Math.random()}`, source, ...(source === 'remote' ? { sentByOwner: true as const } : {}) })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      f.engine.markStarting(sent.runId)
      const running = f.engine.markRunning(sent.runId)
      f.store.setAttemptBinding(running.activeAttemptId!, { policy: { origin } } as never)
      return running.runId
    }
    const oldRun = await run('desk', oldTagSource, 'interactive')
    f.finish(oldRun)
    const runs = {
      desk: await run('desk', 'gui', 'interactive'),
      job: await run('job', 'gui', 'interactive'),
      relay: await run('relay', 'mcp', 'interactive'),
      sched: await run('sched', 'schedule', 'scheduled'),
      phone: await run('phone', 'remote', 'interactive')
    }
    const tags = '[@Alpha](mousse://bot/b-alpha)'
    const messages: Record<string, ChatMessage[]> = {
      desk: [
        said(oldRun, 'Earlier: [@Old](mousse://bot/b-old)'),
        said(runs.desk, [
          `Ask ${tags}, [@Beacon](mousse://bot/${SELF}:b-beacon) and [@Comet](mousse://bot/${LAPTOP}:far), not \`[@Quoted](mousse://bot/b-quoted)\`,`,
          'nor \\[@Escaped\\](mousse://bot/b-escaped):',
          '',
          '```',
          '[@Fenced](mousse://bot/b-fenced)',
          '```',
          '',
          '    [@Indented](mousse://bot/b-indented)'
        ].join('\n'))
      ],
      job: [said(oldRun, 'Copied: [@Old](mousse://bot/b-old)'), said(runs.job, `Carry on, [@Pilot](mousse://bot/${SELF}:b1).`)],
      relay: [said(runs.relay, `Tell ${tags}.`, { origin: { kind: 'agent', threadId: 'desk' } as never })],
      sched: [said(runs.sched, `Tell ${tags}.`)],
      phone: [said(runs.phone, `Tell ${tags}.`)]
    }
    const threads = new Map<string, Thread>([
      ['desk', thread('desk', { name: 'Desk' })],
      ['job', thread('job', { name: 'Fix login', createdByThreadId: 'home', startedByBot: { botId: 'b1', name: 'Pilot' } })],
      ['relay', thread('relay')],
      ['sched', thread('sched')],
      ['phone', thread('phone')]
    ])
    // What each run's log says other computers sent it (`run.sent_from`); undefined: the log can't be read.
    const sentFrom: Record<string, string[] | undefined> = {}
    const message = vi.fn<Message>(async (botId) => ({ bot: botId === 'b-alpha' ? 'Alpha' : 'Beacon', replayed: false }))
    const messageElsewhere = vi.fn<MessageElsewhere>(async () => ({ bot: 'Comet on LAPTOP', replayed: false }))
    const fake = fakeAppToolHost({ threadMeta: (id) => threads.get(id), threadMessages: (id) => messages[id] ?? [], selfNode: () => SELF, runSentFrom: (_threadId, runId) => (runId in sentFrom ? sentFrom[runId] : []), showAgentAction: vi.fn() })
    // The owner's bots, as the bot port lists them: Old, Quoted and the rest of the tags name none of them.
    const ownerBots = [
      { botId: 'b-alpha', name: 'Alpha' }, { botId: 'b-beacon', name: 'Beacon' }, { botId: 'b-other', name: 'Other' },
      { botId: 'b1', name: 'Pilot' }, { botId: `${LAPTOP}:far`, name: 'Comet', computer: 'LAPTOP' }, { botId: `${LAPTOP}:quiet`, name: 'Quiet', computer: 'LAPTOP' }
    ]
    const deps = { host: { activationOf: () => undefined, jobs: { open: vi.fn(), message, messageElsewhere }, bots: { list: (except: string) => ownerBots.filter((bot) => bot.botId !== except) } } } as unknown as BotAppToolDeps
    const connect = () => {
      const { registry, turns, request } = appToolRegistry(f.engine, fake.host, { bots: () => deps })
      for (const [threadId, runId] of Object.entries(runs)) turns.register(appTurn({ threadId, runId }))
      return (tool: string, from: keyof typeof runs, args: Record<string, unknown>) => registry.call(tool, args, request({ threadId: from, runId: runs[from] }))
    }
    return { call: connect(), connect, message, messageElsewhere, sentFrom, runs, oldRun }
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
    { name: 'a bot tagged in a fenced code block', from: 'desk', address: 'bot:b-fenced', reason: 'unknown_address' },
    { name: 'a bot tagged in an indented code block', from: 'desk', address: 'bot:b-indented', reason: 'unknown_address' },
    { name: 'an escaped tag', from: 'desk', address: 'bot:b-escaped', reason: 'unknown_address' },
    { name: 'a bot the owner doesn\'t have, tagged in copied history', from: 'job', address: 'bot:b-old', reason: 'unknown_address' },
    { name: 'an untagged bot from work a webhook started (a tag in its prompt counts for nothing)', from: 'sched', address: 'bot:b-alpha', reason: 'started_by_webhook' },
    { name: 'the bot that started the thread', from: 'job', address: 'bot:b1', reason: 'own_bot' },
    { name: 'the bot that started the thread, tagged with this computer\'s qualified id', from: 'job', address: `bot:${SELF}:b1`, reason: 'unknown_address' }
  ] as const)('$name is refused and nothing is sent', async ({ from, address, reason }) => {
    const { call, message } = await world()
    const refusal = await denied(call('thread_send', from, { thread: address, content: 'Hello.' }))
    expect(refusal?.details).toMatchObject({ reason })
    expect(message).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'a bot nobody tagged, by its name', from: 'desk', address: 'bot:Other', botId: 'b-other', bot: 'Beacon' },
    { name: 'a bot tagged only in another agent\'s message', from: 'relay', address: 'bot:alpha', botId: 'b-alpha', bot: 'Alpha' },
    { name: 'a bot nobody tagged, from a thread a bot started', from: 'job', address: 'bot:Alpha', botId: 'b-alpha', bot: 'Alpha' }
  ] as const)('$name is reached without a tag', async ({ from, address, botId, bot }) => {
    const { call, message } = await world()
    const sent = JSON.parse((await call('thread_send', from, { thread: address, content: 'Please look.', clientRequestId: 'k9' })).text)
    expect(sent).toMatchObject({ to: 'bot', bot, botId })
    expect(message).toHaveBeenCalledWith(botId, from, expect.objectContaining({ message: 'Please look.', requestKey: `thread_send:${from}:k9`, tagged: true }))
  })

  it('an untagged bot of another computer goes there by its exact id, named by its computer', async () => {
    const { call, messageElsewhere } = await world()
    await call('thread_send', 'desk', { thread: 'bot:Quiet', content: 'Plan the trip.', clientRequestId: 'k8' })
    expect(messageElsewhere).toHaveBeenCalledWith(LAPTOP, 'quiet', 'desk', { message: 'Plan the trip.', title: 'Desk', requestKey: 'thread_send:desk:k8' })
  })

  it('reaches a bot tagged in an earlier turn after rebuilding the tool registry', async () => {
    const { connect, message } = await world()
    const call = connect()
    const sent = JSON.parse((await call('thread_send', 'desk', { thread: 'bot:Old', content: 'Please follow up.', clientRequestId: 'followup' })).text)
    expect(sent).toMatchObject({ to: 'bot', botId: 'b-old' })
    expect(message).toHaveBeenCalledWith('b-old', 'desk', { message: 'Please follow up.', title: 'Desk', requestKey: 'thread_send:desk:followup', tagged: true })
  })

  it.each([
    { address: 'bot:b-alpha', port: 'message' },
    { address: `bot:${LAPTOP}:far`, port: 'messageElsewhere' }
  ] as const)('delivers to $address with notify true and explains that it was skipped', async ({ address, port }) => {
    const worldState = await world()
    const sent = JSON.parse((await worldState.call('thread_send', 'desk', { thread: address, content: 'Please follow up.', clientRequestId: 'notify', notify: true })).text)
    expect(sent).toMatchObject({ to: 'bot', replayed: false, note: expect.stringMatching(/notify was skipped.*bots.*done notice/i) })
    expect(worldState[port]).toHaveBeenCalledTimes(1)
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

  describe('a turn a person on another computer wrote', () => {
    it('keeps the original and current device checks on a follow-up without a tag', async () => {
      const { call, message, sentFrom, runs, oldRun } = await world('remote')
      sentFrom[oldRun] = [STUDIO]
      sentFrom[runs.desk] = [LAPTOP]
      await call('thread_send', 'desk', { thread: 'bot:Old', content: 'Please follow up.', clientRequestId: 'followup' })
      expect(message).toHaveBeenCalledWith('b-old', 'desk', { message: 'Please follow up.', title: 'Desk', requestKey: 'thread_send:desk:followup', tagged: true, from: [STUDIO, LAPTOP] })
      sentFrom[oldRun] = []
      expect(await denied(call('thread_send', 'desk', { thread: 'bot:Old', content: 'Again.' }))).toMatchObject({ details: { reason: 'bot_not_shared' } })
      expect(message).toHaveBeenCalledTimes(1)
    })

    it('names that computer to the bot here, which refuses it when it may not reach the bot, before anything is kept', async () => {
      const { call, message, sentFrom, runs } = await world()
      sentFrom[runs.desk] = [STUDIO]
      await call('thread_send', 'desk', { thread: 'bot:b-alpha', content: 'Please review PR 12.', clientRequestId: 'k1' })
      expect(message).toHaveBeenCalledWith('b-alpha', 'desk', { message: 'Please review PR 12.', title: 'Desk', requestKey: 'thread_send:desk:k1', tagged: true, from: [STUDIO] })
      for (const code of ['bot_not_shared', 'bots_off_there'] as const) {
        message.mockRejectedValueOnce(Object.assign(new Error("Alpha isn't shared with the computer this turn's message came from."), { code }))
        expect(await denied(call('thread_send', 'desk', { thread: 'bot:b-alpha', content: `Again (${code}).` }))).toMatchObject({ details: { reason: code, bot: 'b-alpha' }, refused: expect.objectContaining({ code: 'scope_denied' }) })
      }
    })

    it("names that computer to a bot of a third computer, but not the bot's own computer, which checks this one as always", async () => {
      const { call, messageElsewhere, sentFrom, runs } = await world()
      sentFrom[runs.desk] = [STUDIO, SELF]
      await call('thread_send', 'desk', { thread: `bot:${LAPTOP}:far`, content: 'Plan the trip.', clientRequestId: 'k2' })
      expect(messageElsewhere).toHaveBeenLastCalledWith(LAPTOP, 'far', 'desk', { message: 'Plan the trip.', title: 'Desk', requestKey: 'thread_send:desk:k2', from: [STUDIO] })
      sentFrom[runs.desk] = [LAPTOP]
      await call('thread_send', 'desk', { thread: `bot:${LAPTOP}:far`, content: 'Plan it again.', clientRequestId: 'k3' })
      expect(messageElsewhere).toHaveBeenLastCalledWith(LAPTOP, 'far', 'desk', { message: 'Plan it again.', title: 'Desk', requestKey: 'thread_send:desk:k3' })
    })

    it.each([
      { name: "a remote device's turn whose log names no computer", from: 'phone', unreadable: false },
      { name: "a turn whose log can't be read", from: 'desk', unreadable: true }
    ] as const)('$name sends nothing', async ({ from, unreadable }) => {
      const { call, message, sentFrom, runs } = await world()
      if (unreadable) sentFrom[runs.desk] = undefined
      expect(await denied(call('thread_send', from, { thread: 'bot:b-alpha', content: 'Hello.' }))).toMatchObject({ details: { reason: 'bot_not_shared' }, refused: expect.objectContaining({ code: 'scope_denied' }) })
      expect(message).not.toHaveBeenCalled()
    })
  })
})
