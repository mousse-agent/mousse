import { afterEach, describe, expect, it } from 'vitest'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { OwnerAsks } from '../../src/mms/bots/ownerAsks'
import { BotStore } from '../../src/mms/bots/store/BotStore'
import { botFixture, type BotFixture } from '../bots/botFixture'

let fixture: BotFixture | undefined
afterEach(() => fixture?.close())

describe('personal bot owner asks', () => {
  it('reopens the committed list and frozen launches after the store restarts', () => {
    const f = fixture = botFixture()
    const botId = 'example'
    const memory = new BotMemoryStore({ db: f.store.db })
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:message', text: 'Review the two changes.' })
    const first = new OwnerAsks(f.store)
    const asks = first.save(botId, 'message', 'chat', ['Review change', 'Review change'], memory)
    expect(new Set(asks.map((ask) => ask.item)).size).toBe(2)
    const request = { botId, ask: asks[0]!.ask, from: 'chat', caller: 'home', kind: 'thread' as const, destination: 'project', payload: { title: 'First change' }, mayStart: true, workEnded: () => false }
    const intent = first.reserve(request)
    first.settle(botId, intent.key, { threadId: 'created-but-unconfirmed', uncertain: true })
    const reopened = new BotStore({ profileHome: f.profile })
    try {
      const after = new OwnerAsks(reopened)
      const reopenedMemory = new BotMemoryStore({ db: reopened.db })
      expect(after.save(botId, 'message', 'chat-replay', ['Review change', 'Review change'], reopenedMemory)).toEqual(asks)
      // Other words may be these asks or new ones: nothing is added or dropped unsaid, and the refusal names the asks.
      expect(() => after.save(botId, 'message', 'chat-replay', ['Reworded', 'Third ask'], reopenedMemory)).toThrow(asks[1]!.ask)
      expect(after.save(botId, 'message', 'chat-replay', [], reopenedMemory)).toEqual(asks)
      // The same frozen launch, now a replay: only the call that reserved it is `fresh`.
      const { fresh, ...frozen } = intent
      expect(fresh).toBe(true)
      expect(after.reserve({ ...request, from: 'chat-replay', payload: { title: 'Reworded' } })).toEqual(frozen)
      expect(() => after.reserve({ ...request, retryFrom: intent.key })).toThrow('must know the previous attempt has ended')
      const other = after.reserve({ ...request, ask: asks[1]!.ask })
      expect(other.key).not.toBe(intent.key)
      after.settle(botId, other.key, { failure: 'refused' })
      expect(after.currentLaunch(other.key)).toBeUndefined()
      expect(after.reserve({ ...request, ask: asks[1]!.ask, payload: { title: 'Corrected after refusal' } }))
        .toMatchObject({ key: expect.not.stringMatching(other.key), payload: { title: 'Corrected after refusal' } })
    } finally {
      reopened.close()
    }
  })

  // A small model wrote the request itself in `ask`, was told "unavailable", and gave up on work it had promised.
  it('work for words that are no saved ask is refused with what to do instead', () => {
    const f = fixture = botFixture()
    const start = { botId: 'example', ask: 'Compare three vacuums', from: 'chat', caller: 'home', kind: 'work' as const, destination: 'work', payload: {}, mayStart: true, workEnded: () => false }
    expect(() => new OwnerAsks(f.store).reserve(start)).toThrow('For a new request, leave ask out')
  })

  it('a continuation waits while another ask\'s send to the same thread is not confirmed, as a first launch does', () => {
    const f = fixture = botFixture()
    const botId = 'example'
    const memory = new BotMemoryStore({ db: f.store.db })
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:message', text: 'Two things.' })
    const ledger = new OwnerAsks(f.store)
    const [login, docs] = ledger.save(botId, 'message', 'chat', ['Fix login', 'Write docs'], memory)
    const send = (ask: string, from: string) => ({ botId, ask, from, caller: 'home', kind: 'send' as const, destination: 'thread-1', payload: { content: 'Work.' }, mayStart: true, workEnded: () => false })
    const first = ledger.reserve(send(login!.ask, 'chat'))
    ledger.settle(botId, first.key, { threadId: 'thread-1', runId: 'run-1', sent: 'Work.' })
    // Another ask's send there, not confirmed yet (as the ledger alone allows once the first send settled).
    const other = ledger.reserve(send(docs!.ask, 'chat-2'))
    ledger.settle(botId, other.key, { threadId: 'thread-1', uncertain: true })
    expect(() => ledger.reserve({ ...send(login!.ask, 'notice'), operation: 'continue' })).toThrow('Another ask has a pending send to this thread.')
    // Once it is confirmed, the continuation goes.
    ledger.settle(botId, other.key, { threadId: 'thread-1', runId: 'run-2', sent: 'Work.' })
    expect(ledger.reserve({ ...send(login!.ask, 'notice'), operation: 'continue' })).toMatchObject({ ask: login!.ask, operation: 'continue', fresh: true })
  })
})
