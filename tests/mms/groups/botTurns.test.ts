import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { botMessageKey, isGroupTurnKey } from '../../../src/shared/bots/personal/botMessages'
import { qualifyId } from '../../../src/shared/threadRef'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { GroupBotRunner } from '../../../src/mms/groups/bots/GroupBotRunner'
import { TurnRunning, type GroupBotBinding } from '../../../src/mms/groups/bots/GroupBotBridge'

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
    activation: (id: string) => activations.get(id),
    groupQuestion: () => undefined,
    turnReplies: () => []
  }
  const say = (activationId: string, text: string, author: 'bot' | 'owner' = 'bot', extra: object = {}) =>
    events.emit('groupMessage', { botId: 'bot-1', message: { id: text, author, kind: 'text', text, activationId, chips: [], seq: 1, at: '', ...extra } })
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
    expect(fake.events.listenerCount('groupMessage')).toBe(0)
    expect(fake.events.listenerCount('changed')).toBe(0)
  })

  it.each([[false], [true]])('fails when what it said cannot be read, so it is read again later, never taken for silence (answered question: %s)', async (answered) => {
    const fake = fakeEngine()
    const store = { ...fake.store, turnReplies: () => { throw new Error('disk') } }
    const answering = answered ? { answering: { question: 'Which?', asker: memberId, asked: 'help' } } : {}
    const reply = engineGroupTurns({ engine: fake.engine as never, store: store as never, replyWaitMs: 5 }).mention({ ...input, ...answering })
    const settled = expect(reply).rejects.toThrow('disk')
    await vi.waitFor(() => expect(fake.engine.receiveBotMessage).toHaveBeenCalled())
    fake.end('act-1')
    await settled
    expect(fake.events.listenerCount('message')).toBe(0)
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

  it.each(['when it starts', 'at an event', 'at the time limit'])('fails, and leaves nothing behind, when the turn cannot be looked up %s', async (when) => {
    vi.useFakeTimers()
    try {
      const fake = fakeEngine()
      let down = when === 'when it starts'
      const read = <A extends unknown[], T>(f: (...a: A) => T) => (...a: A) => { if (down) throw new Error('disk'); return f(...a) }
      const store = { ...fake.store, activation: read(fake.store.activation), activationByKey: read(fake.store.activationByKey) }
      const reply = expect(engineGroupTurns({ engine: fake.engine as never, store: store as never, timeoutMs: 1000 }).mention(input)).rejects.toMatchObject({ code: 'storage_unavailable' })
      await vi.advanceTimersByTimeAsync(10)
      down = true
      if (when === 'at an event') fake.say('act-1', 'Hello')
      await vi.advanceTimersByTimeAsync(1001)
      await reply
      expect(fake.events.listenerCount('groupMessage') + fake.events.listenerCount('changed')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes nothing from a turn that goes on past the time limit, whatever it said', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeEngine()
      const turns = engineGroupTurns({ engine: fake.engine as never, store: fake.store as never, timeoutMs: 1000 })
      const reply = expect(turns.mention(input)).rejects.toThrow('has not ended')
      await vi.advanceTimersByTimeAsync(500)
      fake.say('act-1', 'Half of it')
      await vi.advanceTimersByTimeAsync(501)
      await reply
      expect(() => turns.said!(input)).toThrow('has not ended')
      expect(fake.events.listenerCount('groupMessage')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('GroupBotRunner', () => {
  const binding: GroupBotBinding = { groupId, botId: 'b'.repeat(32), mousseBotId: 'bot-1', allowed: [memberId] }

  it('does nothing without bindings, and stops cleanly', async () => {
    const poll = vi.fn()
    const timers = { once: vi.fn(), clear: vi.fn() }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [], groups: { capabilities: vi.fn(async () => []) } as never, timers })
    await runner.start()
    expect(poll).not.toHaveBeenCalled()
    runner.stop()
    expect(timers.once).not.toHaveBeenCalled()
  })

  it('stops trying again a bot whose key this computer lost, says so once, and looks again at a new message', async () => {
    const poll = vi.fn(async () => 'unheld' as const)
    let deliver!: (event: { reason: string }) => void
    const once = vi.fn()
    const log = vi.fn()
    const groups = {
      capabilities: vi.fn(async () => ['groups.watch', 'groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status']),
      call: async () => ({ channels: [{ channelId: 'c'.repeat(32) }] }),
      watch: async (_input: unknown, _connection: string, fn: typeof deliver) => void (deliver = fn),
      unwatch: vi.fn()
    }
    const timers = { clear: vi.fn(), once }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [binding], groups: groups as never, timers, log })
    await runner.start()
    const started = poll.mock.calls.length
    deliver({ reason: 'message' })
    await vi.waitFor(() => expect(poll.mock.calls.length).toBe(started + 1))
    expect(once).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
    runner.stop()
  })

  it('reads a binding when its Group reports a new message, and never by time', async () => {
    const poll = vi.fn(async () => 'ok' as const)
    let deliver: ((event: { reason: string }) => void) | undefined
    const channels = Array.from({ length: 12 }, (_, i) => i.toString(16).repeat(32))
    const groups = {
      capabilities: vi.fn(async () => ['groups.watch', 'groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status']),
      call: vi.fn(async () => ({ channels: channels.map((channelId) => ({ channelId })) })),
      watch: vi.fn(async (_input: unknown, _connection: string, fn: typeof deliver) => {
        deliver = fn
        return {}
      }),
      unwatch: vi.fn()
    }
    vi.useFakeTimers()
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [binding], groups: groups as never })
    await runner.start()
    // Every channel, however many there are.
    expect(groups.watch).toHaveBeenCalledWith({ groupId, channelIds: channels }, expect.stringContaining('group-bot-bridge'), expect.any(Function))
    poll.mockClear()
    deliver!({ reason: 'revision' })
    expect(poll).not.toHaveBeenCalled()
    deliver!({ reason: 'message' })
    expect(poll).toHaveBeenCalledWith(binding)
    const asked = groups.call.mock.calls.length
    try {
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
    expect(poll).toHaveBeenCalledTimes(1)
    expect(groups.call).toHaveBeenCalledTimes(asked)
    runner.stop()
    expect(groups.unwatch).toHaveBeenCalledWith(groupId, expect.stringContaining('group-bot-bridge'))
  })

  /** A runner whose retries the test fires by hand. */
  function retried(poll: (binding: GroupBotBinding) => Promise<'ok' | 'revoked' | 'unheld'>, bound = [binding], onPresence?: () => void, answers?: (id: string) => boolean) {
    const waits: { fn: () => void; ms: number }[] = []
    let deliver!: (event: { reason: string; error?: string; revision?: string; channelsAdded?: string[] }) => void
    const watch = vi.fn(async (_input: unknown, _connection: string, fn: typeof deliver): Promise<unknown> => void (deliver = fn))
    const call = vi.fn(async (): Promise<{ revision?: string; channels: { channelId: string }[] }> => ({ channels: [{ channelId: 'c'.repeat(32) }] }))
    const groups = {
      capabilities: async () => ['groups.watch', 'groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status'],
      call,
      watch,
      unwatch: vi.fn()
    }
    const timers = { clear: () => {}, once: (fn: () => void, ms: number) => waits.push({ fn, ms }) }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => bound, groups: groups as never, timers, onPresence, answers })
    const next = async () => {
      waits.shift()!.fn()
      await new Promise((resolve) => setImmediate(resolve))
    }
    return { runner, waits, next, watch, call, took: (fn: typeof deliver) => void (deliver = fn), deliver: (event: Parameters<typeof deliver>[0]) => deliver(event) }
  }

  it('tries a lost connection again in seconds, then less often, and reads nothing until it is back', async () => {
    const poll = vi.fn(async () => 'ok' as const)
    const r = retried(poll)
    await r.runner.start()
    poll.mockClear()
    r.watch.mockRejectedValueOnce(refusal('unavailable')).mockRejectedValueOnce(refusal('unavailable'))
    r.deliver({ reason: 'ended', error: 'unavailable' })
    const first = r.waits[0].ms
    expect(first).toBeLessThanOrEqual(5_000)
    await r.next()
    expect(r.waits[0].ms).toBeGreaterThan(first)
    await r.next()
    expect(r.waits).toHaveLength(1)
    await r.next()
    expect(r.waits).toHaveLength(0)
    expect(poll).toHaveBeenCalledTimes(1)
    r.runner.stop()
  })

  it('says a bot is online only while its Group is watched, and tells each change once', async () => {
    const told: unknown[] = []
    const r = retried(async () => 'ok', [binding], () => told.push(r.runner.presence().map((p) => p.online)))
    let open!: () => void
    r.watch.mockImplementationOnce(async (_input, _connection, fn) => {
      r.took(fn)
      await new Promise<void>((resolve) => (open = resolve))
    })
    const started = r.runner.start()
    await vi.waitFor(() => expect(r.watch).toHaveBeenCalled())
    // Not known yet is not offline.
    expect(r.runner.presence()).toEqual([])
    open()
    await started
    expect(r.runner.presence()).toEqual([{ groupId, botId: binding.botId, online: true }])
    r.watch.mockRejectedValueOnce(refusal('unavailable'))
    r.deliver({ reason: 'ended', error: 'unavailable' })
    await r.next()
    expect(told).toEqual([[true], [false]])
    await r.next()
    r.deliver({ reason: 'message' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(told).toEqual([[true], [false], [true]])
    // The owner lost the Group.
    r.deliver({ reason: 'ended', error: 'access_denied' })
    expect(told.at(-1)).toEqual([false])
    r.runner.stop()
    expect(r.runner.presence()).toEqual([])
  })

  it('says a bot is offline while it is paused, though its Group stays watched', async () => {
    const paused = new Set<string>()
    const told: unknown[] = []
    const other = { ...binding, botId: '9'.repeat(32), mousseBotId: 'bot-2' }
    const r = retried(async () => 'ok', [binding, other], () => told.push(r.runner.presence().map((p) => p.online)), (id) => !paused.has(id))
    await r.runner.start()
    await new Promise((resolve) => setImmediate(resolve))
    told.length = 0
    paused.add('bot-1')
    r.runner.tell()
    // Another change of a bot says nothing new.
    r.runner.tell()
    paused.clear()
    r.runner.tell()
    expect(told).toEqual([[false, true], [true, true]])
    r.runner.stop()
  })

  it.each([
    ['was removed from the Group', async () => 'revoked' as const, [false]],
    ['has no key here', async () => 'unheld' as const, [false]],
    ['is refused its messages', async () => Promise.reject(refusal('busy')), []],
    ['is still at work on a mention', async () => Promise.reject(new TurnRunning()), [true]]
  ])('does not call a bot online by its watch alone: one that %s', async (_what, poll, online) => {
    const r = retried(poll)
    await r.runner.start()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.runner.presence().map((p) => p.online)).toEqual(online)
    r.runner.stop()
  })

  it.each(['pass_required', 'unavailable', 'busy'])('never reads again by itself after %s, only when the Group or the list of Groups changes', async (code) => {
    let refuse = true
    const poll = vi.fn(async () => {
      if (refuse) throw Object.assign(new Error('refused'), { code })
      return 'ok' as const
    })
    const r = retried(poll)
    await r.runner.start()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.waits).toHaveLength(0)
    poll.mockClear()
    r.deliver({ reason: 'revision' })
    expect(poll).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setImmediate(resolve))
    refuse = false
    r.runner.wake()
    await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setImmediate(resolve))
    // Allowed now: neither word reads it again.
    r.runner.wake()
    r.deliver({ reason: 'revision' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(poll).toHaveBeenCalledTimes(2)
    r.runner.stop()
  })

  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const refusal = (code: string) => Object.assign(new Error(code), { code })

  it.each(['busy', 'storage_unavailable', 'access_denied', ''])('reads which channels a Group has once, and after %s again only at a word', async (code) => {
    const poll = vi.fn(async () => 'ok' as const)
    const r = retried(poll)
    r.call.mockRejectedValue(refusal(code))
    await r.runner.start()
    await settle()
    expect(r.call).toHaveBeenCalledTimes(1)
    expect(r.waits).toHaveLength(0)
    r.runner.wake()
    await settle()
    expect(r.call).toHaveBeenCalledTimes(2)
    expect(r.waits).toHaveLength(0)
    expect(r.watch).not.toHaveBeenCalled()
    r.call.mockResolvedValue({ channels: [{ channelId: 'c'.repeat(32) }] })
    r.runner.wake()
    await vi.waitFor(() => expect(r.watch).toHaveBeenCalledTimes(1))
    r.runner.stop()
  })

  it('tries only the connection after a loss, with the channels it knows, and reads them again only when the Group changed', async () => {
    const poll = vi.fn(async () => 'ok' as const)
    const r = retried(poll)
    const [one, two, three] = ['1', '2', '3'].map((c) => c.repeat(32))
    r.call.mockResolvedValue({ revision: '4', channels: [{ channelId: one }] })
    await r.runner.start()
    r.deliver({ reason: 'revision', revision: '5', channelsAdded: [two] })
    r.watch.mockRejectedValueOnce(refusal('unavailable')).mockRejectedValueOnce(refusal('unavailable'))
    r.deliver({ reason: 'ended', error: 'unavailable' })
    await r.next()
    await r.next()
    expect(r.watch).toHaveBeenCalledTimes(3)
    expect(r.call).toHaveBeenCalledTimes(1)
    // Back, and nothing changed.
    const answer = (revision: string) => r.watch.mockImplementationOnce(async (_i, _c, fn) => (r.took(fn), { revision }))
    answer('5')
    await r.next()
    expect(r.watch.mock.calls.at(-1)![0]).toEqual({ groupId, channelIds: [one, two] })
    expect(r.call).toHaveBeenCalledTimes(1)
    // Lost again. Meanwhile there is one more channel, and the server is too busy to say so: owed until a word.
    r.deliver({ reason: 'ended', error: 'unavailable' })
    answer('6')
    r.call.mockRejectedValueOnce(refusal('busy'))
    await r.next()
    expect(r.call).toHaveBeenCalledTimes(2)
    expect(r.waits).toHaveLength(0)
    r.call.mockResolvedValue({ revision: '6', channels: [{ channelId: one }, { channelId: two }, { channelId: three }] })
    poll.mockClear()
    r.runner.wake()
    await vi.waitFor(() => expect(r.watch.mock.calls.at(-1)![0]).toEqual({ groupId, channelIds: [one, two, three] }))
    await settle()
    expect(poll).toHaveBeenCalledTimes(1)
    r.runner.wake()
    await settle()
    expect(r.call).toHaveBeenCalledTimes(3)
    r.runner.stop()
  })

  it('reads the channels once more when the known ones are refused, and waits for a word when the new ones are too', async () => {
    const poll = vi.fn(async () => 'ok' as const)
    const r = retried(poll)
    await r.runner.start()
    r.deliver({ reason: 'ended', error: 'unavailable' })
    r.watch.mockRejectedValueOnce(refusal('stale_revision')).mockRejectedValueOnce(refusal('stale_revision'))
    await r.next()
    expect(r.call).toHaveBeenCalledTimes(2)
    expect(r.waits).toHaveLength(0)
    r.runner.wake()
    await vi.waitFor(() => expect(r.watch).toHaveBeenCalledTimes(4))
    r.runner.stop()
  })

  it('watches again at the next word when the watch itself was refused', async () => {
    const poll = vi.fn(async () => 'ok' as const)
    const r = retried(poll)
    r.watch.mockRejectedValueOnce(Object.assign(new Error('pass'), { code: 'pass_required' }))
    await r.runner.start()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.watch).toHaveBeenCalledTimes(1)
    expect(r.waits).toHaveLength(0)
    r.runner.wake()
    await vi.waitFor(() => expect(r.watch).toHaveBeenCalledTimes(2))
    r.runner.stop()
  })

  it('reads every bot of a Group once its lost watch is back', async () => {
    const second = { ...binding, botId: 'd'.repeat(32) }
    const poll = vi.fn(async (_binding: GroupBotBinding) => 'ok' as const)
    const r = retried(poll, [binding, second])
    await r.runner.start()
    await new Promise((resolve) => setImmediate(resolve))
    poll.mockClear()
    r.deliver({ reason: 'ended', error: 'unavailable' })
    expect(poll).not.toHaveBeenCalled()
    await r.next()
    expect(poll.mock.calls.map(([b]) => b)).toEqual([binding, second])
    r.runner.stop()
  })

  it.each([
    ['unavailable', 2],
    ['access_denied', 1]
  ])('after its watch ended with %s, it has started %i watches', async (error, watches) => {
    const poll = vi.fn(async () => 'ok' as const)
    const r = retried(poll)
    await r.runner.start()
    poll.mockClear()
    r.deliver({ reason: 'ended', error })
    if (r.waits.length) await r.next()
    expect(r.watch).toHaveBeenCalledTimes(watches)
    // What was said while nothing watched is read.
    expect(poll).toHaveBeenCalledTimes(watches - 1)
    r.runner.stop()
  })

  it("a runner replaced while its watch starts leaves its replacement's watch alone", async () => {
    const windows = new Map<string, unknown>()
    const opened: (() => void)[] = []
    const groups = {
      capabilities: async () => ['groups.watch', 'groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status'],
      call: async () => ({ channels: [{ channelId: 'c'.repeat(32) }] }),
      watch: async (_input: unknown, connection: string, fn: unknown) => {
        if (!opened.length) await new Promise<void>((resolve) => opened.push(resolve))
        windows.set(connection, fn)
      },
      unwatch: (_groupId: string, connection: string) => void windows.delete(connection)
    }
    const make = () => new GroupBotRunner({ bridge: { poll: async () => 'ok' as const }, bindings: () => [binding], groups: groups as never, timers: { once: () => 1, clear: () => {} } })
    const old = make()
    const starting = old.start()
    await vi.waitFor(() => expect(opened).toHaveLength(1))
    old.stop()
    const next = make()
    await next.start()
    opened[0]()
    await starting
    expect(windows.size).toBe(1)
    next.stop()
    expect(windows.size).toBe(0)
  })

  it('starts no watch and no polls when the client lacks the bot ops', async () => {
    const poll = vi.fn()
    const groups = { capabilities: vi.fn(async () => ['groups.watch']), call: vi.fn(), watch: vi.fn(), unwatch: vi.fn() }
    const runner = new GroupBotRunner({ bridge: { poll }, bindings: () => [binding], groups: groups as never, timers: { once: vi.fn(), clear: vi.fn() } })
    await runner.start()
    expect(groups.watch).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
  })
})

describe('a turn that stopped until its owner decides', () => {
  it.each([['paused', 'reconcile_failed'], ['paused', 'unknown_calls'], ['blocked', null]])('is not waited for (%s, %s), when it stops and when it is asked about again', async (status, endReason) => {
    const fake = fakeEngine()
    const turns = engineGroupTurns({ engine: fake.engine as never, store: fake.store as never })
    const reply = turns.mention(input)
    await vi.waitFor(() => expect(fake.engine.receiveBotMessage).toHaveBeenCalled())
    Object.assign(fake.activations.get('act-1')!, { status, endReason })
    fake.events.emit('changed', { botId: 'bot-1', activationId: 'act-1' })
    await expect(reply).rejects.toBeInstanceOf(TurnRunning)
    await expect(turns.mention(input)).rejects.toBeInstanceOf(TurnRunning)
    expect(fake.events.listenerCount('changed')).toBe(0)
  })

  it.each([['paused', 'owner_paused', 'the owner’s own Pause cut it off, as Resume goes on with it'], ['waiting_grant', 'wall', 'it has an open card, as it keeps its place until that is answered']])('is waited for (%s, %s) when %s', async (status, endReason) => {
    const fake = fakeEngine()
    const reply = engineGroupTurns({ engine: fake.engine as never, store: fake.store as never }).mention(input)
    await vi.waitFor(() => expect(fake.engine.receiveBotMessage).toHaveBeenCalled())
    Object.assign(fake.activations.get('act-1')!, { status, endReason })
    fake.events.emit('changed', { botId: 'bot-1', activationId: 'act-1' })
    Object.assign(fake.activations.get('act-1')!, { status: 'done' })
    fake.say('act-1', 'After Resume.')
    fake.end('act-1')
    expect(await reply).toEqual({ reply: 'After Resume.' })
  })
})
