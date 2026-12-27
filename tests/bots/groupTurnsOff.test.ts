/**
 * A chat Group's turn that a build with Groups saved, in a build without them (`GROUPS_PREVIEW`): it never reaches a
 * model, holds up nothing of the bot's own, keeps all it has, and goes on once Groups are back. Over the real bot engine,
 * `bots.db` and run database; the executor's queue (`turn.start`) is drained into a scripted provider.
 *
 * Inputs: where the turn was (waiting for its place, sent and not started, answering, at its owner's limit, cut off by
 * the owner's Pause), and whether Mousse stopped cleanly or crashed; then a second start without Groups. For Resume after
 * a usage limit: whether the limit ended the Group's turn, the bot's own, or both, in either order, with Groups or not,
 * and a copy of the Group's turn that an earlier build's Resume left.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const build = vi.hoisted(() => ({ groups: true }))
vi.mock('../../src/shared/groupsPreview', () => ({ get GROUPS_PREVIEW() { return build.groups } }))
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { isBotTurnPayload } from '../../src/mms/run/types'
import { osVault } from '../fixtures/osVault'
import { botFixture, chatOf, createBot, finish, flush, payloadOf, start, type BotFixture } from './botFixture'

const hex = (c: string) => c.repeat(32)
const HOUR = 60 * 60_000
let f: BotFixture
let bot: string
/** What the provider was asked, in order. */
let asked: string[]

beforeEach(async () => {
  build.groups = true
  asked = []
  const vault = osVault()
  f = botFixture({ codec: () => vault })
  await f.bots.reconcileOnStartup()
  bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const send = (node: string, message: string, messageId: string) =>
  f.bots.receiveBotMessage({ botId: bot, from: { node, botId: hex('e'), name: 'x', chain: 0 }, message, messageId, device: { limit: 'ask' }, origin: 'webhook' })
const mention = (word: string, n: string) => send(`group-${hex('a')}`, word, `${hex('b')}-${hex(n)}`)
/** One of the bot's own, that came after the Group's turn and waits behind it. */
const early = () => send('node-1', 'paired-early', hex('5'))
const groupTurns = () => f.store.listActivations(bot).filter((row) => row.idempotencyKey.startsWith('botmsg:group-'))

/** What the executor does with the queue: every run waiting there is made ready and, unless refused, asked and answered. */
async function drain() {
  const refused = new Set<string>()
  for (;;) {
    const run = f.runs.store.listNonTerminalRuns().find((each) => each.status === 'queued' && !refused.has(each.runId))
    if (!run) return
    const payload = f.outbox.listForRun(run.runId).find((effect) => effect.kind === 'turn.start')?.payload
    if (!isBotTurnPayload(payload)) throw new Error('not a bot turn')
    await f.bots.refresh(payload)
    const prepared = f.bots.prepare(payload)
    if ('refused' in prepared) { refused.add(run.runId); continue }
    asked.push(prepared.prompt)
    f.runs.markStarting(run.runId)
    f.runs.markRunning(run.runId)
    await finish(f, payload, 'completed', { text: `Answer ${asked.length}` })
  }
}
const askedOf = (word: string) => asked.filter((prompt) => prompt.includes(word)).length

/** A Group turn left at `state`; returns its row's id. */
const states = {
  'waiting for its place': async () => {
    await mention('ahead-word', '2')
    await mention('canary-asked', '1')
    await flush()
    return 'queued'
  },
  'sent and not started': async () => {
    await mention('canary-asked', '1')
    await flush()
    return 'running'
  },
  answering: async () => {
    await mention('canary-asked', '1')
    await flush()
    await start(f, groupTurns()[0]!.id)
    return 'running'
  },
  'at its limit': async () => {
    const { published } = f.bots.get(bot)
    const draft = f.bots.save({ ...published!, permissions: { ...published!.permissions, budget: { maxToolCalls: 1 } } })
    f.bots.publish(bot, draft.draftHash)
    f.bots.approve(bot, botManifestDigest(f.bots.get(bot).published!.permissions))
    await mention('canary-asked', '1')
    await flush()
    const { payload, prepared } = await start(f, groupTurns()[0]!.id)
    prepared.authority.counters.charge('toolCall')
    prepared.authority.counters.charge('toolCall')
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    return 'waiting_grant'
  },
  'cut off by Pause': async () => {
    await mention('canary-asked', '1')
    await flush()
    const { payload } = await start(f, groupTurns()[0]!.id)
    await early()
    f.bots.pauseBot(bot)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    return 'paused'
  }
} satisfies Record<string, () => Promise<string>>

const rows = (Object.keys(states) as Array<keyof typeof states>).flatMap((state) => [[state, false], [state, true]] as const)
it.each(rows)('one %s goes to no model without Groups, crashed: %s, and the bot’s own turns run', async (state, crashed) => {
  await f.bots.service.chatSend({ botId: bot, text: 'Hi', clientRequestId: 'c0' })
  const chat = f.store.laneActivations(bot, 'chat', ['running'])[0]!
  f.bots.tools.reminders.add(bot, chat.id, { dueAt: new Date(f.clock.now + HOUR).toISOString(), text: 'reminder-word' })
  await drain()
  asked = []

  const status = await states[state]()
  const turn = groupTurns().find((row) => row.trigger.kind === 'manual' && row.trigger.input.includes('canary-asked'))!
  expect(turn.status).toBe(status)
  if (state !== 'cut off by Pause') await early()
  await flush()

  build.groups = false
  await f.restart({ crashed })
  await drain()
  await f.restart({ crashed })
  if (state === 'cut off by Pause') await f.bots.resumeBot(bot)
  await send('node-1', 'paired-word', hex('6'))
  await f.bots.service.chatSend({ botId: bot, text: 'owner-word', clientRequestId: 'c1' })
  await flush()
  await drain()
  f.clock.now += 2 * HOUR
  await f.bots.deliverDueReminders()
  await flush()
  await drain()

  expect([askedOf('canary-asked'), askedOf('ahead-word')]).toEqual([0, 0])
  expect([askedOf('paired-early'), askedOf('paired-word'), askedOf('owner-word')]).toEqual([1, 1, 1])
  expect(JSON.stringify(chatOf(f, bot))).toContain('reminder-word')
  expect(f.runs.store.listNonTerminalRuns()).toEqual([])
  expect(f.bots.isIdle(bot)).toBe(true)
  // Kept with its words, which no file shows; nothing of it is in the owner's chat.
  expect(f.store.activation(turn.id)).toMatchObject({ endedAt: null, trigger: turn.trigger })
  expect(JSON.stringify(chatOf(f, bot))).not.toContain('canary-asked')
  const files = (readdirSync(f.profile, { recursive: true }) as string[]).map((path) => join(f.profile, path)).filter((path) => statSync(path).isFile())
  expect(files.length).toBeGreaterThan(0)
  expect(files.filter((path) => readFileSync(path).includes('canary-asked'))).toEqual([])

  // Groups are back: decided as at any start. It goes on once, but one at its limit still waits for its owner, and the
  // fixture's clean stop had ended the run of one not started yet, which ends the turn in any build.
  build.groups = true
  await f.restart({ crashed })
  await drain()
  await f.restart({ crashed })
  await drain()
  const after = state === 'at its limit' ? 'waiting_grant' : state === 'sent and not started' && !crashed ? 'cancelled' : 'done'
  expect([f.store.activation(turn.id)!.status, askedOf('canary-asked')]).toEqual([after, after === 'done' ? 1 : 0])
})

// Two saved mentions wait behind the first. While held, they leave room for a personal message.
// If they count again after a restart, the queue is over its limit before the next message even arrives.
it.each([false, true])('keeps a personal message accepted with Groups off and refuses only the next one, preview restored: %s', async (restore) => {
  await states['waiting for its place']()
  await mention('another-word', '3')
  await flush()
  build.groups = false
  await f.restart({ crashed: true })
  f.host.maxQueuedActivations = 1
  await early()
  await flush()
  f.clock.now += 1000
  await send('node-1', 'accepted-word', hex('6'))
  await flush()
  const accepted = () => f.store.listActivations(bot).find((row) => row.idempotencyKey.endsWith(hex('6')))
  expect(accepted()?.status).toBe('queued')

  if (restore) {
    build.groups = true
    await f.restart({ crashed: true })
  }
  f.clock.now += 1000
  await f.bots.service.chatSend({ botId: bot, text: 'over-ceiling', clientRequestId: 'extra' })
  expect(f.store.activationByKey('chat:extra')).toMatchObject({ status: 'cancelled', endReason: 'queue_full' })
  await drain()
  expect(askedOf('accepted-word')).toBe(1)
  expect(groupTurns().filter((row) => row.endReason === 'queue_full')).toHaveLength(0)
})

it('takes no mention without Groups, and writes nothing of it', async () => {
  build.groups = false
  await expect(mention('canary-asked', '1')).rejects.toMatchObject({ code: 'groups_off' })
  await flush()
  await drain()
  expect([groupTurns(), asked]).toEqual([[], []])
})

it('does not send a limit’s answer to a turn of a Group without Groups, and has it once they are back', async () => {
  await states['at its limit']()
  const [turn] = groupTurns()
  build.groups = false
  await f.restart()
  await f.bots.respond({ escalationId: f.store.escalations({ activationId: turn!.id }).at(-1)!.id, answer: 'allow_more', amount: 5 })
  await flush()
  await drain()
  expect(asked).toEqual([])
  build.groups = true
  await f.restart()
  await drain()
  expect(asked).toHaveLength(1)
  expect(f.store.activation(turn!.id)!.status).toBe('done')
})

const files = () => (readdirSync(f.profile, { recursive: true }) as string[]).map((path) => join(f.profile, path)).filter((path) => statSync(path).isFile())
const onDisk = (word: string) => files().filter((path) => readFileSync(path).includes(word))

/** The turn asked `word` meets the provider's usage limit: the bot pauses with it. */
async function limit(word: string) {
  const row = f.store.laneActivations(bot, 'chat', ['running']).find((each) => each.trigger.kind === 'manual' && each.trigger.input.includes(word))!
  const payload = payloadOf(f, row.id)
  await start(f, payload.activationId, payload.dispatchN)
  await finish(f, payload, 'failed', { outcome: { error: 'provider_usage_limit', usageLimitUntil: new Date(f.clock.now + HOUR).toISOString() } })
  expect(f.store.activation(row.id)).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
  expect(f.store.registry(bot)!.pausedReason).toBe('usage_limit')
}
/** The owner's Resume, once the provider answers again. */
async function resume() {
  f.limited.clear()
  await f.bots.service.resume(bot)
}
const own = {
  owner: () => f.bots.service.chatSend({ botId: bot, text: 'own-word', clientRequestId: 'own' }),
  paired: () => send('node-1', 'own-word', hex('7'))
}
const limitedTurns = () => f.store.listActivations(bot).filter((row) => row.status === 'failed' && row.endReason === 'usage_limit')

it.each([[true, false], [false, false], [false, true]])('Resume answers no Group turn that a usage limit ended in the private chat, Groups: %s, crashed: %s', async (groups, crashed) => {
  await mention('canary-asked', '1')
  await flush()
  await limit('canary-asked')
  expect(limitedTurns().map((row) => row.id)).toEqual([groupTurns()[0]!.id])
  const before = [f.store.listActivations(bot).length, JSON.stringify(chatOf(f, bot))]
  build.groups = groups
  await f.restart({ crashed })
  await resume()
  await flush()
  await drain()
  expect(f.store.registry(bot)!.pausedReason).toBeNull()
  expect(asked).toEqual([])
  expect([f.store.listActivations(bot).length, JSON.stringify(chatOf(f, bot))]).toEqual(before)
  expect(before[1]).not.toContain('canary-asked')
  // The search finds what is there.
  expect(onDisk('Hello.').length).toBeGreaterThan(0)
  expect(onDisk('canary-asked')).toEqual([])
  // And the bot goes on with its own.
  await own.owner()
  await flush()
  await drain()
  expect(askedOf('own-word')).toBe(1)
})

// Each: whose turn the limit ended, and what the Group's newer turn does meanwhile.
it.each([['owner', 'ended by the limit too'], ['paired', 'ended by the limit too'], ['owner', 'held']] as const)('Resume answers the %s’s own turn that a limit ended, once, beside a newer Group turn %s', async (who, group) => {
  await own[who]()
  await flush()
  // Under way or waiting behind it when the limit came: a bot that a limit paused takes no mention.
  f.clock.now += 1000
  await mention('canary-asked', '1')
  await flush()
  await limit('own-word')
  const ownTurn = limitedTurns().find((row) => !groupTurns().some((each) => each.id === row.id))
  // Behind a paired bot's turn it starts as that one ends, and meets the same limit by itself.
  if (group === 'ended by the limit too' && who === 'owner') await limit('canary-asked')
  expect(limitedTurns()).toHaveLength(group === 'held' ? 1 : 2)
  build.groups = false
  await f.restart()
  await resume()
  await flush()
  await drain()
  await resume()
  await flush()
  await drain()
  expect([askedOf('own-word'), askedOf('canary-asked')]).toEqual([1, 0])
  expect(f.store.listActivations(bot).filter((row) => row.idempotencyKey.endsWith(`resume:${ownTurn!.id}`)).map((row) => row.status)).toEqual(['done'])
  expect(onDisk('canary-asked')).toEqual([])
})

// Resume of an earlier build queued the Group's turn again as one of the bot's own (`resume:<id>`), its words readable.
it.each((['queued', 'running', 'failed'] as const).flatMap((status) => [[status, true], [status, false]] as const))('a copy that an earlier build made of a Group turn, %s, is asked of no model and kept, Groups: %s; the owner’s own is answered', async (status, groups) => {
  await own.owner()
  await mention('canary-asked', '1')
  await flush()
  await limit('own-word')
  await limit('canary-asked')
  const [turn] = groupTurns()
  f.clock.now += 1000
  f.store.run(`INSERT INTO bot_activations(id, bot_id, revision, grant_digest, trigger_json, idempotency_key, status, end_reason, created_at, lane, provenance, read_outside)
    SELECT 'act_copy', bot_id, revision, grant_digest, ?, 'resume:' || id, ?, ?, ?, lane, provenance, read_outside FROM bot_activations WHERE id = ?`,
  JSON.stringify(turn!.trigger), status, status === 'failed' ? 'usage_limit' : null, new Date(f.clock.now).toISOString(), turn!.id)
  build.groups = groups
  await f.restart({ crashed: true })
  await resume()
  // A queued copy must leave the last place free even with Groups on.
  f.host.maxQueuedActivations = 1
  f.clock.now += 1000
  await send('node-1', 'paired-word', hex('6'))
  await flush()
  await drain()
  await f.restart()
  await drain()
  expect([askedOf('canary-asked'), askedOf('own-word'), askedOf('paired-word')]).toEqual([0, 1, 1])
  expect(f.store.activation('act_copy')).toMatchObject({ status: status === 'running' ? 'paused' : status, trigger: turn!.trigger })
  expect(f.bots.isIdle(bot)).toBe(true)
})
