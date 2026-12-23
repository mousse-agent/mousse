import { afterEach, expect, it } from 'vitest'
import { createBotMemoryAdmin } from '../../../src/mms/bots/memory/admin'
import { disposeFixtures, memoryFixture } from './memoryFixture'

afterEach(disposeFixtures)
// Inputs: exact/near text, other bots, owner edits, kind order, dates, absorbed refs,
// forgotten/expired entries, repeated passes and the no-duplicate read-only path.
it('puts away cross-kind copies without changing the kept entry, and Forget takes them all', () => {
  const { store } = memoryFixture()
  const words = 'The owner lives in Leeds.'
  store.save('ada', { lane: 'chat', kind: 'owner', text: words })
  store.save('ada', { lane: 'chat', kind: 'note', text: words })
  store.save('ada', { lane: 'run', kind: 'note', text: words })
  const kept = store.versions('ada', 'm1')
  expect(store.tidyDuplicates('ada')).toBe(2)
  expect(store.versions('ada', 'm1')).toEqual(kept)
  for (const id of ['m2', 'm3']) {
    expect(store.versions('ada', id).at(-1)).toMatchObject({ status: 'superseded', text: words, reason: 'merged into m1' })
    expect(JSON.stringify(store.read('ada', { ref: id }))).toContain('merged into m1')
    expect(store.forget('ada', { id, by: 'owner_ui' })).toMatchObject({ error: expect.stringContaining('m1') })
    for (const key of ['replaces', 'merges'] as const) {
      expect(store.save('ada', { lane: 'chat', kind: 'note', text: 'A replacement.', [key]: key === 'merges' ? [id] : id }))
        .toMatchObject({ error: 'refused', reason: `${id} was put away as a copy of m1. To change these words, replace m1.` })
    }
  }
  expect(store.journal('ada').at(-1)).toMatchObject({ who: 'mousse', kind: 'memory_op' })
  expect(store.journal('ada').at(-1)?.text).not.toContain(words)
  const journal = store.journal('ada')
  expect(store.tidyDuplicates('ada')).toBe(0)
  expect(store.journal('ada')).toEqual(journal)
  createBotMemoryAdmin({ store }).forget('ada', 'm1')
  expect(store.list('ada').entries).toEqual([])
  expect(store.tidyDuplicates('ada')).toBe(0)
  expect(store.versions('ada', 'm2').every(v => v.text === null)).toBe(true)
})

it('never keeps an expired or forgotten entry', () => {
  const { store, clock } = memoryFixture()
  store.save('ada', { lane: 'chat', kind: 'owner', text: 'A dated fact.', expiresAt: '2026-11-08' })
  store.save('ada', { lane: 'chat', kind: 'note', text: 'A dated fact.' })
  clock.now += 2 * 24 * 60 * 60 * 1_000
  store.expireMemories('ada')
  expect(store.tidyDuplicates('ada')).toBe(0)
  expect(store.active('ada').map(e => e.ref)).toEqual(['m2'])
  store.forget('ada', { id: 'm2', by: 'owner_ui' })
  expect(store.tidyDuplicates('ada')).toBe(0)
  expect(store.save('ada', { lane: 'run', kind: 'note', text: 'A dated fact.' })).toMatchObject({ error: 'refused' })
})
