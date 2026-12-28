import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { McpServerConfig } from '../../../src/shared/integrations'
import { calendarSettings, type CalendarSettingsScope } from '../../../src/mms/groups/runtime/calendarSettings'
import { mcpConfigRevision } from '../../../src/mms/integrations/mcp/connectionKey'
import { authorizeMcpOAuth } from '../../../src/mms/integrations/mcp/McpOAuthProvider'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { managedCalendarOwner } from '../../../src/mms/groups/runtime/managedCalendar'
import * as codecs from '../../../src/mms/providers/secretCodec'
import { createDaemonOwner } from '../../../src/cli/daemonOwner'
import type { MmsOptions } from '../../../src/mms/MmsOptions'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { INTEGRATION_CAPABILITY } from '../../../src/shared/integrationPlatform'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import { registerIntegrationMethods, type IntegrationDomainServices } from '../../../src/mms/integrations/registerMethods'

const create = vi.hoisted(() => vi.fn(async (_options: MmsOptions) => ({ providerAuth: { async init() {} } })))
vi.mock('../../../src/mms/MousseMainService', () => ({ MousseMainService: { create } }))
import { admissionOps } from '../../../src/mms/groups/runtime/livePersonal'
import { personalManagement } from '../../../src/mms/groups/runtime/personalManagement'

// Keep the actual scoped provider, vault boundary, operation files and cancellation signals.
// Neither the OAuth browser callback nor MCP discovery may contact a server.
vi.mock('../../../src/mms/integrations/mcp/McpOAuthProvider', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/mms/integrations/mcp/McpOAuthProvider')>(),
  authorizeMcpOAuth: vi.fn()
}))
const listTools = vi.hoisted(() => vi.fn(async (_id: string, _project: undefined, _signal: AbortSignal): Promise<unknown[]> => []))
vi.mock('../../../src/mms/groups/runtime/isolatedTools', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/mms/groups/runtime/isolatedTools')>(),
  calendarManager: () => ({ listTools, shutdown: async () => {} })
}))

const groupId = 'a'.repeat(32)
const temporary: string[] = []
function checkpoint() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'group-calendar-'))
  temporary.push(root)
  const vault = new Map<string, string>()
  const installationId = 'managed'
  const server: McpServerConfig = {
    id: installationId, installationId, profileId: 'isolated', managed: true,
    source: 'mousse', scope: 'global', status: 'configured', name: 'Calendar',
    transport: 'http', url: 'https://calendar.example.invalid/mcp', authMode: 'oauth'
  }
  server.configRevision = mcpConfigRevision(server)
  const owner = new AbortController()
  const scope: CalendarSettingsScope = {
    profileId: 'profile', ownerId: 'owner', groupId, isolatedProfileId: 'isolated',
    isolatedProfileRoot: root, servers: [server], lifetime: owner.signal,
    catalogue: [{ installationId, issuer: 'https://auth.example.invalid',
      calendars: [{ providerCalendarId: 'private', name: 'Work' }],
      tools: [{ toolName: 'availability', kind: 'free_busy' }] }],
    settings: { get: () => ({ integrations: { mcp: { enabled: true, enableForAgents: { mousse: true },
      enabledServers: [installationId] } } }) } as CalendarSettingsScope['settings'],
    codec: {
      canEncrypt: () => true, osProtected: () => true,
      encrypt(text) {
        const key = randomBytes(32)
        vault.set(key.toString('hex'), text)
        return key
      },
      decrypt: key => vault.get(key.toString('hex')) ?? null
    },
    active: () => !owner.signal.aborted, consumeOwnerAction: () => true,
    revoke: vi.fn(), openExternal: async () => { throw new Error('No browser') }
  }
  const callback = vi.fn(async (_signal: AbortSignal) => {})
  vi.mocked(authorizeMcpOAuth).mockImplementation(async (provider, options) => {
    await callback(options.signal!)
    await provider.saveTokens({ token_type: 'Bearer', access_token: 'synthetic', expires_in: 60 })
    return provider
  })
  function open() {
    const runtime = calendarSettings(scope)!
    const { handlers } = runtime
    const list = async () => (await handlers['groups.tools.list']({ groupId })).providers[0]
    return { ...runtime, list,
      sign: (toolId: string, attemptId: string) => handlers['groups.tools.signIn']({ groupId, toolId, attemptId }),
      cancel: (attemptId: string) => handlers['groups.tools.cancel']({ groupId, attemptId }),
      remove: (toolId: string) => handlers['groups.tools.remove']({ groupId, toolId, opId: 'remove' }) }
  }
  return { scope, owner, callback, open, ...open() }
}

it('binds only watched owner choices, retains exact saved pins and invalidates old reads on removal', async () => {
  const { scope, callback, close } = fixture()
  close()
  scope.ownerId = '1'.repeat(64)
  const memberId = '2'.repeat(32), botId = '3'.repeat(32)
  const identity = { groupId, ownerId: scope.ownerId, profileId: '4'.repeat(32),
    epoch: '5'.repeat(64), actor: { memberId, stay: memberId } }
  const profile = join(scope.isolatedProfileRoot, 'ordinary')
  const groups = new GroupService(scope.profileId, profile, vi.fn(), () => undefined)
  const binding = vi.spyOn(groups, 'bindCalendarOwner')
  const codec = vi.spyOn(codecs, 'createSecretCodec').mockReturnValue({ ...scope.codec, plainAtRest: true })
  vi.stubEnv('MOUSSE_HOME', scope.isolatedProfileRoot)
  const globals = { homeDir: '', mode: 'text' as const }
  await createDaemonOwner(globals, { start: false })
  await createDaemonOwner(globals, { start: false, calendarInstallations: () => scope })
  const calendarOwner = managedCalendarOwner(scope.isolatedProfileRoot, profile, scope.profileId,
    create.mock.calls[1][0].groupCalendarOwner!)
  const reader = { profileId: scope.profileId, groupId, nativeProfile: identity.profileId, owner: scope.ownerId,
    epoch: identity.epoch, ...identity.actor }
  expect(create.mock.calls[0][0].groupCalendarOwner!(reader)).toBeUndefined()
  expect(calendarOwner(reader)).toBeUndefined()
  codec.mockReturnValue(scope.codec)
  const managed = calendarOwner(reader)!
  expect(managed.settings).not.toBe(scope.settings)
  expect(managed.settings.get().integrations.mcp).toMatchObject({
    enabledServers: ['managed'], enableForMainAgent: false, enableForAgents: { mousse: true }
  })
  const session = { over: false }
  const saved: { id: string; digest: string }[] = []
  const observe = vi.fn((_input: unknown) => ({ paused: false }))
  const native = async (op: string, input: unknown) => {
    if (op === 'groups.owner.tools.observe') return observe(input)
    if (op === 'groups.owner.session') return structuredClone(identity)
    if (op === 'groups.personal.list') return { groupId, current: true, owner: memberId,
      groupOwner: memberId, members: [identity.actor], roles: [], rolesVersion: 1, joined: [], snapshotId: '6'.repeat(64) }
    if (op === 'groups.rights.read') return { groupId, botId, personal: true, canEdit: true,
      groupOwner: '7'.repeat(32), set: true, version: 1, about: 'Hello', agreements: [], skills: [],
      abilities: [{ abilityId: 'free_busy', kind: 'read', version: 1, to: [],
        scope: saved.map(({ id }) => ({ id, on: true })), tools: saved }] }
    throw new Error(op)
  }
  Object.assign(groups, { session, clientRequest: native, watches: new Map([[groupId, {
    session, watchId: 'watch', revision: 1, windows: new Set([1])
  }]]) })
  groups.setPersonalProfile({
    chat: { list: () => ({ bots: [] }) }, calendarOwner,
    choices: async () => ({ skills: [], calendars: [], enabled: ['answer'] })
  })
  async function open(ownerTools = true) {
    const owner = await groups.liveOwner(groupId, { still: () => true, rights: true, ownerTools,
      personalOps: [...admissionOps, 'groups.rights.read', 'groups.rights.save'] }, scope.lifetime)
    const handlers = personalManagement(scope.profileId, groupId, owner!.port, {})
    return () => handlers['groups.rights.read']!({ groupId, botId })
  }
  await open(false)
  expect(groups.hasCalendarOwner()).toBe(false)
  const offline = await open()
  expect((await offline()).abilities[0].scope).toEqual([])
  expect(observe).not.toHaveBeenCalled()
  expect(callback).not.toHaveBeenCalled()
  const tools = groups.calendarOwner(groupId)!
  const { toolId } = (await tools['groups.tools.list']({ groupId })).providers[0]
  const domains = new DomainHandlerRegistry()
  const methods = ['groups.tools.signIn', 'groups.tools.remove', 'groups.tools.list'] as const
  let ready = false
  registerGroupMethods(domains, async () => groups, undefined, undefined, undefined, {
    methods, available: async () => ready ? methods : [], subscribe: () => () => {},
    resolve: async () => { ready = true; return tools }
  })
  registerIntegrationMethods(domains, async profileId => ({ profileId } as IntegrationDomainServices))
  const emit = vi.fn(async (_type: string, data: unknown) => {
    const { attemptId } = data as { attemptId: string }
    const ack = { attemptId, opened: true }
    const other = { ...context, connection: { ...context.connection!, id: 'other' } }
    await expect(domains.dispatch(other, 'mcp.authBrowserResult', ack)).rejects.toThrow()
    await domains.dispatch(context, 'mcp.authBrowserResult', ack)
    await expect(domains.dispatch(context, 'mcp.authBrowserResult', ack)).rejects.toThrow()
  })
  const context = { connection: {
    id: 'desktop', clientType: 'gui', binding: { profileId: scope.profileId, epoch: 1 },
    capabilities: new Set([CHAT_CAPABILITY, INTEGRATION_CAPABILITY]),
    lifetime: new AbortController().signal, emitConnectionEvent: emit
  } } as HandlerContext
  vi.spyOn(groups, 'capabilities').mockResolvedValue([])
  await expect(domains.dispatch(context, 'groups.features', { groupId })).resolves.toEqual({ methods })
  callback.mockImplementation(async () => managed.openExternal('https://auth.example.invalid/consent'))
  const connect = (attemptId: string) => domains.dispatch(context, 'groups.tools.signIn', { groupId, toolId, attemptId })
  await expect(tools['groups.tools.signIn']({ groupId, toolId, attemptId: 'direct' })).rejects.toThrow()
  expect(callback).not.toHaveBeenCalled()
  const times = { start: { type: 'integer' }, end: { type: 'integer' } }
  const descriptor = { installationId: 'managed', toolName: 'availability', providerName: 'available',
    profileId: 'isolated', configRevision: scope.servers[0].configRevision,
    inputSchema: { type: 'object', properties: { ...times, calendarId: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { busy: { type: 'array', items: { properties: times } } } } }
  listTools.mockResolvedValue([descriptor])
  await connect('login')
  expect(emit).toHaveBeenCalledOnce()
  await expect(offline()).rejects.toThrow()
  const read = await open()
  const resource = (await read()).abilities[0].scope![0]
  expect(resource).toMatchObject({ name: 'Work', on: false, tool: { name: 'availability' } })
  expect(resource.id).toMatch(/^[a-f0-9]{64}$/)
  saved.push({ id: resource.id, digest: resource.tool!.digest })
  expect(observe).toHaveBeenCalledWith({ groupId, botId, abilityId: 'free_busy', resourceId: resource.id,
    digest: resource.tool!.digest, isolatedProfileId: 'isolated', installationId: 'managed', providerCalendarId: 'private' })
  observe.mockReturnValueOnce({ paused: true })
  expect((await read()).abilities[0].paused).toBe('changed')
  const login = binding.mock.results[0].value!.signIn
  const [selection] = (await login.discover('managed', scope.lifetime))!
  expect(selection.digest).toEqual(resource.tool!.digest)
  const grants = { selected: () => selection.pin, assertCurrent() {}, pause() {} }
  expect(groups.calendarWork({ ...reader, epoch: 'wrong' }, grants, selection)).toBeUndefined()
  const work = groups.calendarWork(reader, grants, selection)!
  expect(work.signIn).toBe(login)
  expect(work.settings).toBe(managed.settings)
  const transport = await work.signIn.session(work, work.approvals[0].server, work.approvals, work.lifetime)
  expect(transport?.lifetime.aborted).toBe(false)
  expect((await read()).abilities[0].scope![0]).toEqual({ ...resource, on: true })
  listTools.mockResolvedValueOnce([{ ...descriptor, providerName: 'replaced' }])
  expect((await read()).abilities[0].paused).toBe('changed')
  const started = checkpoint(), finish = checkpoint()
  listTools.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return [descriptor] })
  const late = expect(read()).rejects.toThrow()
  await started.promise
  await domains.dispatch(context, 'groups.tools.remove', { groupId, toolId, opId: 'remove' })
  expect(work.lifetime.aborted).toBe(true)
  expect(transport?.lifetime.aborted).toBe(true)
  finish.resolve()
  await late
  expect(scope.revoke).not.toHaveBeenCalled()
  const removed = await open()
  expect((await removed()).abilities[0].paused).toBe('changed')
  await connect('replacement')
  const replacement = await open()
  const stale = groups.calendarWork(reader, grants, selection)!
  expect(await stale.signIn.session(stale, stale.approvals[0].server, stale.approvals, stale.lifetime)).toBeUndefined()
  const after = (await replacement()).abilities[0]
  expect(after.paused).toBe('changed')
  expect(after.scope![0].id).toEqual(resource.id)
  expect(after.scope![0].tool!.digest).not.toBe(resource.tool!.digest)
  identity.epoch = '8'.repeat(64)
  await expect(replacement()).rejects.toThrow()
  expect(groups.hasCalendarOwner()).toBe(false)
  // The old catalogue may still be in the provider's cache during login handover.
  await open()
  expect(groups.hasCalendarOwner()).toBe(false)
  expect(callback).toHaveBeenCalledTimes(2)
})

it('omits settings without a verified isolated catalogue, vault or current owner', () => {
  const { scope, callback } = fixture()
  for (const change of [{ catalogue: [] }, { servers: [] }, { isolatedProfileId: 'profile' },
    { active: () => false }, { codec: { ...scope.codec, plainAtRest: true } },
    { servers: [{ ...scope.servers[0], profileId: 'profile' }] }])
    expect(calendarSettings({ ...scope, ...change })).toBeUndefined()
  expect(callback).not.toHaveBeenCalled()
})

it('cancel joins callback cleanup, rejects the old attempt and permits an immediate fresh sign-in', async () => {
  const { list, callback, sign, cancel } = fixture()
  const { toolId } = await list()
  const started = checkpoint()
  callback.mockImplementationOnce(signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true })
    started.resolve()
  }))
  const pending = expect(sign(toolId, 'old')).rejects.toThrow()
  await started.promise
  await cancel('old')
  expect((await list()).state).toBe('needs_sign_in')
  await pending
  await expect(sign(toolId, 'old')).rejects.toThrow()
  expect((await sign(toolId, 'new')).state).toBe('no_calendar')
  await cancel('old')
  expect((await list()).state).toBe('no_calendar')
  expect(callback).toHaveBeenCalledTimes(2)
})

it('owner loss while a callback is pending blocks a late grant and all old handlers', async () => {
  const { list, callback, owner, sign, scope } = fixture()
  const { toolId } = await list()
  callback.mockImplementationOnce(async () => owner.abort())
  await expect(sign(toolId, 'revoked')).rejects.toThrow()
  await expect(list()).rejects.toThrow()
  const next = calendarSettings({ ...scope, ownerId: 'replacement', active: () => true,
    lifetime: new AbortController().signal })!
  const result = await next.handlers['groups.tools.list']({ groupId })
  expect(result.providers[0].state).toBe('needs_sign_in')
})

it('rejects a late login before saving if the owner projection changes ahead of cancellation', async () => {
  const { list, callback, sign, scope, open } = fixture()
  const { toolId } = await list()
  callback.mockImplementationOnce(async () => { scope.ownerId = 'replacement' })
  await expect(sign(toolId, 'lost-owner')).rejects.toThrow()
  scope.ownerId = 'owner'
  expect((await open().list()).state).toBe('needs_sign_in')
})

it('a replacement owner cannot load the previous owner’s committed grant in a reused isolated profile', async () => {
  const { list, sign, close, scope } = fixture()
  await sign((await list()).toolId, 'original')
  close()
  const next = calendarSettings({ ...scope, ownerId: 'replacement' })!
  const result = await next.handlers['groups.tools.list']({ groupId })
  expect(result.providers[0].state).toBe('needs_sign_in')
})

it('cancels late discovery without undoing a committed login or leaking its late result', async () => {
  const { list, sign, cancel } = fixture()
  const { toolId } = await list()
  const discovering = checkpoint()
  listTools.mockImplementationOnce((_id: string, _project: undefined, signal: AbortSignal) => {
    discovering.resolve()
    return new Promise<never[]>(resolve => signal.addEventListener('abort', () => resolve([]), { once: true }))
  })
  const pending = expect(sign(toolId, 'callback')).rejects.toThrow()
  await discovering.promise
  await cancel('callback')
  expect((await list()).state).toBe('no_calendar')
  await pending
})

it('a removal replay after restart does not disconnect a replacement login or silently renew expiry', async () => {
  const { list, sign, remove, close, open, callback } = fixture()
  const { toolId } = await list()
  await sign(toolId, 'first')
  await remove(toolId)
  expect((await list()).state).toBe('needs_sign_in')
  await sign(toolId, 'second')
  close()
  const next = open()
  await next.remove(toolId)
  expect((await next.list()).state).toBe('no_calendar')
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  expect((await next.list()).state).toBe('needs_sign_in')
  expect(callback).toHaveBeenCalledTimes(2)
})
