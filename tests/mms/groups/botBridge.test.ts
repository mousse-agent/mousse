import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { GROUP_BOT_METHODS, type BotMention, type GroupCalls, type GroupMethod } from '../../../src/shared/groups'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'
import {
  GroupBotBridge,
  fileBridgeStore,
  memoryBridgeStore,
  type GroupBotBinding,
  type GroupBotTurns
} from '../../../src/mms/groups/bots/GroupBotBridge'

const groupId = 'a'.repeat(32)
const botId = 'b'.repeat(32)
const channelId = 'c'.repeat(32)
const owner = 'e'.repeat(32)
const stranger = 'f'.repeat(32)
const binding: GroupBotBinding = { groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [owner] }
const messageId = (n: number) => n.toString(16).padStart(32, '0')
const mention = (n: number, memberId = owner): BotMention => ({
  cursor: String(n),
  channelId,
  messageId: messageId(n),
  memberId,
  sequence: String(n),
  text: `help ${n}`
})

/** A fake chat Group client: a mentions feed from a recorded start, and replies by opId. */
function fakeGroups(capabilities: string[] = [...GROUP_BOT_METHODS]) {
  const feed: BotMention[] = []
  let start: string | undefined
  const committed = new Map<string, { messageId: string; sequence: string }>()
  let failNextReply = false
  const call = vi.fn(async <M extends GroupMethod>(method: M, input: GroupCalls[M][0]): Promise<GroupCalls[M][1]> => {
    const i = input as Record<string, string>
    switch (method) {
      case 'groups.bots.mentions': {
        if (start === undefined) {
          start = String(feed.length ? Number(feed.at(-1)!.cursor) : 0)
          return { groupId, botId, start, head: start, mentions: [] } as never
        }
        const after = Math.max(Number(i.after ?? start), Number(start))
        const rows = feed.filter((m) => Number(m.cursor) > after).slice(0, 12)
        return { groupId, botId, start, head: feed.at(-1)?.cursor ?? start, mentions: rows } as never
      }
      case 'groups.bots.reply': {
        if (failNextReply) {
          failNextReply = false
          // The reply committed, but its answer was lost.
          committed.set(i.opId, { messageId: 'r'.padEnd(32, '0'), sequence: '99' })
          throw Object.assign(new Error('lost'), { code: 'unavailable' })
        }
        const receipt = committed.get(i.opId) ?? { messageId: i.opId.slice(-32), sequence: String(committed.size + 50) }
        committed.set(i.opId, receipt)
        return receipt as never
      }
      case 'groups.bots.reply.status': {
        const receipt = committed.get(i.opId)
        return (receipt ? { state: 'committed', ...receipt } : { state: 'not_committed', messageId: messageId(0) }) as never
      }
      default:
        throw new Error(`unexpected ${method}`)
    }
  })
  return {
    groups: { call, capabilities: vi.fn(async () => capabilities) },
    call,
    post: (m: BotMention) => feed.push(m),
    loseNextReply: () => {
      failNextReply = true
    },
    calls: (method: string) => call.mock.calls.filter(([m]) => m === method).map(([, input]) => input)
  }
}

function turns(reply = (m: { text: string }) => `answer to ${m.text}`) {
  const mention = vi.fn(async (input: Parameters<GroupBotTurns['mention']>[0]) => ({ reply: reply(input) }))
  return { mention }
}

describe('GroupBotBridge', () => {
  it('does nothing when the client does not offer the bot ops', async () => {
    const fake = fakeGroups(['groups.list'])
    const bot = turns()
    const bridge = new GroupBotBridge(fake.groups, bot, memoryBridgeStore())
    await expect(bridge.poll(binding)).resolves.toBe('unsupported')
    expect(fake.call).not.toHaveBeenCalled()
    expect(bot.mention).not.toHaveBeenCalled()
  })

  it('never invokes the bot for mentions from before its start', async () => {
    const fake = fakeGroups()
    fake.post(mention(1))
    const bot = turns()
    const bridge = new GroupBotBridge(fake.groups, bot, memoryBridgeStore())
    await bridge.poll(binding)
    await bridge.poll(binding)
    expect(bot.mention).not.toHaveBeenCalled()
  })

  it('invokes the bot only for allowed people, once per mention, and replies under an opId', async () => {
    const fake = fakeGroups()
    const bot = turns()
    const store = memoryBridgeStore()
    const bridge = new GroupBotBridge(fake.groups, bot, store)
    await bridge.poll(binding)
    fake.post(mention(1))
    fake.post(mention(2, stranger))
    await bridge.poll(binding)
    expect(bot.mention).toHaveBeenCalledTimes(1)
    expect(bot.mention).toHaveBeenCalledWith({
      mousseBotId: 'mousse-bot-1',
      groupBotId: botId,
      groupId,
      channelId,
      messageId: messageId(1),
      memberId: owner,
      text: 'help 1'
    })
    expect(fake.calls('groups.bots.reply')).toEqual([
      { groupId, botId, opId: `group-reply-${messageId(1)}`, channelId, text: 'answer to help 1' }
    ])
    // A replay of the same mention (a lost cursor) never runs it twice.
    store.save(binding, { ...store.load(binding), cursor: undefined })
    const again = new GroupBotBridge(fake.groups, bot, store)
    await again.poll(binding)
    expect(bot.mention).toHaveBeenCalledTimes(1)
    expect(fake.calls('groups.bots.reply')).toHaveLength(1)
  })

  it('reads a lost reply back with reply.status and never sends it twice', async () => {
    const fake = fakeGroups()
    const bot = turns()
    const bridge = new GroupBotBridge(fake.groups, bot, memoryBridgeStore())
    await bridge.poll(binding)
    fake.post(mention(1))
    fake.loseNextReply()
    await bridge.poll(binding)
    expect(fake.calls('groups.bots.reply')).toHaveLength(1)
    await bridge.poll(binding)
    expect(fake.calls('groups.bots.reply.status')).toEqual([{ groupId, botId, opId: `group-reply-${messageId(1)}` }])
    // It committed: nothing is sent again, and the bot is not invoked again.
    expect(fake.calls('groups.bots.reply')).toHaveLength(1)
    expect(bot.mention).toHaveBeenCalledTimes(1)
  })

  it('sends a reply that never committed again under the same opId', async () => {
    const fake = fakeGroups()
    const bot = turns()
    const store = memoryBridgeStore()
    const bridge = new GroupBotBridge(fake.groups, bot, store)
    await bridge.poll(binding)
    fake.post(mention(1))
    fake.call.mockImplementationOnce(async () => {
      throw new Error('never asked')
    })
    // The first mentions read of this poll fails: nothing happens, nothing is lost.
    await expect(bridge.poll(binding)).rejects.toThrow()
    expect(bot.mention).not.toHaveBeenCalled()
    // A reply kept as pending but never committed.
    store.save(binding, {
      ...store.load(binding),
      pending: [{ opId: 'group-reply-x', channelId, text: 'kept', dispatched: false }]
    })
    await bridge.poll(binding)
    expect(fake.calls('groups.bots.reply')).toContainEqual({ groupId, botId, opId: 'group-reply-x', channelId, text: 'kept' })
    expect(store.load(binding).pending).toEqual([])
  })
})

describe('GroupBotBridge review fixes', () => {
  it('never resends a dispatched reply whose receipt the client no longer has', async () => {
    const fake = fakeGroups()
    const store = memoryBridgeStore()
    const bridge = new GroupBotBridge(fake.groups, turns(), store)
    await bridge.poll(binding)
    // Handed to the client earlier; its receipt has since been pruned there.
    store.save(binding, { ...store.load(binding), pending: [{ opId: 'group-reply-old', channelId, text: 'sent once', dispatched: true }] })
    fake.call.mockImplementationOnce(async () => {
      throw Object.assign(new Error('gone'), { code: 'unknown_operation' })
    })
    await bridge.poll(binding)
    expect(fake.calls('groups.bots.reply')).toEqual([])
    expect(store.load(binding).pending).toEqual([])
    expect(store.load(binding).uncertain).toEqual(['group-reply-old'])
  })

  it('resends a reply the client refused for a missing pass, with the same opId', async () => {
    const fake = fakeGroups()
    const store = memoryBridgeStore()
    const bridge = new GroupBotBridge(fake.groups, turns(), store)
    await bridge.poll(binding)
    store.save(binding, { ...store.load(binding), pending: [{ opId: 'group-reply-p', channelId, text: 'later', dispatched: false }] })
    fake.call.mockImplementationOnce(async () => {
      throw Object.assign(new Error('pass'), { code: 'pass_required' })
    })
    await bridge.poll(binding)
    expect(store.load(binding).pending).toEqual([{ opId: 'group-reply-p', channelId, text: 'later', dispatched: false }])
    await bridge.poll(binding)
    expect(fake.calls('groups.bots.reply')).toContainEqual({ groupId, botId, opId: 'group-reply-p', channelId, text: 'later' })
    expect(fake.calls('groups.bots.reply.status')).toEqual([])
    expect(store.load(binding).pending).toEqual([])
  })

  it('runs one mention once even when two polls overlap', async () => {
    const fake = fakeGroups()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const mentionTurn = vi.fn(async () => {
      await gate
      return { reply: 'once' }
    })
    const bridge = new GroupBotBridge(fake.groups, { mention: mentionTurn }, memoryBridgeStore())
    await bridge.poll(binding)
    fake.post(mention(1))
    const first = bridge.poll(binding)
    const second = bridge.poll(binding)
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    await Promise.all([first, second])
    expect(mentionTurn).toHaveBeenCalledTimes(1)
    expect(fake.calls('groups.bots.reply')).toHaveLength(1)
  })

  it('stops at a revocation: no further turns, no pending work, nothing more asked', async () => {
    const fake = fakeGroups()
    const bot = turns()
    const store = memoryBridgeStore()
    const bridge = new GroupBotBridge(fake.groups, bot, store)
    await bridge.poll(binding)
    fake.post(mention(1))
    fake.post(mention(2))
    const real = fake.call.getMockImplementation()!
    fake.call.mockImplementation(async (method, input) => {
      if (method === 'groups.bots.reply') throw Object.assign(new Error('removed'), { code: 'access_denied' })
      return real(method, input)
    })
    await expect(bridge.poll(binding)).resolves.toBe('revoked')
    expect(bot.mention).toHaveBeenCalledTimes(1)
    expect(store.load(binding).pending).toEqual([])
    fake.call.mockClear()
    await expect(bridge.poll(binding)).resolves.toBe('revoked')
    expect(fake.call).not.toHaveBeenCalled()
  })

  it('cuts a long answer at a code point and never posts an empty one', async () => {
    const fake = fakeGroups()
    const answers = ['😀'.repeat(6000), '   ']
    const bridge = new GroupBotBridge(fake.groups, { mention: vi.fn(async () => ({ reply: answers.shift() })) }, memoryBridgeStore())
    await bridge.poll(binding)
    fake.post(mention(1))
    fake.post(mention(2))
    await bridge.poll(binding)
    const posted = fake.calls('groups.bots.reply') as { text: string }[]
    expect(posted).toHaveLength(1)
    expect(posted[0].text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u)
    expect(new TextEncoder().encode(posted[0].text).length).toBeLessThanOrEqual(16 * 1024)
  })

  it('keeps state per binding on disk, stops on a read fault, and never loses another binding to a failed save', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-bridge-'))
    try {
      const other: GroupBotBinding = { ...binding, botId: 'd'.repeat(32) }
      const store = fileBridgeStore(dir)
      store.save(binding, { cursor: '5', handled: [], pending: [] })
      store.save(other, { cursor: '9', handled: [], pending: [] })
      expect(fileBridgeStore(dir).load(other).cursor).toBe('9')
      // A missing file is a fresh start; a read fault is not.
      expect(fileBridgeStore(dir).load({ ...binding, botId: '1'.repeat(32) })).toEqual({ handled: [], pending: [] })
      const eio = () => {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      const faulty = fileBridgeStore(dir, { readFile: eio })
      expect(() => faulty.load(binding)).toThrow()
      const bridge = new GroupBotBridge(fakeGroups().groups, turns(), faulty)
      await expect(bridge.poll(binding)).rejects.toThrow()
      expect(JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.includes(binding.botId))!), 'utf8')).cursor).toBe('5')
      // A save that fails leaves both files as they were.
      const failing = fileBridgeStore(dir, { writeFile: eio })
      expect(() => failing.save(binding, { cursor: '6', handled: [], pending: [] })).toThrow()
      expect(fileBridgeStore(dir).load(binding).cursor).toBe('5')
      expect(fileBridgeStore(dir).load(other).cursor).toBe('9')
      // A corrupt file stops polling for good. What it held is not left readable.
      const file = join(dir, readdirSync(dir).find((f) => f.includes(other.botId))!)
      writeFileSync(file, '{not json')
      expect(() => fileBridgeStore(dir).load(other)).toThrow()
      expect(() => fileBridgeStore(dir).load(other)).toThrow()
      expect(readFileSync(file, 'utf8')).not.toContain('not json')
      expect(fileBridgeStore(dir).load(binding).cursor).toBe('5')
      // Retired bindings are pruned.
      fileBridgeStore(dir).prune([binding])
      expect(readdirSync(dir).filter((f) => f.endsWith('.json'))).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('GroupBotBridge: no reply text on disk', () => {
  const secret = 'canary-reply-5c1d'
  /** An OS vault: XOR stands in for its cipher, so that the text itself is nowhere in what it returns. */
  const vault = (on: { now: boolean }): SecretCodec => {
    const flip = (bytes: Buffer) => Buffer.from(bytes.map((b) => b ^ 0x5a))
    return {
      canEncrypt: () => on.now,
      osProtected: () => on.now,
      encrypt: (plain) => (on.now ? flip(Buffer.from(plain)) : null),
      decrypt: (stored) => (on.now ? flip(stored).toString() : null)
    }
  }
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const onDisk = (dir: string) => readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes(secret))
  const reply = (dispatched: boolean, n = 1) => ({ opId: `group-reply-${messageId(n)}`, channelId, text: secret, dispatched })
  const name = `${groupId}-${botId}.json`
  const posted = (fake: ReturnType<typeof fakeGroups>) => fake.calls('groups.bots.reply').map((i) => (i as { text: string }).text)

  it('keeps a reply through a restart, encrypted, and posts it once', async () => {
    const dir = folder()
    const on = { now: true }
    const store = () => fileBridgeStore(dir, {}, () => vault(on))
    store().save(binding, { handled: [], pending: [reply(false)] })
    expect(onDisk(dir)).toEqual([])
    const fake = fakeGroups()
    // The vault does not answer at first: the reply waits, and is not lost.
    on.now = false
    await new GroupBotBridge(fake.groups, turns(), store()).poll(binding)
    expect(posted(fake)).toEqual([])
    on.now = true
    await new GroupBotBridge(fake.groups, turns(), store()).poll(binding)
    await new GroupBotBridge(fake.groups, turns(), store()).poll(binding)
    expect(posted(fake)).toEqual([secret])
    expect(store().load(binding).pending).toEqual([])
  })

  it('never writes the text without an OS vault, and forgets it with a restart instead of posting anything else', async () => {
    const dir = folder()
    const none = () => fileBridgeStore(dir, {}, () => vault({ now: false }))
    const running = none()
    running.save(binding, { handled: [], pending: [reply(false)] })
    expect(onDisk(dir)).toEqual([])
    expect(running.load(binding).pending).toEqual([reply(false)])
    const fake = fakeGroups()
    const restarted = none()
    await new GroupBotBridge(fake.groups, turns(), restarted).poll(binding)
    expect(posted(fake)).toEqual([])
    expect(restarted.load(binding)).toMatchObject({ pending: [], uncertain: [reply(false).opId] })
    // While it runs, it is posted as ever.
    running.save(binding, { handled: [], pending: [reply(false, 2)] })
    await new GroupBotBridge(fake.groups, turns(), running).poll(binding)
    expect(posted(fake)).toEqual([secret])
  })

  it('keeps what is encrypted while the vault does not answer, through a save and a restart', async () => {
    const dir = folder()
    const on = { now: true }
    const store = () => fileBridgeStore(dir, {}, () => vault(on))
    store().save(binding, { handled: [], pending: [reply(false)] })
    const fake = fakeGroups()
    const real = fake.groups.call.getMockImplementation()!
    // Read with the vault. It goes before the save, and the reply is refused for a pass.
    fake.groups.call.mockImplementationOnce((async () => {
      throw Object.assign(new Error('pass'), { code: 'pass_required' })
    }) as never)
    const running = store()
    const load = running.load
    await new GroupBotBridge(fake.groups, turns(), { ...running, load: (b) => {
      const state = load(b)
      on.now = false
      return state
    } }).poll(binding)
    fake.groups.call.mockImplementation(real)
    expect(onDisk(dir)).toEqual([])
    await new GroupBotBridge(fake.groups, turns(), store()).poll(binding)
    on.now = true
    const calls = fake.calls('groups.bots.reply').length
    await new GroupBotBridge(fake.groups, turns(), store()).poll(binding)
    expect(posted(fake).slice(calls)).toEqual([secret])
    expect(store().load(binding).pending).toEqual([])
  })

  it('loses nothing when the vault comes and goes between saves, or when a file cannot be replaced', () => {
    const dir = folder()
    const on = { now: false }
    let locked = false
    const files = { rename: (from: string, to: string) => {
      if (locked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      renameSync(from, to)
    } }
    const store = fileBridgeStore(dir, files, () => vault(on))
    const afterRestart = () => {
      on.now = true
      return fileBridgeStore(dir, {}, () => vault(on)).load(binding).pending.map((p) => p.text)
    }
    const state = { handled: [], pending: [reply(false)] }
    store.save(binding, state)
    // The vault answers for one read, whose write fails: the text is still in memory.
    on.now = locked = true
    expect(() => store.load(binding)).toThrow('EBUSY')
    // Another bot's file is written meanwhile. That says nothing of this one.
    locked = false
    store.save({ ...binding, botId: '9'.repeat(32) }, { handled: [], pending: [reply(false, 3)] })
    on.now = false
    expect(store.load(binding).pending[0]!.text).toBe(secret)
    // It answers for one more, and is gone before the next save of what that read gave.
    on.now = true
    const read = store.load(binding)
    on.now = false
    store.save(binding, { ...read, pending: read.pending.map((p) => ({ ...p, dispatched: true })) })
    expect(afterRestart()).toEqual([secret])
    // Saved while it answers, then again without it, from the same state.
    store.save(binding, { handled: [], pending: [reply(false, 2)] })
    on.now = false
    store.save(binding, { handled: ['x'], pending: [reply(true, 2)] })
    expect(onDisk(dir)).toEqual([])
    expect(afterRestart()).toEqual([secret])
  })

  it('lets a leftover file that cannot be deleted stop no bot, and deletes it later', () => {
    const dir = folder()
    writeFileSync(join(dir, `gone-${name}.tmp`), secret)
    writeFileSync(join(dir, name), JSON.stringify({ cursor: '4', handled: [], pending: [reply(false)] }))
    let locked = true
    const store = fileBridgeStore(dir, { remove: (path) => {
      if (locked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      rmSync(path)
    } }, () => vault({ now: true }))
    expect(() => store.convert()).toThrow('EBUSY')
    expect(store.load(binding)).toMatchObject({ cursor: '4', pending: [{ text: secret }] })
    expect(onDisk(dir)).toEqual([`gone-${name}.tmp`])
    locked = false
    store.load(binding)
    expect(onDisk(dir)).toEqual([])
  })

  it('encrypts what waited in memory once the vault answers', () => {
    const dir = folder()
    const on = { now: false }
    const store = fileBridgeStore(dir, {}, () => vault(on))
    store.save(binding, { handled: [], pending: [reply(false)] })
    on.now = true
    expect(store.load(binding).pending[0]).toMatchObject({ text: secret })
    expect(fileBridgeStore(dir, {}, () => vault(on)).load(binding).pending[0]).toMatchObject({ text: secret })
    expect(onDisk(dir)).toEqual([])
  })

  it('leaves a damaged file unreadable, and one that cannot be converted stops only its own bot', () => {
    const dir = folder()
    const elsewhere = { ...binding, botId: '9'.repeat(32) }
    writeFileSync(join(dir, name), `{"handled":[],"pending":[{"text":"${secret}`)
    writeFileSync(join(dir, `${groupId}-${elsewhere.botId}.json`), JSON.stringify({ cursor: '3', handled: [], pending: [] }))
    const busy = fileBridgeStore(dir, { rename: () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) } }, () => vault({ now: true }))
    expect(() => busy.convert()).toThrow('EBUSY')
    expect(busy.load(elsewhere).cursor).toBe('3')
    expect(() => busy.load(binding)).toThrow('EBUSY')
    const store = fileBridgeStore(dir, {}, () => vault({ now: true }))
    store.convert()
    expect(onDisk(dir)).toEqual([])
    expect(() => store.load(binding)).toThrow('Unreadable')
  })

  it('settles a reply handed over before the restart by its ID, also when its text is gone', async () => {
    const dir = folder()
    const none = () => fileBridgeStore(dir, {}, () => vault({ now: false }))
    const fake = fakeGroups()
    fake.loseNextReply()
    const running = none()
    running.save(binding, { handled: [], pending: [reply(false)] })
    await new GroupBotBridge(fake.groups, turns(), running).poll(binding)
    const restarted = none()
    await new GroupBotBridge(fake.groups, turns(), restarted).poll(binding)
    expect(posted(fake)).toEqual([secret])
    const state = restarted.load(binding)
    expect([state.pending, state.uncertain]).toEqual([[], undefined])
  })

  it.each([true, false])('converts files with plain text before anything else, with an OS vault: %s', async (protectedNow) => {
    const dir = folder()
    const other = `${groupId}-${'9'.repeat(32)}.json`
    const plain = JSON.stringify({ cursor: '7', handled: ['x'], pending: [reply(false)] })
    for (const file of [name, other, `${name}.tmp`]) writeFileSync(join(dir, file), plain)
    const codec = () => vault({ now: protectedNow })
    // It fails at first: the files stay as they were, and nothing is used meanwhile.
    const full = fileBridgeStore(dir, { rename: () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }) } }, codec)
    expect(() => full.load(binding)).toThrow('ENOSPC')
    expect(readFileSync(join(dir, name), 'utf8')).toBe(plain)
    const store = fileBridgeStore(dir, {}, codec)
    // As the service does at its start, with no bot bound.
    store.convert()
    expect(onDisk(dir)).toEqual([])
    expect(store.load(binding)).toMatchObject({ cursor: '7', handled: ['x'], pending: [{ text: secret, dispatched: false }] })
    // The one of a binding that is not in use too, and the file a write left behind.
    expect(onDisk(dir)).toEqual([])
    expect(readdirSync(dir).sort()).toEqual([name, other].sort())
    const fake = fakeGroups()
    await new GroupBotBridge(fake.groups, turns(), store).poll(binding)
    expect(posted(fake)).toEqual([secret])
  })

  it('does not take the sealed text of another binding or reply', () => {
    const dir = folder()
    const store = fileBridgeStore(dir, {}, () => vault({ now: true }))
    store.save(binding, { handled: [], pending: [reply(false)] })
    const { sealed } = (JSON.parse(readFileSync(join(dir, name), 'utf8')) as { pending: { sealed: string }[] }).pending[0]!
    const elsewhere = { ...binding, botId: '9'.repeat(32) }
    writeFileSync(join(dir, `${groupId}-${elsewhere.botId}.json`), JSON.stringify({ handled: [], pending: [{ ...reply(false), text: undefined, sealed }] }))
    writeFileSync(join(dir, name), JSON.stringify({ handled: [], pending: [{ ...reply(false, 2), text: undefined, sealed }] }))
    expect(store.load(elsewhere).pending[0]!.text).toBeUndefined()
    expect(store.load(binding).pending[0]!.text).toBeUndefined()
  })
})

describe('GroupBotBridge: the current binding', () => {
  it('re-reads who may mention the bot before each invocation', async () => {
    const fake = fakeGroups()
    let allowed = [owner, stranger]
    const asked: string[] = []
    let removeStranger = () => {}
    const bot = {
      mention: vi.fn(async (input: { memberId: string; messageId: string }) => {
        asked.push(input.messageId)
        // The owner takes the stranger off the list while the first turn runs.
        removeStranger()
        return { reply: 'ok' }
      })
    }
    const current = (b: GroupBotBinding) => ({ ...b, allowed })
    const bridge = new GroupBotBridge(fake.groups, bot, memoryBridgeStore(), current)
    await bridge.poll(binding)
    fake.post(mention(1, owner))
    fake.post(mention(2, stranger))
    removeStranger = () => {
      allowed = [owner]
    }
    await bridge.poll(binding)
    expect(asked).toEqual([messageId(1)])
  })

  it('asks nothing more once the binding is gone', async () => {
    const fake = fakeGroups()
    let bound = true
    const bot = { mention: vi.fn(async () => ((bound = false), { reply: 'ok' })) }
    const bridge = new GroupBotBridge(fake.groups, bot, memoryBridgeStore(), (b) => (bound ? b : undefined))
    await bridge.poll(binding)
    fake.post(mention(1))
    fake.post(mention(2))
    await bridge.poll(binding)
    expect(bot.mention).toHaveBeenCalledTimes(1)
  })
})
