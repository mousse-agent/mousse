/**
 * Voice Learning over a profile: which conversations reach the model, that they go to the chosen model alone, and what a
 * paired phone may ask and is answered. Conversations: an ordinary thread, a private one, one below a private one, an
 * incognito chat, a bot's own thread, a thread nobody spoke in, and a bot's chat.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import type { RpcContext } from '../../src/mms/net/contracts'
import { voiceLearningRemoteMethods } from '../../src/mms/voiceLearning/methods'
import { profileVoiceLearning } from '../../src/mms/voiceLearning/profile'
import type { ChatMessage, Thread } from '../../src/shared/types'

const START = Date.parse('2026-12-26T10:00:00.000Z')
const DAY = 86_400_000
const SAID = new Date(START + 60_000).toISOString()

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-voice-learning-'))
  vi.useFakeTimers({ now: START, toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(home, { recursive: true, force: true })
})

function world() {
  const transcripts = new Map<string, ChatMessage[]>()
  const threads: Thread[] = []
  const thread = (id: string, more: Partial<Thread> = {}, spoken = true) => {
    threads.push({ id, name: id, updatedAt: SAID, createdAt: SAID, ...more } as Thread)
    transcripts.set(id, [
      { id: `${id}-1`, role: 'user', content: `Open moose ${id}`, timestamp: SAID, ...(spoken ? { spoken: true } : {}) },
      { id: `${id}-2`, role: 'user', content: 'Hidden notice', timestamp: SAID, hidden: true },
      { id: `${id}-3`, role: 'assistant', content: `Reply ${id}`, timestamp: SAID },
      { id: `${id}-4`, role: 'user', content: `Typed ${id}`, timestamp: SAID },
      { id: `${id}-5`, role: 'user', content: `Close it ${id}`, timestamp: SAID, ...(spoken ? { spoken: true } : {}) }
    ])
  }
  const oneShot = vi.fn(async (_request: { selection: unknown; prompt: string }) => ({ text: '{"corrections":[]}' }))
  const loaded: string[] = []
  const services = {
    harness: {
      oneShot,
      admitsOneShot: (_instanceId: string, model: string, op: string) => op === 'voice_learning' && model !== 'mute',
      listedLlmProviders: () => [{ id: 'claude', instanceId: 'p1', label: 'Claude', models: [{ id: 'small', label: 'Small' }, { id: 'big', label: 'Big' }, { id: 'mute', label: 'Mute' }, { id: 'whisper-large-v3-turbo', label: 'Whisper' }, { id: 'ears', label: 'Ears', speech: true }] }]
    },
    threads: {
      listAllThreads: () => threads,
      getThread: (id: string) => threads.find((each) => each.id === id),
      loadThreadDataAsync: async (id: string) => { loaded.push(id); return { messages: transcripts.get(id)! } }
    },
    personalBots: { chats: () => [{ id: 'bot', messages: [
      { at: SAID, author: 'owner', kind: 'text', text: 'Ask clawed in-bot-chat', spoken: true },
      { at: SAID, author: 'bot', kind: 'text', text: 'Bot reply' },
      { at: SAID, author: 'owner', kind: 'text', text: 'Typed to the bot' },
      { at: SAID, author: 'owner', kind: 'text', text: 'Thanks in-bot-chat', spoken: true }
    ] }] },
    events: { emit: vi.fn() }
  }
  const service = profileVoiceLearning(services as unknown as MmsProfileServices, home)
  return { service, thread, oneShot, loaded, services }
}

describe('Voice Learning over a profile', () => {
  it('sends only what was said in voice chat of conversations it may read, to the chosen model', async () => {
    const w = world()
    w.service.set({ revision: 0, enabled: true, model: { providerId: 'p1', modelId: 'small' } })
    w.thread('ordinary')
    w.thread('typed', {}, false)
    w.thread('private', { localOnly: true })
    w.thread('below-private', { lineage: { rootThreadId: 'private' } as Thread['lineage'] })
    w.thread('incognito', { incognito: true })
    w.thread('bots-own', { botOwned: true })
    vi.setSystemTime(START + DAY)
    await w.service.runDue()

    expect(w.oneShot).toHaveBeenCalledTimes(1)
    const [request] = w.oneShot.mock.calls[0]!
    expect(request.selection).toEqual({ instanceId: 'p1', model: 'small' })
    const sent = (JSON.parse(request.prompt).exchanges as Array<Array<{ text: string }>>).map((exchange) => exchange.map((message) => message.text))
    expect(sent).toEqual([['Open moose ordinary', 'Close it ordinary'], ['Ask clawed in-bot-chat', 'Thanks in-bot-chat']])
    // The others are not even opened.
    expect(w.loaded).toEqual(['ordinary', 'typed'])
  })

  it('offers only models that can write, never one that only listens, known by its name or its server', () => {
    expect(world().service.state().models.map((model) => model.modelId)).toEqual(['small', 'big'])
  })

  it('lets a phone read and change the switch and the model, and refuses an older view with what holds now', async () => {
    const w = world()
    const [get, set] = voiceLearningRemoteMethods(w.service)
    const context = {} as RpcContext
    expect([get, set].map((method) => [method!.method, method!.capability, method!.mutating])).toEqual([['speech.learning', 'read', false], ['speech.setLearning', 'chat', true]])
    const models = [{ providerId: 'p1', providerLabel: 'Claude', modelId: 'small', label: 'Small' }, { providerId: 'p1', providerLabel: 'Claude', modelId: 'big', label: 'Big' }]
    expect(await get!.handle({}, context)).toEqual({ ok: true, enabled: false, model: null, models, revision: 0 })
    const changed = await set!.handle({ revision: 0, enabled: true, model: { providerId: 'p1', modelId: 'big' } }, context)
    expect(changed).toEqual({ ok: true, enabled: true, model: { providerId: 'p1', modelId: 'big', label: 'Big' }, models, revision: 1 })
    expect(w.service.mark.revision()).toBe('1')
    expect(w.services.events.emit).toHaveBeenCalledTimes(1)
    expect(await set!.handle({ revision: 0, enabled: false }, context)).toMatchObject({ ok: false, code: 'conflict', data: { state: { enabled: true, revision: 1 } } })
    expect(await set!.handle({ revision: 1, model: { providerId: 'p1', modelId: 'mute' } }, context)).toMatchObject({ ok: false, code: 'invalid' })
    for (const bad of [{}, { enabled: true }, { revision: 1 }, { revision: 1, enabled: 'yes' }, { revision: 1, enabled: true, through: null }]) expect(() => set!.validate(bad)).toThrow()
  })
})
