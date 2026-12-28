import type { GoogleCalendarSession } from '../runtime/googleCalendarGrant'
import type { Interval } from './calendar'
import { googleCalendarProjection } from './googleCalendarProjection'
import type { CalendarCall } from './inputs'

type Selection = {
  installationId: string
  generation: string
  calendar: string
  providerCalendarId: string
}

const api = 'https://www.googleapis.com/calendar/v3'
const maxBytes = 256 * 1024

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('Google Calendar unavailable')
}

function record(value: unknown): asserts value is Record<string, unknown> {
  ensure(value && typeof value === 'object' && !Array.isArray(value) &&
    !('error' in value) && !('errors' in value) && !('isError' in value))
}

// JSON.parse accepts duplicate keys. Count object members on the wire before
// projecting so a second calendar or error cannot disappear during decoding.
function decode(text: string) {
  let members = 0
  let depth = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted && c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (!quoted) {
      if (c === ':') members++
      if (c === '[' || c === '{') ensure(++depth <= 12)
      if (c === ']' || c === '}') depth--
    }
  }
  const value: unknown = JSON.parse(text, (_key, entry: unknown) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) members -= Object.keys(entry).length
    return entry
  })
  ensure(members === 0)
  record(value)
  return value
}

async function read(response: Response, url: string, active: AbortSignal) {
  const reader = response.body?.getReader()
  ensure(reader)
  const cancel = () => { void reader.cancel().catch(() => {}) }
  active.addEventListener('abort', cancel, { once: true })
  try {
    active.throwIfAborted()
    const length = response.headers.get('content-length')
    ensure(!response.redirected && (!response.url || response.url === url) &&
      (response.status === 200 || (response.status === 201 && url !== api + '/freeBusy')) &&
      /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? '') &&
      (length === null || (/^\d+$/.test(length) && Number(length) <= maxBytes)))
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let size = 0
    let text = ''
    while (true) {
      const chunk = await reader.read()
      active.throwIfAborted()
      if (chunk.done) break
      size += chunk.value.byteLength
      ensure(size <= maxBytes)
      text += decoder.decode(chunk.value, { stream: true })
    }
    return decode(text + decoder.decode())
  } finally {
    active.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

// Google can omit zero milliseconds or render UTC as an explicit offset.
function sameTime(actual: unknown, expected: string) {
  if (typeof actual !== 'string') return false
  const utc = actual.replace(/\+00:00$/, 'Z')
  return utc === expected || utc === expected.replace(/\.000Z$/, 'Z')
}

/** Only the dedicated grant can dispatch. The caller owns the durable action
 * reservation. Any failure after a create dispatch is uncertain, never retried. */
export async function googleCalendarApi(session: GoogleCalendarSession, selection: Selection,
  call: CalendarCall, signal: AbortSignal): Promise<{ busy: Interval[] } | { eventId: string }> {
  const { installationId, generation, calendar, providerCalendarId } = selection
  const { lifetime } = session
  const active = AbortSignal.any([signal, lifetime, AbortSignal.timeout(30_000)])
  function check() {
    ensure(installationId && generation && session.installationId === installationId &&
      session.generation === generation && session.lifetime === lifetime &&
      selection.installationId === installationId && selection.generation === generation &&
      selection.calendar === calendar && selection.providerCalendarId === providerCalendarId &&
      call.resource === calendar && session.current() === true && !active.aborted)
  }
  try {
    ensure(providerCalendarId === 'primary' && typeof session.matchesPrimary === 'function')
    const projection = googleCalendarProjection(providerCalendarId, call, email => session.matchesPrimary(email))
    let url: string
    let body: string
    if (projection.name === 'gcal_freebusy') {
      const { timeMin, timeMax, timeZone } = projection.arguments
      url = api + '/freeBusy'
      body = JSON.stringify({ timeMin, timeMax, timeZone, items: [{ id: providerCalendarId }] })
    } else {
      const { summary, start, end, timeZone, attendees } = projection.arguments
      url = api + '/calendars/' + encodeURIComponent(providerCalendarId) + '/events?sendUpdates=none'
      body = JSON.stringify({ summary, start: { dateTime: start, timeZone }, end: { dateTime: end, timeZone },
        attendees: attendees.map(email => ({ email })) })
    }
    check()
    const response = await session.fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: active,
      redirect: 'error', credentials: 'omit', cache: 'no-store'
    })
    const result = await read(response, url, active)
    check()
    let data: unknown = result
    if (projection.name === 'gcal_freebusy') {
      const { timeMin, timeMax } = projection.arguments
      ensure(result.kind === 'calendar#freeBusy' && sameTime(result.timeMin, timeMin) && sameTime(result.timeMax, timeMax) &&
        (!('groups' in result) || (result.groups && typeof result.groups === 'object' &&
          !Array.isArray(result.groups) && Object.keys(result.groups).length === 0)))
      data = result.calendars
    }
    // Use the same exact result projection as the signed extension.
    return projection.project({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] })
  } catch {
    // Provider and transport errors can contain private data.
    throw new Error('Google Calendar unavailable')
  }
}
