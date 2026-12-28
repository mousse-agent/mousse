import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { mcpCalendar, type Fence } from '../../../src/mms/groups/abilities'
import type { GoogleCalendarOffer } from '../../../src/mms/groups/runtime/calendarCatalogue'
import { googleCalendarTool } from '../../../src/mms/groups/runtime/googleCalendarTools'
import { calendarResourceId } from '../../../src/mms/groups/runtime/isolatedSignIn'
import { provisionIsolatedTools, type IsolatedToolScope } from '../../../src/mms/groups/runtime/isolatedTools'

const timeMin = '2026-12-28T08:00:00.000Z'
const timeMax = '2026-12-28T09:00:00.000Z'
const interval = { start: Date.parse(timeMin), end: Date.parse(timeMax) }
const fence: Fence = {
  group: 'group', requestId: 'request', step: 'step', audienceVersion: 1, sourceVersion: 's', rightsVersion: 'r',
  route: { do: 'go', place: 'room', readers: ['owner'], botIds: ['bot'] }
}

function setup(kind: 'free_busy' | 'create_event' = 'free_busy') {
  const install = new AbortController()
  const grant = new AbortController()
  const id = 'mousse.google-calendar'
  const google: GoogleCalendarOffer = {
    isolatedProfileId: 'isolated', installationId: 'installation', lifetime: install.signal,
    current: () => !install.signal.aborted,
    record: {
      extensionId: id, version: '1.0.1', generation: 1, status: 'ready', trustTier: 'official',
      sha256: 'a'.repeat(64), manifest: { id, version: '1.0.1' }
    } as GoogleCalendarOffer['record']
  }
  const { server, pin, tool } = googleCalendarTool(google, kind, 'first')
  const calendar = calendarResourceId(google.isolatedProfileId, google.installationId, 'primary')
  const approval = { calendar, pin, server, providerCalendarId: 'primary' }
  const state = { allowed: true, beforePost() {}, afterPost() {} }
  const post = vi.fn(async (_url: string, _init: RequestInit) => {
    state.afterPost()
    const data = kind === 'free_busy' ? {
      kind: 'calendar#freeBusy', timeMin, timeMax,
      calendars: { primary: { busy: [{ start: timeMin, end: timeMax, summary: 'Private' }] } }
    } : {
      kind: 'calendar#event', id: 'event', summary: 'Meet', status: 'confirmed',
      start: { dateTime: timeMin }, end: { dateTime: timeMax }, organizer: { self: true, email: 'me@example.org' }
    }
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
  })
  const session = {
    generation: 'first', installationId: google.installationId, lifetime: grant.signal,
    current: () => !grant.signal.aborted, matchesPrimary: (email: string) => email === 'me@example.org',
    async fetch(url: string, init: RequestInit, check?: () => void) {
      state.beforePost()
      check?.()
      return post(url, init)
    }
  }
  const mcp = vi.fn(() => { throw new Error('No MCP connection') })
  const scope: IsolatedToolScope = {
    google, approvals: [approval], profileId: 'owner', groupId: 'group', isolatedProfileId: google.isolatedProfileId,
    isolatedProfileRoot: resolve('synthetic'), settings: {} as IsolatedToolScope['settings'],
    lifetime: new AbortController().signal, active: () => true,
    signIn: { session: mcp, googleSession: () => session } as unknown as IsolatedToolScope['signIn'],
    bindings: {
      selected: () => state.allowed ? pin : undefined,
      assertCurrent: () => { if (!state.allowed) throw new Error('Revoked') },
      pause: () => { state.allowed = false }
    }
  }
  async function open() {
    const tools = await provisionIsolatedTools(scope)
    if (!tools) throw new Error('Expected a provisioned worker')
    const work = mcpCalendar(tools.manager, tools.bindings)
    const caller = new AbortController()
    return {
      tools, caller,
      read: () => work.busy(fence, calendar, interval, caller.signal),
      create: () => work.create(fence, calendar, { ...interval, title: 'Meet', invitees: [] }, caller.signal)
    }
  }
  return { install, grant, google, approval, tool, session, scope, state, open, post, mcp }
}

it('uses the approved primary resource with only its fixed descriptor and minimized result', async () => {
  const { open, post, mcp, tool } = setup()
  const { tools, read } = await open()
  expect(tools.manager.lookupTool(tool.providerName)).toEqual(tool)
  expect(tools.manager.lookupTool('other')).toBeUndefined()
  await expect(read()).resolves.toEqual([interval])
  expect(post).toHaveBeenCalledTimes(1)
  const [url, init] = post.mock.calls[0]
  expect(url).toBe('https://www.googleapis.com/calendar/v3/freeBusy')
  expect(JSON.parse(String(init.body))).toEqual({ timeMin, timeMax, timeZone: 'UTC', items: [{ id: 'primary' }] })
  expect(mcp).not.toHaveBeenCalled()
  await tools.close()
  await expect(read()).rejects.toThrow()
  expect(post).toHaveBeenCalledTimes(1)
})

it.each(['resource', 'provider', 'pin', 'grant', 'install', 'artifact', 'profile', 'server', 'extra', 'missing'])(
  'rejects an unbound selection before dispatch (%s)', async reason => {
    const { scope, approval, google, session, mcp, post } = setup()
    if (reason === 'resource') approval.calendar = 'primary'
    if (reason === 'provider') approval.providerCalendarId = 'other@example.org'
    if (reason === 'pin') approval.pin.outputDigest = 'b'.repeat(64)
    if (reason === 'grant') session.generation = 'second'
    if (reason === 'install') session.installationId = 'other'
    if (reason === 'artifact') google.record.generation++
    if (reason === 'profile') scope.isolatedProfileId = 'other'
    if (reason === 'server') approval.server.command = 'unapproved'
    if (reason === 'extra') scope.approvals = [approval, approval]
    if (reason === 'missing') delete scope.google
    await expect(provisionIsolatedTools(scope)).resolves.toBeUndefined()
    expect(post).not.toHaveBeenCalled()
    expect(mcp).not.toHaveBeenCalled()
  })

it.each(['pin', 'actor', 'request', 'fence'])('rejects a mismatched direct worker call (%s)', async reason => {
  const { open, approval, post } = setup()
  const { tools, caller } = await open()
  const { calendar, pin } = approval
  const expected = {
    ...pin, grantId: reason === 'pin' ? 'other' : pin.grantId,
    assertDispatchActive() {
      if (reason !== 'fence') tools.bindings.assertCurrent(fence, 'free_busy', calendar, pin)
    }
  }
  await expect(tools.manager.callTool(pin.providerName, { calendarId: calendar, ...interval },
    undefined, caller.signal, {
      kind: 'agent', agentType: 'mousse', runId: reason === 'request' ? 'other' : fence.requestId,
      mcpServerIds: [pin.installationId], mcpToolIds: reason === 'actor' ? [] : [pin.providerName]
    }, expected, { signIn: false })).rejects.toThrow()
  expect(post).not.toHaveBeenCalled()
})

it('checks signed rights after refresh and before creating an event', async () => {
  const { state, open, post } = setup('create_event')
  const { create } = await open()
  state.beforePost = () => { state.allowed = false }
  await expect(create()).rejects.toThrow()
  expect(state.allowed).toBe(false)
  expect(post).not.toHaveBeenCalled()
})

it.each(['permission', 'generation', 'grant', 'artifact', 'cancel'])(
  'drops stale reads when the worker loses authority (%s)', async reason => {
    const { state, open, post, session, install, grant } = setup()
    const { read, caller } = await open()
    state.afterPost = () => {
      if (reason === 'permission') state.allowed = false
      if (reason === 'generation') session.generation = 'next'
      if (reason === 'grant') grant.abort()
      if (reason === 'artifact') install.abort()
      if (reason === 'cancel') caller.abort()
    }
    await expect(read()).rejects.toThrow()
    expect(post).toHaveBeenCalledTimes(1)
  })

it('allows a fresh read after provider failure without retrying the failed request', async () => {
  const { open, post } = setup()
  const { read } = await open()
  post.mockRejectedValueOnce(new Error('private'))
  await expect(read()).rejects.toThrow('Google Calendar unavailable')
  expect(post).toHaveBeenCalledTimes(1)
  await expect(read()).resolves.toEqual([interval])
  expect(post).toHaveBeenCalledTimes(2)
})

it.each([true, false])('dispatches creation once even with a lost response (lost=%s)', async lost => {
  const { open, post, mcp } = setup('create_event')
  const { create } = await open()
  if (lost) post.mockRejectedValueOnce(new Error('private'))
  if (lost) await expect(create()).rejects.toThrow('Google Calendar unavailable')
  else await expect(create()).resolves.toEqual({ eventId: 'event' })
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0]).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none')
  expect(mcp).not.toHaveBeenCalled()
})
