import { expect, it } from 'vitest'
import { googleCalendarProjection } from '../../../../src/mms/groups/abilities/googleCalendarProjection'

const calendar = 'work@group.calendar.google.com'
const resource = 'a'.repeat(64)
const timeMin = '2026-12-28T08:00:00.000Z'
const timeMax = '2026-12-28T10:00:00.000Z'
const window = { start: Date.parse(timeMin), end: Date.parse(timeMax) }
const read = { ability: 'free_busy' as const, resource, input: window }
const text = (value: string) => ({ content: [{ type: 'text', text: value }] })
const reply = (value: unknown) => text(JSON.stringify(value, null, 2))
const busy = (rows: unknown[]) => reply({ [calendar]: { busy: rows } })

function create() {
  const input = { ...window, title: 'Planning', invitees: ['pat@example.com'] }
  return googleCalendarProjection(calendar, { ability: 'create_event', resource, input })
}

const event = {
  kind: 'calendar#event', status: 'confirmed', id: 'evt123', summary: 'Planning',
  organizer: { email: calendar }, start: { dateTime: timeMin }, end: { dateTime: timeMax },
  attendees: [{ email: 'pat@example.com', displayName: 'PRIVATE' }],
  description: 'PRIVATE', htmlLink: 'PRIVATE', conferenceData: { entryPoints: ['PRIVATE'] }
}

it('requests one explicit calendar and exposes only merged busy times', () => {
  const job = googleCalendarProjection(calendar, read)
  expect(job.name).toBe('gcal_freebusy')
  expect(job.arguments).toEqual({ calendarIds: [calendar], timeMin, timeMax, timeZone: 'UTC' })
  expect(job.project(busy([
    { start: '2026-12-28T09:00:00Z', end: timeMax, title: 'PRIVATE' },
    { start: '2026-12-28T13:30:00+05:30', end: '2026-12-28T09:00:00.000Z' }
  ]))).toEqual({ busy: [window] })
})

it('never turns a denied calendar or stale response into availability and accepts a fresh read', () => {
  const job = googleCalendarProjection(calendar, read)
  const empty = busy([])
  for (const failed of [
    { ...empty, isError: true },
    reply({ [calendar]: { busy: [], errors: [{ reason: 'forbidden' }] } }),
    reply({ [calendar]: { busy: [] }, 'other@example.com': { busy: [] } }),
    reply({ 'other@example.com': { busy: [] } }),
    reply({ [calendar]: {} }),
    busy([{ start: '2026-12-27T08:00:00Z', end: timeMax }]),
    busy([{ start: timeMin, end: '2026-12-28T10:00:00.001Z' }])
  ]) expect(() => job.project(failed)).toThrow()
  expect(job.project(empty)).toEqual({ busy: [] })
})

it.each(['2026-12-28', '2026-12-28T08:30:00', '2026-12-28T08:30:00.0001Z',
  '2026-12-28T24:00:00Z', '2026-12-28T08:30:00+24:00', timeMax, '', null])(
  'rejects invalid or empty intervals starting at %s', start => {
    expect(() => googleCalendarProjection(calendar, read).project(busy([{ start, end: timeMax }]))).toThrow()
  })

it('requires the single bounded official success block and never echoes provider errors', () => {
  const job = googleCalendarProjection(calendar, read)
  const block = busy([]).content[0]
  let nested: unknown = 'PRIVATE'
  for (let i = 0; i < 16; i++) nested = [nested]
  for (const failed of [
    reply({ [calendar]: { busy: [], nested } }),
    text('PRIVATE'), text('prefix ' + block.text), text('x'.repeat(262145)),
    text('{"' + calendar + '":{"busy":[1],"busy":[]}}'),
    { content: [block, block] }, { content: [{ ...block, type: 'image' }] },
    { content: [block], structuredContent: {} }, { isError: true, content: [block] },
    busy(Array.from({ length: 2049 }, () => ({ start: timeMin, end: timeMax })))
  ]) expect(() => job.project(failed)).toThrow('Google Calendar projection unavailable')
})

it('rejects implicit calendars and times outside the Group or RFC 3339 range', () => {
  for (const id of ['', 'primary', resource, 'work@example.com\n']) {
    expect(() => googleCalendarProjection(id, read)).toThrow()
  }
  for (const input of [
    { start: 0, end: 14 * 86400000 + 1 }, { start: 1.5, end: 9 },
    { start: 253402300800000, end: 253402300800001 }
  ]) expect(() => googleCalendarProjection(calendar, { ...read, input })).toThrow()
})

it('projects only fixed create fields and returns only the confirmed event ID', () => {
  const job = create()
  expect(job.name).toBe('gcal_create_event')
  expect(job.arguments).toEqual({
    calendarId: calendar, summary: 'Planning', start: timeMin, end: timeMax,
    attendees: ['pat@example.com'], sendUpdates: 'none', timeZone: 'UTC'
  })
  expect(job.project(reply(event))).toEqual({ eventId: 'evt123' })
})

it('does not treat an uncertain, unrelated or altered event as a receipt', () => {
  const job = create()
  for (const change of [
    { id: '' }, { id: 'x'.repeat(257) }, { status: 'cancelled' }, { error: 'PRIVATE' },
    { organizer: { email: 'other@example.com' } }, { summary: 'Another event' },
    { start: { date: '2026-12-28' } }, { end: { dateTime: timeMin } },
    { recurrence: ['RRULE:FREQ=DAILY'] }, { attendeesOmitted: true },
    { attendees: [] }, { attendees: [{ email: 'other@example.com' }] }
  ]) expect(() => job.project(reply({ ...event, ...change }))).toThrow()
  expect(() => job.project(reply({ id: event.id }))).toThrow()
})

it('retains the authorized input even if the request or outbound arguments later change', () => {
  const input = { ...window, title: 'Planning', invitees: ['pat@example.com'] }
  const job = googleCalendarProjection(calendar, { ability: 'create_event', resource, input })
  if (job.name !== 'gcal_create_event') throw new Error('Unexpected calendar tool')
  input.invitees[0] = job.arguments.attendees[0] = 'other@example.com'
  expect(() => job.project(reply({ ...event, attendees: [{ email: 'other@example.com' }] }))).toThrow()
})
