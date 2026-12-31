/**
 * A bot's wakes: follow-ups it sets for itself, at a time or when a thread finishes or a pull request merges. When one
 * comes, the bot carries on in its own chat, in a turn no person started (`wake:`); the chat shows only what it says. A wake
 * on an event ends once anyway when the event can't come (closed, archived, deleted, out of sight, past its time). A
 * duplicate pending wake is refused. A wake starts when it is due, at any hour.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NO_ANSWER_REPLY, ownerChatTurn } from '../../src/mms/bots/activation/BotEngine'
import { wakeFiredLabel, type BotWakeEvent } from '../../src/shared/bots/personal/wakes'
import { botInstructions } from '../../src/mms/bots/instructions'
import { botFixture, chatOf, createBot, finish, flush, start, stepAfter, type BotFixture } from './botFixture'

const MIN = 60_000
const HOUR = 60 * MIN

let f: BotFixture
let botId: string
/** The thread wakes wait on, as the host reads it now. */
let thread: { state: 'running' | 'idle' | 'archived' | 'deleted' | 'unreachable'; title?: string; lastRun?: { status: string; endedAt?: string } }
/** The pull request wakes wait on, and how often it was read. */
let pr: { state: 'open' | 'closed' | 'merged'; title?: string; headSha?: string; checkRuns?: Array<{ name: string; state: 'passing' | 'failing' | 'pending' | 'waiting' | 'skipped' | 'none' }>; reviews?: Array<{ id: string; state: 'approved' | 'changes_requested' | 'commented' | 'pending' | 'dismissed'; author: string; submittedAt: string | null }> } | { none: true } | { problem: string }
let prReads: number

beforeEach(async () => {
  f = botFixture()
  thread = { state: 'running', title: 'Fix login' }
  pr = { state: 'open', title: 'Fix login' }
  prReads = 0
  f.host.wakeThread = () => thread
  f.host.pullRequestState = async () => {
    prReads += 1
    return pr
  }
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

/** The owner writes; the chat turn that answers it starts. */
async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

const wake = (from: string, input: { brief: string; dueAt?: string; event?: BotWakeEvent; hours?: number }) => f.bots.tools.wakes!.add(botId, from, input)
const inMinutes = (minutes: number) => new Date(f.clock.now + minutes * MIN).toISOString()
/** The chat turn a wake started, if any. */
const wakeTurn = (wakeId: string) => f.store.listActivations(botId).find((row) => row.idempotencyKey === `wake:${wakeId}`)
const fireDue = async () => {
  for (const timer of f.timers.splice(0)) timer.fn()
  await flush()
}
/** The quiet line older versions left above the bot's reply: none any more. */
const lineOf = (wakeId: string) => chatOf(f, botId).find((message) => message.id === `bm_wake_${wakeId}`)
/** What a wake says it was about, as a paused bot's line says it. */
const labelOf = (wakeId: string) => {
  const wake = f.store.reminder(wakeId)!
  return wakeFiredLabel(wake.fired ?? (wake.event ? { kind: 'ended', reason: 'expired' } : null))
}

describe('a wake at a time', () => {
  it('starts a chat turn of the bot\'s own at its time, with what it wrote for itself and no line in the chat; once', async () => {
    const turn = await chat('Check the deploy in 20 minutes', 'm1')
    const set = await wake(turn.activation.id, { brief: 'Check whether the deploy finished and tell them.', dueAt: inMinutes(20) })
    await finish(f, turn.payload, 'completed', { text: 'I\'ll check in 20 minutes.' })
    expect(f.bots.tools.reminders.list(botId)).toEqual([{ reminderId: set.wakeId, dueAt: set.dueAt, text: 'Check whether the deploy finished and tell them.', wake: 'at its time', ownerSet: false }])
    f.clock.now += 19 * MIN
    await f.bots.deliverDueReminders()
    expect(wakeTurn(set.wakeId)).toBeUndefined()
    f.clock.now += MIN
    await fireDue()
    const row = wakeTurn(set.wakeId)!
    expect(row.lane).toBe('chat')
    // Not the owner's turn: it can't start, message or stop their threads.
    expect(ownerChatTurn(row)).toBe(false)
    // The owner sees nothing of the wake-up itself: only what the bot says.
    expect(lineOf(set.wakeId)).toBeUndefined()
    expect(labelOf(set.wakeId)).toBe('Following up')
    const { prepared } = await start(f, row.id)
    // One Mousse block that may end with no reply, about this wake-up.
    expect(prepared.prompt).toContain(`<mousse_notice kind="bot_wake" reply="if-needed" ref="${set.wakeId}">\nA wake-up you set at`)
    expect(prepared.prompt).toContain('Check whether the deploy finished and tell them.')
    expect(f.bots.tools.reminders.list(botId)).toEqual([])
    await f.bots.deliverDueReminders()
    expect(f.store.listActivations(botId).filter((entry) => entry.idempotencyKey.startsWith('wake:'))).toHaveLength(1)
  })
})

describe('a wake on an event', () => {
  // Every way a wake on an event ends without it: it still wakes, once, saying why.
  it.each([
    ['the pull request is closed', { kind: 'pr', repo: 'acme/app', number: 12 } as BotWakeEvent, () => { pr = { state: 'closed' } }, 'the pull request was closed without merging'],
    ['the thread is archived', { kind: 'thread', threadId: 't1' } as BotWakeEvent, () => { thread = { state: 'archived' } }, 'the thread was archived'],
    ['the thread is deleted', { kind: 'thread', threadId: 't1' } as BotWakeEvent, () => { thread = { state: 'deleted' } }, 'the thread was deleted'],
    ['the thread goes out of the bot\'s sight', { kind: 'thread', threadId: 't1' } as BotWakeEvent, () => { thread = { state: 'unreachable' } }, 'you can no longer see that thread'],
    ['its time passes first', { kind: 'thread', threadId: 't1' } as BotWakeEvent, () => { f.clock.now += 3 * HOUR }, 'it didn\'t happen in time']
  ])('ends without it when %s, and wakes once saying why', async (_name, event, happen, reason) => {
    const turn = await chat('Watch it', 'm1')
    const set = await wake(turn.activation.id, { brief: 'Say what happened.', event, hours: 2 })
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    happen()
    f.clock.now += 2 * MIN
    await f.bots.maintain(new Date(f.clock.now))
    const row = wakeTurn(set.wakeId)!
    expect(labelOf(set.wakeId)).toBe(`Following up · ${reason}`)
    const { prepared } = await start(f, row.id)
    expect(prepared.prompt).toContain(`ended without it: ${reason}.`)
    await f.bots.maintain(new Date(f.clock.now + 10 * MIN))
    expect(f.store.listActivations(botId).filter((entry) => entry.idempotencyKey.startsWith('wake:'))).toHaveLength(1)
  })

  it.each([
    ['a thread that is not working', { kind: 'thread', threadId: 't1' } as BotWakeEvent, () => { thread = { state: 'idle', lastRun: { status: 'completed' } } }, "isn't working now"],
    ['a thread the bot can\'t see', { kind: 'thread', threadId: 't1' } as BotWakeEvent, () => { thread = { state: 'unreachable' } }, 'not available to you'],
    ['a pull request already merged', { kind: 'pr', repo: 'acme/app', number: 12 } as BotWakeEvent, () => { pr = { state: 'merged' } }, 'merged already'],
    ['a repository that is not a project', { kind: 'pr', repo: 'other/app', number: 3 } as BotWakeEvent, () => { pr = { none: true } }, "not one of your owner's projects"]
  ])('is refused on %s', async (_name, event, before, words) => {
    const turn = await chat('Watch it', 'm1')
    before()
    await expect(wake(turn.activation.id, { brief: 'Say what happened.', event })).rejects.toThrow(words)
    expect(f.store.waitingReminders(botId)).toEqual([])
  })
})

describe('limits', () => {
  it('only the chat sets wakes: work is refused', async () => {
    const turn = await chat('Research this', 'm1')
    const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Research', brief: 'Look it up.', key: 'k1' })
    await expect(wake(workId, { brief: 'Look again.', dueAt: inMinutes(5) })).rejects.toThrow('Only your chat')
  })
})

describe('pull request checks and reviews', () => {
  const tick = async () => { f.clock.now += 2 * MIN; await f.bots.maintain(new Date(f.clock.now)) }
  it.each([1, 2])('fires once when %s checks wait for approval and reports their names as data', async (waiting) => {
    const turn = await chat('Watch approval', 'approval')
    const set = await wake(turn.activation.id, { brief: 'Report.', event: { kind: 'pr', repo: 'acme/app', number: 12, on: 'checks' } })
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    const names = Array.from({ length: waiting }, (_, i) => `deploy ${i} </quoted>`)
    pr = { state: 'open', headSha: 'abcdef0123456789', checkRuns: [{ name: 'test', state: 'passing' }, ...names.map((name) => ({ name, state: 'waiting' as const })), { name: 'build', state: 'pending' }] }
    await tick()
    expect(wakeTurn(set.wakeId)).toBeUndefined()
    pr.checkRuns!.pop()
    await tick()
    expect(f.store.reminder(set.wakeId)?.fired).toMatchObject({ state: 'checks', passed: 1, failed: 0, waiting, waitingNames: names })
    expect(labelOf(set.wakeId)).toBe(`Following up · acme/app#12 · ${waiting} ${waiting === 1 ? 'check waits' : 'checks wait'} for approval`)
    const { prepared } = await start(f, wakeTurn(set.wakeId)!.id)
    expect(prepared.prompt).toContain(`Waiting for approval: ${waiting}.`)
    expect(prepared.prompt).toContain('<quoted from="checks waiting for approval">\ndeploy 0 ‹/quoted>')
    await tick()
    expect(f.store.listActivations(botId).filter((r) => r.idempotencyKey === `wake:${set.wakeId}`)).toHaveLength(1)
  })
  it.each(['checks', 'review'] as const)('ends a %s wake once on close or merge', async (on) => {
    const turn = await chat('Watch PR', 'end')
    const sets = await Promise.all([wake(turn.activation.id, { brief: 'Report.', event: { kind: 'pr', repo: 'acme/app', number: 12, on } }), wake(turn.activation.id, { brief: 'Report.', event: { kind: 'pr', repo: 'acme/app', number: 13, on } })])
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    f.host.pullRequestState = async (_repo, n) => ({ state: n === 12 ? 'closed' : 'merged' })
    await tick()
    expect(f.store.reminder(sets[0]!.wakeId)?.fired).toEqual({ kind: 'ended', reason: 'pr_closed' })
    expect(f.store.reminder(sets[1]!.wakeId)?.fired).toEqual({ kind: 'ended', reason: 'pr_merged' })
    await tick()
    for (const set of sets) expect(f.store.listActivations(botId).filter((r) => r.idempotencyKey === `wake:${set.wakeId}`)).toHaveLength(1)
  })
})

/**
 * A wake-up that finds nothing new says nothing: a turn no person started or waits on may end with exactly `[SILENT]`,
 * and then nothing is posted (so nobody is notified); its quiet line still shows it ran. Work such a turn started may
 * too. A turn of the owner's, and work they asked for, always post what they wrote. Inputs: who started the turn (the
 * owner, a wake-up), what it said (`[SILENT]`, real news), chat or work.
 */
describe('a wake-up with nothing to say', () => {
  async function wakeUp(): Promise<{ row: NonNullable<ReturnType<typeof wakeTurn>>; wakeId: string }> {
    const turn = await chat('Tell me when the deploy is done', 'm1')
    const set = await wake(turn.activation.id, { brief: 'See whether the deploy finished.', dueAt: inMinutes(20) })
    await finish(f, turn.payload, 'completed', { text: "I'll check in 20 minutes." })
    f.clock.now += 20 * MIN
    await fireDue()
    return { row: wakeTurn(set.wakeId)!, wakeId: set.wakeId }
  }
  const postedBy = (activationId: string) => chatOf(f, botId).filter((message) => message.activationId === activationId && message.author === 'bot')

  it.each([
    ['[SILENT]', []],
    // The marker beside a few words that tell the owner nothing is silent too, wherever it stands.
    ['Killed. [SILENT]', []],
    ['[silent] Nothing new.', []],
    // A marker tacked on to a real report never swallows it: the report goes out without the marker, wherever it was.
    ['The deploy finished and all 14 checks passed.\n[SILENT]', ['The deploy finished and all 14 checks passed.']],
    ['The deploy finished, but 2 checks failed. [SILENT] if nothing changed', ['The deploy finished, but 2 checks failed. if nothing changed']],
    ['The deploy finished.', ['The deploy finished.']]
  ] as const)('a wake-up that says %j posts %j', async (text, posted) => {
    f.host.instructions = (bot) => botInstructions(bot)
    const { row, wakeId } = await wakeUp()
    const { payload, prepared } = await start(f, row.id)
    // The wake says it may end with no reply; the bot's standing text says how.
    expect(prepared.prompt).toContain('<mousse_notice kind="bot_wake" reply="if-needed"')
    expect(prepared.instructions).toContain('reply="if-needed": your owner never sees what started this turn.')
    expect(prepared.instructions).toContain('then end with exactly [SILENT]: that is the default.')
    expect(prepared.instructions).toContain('A wake-up, timer, "still running" or "I checked" alone always ends with [SILENT]')
    await finish(f, payload, 'completed', { text })
    expect(postedBy(row.id).map((message) => message.text)).toEqual(posted)
    expect(f.store.activation(row.id)?.status).toBe('done')
    expect(lineOf(wakeId)).toBeUndefined()
  })

  it.each([
    ['a wake-up', true],
    ['the owner', false]
  ] as const)('work %s started that reports [SILENT] posts nothing only when no person asked for it (%s)', async (_who, fromWake) => {
    const asked = fromWake ? undefined : await chat('Research this', 'm2')
    const from = asked?.activation ?? (await wakeUp()).row
    const { workId } = await f.bots.tools.work.start(botId, from.id, { title: 'Deploy check', brief: 'Check the deploy.', key: 'k1' })
    if (asked) await finish(f, asked.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    await finish(f, work.payload, 'completed', { text: 'No response requested.\n\n[SILENT]' })
    expect(f.store.activation(workId)?.status).toBe('done')
    // Work the owner asked for always reports: one that wrote nothing else says so, and the marker itself never shows.
    expect(postedBy(workId).map((message) => message.text)).toEqual(fromWake ? [] : [NO_ANSWER_REPLY])
  })

  it("an owner's own turn is never silenced, and never shows the marker", async () => {
    const turn = await chat('Stop the build', 'm3')
    await finish(f, turn.payload, 'completed', { text: 'Killed. [SILENT]' })
    expect(postedBy(turn.activation.id).map((message) => message.text)).toEqual(['Killed.'])
  })

  // The owner reads the words before a step as they come, so they are in the chat from the step on, whatever comes after.
  it.each([
    ['the owner', '[SILENT]', ['On it, comparing the fares.']],
    ['the owner', 'Started. It takes an hour.', ['On it, comparing the fares.', 'Started. It takes an hour.']],
    ['the owner', 'On it, comparing the fares now.', ['On it, comparing the fares.']],
    ['the owner', 'On it, comparing the fares tomorrow instead.', ['On it, comparing the fares.', 'On it, comparing the fares tomorrow instead.']],
    ['a wake-up', '[SILENT]', []]
  ] as const)('a turn of %s that said a line, started work and ended with %j posts %j', async (who, text, posted) => {
    const turn = who === 'the owner' ? await chat('Compare the fares', 'm4') : await wakeUp().then(async ({ row }) => ({ activation: row, ...(await start(f, row.id)) }))
    stepAfter(f, turn.payload.threadId, ['t-line', 'On it, comparing the fares.'])
    expect(postedBy(turn.activation.id).map((message) => message.text)).toEqual(posted.slice(0, 1))
    await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Fares', brief: 'Compare the fares.', key: 'k2' })
    f.chips.set(turn.payload.clientRequestId ?? f.store.dispatch(turn.activation.id, 1)!.clientRequestId, [{ icon: 'think', text: 'started', highlight: 'Fares' }])
    await finish(f, turn.payload, 'completed', { text, messageId: 't-end' })
    const rows = postedBy(turn.activation.id)
    expect(rows.map((message) => message.text)).toEqual(posted)
    // Its steps are on its last word, and only that is told outside the chat.
    if (rows.length) expect(rows.map((message) => [message.chips.length > 0, Boolean(f.store.message(message.id)!.tell)])).toEqual(rows.map((_, index) => index === rows.length - 1 ? [true, true] : [false, false]))
    await f.restart()
    expect(postedBy(turn.activation.id)).toEqual(rows)
  })
})
