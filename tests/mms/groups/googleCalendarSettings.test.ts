import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { InstalledExtensionRecord } from '../../../src/shared/extensions/types'
import { calendarSettings, type CalendarSettingsScope } from '../../../src/mms/groups/runtime/calendarSettings'
import { readGroupGoogleClient } from '../../../src/mms/groups/runtime/googleCalendarClient'
import { googleCalendarGrant } from '../../../src/mms/groups/runtime/googleCalendarGrant'
import { calendarResourceId } from '../../../src/mms/groups/runtime/isolatedSignIn'

// Keep the real operation journal, fixed descriptors and worker binding. Neither the
// OS picker nor any Google endpoint is contacted.
vi.mock('../../../src/mms/groups/runtime/googleCalendarClient', () => ({ readGroupGoogleClient: vi.fn() }))
vi.mock('../../../src/mms/groups/runtime/googleCalendarGrant', () => ({ googleCalendarGrant: vi.fn() }))

const groupId = 'a'.repeat(32)
const installationId = 'b'.repeat(64)
const isolatedProfileId = 'c'.repeat(64)
const roots: string[] = []
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture() {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('No network') }))
  const root = mkdtempSync(join(tmpdir(), 'group-google-settings-'))
  roots.push(root)
  const owner = new AbortController()
  const vault = new Map<string, string>()
  const record = {
    extensionId: 'mousse.google-calendar', version: '1.0.1', status: 'ready', trustTier: 'official',
    target: 'universal', generation: 1, sha256: '4f02fe4584e0bf7d08144de6ed6b08f3c8728ac266138d53cfc36d6beda0b7cc',
    source: { kind: 'registry', registryId: 'mousse-official' },
    manifest: { id: 'mousse.google-calendar', version: '1.0.1', publisher: 'mousse' }
  } as InstalledExtensionRecord
  let generation: string | undefined
  let client: string | undefined
  const read = vi.mocked(readGroupGoogleClient).mockImplementation(path => {
    if (path !== root) throw new Error('Wrong profile')
    return client
  })
  const provision = vi.fn(async (_signal: AbortSignal) => {
    client = 'synthetic-client'
    return true
  })
  const connect = vi.fn(async (signal: AbortSignal) => {
    signal.throwIfAborted()
    generation = randomUUID()
    return { generation, email: 'private@example.invalid' }
  })
  const revoke = vi.fn(async () => { generation = undefined })
  const send = vi.fn(() => new Response('{}'))
  vi.mocked(googleCalendarGrant).mockImplementation(options => ({
    read: () => generation ? { generation } : undefined, connect, revoke,
    session: saved => ({
      generation: saved, installationId, lifetime: options.lifetime,
      current: () => saved === generation && options.current(), matchesPrimary: () => false,
      async fetch(_url, _init, assertDispatchActive) {
        await Promise.resolve()
        assertDispatchActive?.()
        return send()
      }
    })
  }))
  const identity = { profileId: 'profile', groupId, owner: 'owner', nativeProfile: 'native',
    epoch: 'epoch', memberId: 'member', stay: 'stay' }
  const consume = vi.fn(() => true)
  const scope: CalendarSettingsScope = {
    identity, profileId: identity.profileId, groupId, ownerId: identity.owner, isolatedProfileId,
    profileRoot: root + '-ordinary', isolatedProfileRoot: root, lifetime: owner.signal, catalogue: [], servers: [],
    google: { record, installationId, isolatedProfileId, lifetime: owner.signal, current: () => !owner.signal.aborted },
    codec: {
      canEncrypt: () => true, osProtected: () => true,
      encrypt(text) {
        const key = randomBytes(32)
        vault.set(key.toString('hex'), text)
        return key
      },
      decrypt: key => vault.get(key.toString('hex')) ?? null
    },
    settings: { get: () => { throw new Error('No MCP settings') } } as CalendarSettingsScope['settings'],
    active: () => !owner.signal.aborted, consumeOwnerAction: consume, revoke: vi.fn(),
    provisionGoogleClient: provision, openExternal: async () => { throw new Error('No browser') }
  }
  const runtime = calendarSettings(scope)!
  const { handlers } = runtime
  const list = async () => (await handlers['groups.tools.list']({ groupId })).providers[0]
  const sign = (toolId: string, attemptId: string) => handlers['groups.tools.signIn']({ groupId, toolId, attemptId })
  const remove = (toolId: string) => handlers['groups.tools.remove']({ groupId, toolId, opId: 'remove' })
  return { runtime, scope, owner, connect, consume, provision, read, revoke, list, sign, remove, send }
}

it('keeps an unconfigured offer disabled without a picker and requires a reserved click before provisioning', async () => {
  const { scope, consume, list, provision, sign, connect, runtime } = fixture()
  expect(calendarSettings({ ...scope, provisionGoogleClient: undefined })).toBeUndefined()
  const { toolId, state } = await list()
  expect(state).toBe('needs_sign_in')
  expect(await runtime.personal().choices(scope.lifetime)).toEqual([])
  consume.mockReturnValueOnce(false)
  await expect(sign(toolId, 'denied')).rejects.toThrow()
  expect(provision).not.toHaveBeenCalled()
  expect(connect).not.toHaveBeenCalled()
  provision.mockResolvedValueOnce(false)
  await expect(sign(toolId, 'declined')).rejects.toThrow()
  await expect(sign(toolId, 'declined')).rejects.toThrow()
  expect(provision).toHaveBeenCalledTimes(1)
  expect(connect).not.toHaveBeenCalled()
  expect((await sign(toolId, 'approved')).state).toBe('ready')
  expect(provision).toHaveBeenCalledTimes(2)
  expect(connect).toHaveBeenCalledTimes(1)
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects late provisioning after cancellation and after owner invalidation', async () => {
  const { runtime, list, provision, sign, connect, owner } = fixture()
  const { toolId } = await list()
  provision.mockImplementationOnce(signal => new Promise(resolve =>
    signal.addEventListener('abort', () => resolve(true), { once: true })))
  const pending = expect(sign(toolId, 'cancelled')).rejects.toThrow()
  await runtime.handlers['groups.tools.cancel']({ groupId, attemptId: 'cancelled' })
  await pending
  provision.mockImplementationOnce(async () => { owner.abort(); return true })
  await expect(sign(toolId, 'late')).rejects.toThrow()
  expect(connect).not.toHaveBeenCalled()
  await expect(list()).rejects.toThrow()
})

it('passes the signed step check through to the last dispatch after token refresh', async () => {
  const { runtime, scope, list, sign, send } = fixture()
  await sign((await list()).toolId, 'approved')
  const [selected] = (await runtime.signIn.discover(installationId, scope.lifetime))!
  const work = runtime.work({ selected: vi.fn(), assertCurrent: vi.fn(), pause: vi.fn() }, selected)!
  const session = runtime.signIn.googleSession(work, scope.lifetime)!
  let allowed = true
  const check = vi.fn(() => { if (!allowed) throw new Error('Permission changed') })
  const url = 'https://www.googleapis.com/calendar/v3/freeBusy'
  const pending = session.fetch(url, { method: 'POST' }, check)
  allowed = false
  await expect(pending).rejects.toThrow('Permission changed')
  expect(check).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  await expect(session.fetch(url, { method: 'POST' })).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

it('binds only primary to this login and rejects changed pins, stale workers and replayed removals', async () => {
  const { runtime, scope, sign, list, remove, revoke, read } = fixture()
  const { toolId } = await list()
  await sign(toolId, 'first')
  const personal = runtime.personal()
  const rows = await personal.choices(scope.lifetime)
  const calendar = calendarResourceId(isolatedProfileId, installationId, 'primary')
  expect(rows).toHaveLength(1)
  expect(rows[0].id).toBe(calendar)
  expect(Object.keys(rows[0].tools!).sort()).toEqual(['create_event', 'free_busy'])
  expect(JSON.stringify(rows)).not.toContain('private@example.invalid')
  expect(personal.installation(calendar).providerCalendarId).toBe('primary')
  const selected = (await runtime.signIn.discover(installationId, scope.lifetime))![0]
  const bindings = { selected: vi.fn(), assertCurrent: vi.fn(), pause: vi.fn() }
  expect(runtime.work(bindings, { ...selected, calendar: 'other' })).toBeUndefined()
  expect(runtime.work(bindings, { ...selected, pin: { ...selected.pin, schemaDigest: 'changed' } })).toBeUndefined()
  const work = runtime.work(bindings, selected)!
  const session = runtime.signIn.googleSession(work, scope.lifetime)!
  expect(session.current()).toBe(true)
  await remove(toolId)
  expect(session.current()).toBe(false)
  expect(personal.lifetime.aborted).toBe(true)
  await sign(toolId, 'second')
  expect(runtime.work(bindings, selected)).toBeUndefined()
  await remove(toolId)
  expect(revoke).toHaveBeenCalledTimes(1)
  expect((await list()).state).toBe('ready')
  read.mockReturnValue('changed-client')
  expect(await runtime.signIn.discover(installationId, scope.lifetime)).toBeUndefined()
  read.mockReturnValue('synthetic-client')
  expect(await runtime.signIn.discover(installationId, scope.lifetime)).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
})
