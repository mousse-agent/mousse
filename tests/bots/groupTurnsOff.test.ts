/**
 * A chat Group's turn that a build with Groups saved, in a build without them (`GROUPS_PREVIEW`): it never reaches a
 * model, holds up nothing of the bot's own, keeps all it has, and goes on once Groups are back. Over the real bot engine,
 * `bots.db` and run database; the executor's queue (`turn.start`) is drained into a scripted provider.
 *
 * Inputs: where the turn was (waiting for its place, sent and not started, answering, at its owner's limit, cut off by
 * the owner's Pause), and whether Mousse stopped cleanly or crashed; then a second start without Groups.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const build = vi.hoisted(() => ({ groups: true }))
vi.mock('../../src/shared/groupsPreview', () => ({ get GROUPS_PREVIEW() { return build.groups } }))
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { isBotTurnPayload } from '../../src/mms/run/types'
import { osVault } from '../fixtures/osVault'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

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
