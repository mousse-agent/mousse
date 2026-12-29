import { afterEach, expect, it } from 'vitest'
import { createBotMemoryAdmin } from '../../../src/mms/bots/memory/admin'
import { sessionStampInTx, workerSession, bindWorkerSessionInTx, sessionEnded } from '../../../src/mms/bots/memory/sessionGeneration'
import { disposeFixtures, memoryFixture } from './memoryFixture'

afterEach(disposeFixtures)

// Rough source links: an old owner message, a newer unrelated message after an edit,
// and identical schedule prompts in separate runs. No entry in these cases was combined.
it('editing then forgetting a fact preserves unrelated owner messages and another fact', () => {
  const { store, db, message } = memoryFixture()
  message({ botId: 'ada', id: 'home', author: 'owner', text: 'I live in Leeds and my sister is called Ana.' })
  store.save('ada', { lane: 'chat', kind: 'owner', text: 'The owner lives in Leeds.' })
  store.save('ada', { lane: 'chat', kind: 'owner', text: 'The owner has a sister called Ana.' })
  message({ botId: 'ada', id: 'dentist', author: 'owner', text: 'Please book the dentist for Thursday at 3pm, it is urgent.' })
  const admin = createBotMemoryAdmin({ store })
  const edited = admin.edit!('ada', 'm1', 'The owner lives in York.')
  const before = store.journal('ada').filter(row => row.kind === 'owner_msg')
  const messages = db.statement('SELECT * FROM bot_messages ORDER BY id').all()
  admin.forget('ada', edited.ref)
  expect(store.journal('ada').filter(row => row.kind === 'owner_msg')).toEqual(before)
  expect(db.statement('SELECT * FROM bot_messages ORDER BY id').all()).toEqual(messages)
  expect(store.active('ada').map(entry => entry.text)).toEqual(['The owner has a sister called Ana.'])
})

it('forgetting a run note preserves its run prompt and identical prompts in other runs', () => {
  const { store } = memoryFixture()
  for (const activationId of ['run-1', 'run-2']) {
    store.append({ botId: 'ada', kind: 'run_start', activationId, lane: 'run', who: 'mousse',
      sourceKey: `start:${activationId}`, text: 'Check the clinic website for changes and summarize any news.' })
  }
  store.save('ada', { lane: 'run', kind: 'note', activationId: 'run-2', text: 'The clinic website moved to /news.' })
  const before = store.journal('ada').filter(row => row.kind === 'run_start')
  store.forget('ada', { id: 'm1', by: 'owner_ui' })
  expect(store.journal('ada').filter(row => row.kind === 'run_start')).toEqual(before)
  expect(store.active('ada')).toEqual([])
})

// What removes a source: Forget, a wipe that keeps saved entries, one that keeps none. What does not: a save, an edit, a
// Forget that is refused, or one whose transaction is rolled back.
it('a conversation bound to the bot ends with the transaction that removes a source, and with nothing else', () => {
  const { store, db } = memoryFixture()
  const bound = (threadId = 'th-1') => {
    const stamp = sessionStampInTx(db, 'ada')
    bindWorkerSessionInTx(db, 'ada', stamp, { threadId, activationId: 'run-1', n: 1, at: 5 })
    return stamp
  }
  store.save('ada', { lane: 'chat', kind: 'owner', text: 'The owner lives in Leeds.' })
  store.save('ada', { lane: 'chat', kind: 'owner', text: 'The owner has a dog.' })
  const kept = bound()
  expect(workerSession(db, 'ada', 'th-2')).toBeUndefined()
  createBotMemoryAdmin({ store }).edit!('ada', 'm2', 'The owner has a cat.')
  store.forget('ada', { id: 'm99', by: 'owner_ui' })
  expect(() => db.transaction(() => { store.forget('ada', { id: 'm1', by: 'owner_ui' }); throw new Error('stopped') })).toThrow('stopped')
  expect(store.active('ada').map(entry => entry.id)).toContain('m1')
  expect(sessionEnded(db, 'ada', kept)).toBe(false)
  expect(workerSession(db, 'ada', 'th-1')).toEqual({ threadId: 'th-1', activationId: 'run-1', n: 1, at: 5 })
  for (const { remove, history } of [
    { remove: () => store.forget('ada', { id: 'm1', by: 'owner_ui' }), history: false },
    { remove: () => store.wipe('ada', true), history: true },
    { remove: () => store.wipe('ada'), history: true }
  ]) {
    const stamp = bound()
    remove()
    expect(sessionEnded(db, 'ada', stamp)).toBe(true)
    expect(sessionEnded(db, 'ada', stamp, 'history')).toBe(history)
    expect(sessionEnded(db, 'ada', undefined)).toBe(true)
    expect(workerSession(db, 'ada', 'th-1')).toBeUndefined()
  }
})
