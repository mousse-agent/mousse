import { afterEach, describe, expect, it } from 'vitest'
import { createBotMemoryAdmin } from '../../../src/mms/bots/memory/admin'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider } from '../../../src/mms/bots/memory/contextPack'
import { disposeFixtures, memoryFixture, type MemoryFixture } from './memoryFixture'

/**
 * Memory on every turn: the pack is frozen per activation for the prompt cache, but a memory saved
 * or forgotten mid-activation reaches that activation's next dispatch (a resumed session after a
 * wall, a continuation), in the chat and in a run.
 */

afterEach(disposeFixtures)

const WISH = 'The owner wants no em dashes in my messages.'

function packs(fx: MemoryFixture) {
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  return createBotContextProvider({ store: fx.store, journal })
}

describe('a memory saved mid-activation', () => {
  it('a forget from About leaves the next dispatch of the same activation', async () => {
    const fx = memoryFixture()
    const provider = packs(fx)
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: WISH })
    expect(await provider.chatPreamble({ botId: 'ada', activationId: 'act-chat' })).toContain(WISH)
    createBotMemoryAdmin({ store: fx.store }).forget('ada', 'm1')
    expect(await provider.chatPreamble({ botId: 'ada', activationId: 'act-chat' })).not.toContain(WISH)
  })
})
