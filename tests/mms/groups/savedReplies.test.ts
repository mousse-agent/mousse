/**
 * What an earlier version kept of its Group bots' replies, questions and answers (`groups/bot-bridge`): no bot answers in a
 * Group now, so nothing sends it, and it stays protected. Its text is on disk only as the OS vault encrypted it, or in
 * memory without one, and an owner can still have the bot forget what is in it, wholly or not at all.
 */
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'
import { fileBridgeStore, forgetSavedReplies } from '../../../src/mms/groups/bots/savedReplies'

const groupId = 'a'.repeat(32)
const botId = 'b'.repeat(32)
const channelId = 'c'.repeat(32)
const owner = 'e'.repeat(32)
const MOUSSE_BOT = 'mousse-bot-1'
const binding = { groupId, botId }
const messageId = (n: number) => n.toString(16).padStart(32, '0')
const name = `${groupId}-${botId}.json`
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
const onDisk = (dir: string, word = secret) => readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes(word))
const reply = (dispatched: boolean, n = 1, text = secret, mousseBotId = MOUSSE_BOT) => ({ opId: `group-reply-${messageId(n)}`, channelId, memberId: owner, mousseBotId, text, dispatched })

describe('replies kept by an earlier version', () => {
  it('keeps each Group bot’s state on disk, reads nothing past a fault, and loses none to a failed save of another', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-bridge-'))
    try {
      const other = { ...binding, botId: 'd'.repeat(32) }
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
      expect(JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.includes(binding.botId))!), 'utf8')).cursor).toBe('5')
      // A save that fails leaves both files as they were.
      const failing = fileBridgeStore(dir, { writeFile: eio })
      expect(() => failing.save(binding, { cursor: '6', handled: [], pending: [] })).toThrow()
      expect(fileBridgeStore(dir).load(binding).cursor).toBe('5')
      expect(fileBridgeStore(dir).load(other).cursor).toBe('9')
      // A corrupt file is used no more. What it held is not left readable.
      const file = join(dir, readdirSync(dir).find((f) => f.includes(other.botId))!)
      writeFileSync(file, '{not json')
      expect(() => fileBridgeStore(dir).load(other)).toThrow()
      expect(() => fileBridgeStore(dir).load(other)).toThrow()
      expect(readFileSync(file, 'utf8')).not.toContain('not json')
      expect(fileBridgeStore(dir).load(binding).cursor).toBe('5')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stay whole through a save and a restart while the vault does not answer', () => {
    const dir = folder()
    const on = { now: true }
    const store = () => fileBridgeStore(dir, {}, () => vault(on))
    store().save(binding, { handled: [], pending: [reply(false)] })
    on.now = false
    const running = store()
    running.save(binding, { ...running.load(binding), handled: ['x'] })
    expect(store().load(binding).pending[0]!.text).toBeUndefined()
    expect(onDisk(dir)).toEqual([])
    on.now = true
    expect(store().load(binding)).toMatchObject({ handled: ['x'], pending: [{ text: secret }] })
  })

  it('are in memory only without an OS vault, and gone with a restart', () => {
    const dir = folder()
    const none = () => fileBridgeStore(dir, {}, () => vault({ now: false }))
    const running = none()
    running.save(binding, { handled: [], pending: [reply(false)] })
    expect(onDisk(dir)).toEqual([])
    expect(running.load(binding).pending).toEqual([reply(false)])
    expect(none().load(binding).pending).toMatchObject([{ opId: reply(false).opId }])
    expect(none().load(binding).pending[0]!.text).toBeUndefined()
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

  it.each([true, false])('converts files with plain text before anything else, with an OS vault: %s', (protectedNow) => {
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
    // As the service does at its start.
    store.convert()
    expect(onDisk(dir)).toEqual([])
    expect(store.load(binding)).toMatchObject({ cursor: '7', handled: ['x'], pending: [{ text: secret, dispatched: false }] })
    expect(readdirSync(dir).sort()).toEqual([name, other].sort())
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

describe('what the owner has a bot forget', () => {
  const asks = (word: string) => ({ questionId: 'q'.repeat(32), key: 'k', mousseBotId: MOUSSE_BOT, channelId, since: '1', asker: owner, text: { question: `Is ${word} right?`, choices: [{ label: 'Yes', detail: `as ${word}` }], other: true, asked: `with ${word}` } })
  const answered = (word: string) => ({ question: { questionId: 'r'.repeat(32), key: 'l', mousseBotId: MOUSSE_BOT, channelId, since: '1', asker: owner }, memberId: owner, messageId: messageId(8), sequence: '8', text: { question: 'Which?', asked: 'help', answer: `take ${word}` } })
  const state = (word: string) => ({ cursor: '9', handled: ['x'], pending: [reply(false, 1, `It is ${word}.`), reply(false, 2, 'Hello.'), reply(false, 3, `${word} of another bot`, 'mousse-bot-2')], questions: [asks(word)], answered: [answered(word)] })
  const removing = (word: string) => (text: string) => text.replaceAll(word, '[removed]')

  it.each([['a quote and a backslash', 'pa"ss\\word'], ['a line break', 'two\nlines'], ['a name of its own fields', 'question'], ['plain words', secret]].flatMap(([what, word]) => [[what, word, true], [what, word, false]] as const))('goes out of every Group’s replies, questions and answers, and nothing else does: %s (%j), with a vault: %s', (_what, word, now) => {
    const dir = folder()
    const store = fileBridgeStore(dir, {}, () => vault({ now }))
    const elsewhere = { groupId: '9'.repeat(32), botId }
    for (const place of [binding, elsewhere]) store.save(place, state(word))
    forgetSavedReplies(store, MOUSSE_BOT, removing(word))
    for (const place of [binding, elsewhere]) {
      const { cursor, handled, pending, questions, answered: results } = store.load(place)
      expect([cursor, handled]).toEqual(['9', ['x']])
      expect(pending).toMatchObject([{ cut: true }, { text: 'Hello.' }, { text: `${word} of another bot` }])
      expect([pending[0]!.text, pending[0]!.sealed, pending[1]!.cut, pending[2]!.cut]).toEqual([undefined, undefined, undefined, undefined])
      expect(questions).toMatchObject([{ text: { question: 'Is [removed] right?', choices: [{ label: 'Yes', detail: 'as [removed]' }], asked: 'with [removed]' }, gone: ['question', 'asked'] }])
      expect(results).toMatchObject([{ text: { question: 'Which?', asked: 'help', answer: 'take [removed]' }, gone: ['answer'] }])
    }
    expect(onDisk(dir, secret)).toEqual([])
  })

  it('takes with it words that can’t be read then, so that they never come back with the vault', () => {
    const dir = folder()
    const on = { now: true }
    const store = () => fileBridgeStore(dir, {}, () => vault(on))
    store().save(binding, state(secret))
    on.now = false
    forgetSavedReplies(store(), MOUSSE_BOT, removing(secret))
    on.now = true
    const { pending, questions, answered: results } = store().load(binding)
    expect(pending.map((one) => one.text)).toEqual([undefined, undefined, `${secret} of another bot`])
    expect([questions![0]!.text, results![0]!.text]).toEqual([undefined, undefined])
  })

  it('stays in one that is damaged, encrypted, and goes out of the others', () => {
    const dir = folder()
    const store = fileBridgeStore(dir, {}, () => vault({ now: true }))
    const damaged = { ...binding, botId: '9'.repeat(32) }
    writeFileSync(join(dir, `${groupId}-${damaged.botId}.json`), `{"pending":[{"text":"${secret}`)
    store.save(binding, state(secret))
    forgetSavedReplies(store, MOUSSE_BOT, removing(secret))
    expect(JSON.stringify(store.load(binding).questions)).not.toContain(secret)
    expect(() => store.load(damaged)).toThrow('Unreadable')
    expect(onDisk(dir)).toEqual([])
  })

  it.each([true, false])('is all back, in memory too, when one can’t be saved or the bot’s own record fails after, with a vault: %s', (now) => {
    const dir = folder()
    let full: string | undefined
    const store = fileBridgeStore(dir, { rename: (from, to) => { if (full && to.includes(full)) throw new Error('disk full'); renameSync(from, to) } }, () => vault({ now }))
    const last = { groupId: 'f'.repeat(32), botId }
    for (const place of [binding, last]) store.save(place, state(secret))
    const before = [binding, last].map((place) => store.load(place))
    full = last.groupId
    expect(() => forgetSavedReplies(store, MOUSSE_BOT, removing(secret))).toThrow('disk full')
    full = undefined
    expect([binding, last].map((place) => store.load(place))).toEqual(before)
    // Saved in both, and put back when the bot's record could not follow.
    const undo = forgetSavedReplies(store, MOUSSE_BOT, removing(secret))
    expect(JSON.stringify(store.load(last).questions)).not.toContain(secret)
    undo()
    expect([binding, last].map((place) => store.load(place))).toEqual(before)
    forgetSavedReplies(store, MOUSSE_BOT, removing(secret))
    for (const place of [binding, last]) expect(JSON.stringify(store.load(place).questions)).not.toContain(secret)
  })
})
