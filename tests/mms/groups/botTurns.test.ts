import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { botMessageKey, isGroupTurnKey } from '../../../src/shared/bots/personal/botMessages'
import { qualifyId } from '../../../src/shared/threadRef'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { GroupBotRunner } from '../../../src/mms/groups/bots/GroupBotRunner'
import type { GroupBotBinding } from '../../../src/mms/groups/bots/GroupBotBridge'

const groupId = 'a'.repeat(32)
const memberId = 'e'.repeat(32)
const messageId = 'd'.repeat(32)
const groupBotId = 'b'.repeat(32)
const input = { mousseBotId: 'bot-1', groupBotId, groupId, channelId: 'c'.repeat(32), messageId, memberId, text: 'help please' }
const node = `group-${groupId}`
const key = botMessageKey(qualifyId(node, memberId), `${groupBotId}-${messageId}`)
const trigger = { kind: 'manual', fromBot: { botId: qualifyId(node, memberId) }, webhookRooted: true }

function fakeEngine() {
  const events = new EventEmitter()
  const activations = new Map<string, { id: string; idempotencyKey: string; trigger: unknown; endedAt: string | null }>()
  const receiveBotMessage = vi.fn(async (_input: unknown) => {
    if (!activations.has('act-1')) activations.set('act-1', { id: 'act-1', idempotencyKey: key, trigger, endedAt: null })
    return {}
  })
  const store = {
    activationByKey: (k: string) => [...activations.values()].find((a) => a.idempotencyKey === k),
    activation: (id: string) => activations.get(id)
  }
  const say = (activationId: string, text: string, author: 'bot' | 'owner' = 'bot', extra: object = {}) =>
    events.emit('message', { botId: 'bot-1', message: { id: text, author, kind: 'text', text, activationId, chips: [], seq: 1, at: '', ...extra } })
  const end = (id: string) => {
    activations.get(id)!.endedAt = 'now'
    events.emit('changed', { botId: 'bot-1', activationId: id })
  }
  return { engine: { receiveBotMessage, events }, store, activations, say, end, events }
}

describe('engineGroupTurns', () => {
  it('delivers a mention as an outside, untrusted message held to the strictest mode, and returns the answer', async () => {
    const fake = fakeEngine()
    const turns = engineGroupTurns({ engine: fake.engine as never, store: fake.store as never })
    const reply = turns.mention(input)
    await vi.waitFor(() => expect(fake.engine.receiveBotMessage).toHaveBeenCalled())
    expect(fake.engine.receiveBotMessage).toHaveBeenCalledWith({
      botId: 'bot-1',
      from: { node, botId: memberId, name: 'A Group member', chain: 0 },
      message: 'help please',
      messageId: `${groupBotId}-${messageId}`,
      device: { limit: 'ask' },
      origin: 'webhook'
    })
    fake.say('act-1', 'thinking', 'owner')
    fake.say('act-1', 'note', 'bot', { systemLine: true })
    fake.say('act-1', 'Should I share your notes?', 'bot', { ask: { question: 'x' } })
    fake.say('act-1', 'Heads up', 'bot', { kind: 'notice' })
    fake.say('other', 'not mine')
    fake.say('act-1', 'Here you go')
    fake.end('act-1')
    await expect(reply).resolves.toEqual({ reply: 'Here you go' })
    expect(fake.events.listenerCount('message')).toBe(0)
    expect(fake.events.listenerCount('changed')).toBe(0)
  })

  it('never takes the answer of another turn, even one with the same start in another channel', async () => {
    const fake = fakeEngine()
    const turns = engineGroupTurns({ engine: fake.engine as never, store: fake.store as never })
    const reply = turns.mention(input)
    await vi.waitFor(() => expect(fake.engine.receiveBotMessage).toHaveBeenCalled())
    fake.activations.set('act-2', { id: 'act-2', idempotencyKey: 'other', trigger: structuredClone(trigger), endedAt: null })
    fake.say('act-2', 'For the other channel')
    fake.end('act-2')
    fake.say('act-1', 'For this one')
    fake.end('act-1')
    await expect(reply).resolves.toEqual({ reply: 'For this one' })
  })

  it('names Group turns so the engine never batches them with other notices', () => {
    expect(isGroupTurnKey(key)).toBe(true)
    expect(isGroupTurnKey(botMessageKey(qualifyId('node-1', 'bot'), 'm1'))).toBe(false)
  })

  it('gives up after its time limit without an answer', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeEngine()
      const turns = engineGroupTurns({ engine: fake.engine as never, store: fake.store as never, timeoutMs: 1000 })
      const reply = turns.mention(input)
      await vi.advanceTimersByTimeAsync(1001)
      await expect(reply).resolves.toEqual({})
      expect(fake.events.listenerCount('message')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('GroupBotRunner', () => {
  const binding: GroupBotBinding = { groupId, botId: 'b'.repeat(32), mousseBotId: 'bot-1', allowed: [memberId] }

  it('does nothing without bindings, and stops cleanly', async () => {
    const poll = vi.fn()
    const timers = { set: vi.fn(() => 1 as never), clear: vi.fn() }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [], groups: { capabilities: vi.fn(async () => []) } as never, timers })
    await runner.start()
    expect(poll).not.toHaveBeenCalled()
    runner.stop()
    expect(timers.clear).toHaveBeenCalled()
  })

  it('polls a binding when its Group reports a new message, and on the slow backstop', async () => {
    const poll = vi.fn(async () => 'ok' as const)
    let deliver: ((event: { reason: string }) => void) | undefined
    let tick: (() => void) | undefined
    const groups = {
      capabilities: vi.fn(async () => ['groups.watch', 'groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status']),
      call: vi.fn(async () => ({ channels: [{ channelId: 'c'.repeat(32) }] })),
      watch: vi.fn(async (_input: unknown, _connection: string, fn: typeof deliver) => {
        deliver = fn
        return {}
      }),
      unwatch: vi.fn()
    }
    const timers = { set: vi.fn((fn: () => void) => ((tick = fn), 1 as never)), clear: vi.fn() }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [binding], groups: groups as never, timers })
    await runner.start()
    expect(groups.watch).toHaveBeenCalledWith({ groupId, channelIds: ['c'.repeat(32)] }, 'group-bot-bridge', expect.any(Function))
    poll.mockClear()
    deliver!({ reason: 'revision' })
    expect(poll).not.toHaveBeenCalled()
    deliver!({ reason: 'message' })
    expect(poll).toHaveBeenCalledWith(binding)
    tick!()
    expect(poll).toHaveBeenCalledTimes(2)
    runner.stop()
    expect(groups.unwatch).toHaveBeenCalledWith(groupId, 'group-bot-bridge')
  })

  it('starts no watch and no polls when the client lacks the bot ops', async () => {
    const poll = vi.fn()
    const groups = { capabilities: vi.fn(async () => ['groups.watch']), call: vi.fn(), watch: vi.fn(), unwatch: vi.fn() }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [binding], groups: groups as never, timers: { set: vi.fn(() => 1 as never), clear: vi.fn() } })
    await runner.start()
    expect(groups.watch).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
  })
})
