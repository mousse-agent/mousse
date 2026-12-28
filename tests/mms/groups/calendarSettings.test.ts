import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { McpServerConfig } from '../../../src/shared/integrations'
import { calendarSettings, type CalendarSettingsScope } from '../../../src/mms/groups/runtime/calendarSettings'
import { mcpConfigRevision } from '../../../src/mms/integrations/mcp/connectionKey'
import { authorizeMcpOAuth } from '../../../src/mms/integrations/mcp/McpOAuthProvider'

// Keep the actual scoped provider, vault boundary, operation files and cancellation signals.
// Neither the OAuth browser callback nor MCP discovery may contact a server.
vi.mock('../../../src/mms/integrations/mcp/McpOAuthProvider', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/mms/integrations/mcp/McpOAuthProvider')>(),
  authorizeMcpOAuth: vi.fn()
}))
const listTools = vi.hoisted(() => vi.fn(async (_id: string, _project: undefined, _signal: AbortSignal) => []))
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
