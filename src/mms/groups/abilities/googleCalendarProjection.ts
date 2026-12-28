import { freeBusy, type Interval } from './calendar'
import { exactCall, type CalendarCall, type EventInput } from './inputs'

type GoogleCalendarProjection =
  | {
      name: 'gcal_freebusy'
      arguments: { calendarIds: [string]; timeMin: string; timeMax: string; timeZone: 'UTC' }
      project(result: unknown): { busy: Interval[] }
    }
  | {
      name: 'gcal_create_event'
      arguments: {
        calendarId: string
        summary: string
        start: string
        end: string
        timeZone: 'UTC'
        attendees: string[]
        sendUpdates: 'none'
      }
      project(result: unknown): { eventId: string }
    }

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Google Calendar projection unavailable')
}

function object(value: unknown): asserts value is Record<string, unknown> {
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    !Object.hasOwn(value, 'error') && !Object.hasOwn(value, 'errors') && !Object.hasOwn(value, 'isError'))
}

// Reject excessive nesting before re-encoding. Even a small compact input can
// expand quadratically with indentation. A Google event needs only a few levels.
function boundDepth(value: unknown, remaining: number) {
  if (!value || typeof value !== 'object') return
  requireValid(remaining > 0)
  for (const child of Object.values(value)) boundDepth(child, remaining - 1)
}

// The signed 1.0.1 server writes JSON.stringify(out, null, 2) as its only
// success block. Require that encoding, including unique keys, before use.
function payload(result: unknown) {
  object(result)
  const { content } = result
  requireValid(Object.keys(result).length === 1 && Array.isArray(content) && content.length === 1)
  const block: unknown = content[0]
  object(block)
  const { text } = block
  requireValid(Object.keys(block).length === 2 && block.type === 'text' &&
    typeof text === 'string' && text.length <= 262144 && Buffer.byteLength(text) <= 262144)
  let value: unknown
  try {
    value = JSON.parse(text)
    boundDepth(value, 12)
    requireValid(JSON.stringify(value, null, 2) === text)
  } catch {
    // Neither provider error text nor JSON parser excerpts may reach the caller.
    throw new Error('Google Calendar projection unavailable')
  }
  object(value)
  return value
}

function utc(ms: number) {
  const date = new Date(ms)
  requireValid(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999)
  return date.toISOString()
}

function instant(value: unknown) {
  requireValid(typeof value === 'string' && value.length <= 29)
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.exec(value)
  requireValid(match && match[3] !== '-00:00')
  // Date.parse normalizes impossible dates and 24:00 into the following day.
  const wall = match[1] + '.' + (match[2] ?? '').padEnd(3, '0') + 'Z'
  requireValid(utc(Date.parse(wall)) === wall)
  const ms = Date.parse(value)
  requireValid(Number.isSafeInteger(ms))
  return ms
}

function busyResult(result: unknown, id: string, window: Interval) {
  const calendars = payload(result)
  requireValid(Object.keys(calendars).length === 1 && Object.hasOwn(calendars, id))
  const calendar = calendars[id]
  object(calendar)
  requireValid(Array.isArray(calendar.busy) && calendar.busy.length <= 2048)
  const events = calendar.busy.map((row: unknown) => {
    object(row)
    const start = instant(row.start)
    const end = instant(row.end)
    requireValid(start >= window.start && start < end && end <= window.end)
    return { start, end }
  })
  const busy = freeBusy(window, events).filter(slot => slot.state === 'busy')
    .map(({ start, end }) => ({ start, end }))
  return { busy }
}

type MatchesPrimary = (email: string) => boolean

function eventResult(result: unknown, id: string, input: EventInput, matchesPrimary?: MatchesPrimary) {
  const event = payload(result)
  const { organizer, start, end, attendees = [] } = event
  object(organizer)
  object(start)
  object(end)
  requireValid(event.kind === 'calendar#event' && event.status === 'confirmed' &&
    typeof event.id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(event.id) &&
    (id === 'primary'
      ? organizer.self === true && typeof organizer.email === 'string' && matchesPrimary?.(organizer.email) === true
      : organizer.email === id) && event.summary === input.title &&
    !('recurrence' in event) && !('recurringEventId' in event) && !event.attendeesOmitted &&
    !('date' in start) && !('date' in end) &&
    instant(start.dateTime) === input.start && instant(end.dateTime) === input.end &&
    Array.isArray(attendees) && attendees.length === input.invitees.length)
  const expected = new Set(input.invitees)
  for (const attendee of attendees) {
    object(attendee)
    requireValid(typeof attendee.email === 'string' && expected.delete(attendee.email))
  }
  return { eventId: event.id }
}

/** The caller resolves the pinned Google ID from the Group resource, binds
 * the RPC reply to this invocation and checks the live grant on both sides.
 * Free/busy does not echo the window. Create has no idempotency key, so a
 * missing or rejected result after dispatch is uncertain and must not retry. */
export function googleCalendarProjection(calendarId: string, proposal: CalendarCall,
  matchesPrimary?: MatchesPrimary): GoogleCalendarProjection {
  requireValid(calendarId === 'primary' ? typeof matchesPrimary === 'function' :
    typeof calendarId === 'string' && calendarId.length <= 1024 &&
      /^[^\s@/\\?#\p{C}]+@[^\s@/\\?#\p{C}]+$/u.test(calendarId))
  if (proposal.ability === 'create_event') {
    const { title, invitees } = proposal.input
    requireValid(typeof title === 'string' && title.length <= 1024 &&
      Array.isArray(invitees) && invitees.length <= 100 &&
      invitees.every(email => typeof email === 'string' && email.length <= 320) &&
      new Set(invitees).size === invitees.length)
  }
  const call = exactCall(proposal)
  const start = utc(call.input.start)
  const end = utc(call.input.end)
  if (call.ability === 'free_busy') {
    return {
      name: 'gcal_freebusy',
      arguments: { calendarIds: [calendarId], timeMin: start, timeMax: end, timeZone: 'UTC' },
      project: result => busyResult(result, calendarId, call.input)
    }
  }
  return {
    name: 'gcal_create_event',
    arguments: { calendarId, summary: call.input.title, start, end, timeZone: 'UTC',
      attendees: [...call.input.invitees], sendUpdates: 'none' },
    project: result => eventResult(result, calendarId, call.input, matchesPrimary)
  }
}
