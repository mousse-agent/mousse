/**
 * What waits in a bot for its time is whoever's asked for it: once they may start nothing here any more it never comes,
 * also when they may again later, and everybody else's in the same bot does.
 *
 * Inputs: a reminder, one with work, a wake, and work that waits; taken away at once (`cancelRemindersOf`, as
 * `revokeDevice` does), or still waiting when its time comes; a restart in between.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ONLY_HERE } from '../../src/mms/access/AccessGate'
import type { BotReminderRow } from '../../src/mms/bots/store/BotStore'
import { botFixture, chatOf, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'

const SAM = `nod_${'7'.repeat(26)}`
const HOUR = 60 * 60_000

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const samMay = (may: boolean) => f.runs.store.setStarterAccess({ ...ONLY_HERE, mayStart: (starter) => may || starter !== SAM })
const inAnHour = () => new Date(f.clock.now + HOUR).toISOString()

/** One of each kind, asked for by `who`: from Sam's laptop, or (none) from this computer's window. */
async function askFor(who: string, node?: string): Promise<string[]> {
  await f.bots.service.chatSend({ botId, text: `For ${who}`, clientRequestId: `ask-${who}`, ...(node ? { from: { node } } : {}) })
  const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { tools } = f.bots
  const ids = [
    tools.reminders.add(botId, chat.id, { dueAt: inAnHour(), text: `Say it to ${who}.` }).reminderId,
    tools.reminders.add(botId, chat.id, { dueAt: inAnHour(), text: `Start it for ${who}.`, work: { title: `Work for ${who}`, brief: `Do it for ${who}.` } }).reminderId,
    (await tools.wakes!.add(botId, chat.id, { brief: `Look again for ${who}.`, dueAt: inAnHour() })).wakeId
  ]
  const { workId } = await tools.work.start(botId, chat.id, { title: `Waits for ${who}`, brief: 'Check it.', key: `work-${who}` })
  await runDispatch(f, chat.id, 1, { text: 'All set.' })
  const turn = await start(f, workId)
  ids.push((await tools.wakes!.wait!(botId, workId, { brief: `Go on for ${who}.`, dueAt: inAnHour() })).wakeId)
  await finish(f, turn.payload, 'completed', { text: '' })
  await flush()
  return ids
}
const rows = (ids: string[]): BotReminderRow[] => ids.map((id) => f.store.reminder(id)!)
const statuses = (ids: string[]) => rows(ids).map((row) => row.status)
const all = (status: BotReminderRow['status']) => Array(4).fill(status)

it.each(['at once', 'when its time comes'] as const)('what Sam asked for is cancelled %s and stays so; the owner’s comes, after a restart too', async (when) => {
  const theirs = await askFor('Sam', SAM)
  const mine = await askFor('me')
  expect([...rows(theirs), ...rows(mine)].map((row) => row.starter)).toEqual([...Array(4).fill(SAM), ...Array(4).fill('local')])
  expect([statuses(theirs), statuses(mine)]).toEqual([all('waiting'), all('waiting')])
  const [samWaits, iWait] = [rows(theirs)[3]!.workId!, rows(mine)[3]!.workId!]

  if (when === 'at once') {
    f.bots.cancelRemindersOf((starter) => starter === SAM)
    expect([statuses(theirs), statuses(mine)]).toEqual([all('cancelled'), all('waiting')])
    expect([samWaits, iWait].map((id) => f.store.activation(id)!.status)).toEqual(['failed', 'blocked'])
  }
  await f.restart()
  // Cancelled before, it stays so with Full again; else Sam may start nothing when it is due.
  samMay(when === 'at once')
  f.clock.now += HOUR
  await f.bots.deliverDueReminders()
  await flush()
  expect([statuses(theirs), statuses(mine)]).toEqual([all('cancelled'), all('delivered')])

  samMay(true)
  f.clock.now += HOUR
  await f.bots.maintain()
  await flush()
  expect(statuses(theirs)).toEqual(all('cancelled'))
  expect(f.store.activation(samWaits)!.status).toBe('failed')
  const said = chatOf(f, botId).map((message) => message.id)
  expect([theirs, mine].map(([reminder]) => said.includes(`bm_${reminder}`))).toEqual([false, true])
  // What came started a turn or work of the owner's, and nothing of Sam's.
  const started = f.store.listActivations(botId).filter((row) => /^(wake|reminder):/.test(row.idempotencyKey))
  expect(started.map((row) => row.idempotencyKey).sort()).toEqual([`reminder:${mine[1]}`, `wake:${mine[2]}`])
})
