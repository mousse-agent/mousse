/**
 * Which bots of this computer take offered messages (`BotOfferAccessStore`, `offers.json`), by what is on disk:
 *
 * | File | open(bot) | after set(bot, x) |
 * |---|---|---|
 * | none | every bot | that bot as set, every other bot still open |
 * | readable | as kept, else `others` | that bot as set, others as they were |
 * | not JSON, another version, a value it does not know | no bot | put aside; that bot as set, every other bot closed |
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_OFFER_ACCESS_FILE, BotOfferAccessStore } from '../../src/mms/bots/definitions/BotOfferAccessStore'

let folder: string
let store: BotOfferAccessStore
const file = () => join(folder, BOT_OFFER_ACCESS_FILE)

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'mousse-offers-'))
  store = new BotOfferAccessStore(folder, () => 1)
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
    expect(readdirSync(folder).some((name) => name.startsWith(`${BOT_OFFER_ACCESS_FILE}.corrupt-`))).toBe(true)
  })

  it('a file written by hand is read again, and bots that are gone leave it', () => {
    store.set('bot_a', false)
    writeFileSync(file(), JSON.stringify({ version: 1, others: 'closed', bots: { bot_b: 'open', bot_gone: 'open' } }))
    expect([store.open('bot_a'), store.open('bot_b')]).toEqual([false, true])
    expect(store.dropBots((id) => id !== 'bot_gone')).toBe(true)
    expect(JSON.parse(readFileSync(file(), 'utf8')).bots).toEqual({ bot_b: 'open' })
  })
})
