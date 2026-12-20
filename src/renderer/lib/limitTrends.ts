import type { LimitTrend, LimitTrendRange, LimitTrendsResponse, LimitTrendWindow, LimitTrendWindowId } from '../../shared/limitTrends'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The trend's steps: a quarter hour across a day, an hour across a week, a day across a month. */
export const TREND_BUCKETS: Record<LimitTrendRange, { count: number; ms: number }> = {
  '24h': { count: 96, ms: 15 * MINUTE },
  '7d': { count: 168, ms: HOUR },
  '30d': { count: 30, ms: 24 * HOUR }
}

/** When each step of the range starts, oldest first, on the local clock's quarter hours, hours or days; the last holds now. */
export function trendBucketStarts(range: LimitTrendRange, now: number): number[] {
  const { count, ms } = TREND_BUCKETS[range]
  const last = new Date(now)
  if (range === '30d') last.setHours(0, 0, 0, 0)
  else if (range === '7d') last.setMinutes(0, 0, 0)
  else last.setMinutes(Math.floor(last.getMinutes() / 15) * 15, 0, 0)
  if (range !== '30d') return Array.from({ length: count }, (_, i) => last.getTime() - (count - 1 - i) * ms)
  // Days step by the calendar, so a daylight-saving change keeps them on midnight.
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(last)
    day.setDate(day.getDate() - (count - 1 - i))
    return day.getTime()
  })
}

/**
 * One window's readings as one value per step: the 5-hour window's peak in it (a step long enough holds several
 * of its windows), the weekly window's last reading. A step without a reading keeps the one before; steps before
 * the first reading have none. With `maxAge`, a reading older than that at a step's end is not kept: an account that
 * stopped reporting (disabled, signed out) drops out instead of holding its last value forever.
 */
export function trendValues(window: Pick<LimitTrendWindow, 'id' | 'points'>, starts: readonly number[], now: number, maxAge?: number): Array<number | null> {
  const peak = window.id === 'five_hour'
  const values: Array<number | null> = []
  let carried: number | null = null
  let carriedAt = -Infinity
  let p = 0
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1]! : now + 1
    let value = maxAge !== undefined && end - carriedAt > maxAge ? null : carried
    while (p < window.points.length && window.points[p]![0] < end) {
      const used = window.points[p]![1]
      // Readings before the first step only set where the line starts.
      if (window.points[p]![0] >= starts[i]!) value = peak && value !== null ? Math.max(value, used) : used
      else value = used
      carried = used
      carriedAt = window.points[p]![0]
      p++
    }
    values.push(value)
  }
  return values
}

/** How long an account's last reading still counts in an average across accounts: a day, or two steps when longer. */
export function trendMaxAge(range: LimitTrendRange): number {
  return Math.max(24 * HOUR, 2 * TREND_BUCKETS[range].ms)
}

/** A reply from another computer that is not a list of limit trends: shown as unreadable, never drawn. */
export class LimitTrendsReplyError extends Error {
  override name = 'LimitTrendsReplyError'
}

const WINDOW_IDS: readonly LimitTrendWindowId[] = ['five_hour', 'seven_day']
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const fail = (why: string): never => { throw new LimitTrendsReplyError(why) }
const finite = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : fail('Bad number'))
const text = (value: unknown, max: number): string => (typeof value === 'string' && value.length <= max ? value : fail('Bad text'))
const list = (value: unknown, max: number): unknown[] => (Array.isArray(value) && value.length <= max ? value : fail('Bad list'))

/** Checks another computer's limit trends field by field and keeps only what the chart draws. */
export function parseLimitTrends(value: unknown): Required<LimitTrendsResponse> {
  if (!isRecord(value)) fail('Not an object')
  const reply = value as Record<string, unknown>
  const trends = list(reply.trends, 500).map((trend): LimitTrend => {
    if (!isRecord(trend)) fail('Bad trend')
    const row = trend as Record<string, unknown>
    return {
      id: text(row.id, 512),
      label: text(row.label, 512),
      windows: list(row.windows, WINDOW_IDS.length).map((entry): LimitTrendWindow => {
        if (!isRecord(entry)) fail('Bad window')
        const window = entry as Record<string, unknown>
        const id = WINDOW_IDS.find((candidate) => candidate === window.id) ?? fail('Bad window')
        return {
          id,
          label: text(window.label, 256),
          points: list(window.points, 50_000).map((point): [number, number] => {
            const [at, used] = list(point, 2)
            return [finite(at), finite(used)]
          }),
          resets: list(window.resets, 50_000).map(finite),
          ...(window.nextReset === undefined ? {} : { nextReset: finite(window.nextReset) })
        }
      })
    }
  })
  return { trends, accounts: reply.accounts === undefined ? [] : list(reply.accounts, 500).map((id) => text(id, 512)) }
}