import type { ApiDay, ApiUsage, ProviderUsage } from '../../shared/providerAuth'

/**
 * ElevenLabs credits, read with the saved speech key: the account's allowance (`GET /v1/user/subscription`) and the
 * workspace's credits per day (`POST /v1/workspace/analytics/query/usage-by-product-over-time`, a read-only query).
 * Neither spends credits. A reply's body or error is never passed on: either can hold account details.
 */
const BASE = 'https://api.elevenlabs.io/v1/'
const TIMEOUT_MS = 8_000
const MAX_BODY_CHARS = 256 * 1024
const DAY = 86_400_000
const HISTORY_DAYS = 30

const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

interface Reply {
  data?: Record<string, unknown>
  /** Absent when the request got no answer. */
  status?: number
  /** The key lacks the permission for it. */
  denied?: boolean
}

/** A bucket's start: ms, seconds, or a UTC time with or without its zone. */
function bucketAt(value: unknown): number {
  if (typeof value === 'number') return value < 1e11 ? value * 1000 : value
  if (typeof value !== 'string') return NaN
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) || !value.includes(':') ? value : `${value.replace(' ', 'T')}Z`)
}

/** Credits per day, found by the columns' declared type and unit. Undefined when any row is unclear; a day without a row used none. */
function creditsPerDay(data: Record<string, unknown> | undefined, start: number, now: number): ApiDay[] | undefined {
  const { column_types: types, column_units: units, rows } = data ?? {}
  if (!Array.isArray(types) || !Array.isArray(units) || !Array.isArray(rows)) return undefined
  const time = types.indexOf('DateTime')
  const credits = units.indexOf('credits')
  if (time < 0 || credits < 0) return undefined
  const days = new Map<number, number>()
  for (let at = start; at <= now; at += DAY) days.set(at, 0)
  for (const row of rows) {
    const at = Math.floor(bucketAt(row?.[time]) / DAY) * DAY
    if (!days.has(at) || !amount(row[credits])) return undefined
    days.set(at, days.get(at)! + row[credits])
  }
  return [...days].map(([at, used]) => ({ at, used }))
}

export async function readElevenLabsUsage(key: string, fetchImpl: typeof fetch = fetch, now = Date.now()):
Promise<Pick<ProviderUsage, 'status' | 'windows' | 'apiUsage' | 'problem' | 'message'>> {
  const ask = async (path: string, query?: object): Promise<Reply> => {
    try {
      const response = await fetchImpl(BASE + path, {
        method: query ? 'POST' : 'GET',
        headers: { 'xi-api-key': key, ...(query ? { 'Content-Type': 'application/json' } : {}) },
        ...(query ? { body: JSON.stringify(query) } : {}),
        redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      const text = await response.text()
      let body: { detail?: { status?: unknown; code?: unknown } } | null = null
      try { body = text.length <= MAX_BODY_CHARS ? JSON.parse(text) : null } catch { /* Not JSON: nothing to read. */ }
      if (response.status === 200) return { status: 200, ...(body && typeof body === 'object' ? { data: body as Record<string, unknown> } : {}) }
      return { status: response.status, denied: response.status === 403 || [body?.detail?.status, body?.detail?.code].includes('missing_permissions') }
    } catch {
      return {}
    }
  }
  const start = (Math.floor(now / DAY) - HISTORY_DAYS + 1) * DAY
  const [account, daily] = await Promise.all([
    ask('user/subscription'),
    ask('workspace/analytics/query/usage-by-product-over-time', { start_time: start, end_time: now, interval_seconds: DAY / 1000, time_zone: 'UTC' })
  ])
  const history = creditsPerDay(daily.data, start, now)
  const failed = (message: string, problem: ProviderUsage['problem'] = 'unavailable') => ({ status: 'error' as const, windows: [], message, problem })
  if (!account.data && !history) {
    if (account.status === undefined) return failed('Not reachable')
    if (account.status === 429) return failed('Rate limited')
    if (account.status === 401 && !account.denied) return failed('Key rejected', 'key_rejected')
  }
  const { character_count: used, character_limit: limit, next_character_count_reset_unix: reset } = account.data ?? {}
  const resetsAt = amount(reset) && reset > 0 && reset < 253402300800 ? { resetsAt: new Date(reset * 1000).toISOString() } : {}
  const usage: ApiUsage = { unit: 'credits', readings: [], ...(history ? { history } : {}) }
  if (amount(used) || amount(limit)) {
    usage.readings.push({
      label: 'Account credits',
      ...(amount(used) ? { used } : {}),
      ...(amount(limit) ? { limit } : {}),
      ...(amount(used) && amount(limit) ? { left: limit - used } : {}),
      ...resetsAt
    })
    if (amount(used)) usage.counter = { scope: 'Account', used, ...(resetsAt.resetsAt ? { reset: resetsAt.resetsAt } : {}) }
  } else {
    usage.readings.push({ label: 'Account credits', note: account.denied ? 'Needs User read permission' : 'Unavailable' })
  }
  return { status: 'available', windows: [], apiUsage: usage }
}
