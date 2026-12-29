import type { JobSchedule } from '../../shared/types'

const ONESHOT_GRACE_MS = 120_000

function parseIso(iso: string): Date {
  return new Date(iso)
}

/** Each field's allowed range: minute, hour, day of month, month, day of week (7 is Sunday too). */
const CRON_FIELDS: ReadonlyArray<readonly [number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]

/** The values one cron field allows, or null when it is malformed (a step below 1, a value out of range). */
function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const match = /^(\*|\d{1,2}|\d{1,2}-\d{1,2})(?:\/(\d{1,2}))?$/.exec(part)
    if (!match) return null
    const step = match[2] === undefined ? 1 : Number(match[2])
    if (step < 1) return null
    let start: number
    let end: number
    if (match[1] === '*') {
      start = min
      end = max
    } else if (match[1]!.includes('-')) {
      ;[start, end] = match[1]!.split('-').map(Number) as [number, number]
    } else {
      start = Number(match[1])
      // `n/step` runs from n to the end of the range.
      end = match[2] === undefined ? start : max
    }
    if (start < min || end > max || start > end) return null
    for (let value = start; value <= end; value += step) values.add(value)
  }
  return values
}

/**
 * A cron expression's five fields as sets of allowed values; extra fields are ignored. Null when
 * it is malformed, so a bad expression never runs and is never searched.
 */
function parseCron(expr: string): Array<Set<number>> | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length < 5) return null
  const fields: Array<Set<number>> = []
  for (let index = 0; index < 5; index += 1) {
    const [min, max] = CRON_FIELDS[index]!
    const values = parseCronField(parts[index]!, min, max)
    if (!values) return null
    fields.push(values)
  }
  if (fields[4]!.has(7)) fields[4]!.add(0)
  return fields
}

/** Why a cron expression is malformed, or undefined when every field is valid. */
export function cronProblem(expr: string): string | undefined {
  if (expr.trim().split(/\s+/).length < 5) return 'A cron expression needs five fields.'
  return parseCron(expr) ? undefined : 'A cron field is invalid: use numbers in range, ranges, lists and steps of at least 1.'
}

/**
 * The fewest minutes between two runs of a cron expression, looking at a whole leap year (so a rule on the day of the
 * month or week is counted). Null when it is malformed or runs at most once in that year. The calendar is read in UTC,
 * so a change of clock does not move the answer.
 */
export function minCronGapMinutes(expr: string): number | null {
  const fields = parseCron(expr)
  if (!fields) return null
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = fields.map((values) => [...values].sort((a, b) => a - b)) as [number[], number[], number[], number[], number[]]
  const dayMs = 24 * 60 * 60 * 1000
  const start = Date.UTC(2028, 0, 1)
  let previous: number | null = null
  let shortest: number | null = null
  for (let day = 0; day < 366; day += 1) {
    const date = new Date(start + day * dayMs)
    if (!daysOfMonth.includes(date.getUTCDate()) || !months.includes(date.getUTCMonth() + 1) || !daysOfWeek.includes(date.getUTCDay())) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = day * 24 * 60 + hour * 60 + minute
        if (previous !== null && (shortest === null || at - previous < shortest)) shortest = at - previous
        previous = at
      }
    }
  }
  return shortest
}

function matchesCron(fields: Array<Set<number>>, date: Date): boolean {
  return (
    fields[0]!.has(date.getMinutes()) &&
    fields[1]!.has(date.getHours()) &&
    fields[2]!.has(date.getDate()) &&
    fields[3]!.has(date.getMonth() + 1) &&
    fields[4]!.has(date.getDay())
  )
}

function recoverableOneshotRunAt(schedule: JobSchedule, now: Date, lastRunAt?: string | null): string | null {
  const runAt = schedule.runAt
  if (!runAt) return null
  if (lastRunAt) return null

  const runAtDate = parseIso(runAt)
  if (runAtDate.getTime() >= now.getTime() - ONESHOT_GRACE_MS) {
    return runAt
  }
  return null
}

/**
 * How far ahead a cron time is searched: past the longest gap between two Feb 29ths (8 years, 2096 to 2104), so a
 * leap-day schedule (`0 0 29 2 *`) always finds its next run, and a time no calendar has (Feb 30) is found to never run.
 */
export const CRON_SEARCH_YEARS = 9

/**
 * The first minute after `base` that the cron fields allow, on this computer's clock. A month, day or hour that does
 * not match is skipped whole, so a search over years costs a few hundred steps, not millions of minutes.
 */
function nextCronRun(expr: string, base: Date): Date | null {
  const fields = parseCron(expr)
  if (!fields) return null
  const candidate = new Date(base.getTime())
  candidate.setSeconds(0, 0)
  candidate.setMinutes(candidate.getMinutes() + 1)

  const limit = base.getTime() + CRON_SEARCH_YEARS * 366 * 24 * 60 * 60 * 1000
  while (candidate.getTime() <= limit) {
    // Local setters can move a time in the second pass of a repeated hour back into its first pass.
    if (candidate.getTime() > base.getTime() && matchesCron(fields, candidate)) return new Date(candidate.getTime())
    const before = candidate.getTime()
    if (!fields[3]!.has(candidate.getMonth() + 1)) {
      candidate.setMonth(candidate.getMonth() + 1, 1)
      candidate.setHours(0, 0, 0, 0)
    } else if (!fields[2]!.has(candidate.getDate()) || !fields[4]!.has(candidate.getDay())) {
      candidate.setDate(candidate.getDate() + 1)
      candidate.setHours(0, 0, 0, 0)
    } else if (!fields[1]!.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0)
    } else {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0)
    }
    // A clock change can land a jump on the same instant (a midnight that does not exist): always move on.
    if (candidate.getTime() <= before) candidate.setTime(before + 60_000)
  }
  return null
}

const DAY_MS = 24 * 60 * 60 * 1000
const zoneClocks = new Map<string, Intl.DateTimeFormat>()

function zoneClock(timeZone: string): Intl.DateTimeFormat {
  let clock = zoneClocks.get(timeZone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23'
    })
    zoneClocks.set(timeZone, clock)
  }
  return clock
}

/** Whether this computer knows the time zone by that name. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_+/-]{1,64}$/.test(value)) return false
  try {
    zoneClock(value)
    return true
  } catch {
    return false
  }
}

/** What the zone's clock shows at an instant, as if it were UTC. */
function wallTime(at: number, timeZone: string): number {
  const parts = new Map(zoneClock(timeZone).formatToParts(at).map(({ type, value }) => [type, Number(value)]))
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? 0
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'))
}

/** When the zone's clock shows `wall`: the first time when it shows it twice, undefined when the clock skips it. */
function instantOf(wall: number, timeZone: string): number | undefined {
  // The offset is one of those a day before and a day after, whichever way the clock moves between them.
  const found = [-DAY_MS, DAY_MS]
    .map((shift) => wall - (wallTime(wall + shift, timeZone) - (wall + shift)))
    .filter((at) => wallTime(at, timeZone) === wall)
  return found.length ? Math.min(...found) : undefined
}

/**
 * `nextCronRun` on another zone's clock, with the same rules: a time the clock skips does not run that day, and one it
 * shows twice runs the first time. Days are walked on the calendar, so a search over years stays short.
 */
function nextCronRunIn(expr: string, base: Date, timeZone: string): Date | null {
  const fields = parseCron(expr)
  if (!fields || !isTimeZone(timeZone)) return null
  const [minutes, hours] = fields.map((values) => [...values].sort((a, b) => a - b)) as [number[], number[]]
  const from = wallTime(base.getTime(), timeZone)
  const firstDay = Math.floor(from / DAY_MS) * DAY_MS
  for (let day = 0; day <= CRON_SEARCH_YEARS * 366; day += 1) {
    const date = new Date(firstDay + day * DAY_MS)
    if (!fields[2]!.has(date.getUTCDate()) || !fields[3]!.has(date.getUTCMonth() + 1) || !fields[4]!.has(date.getUTCDay())) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = instantOf(date.getTime() + (hour * 60 + minute) * 60_000, timeZone)
        if (at !== undefined && at > base.getTime()) return new Date(at)
      }
    }
  }
  return null
}

export function computeNextRun(
  schedule: JobSchedule,
  lastRunAt?: string | null,
  now: Date = new Date()
): string | null {
  // No clock: the job runs only when something starts it.
  if (schedule.kind === 'manual') return null

  if (schedule.kind === 'once') {
    return recoverableOneshotRunAt(schedule, now, lastRunAt)
  }

  if (schedule.kind === 'interval') {
    const minutes = schedule.minutes ?? 1
    if (lastRunAt) {
      const last = parseIso(lastRunAt)
      return new Date(last.getTime() + minutes * 60_000).toISOString()
    }
    return new Date(now.getTime() + minutes * 60_000).toISOString()
  }

  if (schedule.kind === 'cron' && schedule.expr) {
    const base = lastRunAt ? parseIso(lastRunAt) : now
    const next = schedule.timeZone === undefined ? nextCronRun(schedule.expr, base) : nextCronRunIn(schedule.expr, base, schedule.timeZone)
    return next ? next.toISOString() : null
  }

  return null
}

/**
 * The occurrence after `occurrenceAt`. When that one has passed too (Mousse was closed), every missed occurrence
 * collapses into the one that just ran: the next is the first after `now`.
 */
export function nextOccurrenceAfter(schedule: JobSchedule, occurrenceAt: string, now: Date): string | null {
  const next = computeNextRun(schedule, occurrenceAt, now)
  if (next && Date.parse(next) > now.getTime()) return next
  return computeNextRun(schedule, null, now)
}

/**
 * The newest occurrence due by `now`, from one due at `from`, and whether it is too late to run: the next one is then
 * nearer than the time it was due.
 */
export function latestDue(schedule: JobSchedule, from: string, now: Date): { at: string; expired: boolean } {
  let at = from
  let next = computeNextRun(schedule, at, now)
  while (next && Date.parse(next) <= now.getTime() && Date.parse(next) > Date.parse(at)) {
    at = next
    next = computeNextRun(schedule, at, now)
  }
  return { at, expired: next !== null && now.getTime() - Date.parse(at) >= Date.parse(next) - now.getTime() }
}

/** Missed counts at this limit are a lower bound, not an exact number. */
export const MISSED_OCCURRENCES_CAP = 1000

/**
 * How many occurrences of a schedule fell from the one due at `from` (itself one) until `now`, at most `cap`: the
 * repeats a computer that was off missed, which collapse into one run.
 */
export function occurrencesSince(schedule: JobSchedule, from: string, now: Date, cap = MISSED_OCCURRENCES_CAP): number {
  if (schedule.kind !== 'interval' && schedule.kind !== 'cron') return 1
  if (schedule.kind === 'interval') {
    const every = (schedule.minutes ?? 1) * 60_000
    return Math.max(1, Math.min(cap, Math.floor((now.getTime() - Date.parse(from)) / every) + 1))
  }
  let count = 1
  let cursor = from
  while (count < cap) {
    const next = computeNextRun(schedule, cursor, now)
    if (!next || Date.parse(next) > now.getTime() || Date.parse(next) <= Date.parse(cursor)) break
    count += 1
    cursor = next
  }
  return count
}

export function isSilentOutput(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (trimmed === '[SILENT]') return true
  const lines = trimmed.split('\n').map((line) => line.trim())
  if (lines[0] === '[SILENT]' || lines[lines.length - 1] === '[SILENT]') return true
  return false
}
