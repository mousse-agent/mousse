import { expect, it, vi } from 'vitest'
import { googleCalendarApi } from '../../../../src/mms/groups/abilities/googleCalendarApi'

const id = 'primary'
const owner = 'owner@example.com'
const resource = 'a'.repeat(64)
const timeMin = '2026-12-28T08:00:00.000Z'
const timeMax = '2026-12-28T09:00:00.000Z'
const interval = { start: Date.parse(timeMin), end: Date.parse(timeMax) }
const busy = { start: timeMin, end: timeMax, title: 'PRIVATE' }
const response = {
  kind: 'calendar#freeBusy', timeMin, timeMax,
  calendars: { [id]: { busy: [busy] } }
}
const event = {
  kind: 'calendar#event', status: 'confirmed', summary: 'Planning', id: 'event1',
  start: { dateTime: timeMin }, end: { dateTime: timeMax },
  organizer: { email: owner, self: true }, attendees: [{ email: 'guest@example.com' }], location: 'PRIVATE'
}
const headers = { 'content-type': 'application/json; charset=UTF-8' }
const json = (value: unknown) => new Response(JSON.stringify(value), { headers })

function fixture() {
  const lifetime = new AbortController()
  const caller = new AbortController()
  const selection = { installationId: 'approved', generation: 'v1', calendar: resource, providerCalendarId: id }
  const session = {
    installationId: 'approved', generation: 'v1', lifetime: lifetime.signal,
    current: vi.fn(() => true),
    matchesPrimary: (email: string) => email === owner,
    fetch: vi.fn(async (_url: string, _init: RequestInit) => json(response))
  }
  const read = () => googleCalendarApi(session, selection, {
    ability: 'free_busy', resource, input: interval
  }, caller.signal)
  const create = () => googleCalendarApi(session, selection, {
    ability: 'create_event', resource, input: { ...interval, title: 'Planning', invitees: ['guest@example.com'] }
  }, caller.signal)
  return { lifetime, caller, selection, session, read, create }
}

it('uses one dedicated POST for the selected calendar and minimizes the answer', async () => {
  const { read, session } = fixture()
  await expect(read()).resolves.toEqual({ busy: [interval] })
  expect(session.fetch).toHaveBeenCalledTimes(1)
  const [url, init] = session.fetch.mock.calls[0]
  expect(url).toBe('https://www.googleapis.com/calendar/v3/freeBusy')
  expect(init).toEqual({
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: expect.any(AbortSignal), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeMin, timeMax, timeZone: 'UTC', items: [{ id }] })
  })
})

it.each(['installation', 'generation', 'resource', 'calendar', 'revoked', 'cancelled'])(
  'does not contact a provider with invalid authority (%s)', async reason => {
    const { selection, session, create, caller } = fixture()
    if (reason === 'installation') session.installationId = 'different'
    if (reason === 'generation') selection.generation = 'old'
    if (reason === 'resource') selection.calendar = 'different'
    if (reason === 'calendar') selection.providerCalendarId = owner
    if (reason === 'revoked') session.current.mockReturnValue(false)
    if (reason === 'cancelled') caller.abort()
    await expect(create()).rejects.toThrow()
    expect(session.fetch).not.toHaveBeenCalled()
  })

it.each(['revoked', 'rotated', 'selection', 'caller', 'lifetime'])(
  'drops an otherwise valid reply when authorization changes during the call (%s)', async reason => {
    const { session, selection, lifetime, caller, read } = fixture()
    session.fetch.mockImplementationOnce(async () => {
      if (reason === 'revoked') session.current.mockReturnValue(false)
      if (reason === 'rotated') session.generation = 'new'
      if (reason === 'selection') selection.providerCalendarId = 'other@example.com'
      if (reason === 'caller') caller.abort()
      if (reason === 'lifetime') lifetime.abort()
      return json(response)
    })
    await expect(read()).rejects.toThrow()
    expect(session.fetch).toHaveBeenCalledTimes(1)
  })

it('rejects failed or mismatched reads and permits a separately requested fresh read', async () => {
  const { read, session } = fixture()
  for (const invalid of [
    new Response('PRIVATE', { status: 403 }), new Response(null, { status: 307 }),
    new Response(JSON.stringify(response)), json({ ...response, timeMin: timeMax }),
    json({ ...response, calendars: { 'other@example.com': { busy: [] } } }),
    json({ ...response, groups: { team: { errors: ['PRIVATE'] } } }),
    json({ ...response, error: 'PRIVATE' }),
    new Response(JSON.stringify(response).replace('"calendars":', '"calendars":{},"calendars":'), { headers }),
    new Response(JSON.stringify(response), { headers: { ...headers, 'content-length': '262145' } })
  ]) {
    session.fetch.mockResolvedValueOnce(invalid)
    await expect(read()).rejects.toThrow('Google Calendar unavailable')
  }
  await expect(read()).resolves.toEqual({ busy: [interval] })
})

it('cancels a streamed body that exceeds the cap even without a declared length', async () => {
  const { read, session } = fixture()
  const cancel = vi.fn()
  session.fetch.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(262144))
      controller.enqueue(new Uint8Array(1))
    },
    cancel
  }), { headers }))
  await expect(read()).rejects.toThrow()
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('ends a pending body read immediately when the dedicated grant closes', async () => {
  const { read, session, lifetime } = fixture()
  const cancel = vi.fn()
  session.fetch.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    pull() { lifetime.abort() },
    cancel
  }, { highWaterMark: 0 }), { headers }))
  await expect(read()).rejects.toThrow('Google Calendar unavailable')
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('accepts equivalent UTC notation without rounding a changed time bound', async () => {
  const { read, session } = fixture()
  session.fetch.mockResolvedValueOnce(json({ ...response, timeMin: '2026-12-28T08:00:00.001Z' }))
  await expect(read()).rejects.toThrow()
  session.fetch.mockResolvedValueOnce(json({ ...response, timeMin: '2026-12-28T08:00:00+00:00' }))
  await expect(read()).resolves.toEqual({ busy: [interval] })
})

it('sends exactly the approved event without notifications and exposes only its ID', async () => {
  const { create, session } = fixture()
  session.fetch.mockResolvedValueOnce(json(event))
  await expect(create()).resolves.toEqual({ eventId: 'event1' })
  const [url, init] = session.fetch.mock.calls[0]
  expect(url).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
  expect(JSON.parse(String(init.body))).toEqual({
    summary: 'Planning', start: { dateTime: timeMin, timeZone: 'UTC' },
    end: { dateTime: timeMax, timeZone: 'UTC' }, attendees: [{ email: 'guest@example.com' }]
  })
  expect(session.fetch).toHaveBeenCalledTimes(1)
})

it.each([{ email: owner }, { email: owner, self: false }, { email: 'other@example.com', self: true }])(
  'requires both self and the dedicated primary account on creation (%j)', async organizer => {
    const { create, session } = fixture()
    session.fetch.mockResolvedValueOnce(json({ ...event, organizer }))
    await expect(create()).rejects.toThrow('Google Calendar unavailable')
    expect(session.fetch).toHaveBeenCalledTimes(1)
  })

it.each(['disconnect', 'expired', 'timeout', 'server', 'wrong-event', 'revoked'])(
  'leaves a create uncertain without retry or provider details (%s)', async reason => {
    const { create, session, lifetime } = fixture()
    session.fetch.mockImplementationOnce(async () => {
      if (reason === 'disconnect') throw new Error('PRIVATE')
      if (reason === 'expired') return new Response(null, { status: 401 })
      if (reason === 'timeout') return new Response(null, { status: 408 })
      if (reason === 'server') return new Response(null, { status: 503 })
      if (reason === 'revoked') lifetime.abort()
      return json(reason === 'wrong-event' ? { ...event, summary: 'PRIVATE' } : event)
    })
    await expect(create()).rejects.toThrow('Google Calendar unavailable')
    expect(session.fetch).toHaveBeenCalledTimes(1)
  })
