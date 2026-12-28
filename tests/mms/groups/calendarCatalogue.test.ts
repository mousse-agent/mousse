import { expect, it, vi } from 'vitest'
import type { McpServerConfig } from '../../../src/shared/integrations'
import { mcpConfigRevision } from '../../../src/mms/integrations/mcp/connectionKey'
import { createCalendarCatalogue } from '../../../src/mms/groups/runtime/calendarCatalogue'
import type { CalendarJobs } from '../../../src/mms/groups/runtime/calendarWorker'
import type { CalendarInstallations } from '../../../src/mms/groups/runtime/calendarHost'

const identity = {
  profileId: 'desktop', groupId: 'group', nativeProfile: 'native', owner: 'owner',
  epoch: 'epoch', memberId: 'member', stay: 'stay'
}

function fixture() {
  const daemon = new AbortController()
  const grant = new AbortController()
  const server: McpServerConfig = {
    id: 'managed', installationId: 'managed', profileId: 'isolated', managed: true,
    source: 'mousse', scope: 'global', status: 'configured', name: 'Calendar',
    transport: 'http', url: 'https://calendar.example.invalid/mcp', authMode: 'oauth'
  }
  server.configRevision = mcpConfigRevision(server)
  const entry: NonNullable<ReturnType<CalendarInstallations>> = {
    profileId: identity.profileId, groupId: identity.groupId, ownerId: identity.owner,
    isolatedProfileId: 'isolated', lifetime: grant.signal, active: () => true, servers: [server],
    catalogue: [{ installationId: 'managed', issuer: 'https://auth.example.invalid',
      calendars: [{ providerCalendarId: 'only', name: 'Work' }],
      tools: [{ toolName: 'busy', kind: 'free_busy' }] }]
  }
  const source = vi.fn<CalendarInstallations>(() => entry)
  const catalogue = createCalendarCatalogue(source, daemon.signal)
  const jobs = vi.fn<CalendarJobs>()
  const resolve = catalogue.guard(jobs)
  const run = () => resolve(identity.profileId, identity.groupId, 'request', new AbortController().signal)
  return { daemon, grant, entry, server, source, jobs, run, open: () => catalogue.installations(identity), catalogue }
}

it('does not claim a job or synthesize a provider without an authenticated installation', async () => {
  const { jobs } = fixture()
  const missing = createCalendarCatalogue(undefined, new AbortController().signal)
  expect(missing.installations(identity)).toBeUndefined()
  expect(await missing.guard(jobs)('desktop', 'group', 'request', new AbortController().signal)).toBeUndefined()
  expect(jobs).not.toHaveBeenCalled()
})

it('accepts the first verified job only if its owner bound the exact installation during lookup', async () => {
  const { jobs, open, run } = fixture()
  const job = { identity, selection: { pin: { profileId: 'isolated' } } } as NonNullable<Awaited<ReturnType<CalendarJobs>>>
  jobs.mockResolvedValueOnce(job)
  expect(await run()).toBeUndefined()
  jobs.mockImplementationOnce(async () => {
    expect(open()).toBeDefined()
    return job
  })
  expect(await run()).toBe(job)
})

it.each(['ordinary', 'extension', 'headers', 'revision', 'issuer'])('refuses a foreign or unverified provider (%s)', reason => {
  const { server, entry, open } = fixture()
  if (reason === 'ordinary') server.profileId = identity.profileId
  if (reason === 'extension') server.source = 'extension'
  if (reason === 'headers') server.headers = { 'X-Unapproved': 'synthetic' }
  if (reason === 'revision') server.configRevision = 'unverified'
  if (reason === 'issuer') entry.catalogue[0].issuer = 'https://auth.example.invalid/other'
  expect(open()).toBeUndefined()
})

it('revokes changed descriptors without accepting the old grant again', () => {
  const { entry, open, source } = fixture()
  const initial = open()!
  expect(open()).toBe(initial)
  entry.catalogue[0].calendars[0].providerCalendarId = 'changed'
  expect(initial.active('desktop', 'group', 'isolated')).toBe(false)
  expect(initial.lifetime.aborted).toBe(true)
  entry.catalogue[0].calendars[0].providerCalendarId = 'only'
  expect(open()).toBeUndefined()
  source.mockReturnValue({ ...entry, lifetime: new AbortController().signal })
  expect(open()?.lifetime.aborted).toBe(false)
})

it('does not transfer an installation to a replacement membership stay', () => {
  const { open, catalogue } = fixture()
  const initial = open()!
  expect(catalogue.installations({ ...identity, stay: 'replacement' })).toBeUndefined()
  expect(initial.lifetime.aborted).toBe(true)
})

it.each(['shutdown', 'revocation', 'replacement', 'stale identity', 'current'])(
  'fences pending job resolution on %s', async reason => {
    const { daemon, grant, open, jobs, run, source, entry } = fixture()
    const initial = open()!
    const job = {
      identity: { ...identity, epoch: reason === 'stale identity' ? 'old' : identity.epoch },
      selection: { pin: { profileId: 'isolated' } }
    } as NonNullable<Awaited<ReturnType<CalendarJobs>>>
    let finish!: () => void
    jobs.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(job) }))
    const result = run()
    if (reason === 'shutdown') daemon.abort()
    if (reason === 'revocation') grant.abort()
    if (reason === 'replacement') {
      source.mockReturnValue({ ...entry, lifetime: new AbortController().signal })
      expect(open()).not.toBe(initial)
    }
    finish()
    expect(await result).toBe(reason === 'current' ? job : undefined)
    expect(jobs.mock.calls[0][3].aborted).toBe(!['current', 'stale identity'].includes(reason))
  }
)
