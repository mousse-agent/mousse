import { afterEach, expect, it } from 'vitest'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import { botFixture, createBot, type BotFixture } from './botFixture'

let f: BotFixture
// Upkeep boundary: idle, queued/running turn, waiting work, open chat question,
// posted permission ask, paused/deleted bot, a failing store and a later tick.
afterEach(() => f?.close())
async function setup() {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  const created = await createBot(f, { reply: 'Hello.', commands: false })
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  f.host.memory = createBotMemoryAdmin({ store: memory })
  memory.save(created.botId, { lane: 'chat', kind: 'owner', text: 'A saved fact.' })
  memory.save(created.botId, { lane: 'run', kind: 'note', text: 'A saved fact.' })
  return { ...created, memory }
}

it.each(['queued', 'running', 'work', 'question', 'paused', 'deleted'])('leaves refs alone for %s and puts copies away on a later tick', async (state) => {
  const { botId, firstActivation, memory } = await setup()
  if (state === 'queued' || state === 'running') f.store.run('UPDATE bot_activations SET status = ? WHERE id = ?', state, firstActivation)
  if (state === 'work') f.store.run("UPDATE bot_activations SET lane = 'run', status = 'blocked', end_reason = 'question', trigger_json = ?, provenance = NULL WHERE id = ?", JSON.stringify({ kind: 'work', title: 'Check.', input: 'Check.' }), firstActivation)
  if (state === 'question') {
    f.store.insertQuestion({ id: 'q', botId, activationId: firstActivation, dispatchN: 1, lane: 'chat', spec: { question: 'Which?', choices: ['A', 'B'] }, createdAt: f.store.now() })
    f.store.setQuestionMessage('q', 'question-message')
    expect(f.bots.isIdle(botId)).toBe(true)
    expect(f.bots.service.get(botId).summary.needsOwner).toBe(true)
  }
  if (state === 'paused') f.store.setPaused(botId, 'owner')
  if (state === 'deleted') f.store.run('UPDATE bot_registry SET deleted_at = ? WHERE bot_id = ?', f.store.now(), botId)
  await f.bots.maintain(new Date(f.clock.now))
  expect(memory.versions(botId, 'm2').at(-1)?.status).toBe('active')
  f.store.run("UPDATE bot_activations SET status = 'done' WHERE id = ?", firstActivation)
  f.store.withdrawQuestions(botId)
  f.store.setPaused(botId, null)
  f.store.run('UPDATE bot_registry SET deleted_at = NULL WHERE bot_id = ?', botId)
  await f.bots.maintain(new Date(f.clock.now))
  expect(memory.versions(botId, 'm2').at(-1)).toMatchObject({ status: 'superseded', reason: 'merged into m1' })
})
