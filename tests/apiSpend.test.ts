/**
 * What an API key spent over time (`apiSpend`): the provider's running total and Mousse's own part, kept per key on
 * this computer. Inputs that change the outcome: a second reading the same day, days without one, a total that starts
 * over (with and without the provider having rolled over yet), a total that drops, another key, use before the first
 * reading, and use without a price.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chatSpend, recordCall, startChatSpend, trackSpend } from '../src/mms/providers/apiSpend'
import { apiUsageDays, countedUse } from '../src/renderer/lib/apiUsage'
import type { ApiUsage } from '../src/shared/providerAuth'

const at = (time: string): number => Date.parse(`2026-12-${time}:00Z`)
const MAY_RESET = '2026-12-20T00:00:00.000Z'
const NEXT_RESET = '2027-01-20T00:00:00.000Z'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mousse-api-spend-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

function reading(time: string, used: number, options: { reset?: string; key?: string; chat?: Parameters<typeof trackSpend>[4] } = {}): ApiUsage {
  const usage: ApiUsage = { unit: 'USD', readings: [], counter: { scope: 'Key', used, ...(options.reset ? { reset: options.reset } : {}) } }
  trackSpend(home, 'openrouter', options.key ?? 'sk-fixture', usage, options.chat, at(time))
  return usage
}

describe('the provider’s total since the first reading', () => {
  it.each([
    ['starts at nothing, whatever the key had used before', [['10T09:00', 40]], 0, undefined],
    ['grows by what the total grew', [['10T09:00', 40], ['10T18:00', 41], ['12T09:00', 45]], 5, undefined],
    ['never falls when the provider corrects its total down', [['10T09:00', 40], ['11T09:00', 38], ['12T09:00', 39]], 1, undefined],
    ['goes on across a reset, as "at least": use just before the reset was not seen', [['19T09:00', 90, MAY_RESET], ['19T20:00', 95, MAY_RESET], ['20T09:00', 7, NEXT_RESET]], 12, true],
    ['counts a new period that is already past the old total', [['19T09:00', 5, MAY_RESET], ['21T09:00', 8, NEXT_RESET]], 8, true],
    ['does not count a total twice that the provider has not started over yet', [['19T09:00', 90, MAY_RESET], ['20T00:01', 90, MAY_RESET]], 0, undefined]
  ] as Array<[string, Array<[string, number, string?]>, number, true | undefined]>)('%s', (_name, readings, used, partial) => {
    const last = readings.map(([time, total, reset]) => reading(time, total, { reset })).at(-1)!
    expect(last.tracking?.used).toBe(used)
    expect(last.tracking?.partial).toBe(partial)
    expect(last.tracking?.start).toBe(at(readings[0]![0]))
  })

  it('starts over with another key, and never writes a key down', () => {
    reading('10T09:00', 40)
    reading('11T09:00', 50)
    const other = reading('12T09:00', 3, { key: 'sk-other' })
    expect(other.tracking).toMatchObject({ start: at('12T09:00'), used: 0 })
    const dir = join(home, 'api-usage')
    const files = readdirSync(dir)
    expect(files).toHaveLength(2)
    for (const file of files) {
      const path = join(dir, file)
      expect(file + readFileSync(path, 'utf8')).not.toMatch(/sk-fixture|sk-other/)
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o077).toBe(0)
    }
  })
})

const chat = (today: number) => ({
  rows: [9, today].map((tokens, i) => ({
    provider: 'openrouter', model: 'example', day: i ? '2026-12-10' : '2026-12-08',
    input: tokens * 1e6, tokens: tokens * 1e6, output: 0, cacheRead: 0, cacheWrite: 0
  })),
  priceOf: () => ({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })
})

it('excludes earlier days and keeps new chats before the replacement key’s first reading', () => {
  reading('10T09:00', 40, { chat: chat(2) })
  startChatSpend(home, 'openrouter', 'replacement', chat(2).rows, at('10T10:00'))
  const usage = reading('10T12:00', 50, { key: 'replacement', chat: chat(3) })
  expect(apiUsageDays(usage, at('10T12:00'), 3).mousse).toEqual([null, null, 1])

  // Returning to the original key already excludes its $2 before the first reading.
  startChatSpend(home, 'openrouter', 'sk-fixture', chat(3).rows, at('10T13:00'))
  const back = reading('10T14:00', 41, { chat: chat(4) })
  expect(back.tracking?.used).toBe(1)
  expect(back.mousse).toMatchObject({ days: [{ used: 1 }], since: 1 })
})

describe('Mousse’s own part', () => {
  it('counts its chats and calls since the first reading, not what it used earlier that day', () => {

    reading('10T09:00', 40, { chat: chat(2) })
    recordCall(home, 'openrouter', 'sk-fixture', 0.25, at('10T12:00'))
    const { mousse } = reading('10T18:00', 44, { chat: chat(3) })
    expect(mousse).toMatchObject({ start: at('08T00:00'), since: 1.25, estimate: true })
    expect(mousse?.days).toEqual([{ at: at('08T00:00'), used: 9 }, { at: at('10T00:00'), used: 3.25 }])
    expect(mousse).not.toHaveProperty('unpriced')
  })

  it('says when a call named no price instead of counting it as free', () => {
    reading('10T09:00', 40)
    recordCall(home, 'openrouter', 'sk-fixture', undefined, at('10T12:00'))
    expect(reading('10T18:00', 41).mousse).toMatchObject({ since: 0, unpriced: true })
  })

  it('prices chat tokens by list price and leaves out models without one', () => {
    const row = (model: string) => ({ day: '2026-12-10', provider: 'openrouter', model, input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 0, tokens: 3_100_000 })
    const price = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 }
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    const priceOf = (model: string) => (model === 'lab/known' ? price : model === 'lab/new' ? undefined : zero)
    // 1M in at $2, 0.1M out at $10, 2M cached at $0.10.
    expect(chatSpend([row('lab/known')], priceOf)).toEqual({ days: [{ at: at('10T00:00'), used: 3.2 }], unpriced: false })
    expect(chatSpend([row('lab/open:free')], priceOf).unpriced).toBe(false)
    expect(chatSpend([row('lab/new')], priceOf).unpriced).toBe(true)
    expect(chatSpend([row('lab/auto')], priceOf).unpriced).toBe(true)
  })
})

describe('the graph’s days', () => {
  it('leaves days without a reading empty, and gives what was used across them to no single day', () => {
    reading('10T09:00', 40)
    reading('10T20:00', 41)
    reading('11T20:00', 43)
    const usage = reading('14T20:00', 49)
    const days = apiUsageDays(usage, at('14T21:00'), 7)
    expect(days.start).toBe(at('08T00:00'))
    expect(days.provider).toEqual([null, null, 1, 2, null, null, null])
    expect([...days.spans]).toEqual([[6, { used: 6, from: at('11T20:00') }]])
    // Mousse’s own records have no gaps: a day without one used nothing, and before them nothing is known.
    expect(days.mousse).toEqual([null, null, 0, 0, 0, 0, 0])
    // A shorter range starts later and drops what came before.
    expect(apiUsageDays(usage, at('14T21:00'), 3).provider).toEqual([null, null, null])
  })
})

it('a virtual limit counts the provider’s current period where it has one, else the use since the first reading', () => {
  reading('10T09:00', 40)
  expect(countedUse(reading('11T09:00', 43))?.used).toBe(3)
  // A reading without the provider’s total keeps what was counted, and the limit does not switch to Mousse’s part.
  const partial: ApiUsage = { unit: 'USD', readings: [] }
  trackSpend(home, 'openrouter', 'sk-fixture', partial, undefined, at('11T09:30'))
  expect(partial.tracking?.used).toBe(3)
  expect(countedUse(partial)).toBeUndefined()
  expect(countedUse(reading('11T10:00', 700, { reset: MAY_RESET }))?.used).toBe(700)
  // A provider that never gave a total: Mousse’s own records are all there is.
  const own: ApiUsage = { unit: 'USD', readings: [] }
  recordCall(home, 'speech-elevenlabs', 'sk-fixture', 0.5, at('11T09:00'))
  trackSpend(home, 'speech-elevenlabs', 'sk-fixture', own, undefined, at('11T09:30'))
  expect(countedUse(own)?.used).toBe(0.5)
})
