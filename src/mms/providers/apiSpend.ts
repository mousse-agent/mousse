import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UsageDailyRollup } from '../../shared/lineEditStats'
import type { ApiDay, ApiUsage } from '../../shared/providerAuth'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import type { ModelPrice } from '../usageHistory/pricing'

/**
 * What an API key spent over time, from two sides that are never added up: the provider's own running total (every
 * app that shares the key), and what Mousse itself used. Providers keep no free daily history, so the last total of
 * each day read is kept here. A day without a reading stays a gap.
 */

const DAY = 86_400_000
/** A day more than the longest graph, so that its first day has a reading before it. */
const KEEP_DAYS = 91

const SPEND_PROVIDERS: ReadonlySet<string> = new Set(['openrouter', 'vercel-ai-gateway', 'speech-openrouter', 'speech-vercel', 'speech-elevenlabs'])

/** Whether this provider's key has a spending history. */
export const tracksSpend = (providerId: string): boolean => SPEND_PROVIDERS.has(providerId)

interface Counted {
  scope: string
  start: number
  /** The provider's number at the last reading, and the reset it named then. */
  last: number
  reset?: string
  samples: ApiDay[]
  partial?: true
  /** What Mousse had already used on the first day, before the first reading. */
  before: number
  beforeCalls: number
}

interface Saved {
  /** A digest of the key, so another key starts its own history. The key itself is never written here. */
  key: string
  start: number
  /** Provider totals already present on the UTC day this key was connected. */
  chatBaseline?: UsageDailyRollup[]
}

const dayOf = (at: number): number => Math.floor(at / DAY)
const isDays = (value: unknown): value is ApiDay[] => Array.isArray(value) && value.every((day) => Number.isFinite(day?.at) && Number.isFinite(day?.used))

const pathOf = (home: string, providerId: string): string => join(home, 'api-usage', `${providerId}.json`)

function read(home: string, providerId: string, apiKey: string, now: number): Saved {
  const key = createHash('sha256').update(apiKey).digest('hex')
  try {
    const saved = JSON.parse(readFileSync(pathOf(home, providerId), 'utf8')) as Saved
    if (saved.key === key && Number.isFinite(saved.start) && Array.isArray(saved.chatBaseline)) return saved
  } catch {
    // The first reading, or a file that cannot be read: the history starts now.
  }
  return { key, start: now }
}

const write = (home: string, providerId: string, saved: Saved): void => atomicWriteJsonSync(pathOf(home, providerId), saved, { mode: 0o600 })

/** Snapshot before the first chat, even if Limits is opened only later. */
export function startChatSpend(home: string, providerId: string, apiKey: string, rows: UsageDailyRollup[], now = Date.now()): void {
  const saved = read(home, providerId, apiKey, now)
  if (saved.chatBaseline) return
  const day = new Date(now).toISOString().slice(0, 10)
  saved.chatBaseline = rows.filter(row => row.day === day)
  write(home, providerId, saved)

  // Reconnecting a key excludes all earlier chats via the new baseline. Only speech
  // charges from before its first reading still need to be subtracted.
  const { path, data } = keyUsage(home, providerId, saved.key, now)
  if (data.counted && data.counted.before !== data.counted.beforeCalls) {
    data.counted.before = data.counted.beforeCalls
    atomicWriteJsonSync(path, data, { mode: 0o600 })
  }
}

/** The statistics store combines keys. Remove earlier keys before applying today's prices. */
function currentChats(rows: readonly UsageDailyRollup[], saved: Saved): readonly UsageDailyRollup[] {
  if (!saved.chatBaseline) return rows
  const first = new Date(saved.start).toISOString().slice(0, 10)
  const baseline = new Map(saved.chatBaseline.map(row => [row.model, row]))
  return rows.flatMap(row => {
    if (row.day < first) return []
    const prior = row.day === first && baseline.get(row.model)
    if (!prior) return [row]
    if (row.tokens <= prior.tokens) return []
    return [{
      ...row, tokens: row.tokens - prior.tokens,
      input: row.input - prior.input, output: row.output - prior.output,
      cacheRead: row.cacheRead - prior.cacheRead, cacheWrite: row.cacheWrite - prior.cacheWrite
    }]
  })
}

/** Speech can stay on the original key when chat changes, or join a chat key later.
 * Keep calls and the opaque preference ID independent of which card currently shows them. */
interface KeyUsage {
  limitId: string
  start: number
  calls: ApiDay[]
  unpriced: number
  counted?: Counted
}

function keyUsage(home: string, providerId: string, key: string, now: number): { path: string; data: KeyUsage } {
  const provider = providerId === 'speech-vercel' ? 'vercel-ai-gateway' : providerId === 'speech-openrouter' ? 'openrouter' : providerId
  const path = pathOf(home, `${provider}-${key}`)
  try {
    const data = JSON.parse(readFileSync(path, 'utf8')) as KeyUsage
    const { counted } = data
    if (typeof data.limitId === 'string' && Number.isFinite(data.start) && isDays(data.calls) && Number.isFinite(data.unpriced)
      && (!counted || (isDays(counted.samples) && counted.samples.length > 0 && [counted.start, counted.last, counted.before, counted.beforeCalls].every(Number.isFinite)))) return { path, data }
  } catch {
    // First use of this key.
  }
  const data = { limitId: randomUUID(), start: now, calls: [], unpriced: 0 }
  return { path, data }
}

/** Keeps what one of Mousse's own calls cost; `cost` is undefined when the reply did not say. */
export function recordCall(home: string, providerId: string, apiKey: string, cost: number | undefined, now = Date.now()): void {
  const { path, data: saved } = keyUsage(home, providerId, createHash('sha256').update(apiKey).digest('hex'), now)
  const today = saved.calls.at(-1)
  if (cost === undefined) saved.unpriced += 1
  else if (today && dayOf(today.at) === dayOf(now)) today.used += cost
  else saved.calls.push({ at: dayOf(now) * DAY, used: cost })
  atomicWriteJsonSync(path, saved, { mode: 0o600 })
}

/** What Mousse's chats cost by list price, per UTC day. Tokens of a model without a price are left out, never guessed. */
export function chatSpend(rows: readonly UsageDailyRollup[], priceOf: (model: string) => ModelPrice | null | undefined): { days: ApiDay[]; unpriced: boolean } {
  const days: ApiDay[] = []
  let unpriced = false
  for (const row of rows) {
    const price = priceOf(row.model)
    // The catalogue also writes 0 for a price it does not know; only a model named free costs nothing.
    const known = price && price.input >= 0 && price.output >= 0 && (price.input + price.output > 0 || row.model.endsWith(':free'))
    if (!known) unpriced ||= row.tokens > 0
    const used = known ? (row.input * price.input + row.output * price.output + row.cacheRead * price.cacheRead + row.cacheWrite * price.cacheWrite) / 1e6 : 0
    days.push({ at: Date.parse(`${row.day}T00:00:00Z`), used })
  }
  return { days, unpriced }
}

/** The counter's next state. A total that started over adds what it shows now: what was spent just before the reset is not known. */
function advance(last: Counted, counter: NonNullable<ApiUsage['counter']>, now: number): Counted {
  const startedOver = last.reset !== undefined && counter.reset !== last.reset && (now >= Date.parse(last.reset) || counter.used < last.last)
  const grown = startedOver ? counter.used : Math.max(0, counter.used - last.last)
  const { reset: _before, ...kept } = last
  return {
    ...kept,
    last: counter.used,
    ...(counter.reset ? { reset: counter.reset } : {}),
    samples: [...last.samples.filter((sample) => dayOf(sample.at) < dayOf(now)), { at: now, used: last.samples.at(-1)!.used + grown }].slice(-KEEP_DAYS),
    ...(startedOver ? { partial: true as const } : {})
  }
}

/** Adds this reading to the key's history and tells `usage` what is known since then. */
export function trackSpend(home: string, providerId: string, apiKey: string, usage: ApiUsage, source?: { rows: UsageDailyRollup[]; priceOf: Parameters<typeof chatSpend>[1] }, now = Date.now()): void {
  const saved = read(home, providerId, apiKey, now)
  const { path, data: key } = keyUsage(home, providerId, saved.key, now)
  const chat = source ? chatSpend(currentChats(source.rows, saved), source.priceOf) : { days: [], unpriced: false }
  const own = new Map<number, number>()
  for (const { at, used } of [...chat.days, ...key.calls]) own.set(dayOf(at), (own.get(dayOf(at)) ?? 0) + used)
  const { counter } = usage
  if (counter) {
    key.counted = key.counted?.scope === counter.scope
      ? advance(key.counted, counter, now)
      : { scope: counter.scope, start: now, last: counter.used, ...(counter.reset ? { reset: counter.reset } : {}), samples: [{ at: now, used: 0 }], before: own.get(dayOf(now)) ?? 0,
          beforeCalls: key.calls.find(call => dayOf(call.at) === dayOf(now))?.used ?? 0 }
  }
  try {
    atomicWriteJsonSync(path, key, { mode: 0o600 })
    usage.limitId = key.limitId
  } catch {
    return // The provider's reading still shows, without a history.
  }
  const { counted } = key
  // Without a total this time, what was counted up to the last reading still stands.
  if (counted) usage.tracking = { start: counted.start, used: counted.samples.at(-1)!.used, samples: counted.samples, ...(counted.partial ? { partial: true } : {}) }
  const from = usage.tracking ? dayOf(usage.tracking.start) : -Infinity
  // A speech-only card no longer includes chat, including chat before the first reading.
  const before = counted ? (providerId.startsWith('speech-') ? counted.beforeCalls : counted.before) : 0
  const since = [...own].reduce((sum, [day, used]) => sum + (day >= from ? used : 0), 0) - before
  usage.mousse = {
    start: Math.min(saved.start, key.start, ...chat.days.map((day) => day.at)),
    days: [...own].filter(([day]) => day > dayOf(now) - KEEP_DAYS).sort(([a], [b]) => a - b).map(([day, used]) => ({ at: day * DAY, used })),
    since: Math.max(0, since),
    ...(chat.days.length ? { estimate: true } : {}),
    ...(chat.unpriced || key.unpriced > 0 ? { unpriced: true } : {})
  }
}

/** The price a provider put on a speech reply: ElevenLabs in a header, OpenRouter and Vercel in the JSON. */
async function costOf(response: Response): Promise<number | undefined> {
  let cost: unknown = response.headers.get('character-cost')
  if (cost === null && response.headers.get('content-type')?.includes('json')) {
    const body = await response.json() as { usage?: { cost?: unknown }; providerMetadata?: { gateway?: { cost?: unknown; gatewayCost?: unknown } } } | null
    const gateway = body?.providerMetadata?.gateway
    cost = gateway?.gatewayCost ?? gateway?.cost ?? body?.usage?.cost
  }
  const amount = typeof cost === 'number' ? cost : typeof cost === 'string' && cost.trim() ? Number(cost) : NaN
  return Number.isFinite(amount) && amount >= 0 ? amount : undefined
}

/** `send`, telling `record` what each accepted request cost. Counting never delays or fails the request itself. */
export function meteredFetch(send: typeof fetch, record: (cost: number | undefined) => void): typeof fetch {
  return async (input, init) => {
    const response = await send(input, init)
    if (response.ok && init?.method === 'POST') {
      const copy = response.clone()
      void costOf(copy).then(record).catch(() => undefined)
    }
    return response
  }
}
