/**
 * One switch for each bot (`BotSwitchStore`), by what is on disk, and which bots are private after the update from the
 * lists of devices (`BotPrivacyStore.convert`):
 *
 * | File | open(bot) | after set(bot, x) |
 * |---|---|---|
 * | none | every bot | that bot as set, every other bot still open |
 * | readable | as kept, else `others` | that bot as set, others as they were |
 * | not JSON, another version, a value it does not know | no bot | a copy kept beside; that bot as set, every other bot closed |
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_OFFERS_FILE, BotPrivacyStore, BotSwitchStore } from '../../src/mms/bots/definitions/BotSwitchStore'

let folder: string
let store: BotSwitchStore
const file = () => join(folder, BOT_OFFERS_FILE)

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'mousse-offers-'))
  store = new BotSwitchStore(folder, BOT_OFFERS_FILE, () => 1)
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

describe('which bots take offered messages', () => {
  it('with no file every bot does; closing one keeps the others open, and opening it again writes it back', () => {
    expect(store.open('bot_a')).toBe(true)
    store.set('bot_a', false)
    expect([store.open('bot_a'), store.open('bot_b')]).toEqual([false, true])
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ version: 1, others: 'open', bots: { bot_a: 'closed' } })
    store.set('bot_a', true)
    expect(store.open('bot_a')).toBe(true)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ version: 1, others: 'open', bots: {} })
  })

  it.each([
    ['not JSON', '{'],
    ['another version', JSON.stringify({ version: 2, others: 'open', bots: {} })],
    ['a value it does not know', JSON.stringify({ version: 1, others: 'open', bots: { bot_a: 'yes' } })],
    ['a key it does not know', JSON.stringify({ version: 1, others: 'open', bots: {}, extra: true })]
  ])('a file that can\'t be read (%s) closes every bot, and the next change keeps the others closed', (_what, text) => {
    writeFileSync(file(), text)
    expect([store.open('bot_a'), store.open('bot_b')]).toEqual([false, false])
    store.set('bot_a', true)
    expect([store.open('bot_a'), store.open('bot_b')]).toEqual([true, false])
    expect(readdirSync(folder).some((name) => name.startsWith(`${BOT_OFFERS_FILE}.corrupt-`))).toBe(true)
  })
})

describe('which bots are private after the update from lists of devices', () => {
  const old = () => join(folder, 'device-access.json')
  const BOTS = ['bot_none', 'bot_here', 'bot_empty', 'bot_picked', 'bot_every', 'bot_odd']
  const LISTS = {
    bot_here: { mode: 'this_computer' },
    bot_empty: { mode: 'chosen', nodes: [] },
    bot_picked: { mode: 'chosen', nodes: ['cmp_1'] },
    bot_every: { mode: 'every_device', except: ['cmp_1'] },
    bot_odd: { mode: 'later' }
  }
  const privateOf = (privacy: BotPrivacyStore) => BOTS.filter((id) => privacy.private(id))
  /** Whether no device has Full here. */
  const nobody = () => []

  it.each([
    ['the last build', { version: 2, bots: LISTS }, ['bot_none', 'bot_here', 'bot_empty', 'bot_odd']],
    ['one where a bot without a list was on every device', { version: 1, bots: { ...LISTS, bot_every: { mode: 'all' } } }, ['bot_here', 'bot_empty', 'bot_odd']],
    ['the same, after a file it could not read', { version: 1, missing: 'this_computer', bots: LISTS }, ['bot_none', 'bot_here', 'bot_empty', 'bot_odd']],
    ['a later one', { version: 3, bots: {} }, BOTS]
  ])('by the file of %s: every bot until it is read, then those kept here, and never read again', (_what, file, kept) => {
    writeFileSync(old(), JSON.stringify(file))
    const privacy = new BotPrivacyStore(folder)
    expect(privateOf(privacy)).toEqual(BOTS)
    privacy.convert(BOTS, nobody)
    expect(privateOf(privacy)).toEqual(kept)
    expect(privacy.private('bot_new')).toBe(false)
    expect(existsSync(old())).toBe(false)
    // An earlier build ran in between and left a file again: what is private here stays as it was.
    writeFileSync(old(), JSON.stringify({ version: 2, bots: {} }))
    const again = new BotPrivacyStore(folder)
    again.convert(BOTS, nobody)
    expect(privateOf(again)).toEqual(kept)
  })

  // Every device with Full sees each bot that isn't private, so one that was left out of a bot's list makes it private.
  it.each<[string, string[][], string[]]>([
    ['one was on the list, by its computer', [['nod_1', 'cmp_1']], ['bot_every']],
    ['one was on the list, by its pairing', [['nod_2']], ['bot_picked']],
    ['one of two was left out', [['nod_1', 'cmp_1'], ['nod_2', 'cmp_2']], ['bot_picked', 'bot_every']],
    ['its bots were switched off', [[]], ['bot_picked', 'bot_every', 'bot_all']]
  ])('of the devices with Full, %s', (_what, full, left) => {
    const lists = { bot_picked: { mode: 'chosen', nodes: ['cmp_1'] }, bot_every: { mode: 'every_device', except: ['cmp_1'] }, bot_all: { mode: 'every_device' } }
    if (full[0]![0] === 'nod_2') lists.bot_every.except = ['nod_3']
    writeFileSync(old(), JSON.stringify({ version: 2, bots: lists }))
    const privacy = new BotPrivacyStore(folder)
    privacy.convert(Object.keys(lists), () => full)
    expect(Object.keys(lists).filter((id) => privacy.private(id))).toEqual(left)
  })

  it('makes every bot private while the devices with Full can\'t be read', () => {
    writeFileSync(old(), JSON.stringify({ version: 2, bots: LISTS }))
    const privacy = new BotPrivacyStore(folder)
    privacy.convert(BOTS, () => { throw new Error('unreadable') })
    expect(privateOf(privacy)).toEqual(BOTS)
  })

  it.each([
    ['not JSON', () => writeFileSync(old(), '{')],
    ['gone, beside the copy of one that could not be read', () => writeFileSync(`${old()}.corrupt-1`, '{')]
  ])('a file that is %s makes every bot private', (_what, leave) => {
    leave()
    const privacy = new BotPrivacyStore(folder)
    expect(privateOf(privacy)).toEqual(BOTS)
    privacy.convert(BOTS, nobody)
    expect(privateOf(new BotPrivacyStore(folder))).toEqual(BOTS)
    expect(privacy.private('bot_new')).toBe(false)
  })

  it('with no file from before, no bot is private and none is written', () => {
    const privacy = new BotPrivacyStore(folder)
    privacy.convert(BOTS, nobody)
    expect([privateOf(privacy), privacy.none(), readdirSync(folder)]).toEqual([[], true, []])
  })

  it('stores per-device rules in v2, keeps v1 readable, and changes only the bots in scope', () => {
    const privacy = new BotPrivacyStore(folder)
    expect(privacy.allows('bot_a', 'nod_phone')).toBe(true)
    expect(privacy.allows('bot_a', 'nod_laptop')).toBe(true)
    expect(privacy.none()).toBe(true)

    const seen: number[] = []
    const off = privacy.onChange(() => seen.push(1))

    // Exclude one device while keeping future Full devices allowed.
    privacy.setDeviceChoice('bot_a', { mode: 'all', except: ['nod_laptop'] })
    expect(privacy.allows('bot_a', 'nod_phone')).toBe(true)
    expect(privacy.allows('bot_a', 'nod_laptop')).toBe(false)
    expect(privacy.allows('bot_a', 'nod_future')).toBe(true)
    expect(privacy.private('bot_a')).toBe(false)
    expect(privacy.none()).toBe(false)
    expect(privacy.every('bot_a')).toBe(false)
    expect(JSON.parse(readFileSync(privacy.path, 'utf8')).version).toBe(2)

    // Choose specific devices for another bot.
    privacy.setDeviceChoice('bot_b', { mode: 'chosen', nodes: ['nod_phone'] })
    expect(privacy.allows('bot_b', 'nod_phone')).toBe(true)
    expect(privacy.allows('bot_b', 'nod_laptop')).toBe(false)
    expect(privacy.allows('bot_b', 'nod_future')).toBe(false)

    // Scoped update leaving bot_b out leaves bot_b untouched.
    privacy.setForDevice(['bot_c'], 'nod_phone', ['bot_a', 'bot_c'])
    expect(privacy.allows('bot_a', 'nod_phone')).toBe(false)
    expect(privacy.allows('bot_b', 'nod_phone')).toBe(true)
    expect(privacy.allows('bot_c', 'nod_phone')).toBe(true)

    // None of the bots in scope: the others stay as they are, and a bot left with no device is private.
    privacy.setForDevice([], 'nod_phone', ['bot_c'])
    expect(privacy.allows('bot_b', 'nod_phone')).toBe(true)
    privacy.setForDevice([], 'nod_phone', ['bot_b'])
    expect(privacy.allows('bot_b', 'nod_phone')).toBe(false)
    expect(privacy.private('bot_b')).toBe(true)

    // Shortcut set(botId, false) opens bot for all Full devices again.
    privacy.set('bot_a', false)
    expect(privacy.allows('bot_a', 'nod_laptop')).toBe(true)
    expect(privacy.every('bot_a')).toBe(true)

    expect(seen.length).toBeGreaterThanOrEqual(4)
    off()

    // A rule that says more than it may leaves every bot private.
    const damaged = mkdtempSync(join(tmpdir(), 'bot-rule-'))
    writeFileSync(join(damaged, 'private.json'), JSON.stringify({ version: 2, others: 'open', bots: {}, devices: { bot_a: { mode: 'all', nodes: ['nod_phone'] } } }))
    expect(new BotPrivacyStore(damaged).allows('bot_b', 'nod_phone')).toBe(false)
    rmSync(damaged, { recursive: true, force: true })

    // A fresh instance re-reads the persisted state from disk.
    const reloaded = new BotPrivacyStore(folder)
    expect(reloaded.allows('bot_a', 'nod_laptop')).toBe(true)
    expect(reloaded.private('bot_b')).toBe(true)
  })
})
