import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { botFixture, chatOf, createBot, finish, start, T0, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
const MIN = 60_000
const localTime = (time: number) => {
  const at = new Date(time)
  return `${at.getFullYear()}-${String(at.getMonth()+1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}T${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}
beforeEach(async () => {
  f = botFixture(); ({ botId } = await createBot(f, { reply: 'Hi.' }))
  await f.bots.reconcileOnStartup()
})
afterEach(() => { vi.restoreAllMocks(); f.close() })
const add = (say = false) => f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, ...(say ? { say: 'Take your pills' } : { prompt: 'Inbox check' }), until: localTime(T0 + 7 * MIN) }, 'owner')
const ownRun = () => f.store.listActivations(botId).find(row => row.trigger.kind === 'schedule')!
const notices = () => chatOf(f, botId).filter(row => row.systemLine).map(row => row.text)

// At expiry: queued, wall-waiting, parked and paused work leaves quietly; an executing run reports.
it.each(['queued', 'waiting_grant', 'blocked', 'paused'] as const)('expiry withdraws %s work without a stopped line', async status => {
  const schedule = add()
  await f.tickSchedules(new Date(T0 + 5 * MIN))
  const row = ownRun()
  if (status === 'waiting_grant') f.bots.raiseWall(row.id, { dispatchN: 1, kind: 'gate', permission: { tool: 'write' }, reason: 'Need write.' })
  // The run lane has no count (#1452), so a scheduled run starts at once; the stored status stands in for a wait.
  else f.store.run('UPDATE bot_activations SET status = ? WHERE id = ?', status, row.id)
  const beforeMessages = chatOf(f, botId).filter(message => message.activationId === row.id).map(message => message.id)
  await f.tickSchedules(new Date(T0 + 8 * MIN))
  expect(f.book.get(botId, schedule.scheduleId)).toBeUndefined()
  expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled', endReason: 'schedule_removed' })
  expect(f.store.openAsks(botId)).toEqual([])
  const ownMessages = chatOf(f, botId).filter(message => message.activationId === row.id)
  expect(ownMessages.map(message => message.id)).toEqual(beforeMessages)
  expect(ownMessages.every(message => !message.ask || message.ask.status === 'withdrawn')).toBe(true)
  expect(notices()).toEqual(['‘Inbox check’ ended, as planned.'])
  await f.tickSchedules(new Date(T0 + 10 * MIN))
  expect(notices()).toEqual(['‘Inbox check’ ended, as planned.'])
})

it.each([false, true])('an executing run reports after expiry without a wall card (%s)', async wall => {
  const schedule = add()
  f.book.update(f.scheduler.getJob(schedule.jobId)!, { tellMe: 'needs_you' }, 'local')
  await f.tickSchedules(new Date(T0 + 5 * MIN))
  const row = ownRun(), turn = await start(f, row.id)
  await f.tickSchedules(new Date(T0 + 8 * MIN))
  expect(f.store.activation(row.id)!.status).toBe('running')
  // A late schedule_done is harmless: expiry already ended it and owns the quiet line.
  f.bots.tools.schedules.done(turn.payload.threadId, 'Finished after expiry.')
  if (wall) f.bots.raiseWall(row.id, { dispatchN: 1, kind: 'gate', permission: { tool: 'write' }, reason: 'Need write.' })
  f.automationRuns.report({ threadId: '', activationId: row.id }, { level: 'fyi', summary: 'Checked.' })
  await finish(f, turn.payload, 'completed', { text: 'Checked.' })
  expect(chatOf(f, botId).filter(message => message.activationId === row.id).some(message => message.ask)).toBe(false)
  const report = chatOf(f, botId).find(message => message.kind === 'run_report' && message.text === 'Checked.')
  expect(report).toBeDefined()
  expect(f.store.message(report!.id)?.tell).toBe('later')
  expect(notices()).toEqual(['‘Inbox check’ ended, as planned.'])
})

it.each(['a wall', 'its turn cap'])('a run of a schedule removed meanwhile that ends at %s reports what it had, with no card', async at => {
  const schedule = add()
  await f.tickSchedules(new Date(T0 + 5 * MIN))
  const row = ownRun(), run = await start(f, row.id)
  f.bots.removeSchedule(botId, schedule.scheduleId)
  if (at === 'a wall') {
    f.bots.raiseWall(row.id, { dispatchN: 1, kind: 'gate', permission: { tool: 'write' }, reason: 'Need write.' })
    await finish(f, run.payload, 'interrupted', { text: 'Checked the price.', outcome: { interruptedBy: 'bot_wall' } })
  } else {
    f.store.setLimits(row.id, { ...f.store.counters(row.id).limits, maxTurns: f.store.counters(row.id).requests })
    await finish(f, run.payload, 'failed', { text: 'Checked the price.', outcome: { error: '[provider_turn_cap] Claude Code reached the most steps one turn may take.' } })
  }
  expect(f.store.activation(row.id)?.status).toBe('done')
  const reports = chatOf(f, botId).filter(message => message.activationId === row.id)
  expect(reports.some(message => message.kind === 'run_report' && message.text.includes('Checked the price.'))).toBe(true)
  expect(reports.some(message => message.ask)).toBe(false)
})
