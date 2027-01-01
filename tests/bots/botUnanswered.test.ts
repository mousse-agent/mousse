/**
 * What the owner wrote and got no answer to is never lost and never sent twice (docs/bots.md, "What the owner read
 * stays"): a usage limit's end answers it, Retry answers it again, and Stop stops everything that waits. Over a real
 * engine and a real `bots.db`, with the prompts its model would read.
 *
 * Inputs: how the turn ended (a limit with a reset time, without one, on a picked model; a failure; a Stop; refused as it
 * was sent), what waited with it (nothing; a message it had not read; another device's turn; one only said), whether it had
 * written or done something, and what comes first after that (the limit's end, Resume, another message, Retry, twice).
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NO_ANSWER_REPLY } from '../../src/mms/bots/activation/BotEngine'
import { NOT_DELIVERED_TEXT } from '../../src/mms/bots/chat/BotChatService'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotOwnerTurn } from '../../src/shared/bots/personal/definition'
import { chatRows } from '../../src/renderer/components/bots/botChatShape'
import { botFixture, chatOf, createBot, finish, flush, PI, runDispatch, start, type BotFixture } from './botFixture'

const CLAUDE = { instanceId: 'claude:main', model: 'claude-x' }
const PHONE = `nod_${'7'.repeat(26)}`
/** A phone whose chat the owner lets the bot's offered messages go from on their own. */
const granted: BotOwnerTurn = { node: PHONE, offers: 2, run: '0'.repeat(8) + '-0000-4000-8000-' + '0'.repeat(12) }
const MINUTE = 60_000
const HOUR = 60 * MINUTE

let f: BotFixture
let botId: string
let sent = 0

beforeEach(async () => {
  f = botFixture()
  f.candidates = [CLAUDE, PI]
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const at = (ms: number) => new Date(f.clock.now + ms).toISOString()
const limit = (until?: string) => ({ status: 'failed' as const, outcome: { error: 'provider_usage_limit', ...(until ? { usageLimitUntil: until } : {}) } })
const failed = { status: 'failed' as const, outcome: { error: 'boom' } }

/** The owner writes; `node`: from another device. */
async function owner(text: string, from?: BotOwnerTurn) {
  f.clock.now += 1_000
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: `o-${sent += 1}`, ...(from ? { from } : {}) })
  await flush()
  return message
}
/** Turn `id` ends as every model is at its limit. */
async function limitedOut(id: string, until?: string) {
  for (let n = 1; f.store.activation(id)!.status === 'running'; n += 1) await runDispatch(f, id, n, limit(until))
}
const going = () => f.store.laneActivations(botId, 'chat', ['queued', 'running'])
const only = () => { const rows = going(); expect(rows).toHaveLength(1); return rows[0]! }
const prompt = (id: string) => f.store.dispatch(id, 1)!.prompt.text
const count = (text: string, part: string) => text.split(part).length - 1
const errors = () => chatOf(f, botId).filter((row) => row.kind === 'error')
const mine = () => chatOf(f, botId).filter((row) => row.author === 'owner')
/** What the chat draws, in words. */
const shown = () => chatRows(chatOf(f, botId), 'Penny').rows.map((row) => (row.kind === 'message' ? row.message.error?.text ?? row.message.text : row.text))
const summary = () => f.bots.chat.summary(f.bots.published(botId))
const retry = (from?: BotOwnerTurn) => f.bots.service.chatRetry(botId, from).then(() => flush())

describe('a usage limit', () => {
  it.each(['its end', 'Resume'])('keeps what the owner wrote before and during it, and %s answers it all once', async (by) => {
    const until = at(2 * HOUR)
    const first = await owner('What is on today?')
    await limitedOut(first.activationId!, until)
    expect(errors()).toMatchObject([{ error: { text: expect.stringMatching(/^Paused until \d\d:\d\d \(your Claude usage limit\)\. I'll answer then\.$/) } }])
    expect(summary().retry).toBeUndefined()
    const second = await owner('And tomorrow?')
    // It tries at once, with both, and meets the limit again: the same line stands.
    for (const row of going()) await limitedOut(row.id, until)
    expect(going()).toEqual([])
    expect(errors()).toHaveLength(1)
    await f.tickSchedules(new Date(f.clock.now + HOUR))
    expect(going()).toEqual([])

    f.limited.clear()
    if (by === 'Resume') { await f.bots.service.resume(botId); await flush() } else await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    const turn = only()
    expect(mine().map((row) => [row.id, row.activationId])).toEqual([[first.id, turn.id], [second.id, turn.id]])
    for (const text of ['What is on today?', 'And tomorrow?']) expect(count(prompt(turn.id), text)).toBe(1)
    expect(prompt(turn.id)).toContain('A usage limit kept you from answering this until now.')
    await runDispatch(f, turn.id, 1, { text: 'A dentist today, nothing tomorrow.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'A dentist today, nothing tomorrow.', activationId: turn.id })
    // Answered once: nothing goes again.
    await f.tickSchedules(new Date(f.clock.now + HOUR))
    await f.bots.service.resume(botId)
    await flush()
    expect(going()).toEqual([])
  })

  it('answers a message that had joined the turn it stopped, unread', async () => {
    const until = at(HOUR)
    const first = await owner('Plan the trip')
    const { payload } = await start(f, first.activationId!)
    const second = await owner('for four people')
    expect(second.activationId).toBe(first.activationId)
    await finish(f, payload, 'failed', limit(until))
    await runDispatch(f, first.activationId!, 2, limit(until))
    expect(going()).toEqual([])
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    const turn = only()
    for (const text of ['Plan the trip', 'for four people']) expect(count(prompt(turn.id), text)).toBe(1)
    expect(mine().map((row) => row.activationId)).toEqual([turn.id, turn.id])
  })

  it('with no reset time to come tries again when its line says, and keeps that one line while the limit holds', async () => {
    const first = await owner('hi')
    await limitedOut(first.activationId!, at(-MINUTE))
    const said = errors()[0]!
    expect(said.error!.text).toMatch(/^Paused \(your Claude usage limit, with no reset time given\)\. I'll try again at \d\d:\d\d\.$/)
    const again = Date.parse(f.store.registry(botId)!.pausedUntil!)
    await f.tickSchedules(new Date(again - MINUTE))
    expect(going()).toEqual([])
    f.limited.clear()
    await f.tickSchedules(new Date(again + 1_000))
    await limitedOut(only().id, at(-MINUTE))
    expect(errors()).toMatchObject([{ id: said.id }])
    expect(errors()[0]!.error!.text).not.toBe(said.error!.text)
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(f.store.registry(botId)!.pausedUntil!) + 1_000))
    await runDispatch(f, only().id, 1, { text: 'Hello again.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'Hello again.' })
  })

  it('on a picked model waits for that model, or for a pick that is free', async () => {
    f.bots.setModel(botId, 'a', 'always', { pick: CLAUDE, rows: 'talk' })
    for (const free of ['reset', 'pick'] as const) {
      const until = at(HOUR)
      const message = await owner(`hi ${free}`)
      await runDispatch(f, message.activationId!, 1, limit(until))
      await flush()
      expect(f.store.activation(message.activationId!)).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
      await f.tickSchedules(new Date(f.clock.now + MINUTE))
      expect(going()).toEqual([])
      if (free === 'pick') f.bots.setModel(botId, 'a', 'always', { pick: PI, rows: 'talk' })
      f.limited.clear()
      await f.tickSchedules(new Date(free === 'pick' ? f.clock.now + MINUTE : Date.parse(until) + MINUTE))
      const turn = only()
      expect(count(prompt(turn.id), `hi ${free}`)).toBe(1)
      await runDispatch(f, turn.id, 1, { text: 'Hello.' })
    }
  })

  it('leaves the owner\'s own pause alone, and messages wait through it once', async () => {
    const until = at(HOUR)
    const first = await owner('Any news?')
    await limitedOut(first.activationId!, until)
    await f.bots.service.pause(botId)
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    expect(f.runs.store.listNonTerminalRuns()).toEqual([])
    await f.bots.service.resume(botId)
    await flush()
    expect(count(prompt(only().id), 'Any news?')).toBe(1)
  })

  it('answers each device in a turn of its own, as they wrote: one\'s chat grant is never the other\'s', async () => {
    const until = at(HOUR)
    const phone = await owner('from the phone', granted)
    const desk = await owner('from the desk')
    expect(desk.activationId).not.toBe(phone.activationId)
    while (going().length) await limitedOut(f.store.laneActivations(botId, 'chat', ['running'])[0]!.id, until)
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    const asked = going()
    expect(asked.map((row) => row.trigger)).toMatchObject([
      { starter: PHONE, owner: granted, input: 'from the phone' },
      { starter: 'local', input: 'from the desk' }
    ])
    expect(asked[1]!.trigger).not.toHaveProperty('owner')
    expect(mine().map((row) => row.activationId)).toEqual(asked.map((row) => row.id))
  })

  it('answers a message it stopped also when one from another device, sent after it, is answered', async () => {
    const until = at(HOUR)
    f.bots.setModel(botId, 'a', 'always', { pick: CLAUDE, rows: 'talk' })
    const phone = await owner('from the phone', { node: PHONE })
    const { payload } = await start(f, phone.activationId!)
    // Another model is picked while the first is at work.
    f.bots.setModel(botId, 'a', 'always', { pick: PI, rows: 'talk' })
    const desk = await owner('from the desk')
    await finish(f, payload, 'failed', limit(until))
    await runDispatch(f, desk.activationId!, 1, { text: 'The desk it is.' })
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    expect(prompt(only().id)).toContain('from the phone')
    expect(prompt(only().id)).not.toContain('from the desk')
  })

  it.each([
    ['its reply', true, /^Paused until \d\d:\d\d \(your Claude usage limit\)$/],
    ['the chat', false, /^Paused \(your Claude usage limit, with no reset time given\)$/]
  ])('Stop on %s ends the wait: it stays unanswered at the end, its line says so, and Retry is offered', async (_, named, says) => {
    const until = at(named ? HOUR : -MINUTE)
    const first = await owner('What is on today?')
    await limitedOut(first.activationId!, until)
    // Pressed on the reply as it met the limit.
    await f.bots.service.chatStop(botId, named ? first.activationId! : undefined, 'local')
    expect(errors()).toMatchObject([{ error: { text: expect.stringMatching(says) } }])
    expect(summary().retry).toEqual({})
    const end = Date.parse(f.store.registry(botId)!.pausedUntil!)
    f.limited.clear()
    await f.tickSchedules(new Date(end + MINUTE))
    expect(going()).toEqual([])
    expect(summary().retry).toEqual({})
    await retry()
    expect(count(prompt(only().id), 'What is on today?')).toBe(1)
  })

  it('answers what was only said as said', async () => {
    const until = at(HOUR)
    await f.bots.service.chatSend({ botId, text: 'What is on today?', clientRequestId: 'said', spoken: true })
    await flush()
    await limitedOut(only().id, until)
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    expect(only().trigger).toMatchObject({ spoken: true })
  })

  it('starts nothing while the bot moves to another computer, and offers Retry when the move is given up', async () => {
    const first = await owner('Plan the trip')
    const { payload } = await start(f, first.activationId!)
    const moving = f.bots.service.transferPrepare(botId, 'trf_unanswered02', 'local')
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    await moving
    await f.bots.service.resume(botId)
    await flush()
    expect(going()).toEqual([])
    await f.bots.service.transferFinalize(botId, 'trf_unanswered02', 'abort', 'local')
    await flush()
    expect(errors()).toMatchObject([{ id: summary().retry!.messageId, error: { text: 'I stopped to move to another computer before I could answer.' } }])
    await retry()
    expect(count(prompt(only().id), 'Plan the trip')).toBe(1)
    expect(shown().at(-1)).toBe('Plan the trip')
  })

  it.each(['before', 'after'])('another bot\'s message is answered once too, when the owner\'s met the limit %s it', async (order) => {
    const until = at(HOUR)
    const alpha = (await createBot(f, { name: 'Alpha', reply: 'Hello.' })).botId
    await f.bots.service.chatSend({ botId: alpha, text: 'Tell Penny.', clientRequestId: 'a1' })
    const sender = await start(f, f.store.laneActivations(alpha, 'chat', ['running'])[0]!.id)
    const theirs = async () => { await f.bots.sendBotMessage(alpha, sender.payload.activationId, { to: 'Penny', message: 'The login page is down.' }); await flush() }
    if (order === 'after') await theirs()
    for (const row of going()) await limitedOut(row.id, until)
    const message = await owner('What is on today?')
    if (order === 'before') await theirs()
    for (let rows = going(); rows.length; rows = going()) for (const row of rows) await limitedOut(row.id, until)
    expect(f.store.activation(message.activationId!)?.endReason).toBe('usage_limit')
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    const asked: string[] = []
    for (let rows = going(); rows.length; rows = going()) for (const row of rows) { asked.push(prompt(row.id)); await runDispatch(f, row.id, 1, { text: 'Done.' }) }
    for (const text of ['What is on today?', 'The login page is down.']) expect(asked.filter((each) => each.includes(text))).toHaveLength(1)
  })

  it('offers Retry when Mousse was closed in the middle of a move', async () => {
    const message = await owner('Plan the trip')
    // As the move's first step leaves it, before its line.
    f.store.moveActivation(message.activationId!, ['running'], 'cancelled', { endReason: 'bot_transferred' })
    expect(summary().retry).toEqual({})
    await retry()
    expect(count(prompt(only().id), 'Plan the trip')).toBe(1)
  })

  it('another bot\'s message comes again at the limit\'s end also while a newer turn of the owner\'s waits for them', async () => {
    const until = at(HOUR)
    const alpha = (await createBot(f, { name: 'Alpha', reply: 'Hello.' })).botId
    await f.bots.service.chatSend({ botId: alpha, text: 'Tell Penny.', clientRequestId: 'a1' })
    const sender = await start(f, f.store.laneActivations(alpha, 'chat', ['running'])[0]!.id)
    await f.bots.sendBotMessage(alpha, sender.payload.activationId, { to: 'Penny', message: 'The login page is down.' })
    await flush()
    const incoming = only()
    const mine = await owner('Look it up')
    for (let n = 1; f.store.activation(incoming.id)!.status === 'running'; n += 1) await runDispatch(f, incoming.id, n, limit(until))
    // The owner's turn, sent after it, is at a permission card all along.
    f.store.run("UPDATE bot_activations SET status = 'waiting_grant', end_reason = NULL, ended_at = NULL WHERE id = ?", mine.activationId!)
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    const again = f.store.activationByKey(`resume:${incoming.id}`)
    expect(again).toMatchObject({ status: 'queued' })
  })

  it('takes nothing up while the bot moves to another computer', async () => {
    const until = at(5 * MINUTE)
    await limitedOut((await owner('Any news?')).activationId!, until)
    await f.bots.service.transferPrepare(botId, 'trf_unanswered01', 'local')
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    await f.bots.service.resume(botId).catch(() => undefined)
    await flush()
    expect(going()).toEqual([])
    await f.bots.service.transferFinalize(botId, 'trf_unanswered01', 'abort', 'local')
    await f.tickSchedules(new Date(Date.parse(until) + 3 * MINUTE))
    expect(count(prompt(only().id), 'Any news?')).toBe(1)
  })

  it('takes nothing up for a device that can no longer reach the bot', async () => {
    const until = at(HOUR)
    const mineToo = await owner('mine')
    await limitedOut(mineToo.activationId!, until)
    const theirs = await owner('theirs', { node: PHONE })
    for (const row of going()) await limitedOut(row.id, until)
    expect(f.bots.service.waitingFrom([PHONE])).toBe(1)
    expect(await f.bots.service.withdrawQueued((_id, node) => node === PHONE)).toBe(1)
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'notice', text: NOT_DELIVERED_TEXT, activationId: theirs.activationId })
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    const text = prompt(only().id)
    expect(text).toContain('mine')
    expect(text).not.toContain('theirs')
  })

  it('answers nothing of a chat cleared meanwhile', async () => {
    const until = at(HOUR)
    await limitedOut((await owner('hi')).activationId!, until)
    await f.bots.service.chatClear(botId, 'local')
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + MINUTE))
    expect(going()).toEqual([])
  })
})

describe('Retry', () => {
  it('answers the same message, moved to one new turn, however often it is pressed', async () => {
    const message = await owner('What does it cost?')
    await runDispatch(f, message.activationId!, 1, failed)
    const line = errors().at(-1)!
    expect(summary().retry).toEqual({ messageId: line.id })
    await Promise.all([retry(), retry()])
    await retry()
    const turn = only()
    // The line that it failed goes: the answer comes in its place.
    expect(shown().at(-1)).toBe('What does it cost?')
    expect(summary().retry).toBeUndefined()
    expect(mine().map((row) => [row.id, row.activationId])).toEqual([[message.id, turn.id]])
    expect(count(prompt(turn.id), 'What does it cost?')).toBe(1)
    expect(prompt(turn.id)).toContain('You failed before you had answered this')
    await runDispatch(f, turn.id, 1, { text: 'Ten.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'Ten.' })
    await retry()
    expect(going()).toEqual([])
    expect(summary().retry).toBeUndefined()
  })

  it('leaves out what the turn had replied to before it went on for the message that failed', async () => {
    const first = await owner('What does it cost?')
    const { payload } = await start(f, first.activationId!)
    const second = await owner('And how long is it?')
    await finish(f, payload, 'completed', { text: 'Ten.' })
    await runDispatch(f, first.activationId!, 2, failed)
    await retry()
    const turn = only()
    expect(prompt(turn.id)).not.toContain('What does it cost?')
    expect(count(prompt(turn.id), 'And how long is it?')).toBe(1)
    expect(mine().map((row) => [row.id, row.activationId])).toEqual([[first.id, first.activationId], [second.id, turn.id]])
    await runDispatch(f, turn.id, 1, { text: 'An hour.' })
    expect(summary().retry).toBeUndefined()
  })

  it('can be pressed again when it fails again', async () => {
    const message = await owner('What does it cost?')
    await runDispatch(f, message.activationId!, 1, failed)
    for (const _ of [1, 2]) {
      await retry()
      await runDispatch(f, only().id, 1, failed)
      expect(summary().retry).toEqual({ messageId: errors().at(-1)!.id })
    }
    expect(mine()).toHaveLength(1)
  })

  it('is not offered for a message the owner wrote past', async () => {
    await runDispatch(f, (await owner('first')).activationId!, 1, failed)
    await runDispatch(f, (await owner('second')).activationId!, 1, { text: 'Second it is.' })
    expect(summary().retry).toBeUndefined()
    await retry()
    expect(going()).toEqual([])
    await runDispatch(f, (await owner('third')).activationId!, 1, failed)
    await retry()
    expect(prompt(only().id)).not.toContain('first')
  })

  /** The bot's thread is in the trash: nothing can start. */
  const trash = (on: boolean) => { f.host.threads.threadState = () => on ? 'trashed' : 'active' }

  it('answers a message that was refused as it was sent, once the bot can run', async () => {
    trash(true)
    const message = await owner('Are you there?')
    expect(going()).toEqual([])
    expect(summary().retry).toEqual({ messageId: errors().at(-1)!.id })
    await retry()
    expect(going()).toEqual([])
    expect(summary().retry).toEqual({ messageId: errors().at(-1)!.id })
    trash(false)
    await retry()
    expect(mine().map((row) => [row.id, row.activationId])).toEqual([[message.id, only().id]])
    expect(prompt(only().id)).toBe(`${prompt(only().id).split('Are you there?')[0]}Are you there?`)
    expect(prompt(only().id)).not.toContain('[Mousse]')
  })

  it('answers what a turn that was done had not read, when the bot could not take it up by itself', async () => {
    const first = await owner('one')
    const { payload } = await start(f, first.activationId!)
    const second = await owner('two')
    trash(true)
    // As a restart ends one that had held a call for its owner.
    f.store.moveActivation(first.activationId!, ['running'], 'done', { endReason: null })
    await finish(f, payload, 'completed', { text: 'One it is.' })
    await f.bots.maintain(new Date(f.clock.now))
    await flush()
    expect(going()).toEqual([])
    expect(summary().retry).toEqual({ messageId: errors().at(-1)!.id })
    trash(false)
    await retry()
    const turn = only()
    expect(mine().map((row) => [row.id, row.activationId])).toEqual([[first.id, first.activationId], [second.id, turn.id]])
    expect(prompt(turn.id)).not.toContain('one')
  })

  it('says what it had begun, and keeps what the owner replied to', async () => {
    const reply = chatOf(f, botId)[0]!
    f.clock.now += 1_000
    const { message } = await f.bots.service.chatSend({ botId, text: 'Why?', clientRequestId: 'quoted', replyTo: reply.id })
    await flush()
    const before = f.store.activation(message.activationId!)!.trigger as { input: string }
    await runDispatch(f, message.activationId!, 1, failed)
    await retry()
    const input = prompt(only().id)
    expect(input).toContain(before.input)
    expect(input).toContain('What you finished writing then is in the chat and stays there')
  })

  it('is a turn of the device it was pressed on, with its chat\'s grant only for messages that all came with it', async () => {
    const { run: _run, ...plain } = granted
    for (const from of [granted, undefined]) {
      await runDispatch(f, (await owner('hi', from)).activationId!, 1, failed)
      await retry(granted)
      const turn = only()
      expect(turn.trigger).toMatchObject({ starter: PHONE })
      expect((turn.trigger as { owner?: BotOwnerTurn }).owner).toEqual(from ?? plain)
      await runDispatch(f, turn.id, 1, { text: 'Hello.' })
    }
  })
})

describe('Stop', () => {
  it('stops everything that waits, and Retry answers all of it', async () => {
    const first = await owner('Plan the trip')
    const { payload } = await start(f, first.activationId!)
    const joined = await owner('for four people')
    const phone = await owner('and book a table', { node: PHONE })
    expect(going()).toHaveLength(2)
    await f.bots.service.chatStop(botId, undefined, 'local')
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    expect(going()).toEqual([])
    expect(f.store.activation(phone.activationId!)!.threadId).toBeNull()
    expect(summary().retry).toEqual({})
    await f.tickSchedules(new Date(f.clock.now + HOUR))
    expect(going()).toEqual([])
    await retry()
    const turn = only()
    expect(mine().map((row) => [row.id, row.activationId])).toEqual([first, joined, phone].map((row) => [row.id, turn.id]))
    for (const text of ['Plan the trip', 'for four people', 'and book a table']) expect(count(prompt(turn.id), text)).toBe(1)
    expect(prompt(turn.id)).toContain('The owner stopped you before you had answered this')
  })

  it('its Retry\'s answer takes the place of the words it was cut off in, also when they come after Retry was pressed', async () => {
    for (const late of [false, true]) {
      const message = await owner(`Plan ${late}`)
      const { payload } = await start(f, message.activationId!)
      const since = at(0)
      await f.bots.service.chatStop(botId, undefined, 'local')
      if (late) await retry()
      f.runs.markTerminal(payload.runId, 'interrupted', { interruptedBy: 'user' })
      f.bots.settle(payload, { text: 'Day one', written: [{ messageId: `said-${late}`, text: 'Let me look.', since }, { messageId: `w-${late}`, text: 'Day one', since, cut: true }] })
      await flush()
      if (!late) {
        const cut = chatOf(f, botId).filter((row) => row.cut).at(-1)!
        expect(cut).toMatchObject({ text: 'Day one', activationId: message.activationId })
        expect(summary().retry).toEqual({ messageId: cut.id })
        await retry()
      }
      expect(summary().retry).toBeUndefined()
      const turn = only()
      if (!late) expect(prompt(turn.id)).toMatch(/gone from the chat.*: write that answer whole/)
      // What it had finished writing stays.
      expect(shown().slice(-2)).toEqual([`Plan ${late}`, 'Let me look.'])
      expect(summary().last).toMatchObject({ text: 'Let me look.' })
      await runDispatch(f, turn.id, 1, { text: 'Day one, the park.' })
      expect(shown().slice(-3)).toEqual([`Plan ${late}`, 'Let me look.', 'Day one, the park.'])
    }
  })

  /** The owner writes `text`, and stops the reply after `words`; `late`: they reach the chat only when it is called. */
  async function cutOff(text: string, words: string) {
    const message = await owner(text)
    const { payload } = await start(f, message.activationId!)
    const since = at(0)
    await f.bots.service.chatStop(botId, undefined, 'local')
    f.runs.markTerminal(payload.runId, 'interrupted', { interruptedBy: 'user' })
    f.bots.settle(payload, { text: words, written: [{ messageId: `w-${message.id}`, text: words, since, cut: true }] })
    await flush()
    return chatOf(f, botId).at(-1)!
  }

  it('an answer with nothing in it says so, as Retry took the old words away', async () => {
    await cutOff('Plan the trip', 'Day one')
    await retry()
    await runDispatch(f, only().id, 1, { text: '' })
    expect(shown().slice(-2)).toEqual(['Plan the trip', NO_ANSWER_REPLY])
  })

  it('late words stay away also when the turn had answered an earlier message', async () => {
    const first = await owner('What does it cost?')
    const { payload } = await start(f, first.activationId!)
    await owner('And how long is it?')
    await finish(f, payload, 'completed', { text: 'Ten.' })
    const next = await start(f, first.activationId!, 2)
    const since = at(0)
    await f.bots.service.chatStop(botId, undefined, 'local')
    await retry()
    f.runs.markTerminal(next.payload.runId, 'interrupted', { interruptedBy: 'user' })
    f.bots.settle(next.payload, { text: 'An ho', written: [{ messageId: 'w-late', text: 'An ho', since, cut: true }] })
    await flush()
    expect(shown()).not.toContain('An ho')
    expect(count(prompt(only().id), 'And how long is it?')).toBe(1)
  })

  it('a file it had linked stays, without the words around it', async () => {
    writeFileSync(join(f.bots.filesFolder(botId), 'plan.md'), 'Day 1')
    const cut = await cutOff('Write a plan', 'Here: [plan.md](plan.md), and for day two')
    expect(cut).toMatchObject({ cut: true, attachments: [{ name: 'plan.md' }] })
    await retry()
    const left = chatOf(f, botId).at(-1)!
    expect(left).toMatchObject({ id: cut.id, text: '', attachments: [{ name: 'plan.md' }] })
    expect(left.cut).toBeUndefined()
    expect(shown().slice(-2)).toEqual(['Write a plan', ''])
  })

  it('a reply to words that Retry took away meanwhile goes without them', async () => {
    const cut = await cutOff('Plan the trip', 'Day one')
    await retry()
    const { message } = await f.bots.service.chatSend({ botId, text: 'Why the park?', clientRequestId: 'late-quote', replyTo: cut.id })
    expect(message.replyTo).toBeUndefined()
  })

  it('a tapped answer\'s late words stay away after Retry too', async () => {
    const asking = await start(f, (await owner('Find me a flat')).activationId!)
    const { threadId } = asking.payload
    const ask = botTools(() => ({ host: f.bots.tools })).find((tool) => tool.name === 'question_ask')!
    await ask.handler({ question: 'Which one?', choices: ['Flat A', 'Flat B'] }, {
      caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId, bot: asking.prepared.authority }, toolCallId: 'ask-1', signal: new AbortController().signal, transport: 'mcp'
    } as unknown as ToolCallContext)
    await finish(f, asking.payload, 'completed', { text: 'Two left.' })
    const { questionId } = chatOf(f, botId).find((row) => row.question)!.question!
    await f.bots.service.answerQuestion({ botId, questionId, choice: 'Flat A', clientRequestId: 'tap-1' })
    await flush()
    const { payload } = await start(f, only().id)
    const since = at(0)
    await f.bots.service.chatStop(botId, undefined, 'local')
    await retry()
    f.runs.markTerminal(payload.runId, 'interrupted', { interruptedBy: 'user' })
    f.bots.settle(payload, { text: 'Flat A has', written: [{ messageId: 'w-tap', text: 'Flat A has', since, cut: true }] })
    await flush()
    expect(shown().at(-1)).toBe('You answered “Flat A”')
    expect(only().idempotencyKey).toMatch(/^answer:resume:/)
  })
})
