import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Harness } from '../../src/mms/harness/gateway'
import { codexDriver } from '../../src/mms/harness/drivers/codex'
import type { CodexProviderService } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import { managedCodexUsage, useUserCodexReset, userCodexLimits, userCodexLimitsWithReason } from '../../src/mms/harness/vendors/codex/managedRuntime'
import { reportedUsageWindows } from '../../src/mms/harness/vendors/codex/rateLimits'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CODEX_CAPABILITIES } from '../../src/mms/harness/drivers/codex/adapter'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { type ProviderUsage } from '../../src/shared/providerAuth'
import { instanceEnv } from '../../src/mms/harness/env'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { DriverContext, DriverRuntime } from '../../src/mms/harness/driver'
import { resetLocalProxyDetection } from '../../src/mms/harness/vendors/claude/localProxyUsage'

/**
 * The usage reader (PR 3 §5): the user's own Codex reports its plan limits (`account/rateLimits/read`)
 * and the usage page shows them; a managed ChatGPT subscription has no meter, only a link. Usage
 * is read per profile, for the profile's own enabled and signed-in agents.
 */

const device = { kind: 'device' } as const
const window = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null) => ({ usedPercent, windowDurationMins, resetsAt })

describe("using a limit reset through the user's own Codex CLI", () => {
  const cli = (subject: string | undefined) => ({
    status: vi.fn(async () => ({}) as never),
    account: () => (subject ? { subject } : undefined),
    rateLimits: vi.fn(),
    consumeResetCredit: vi.fn(async () => ({ outcome: 'reset' as const }))
  })

  it('only for the same ChatGPT account: another account\'s credit is never used', async () => {
    const same = cli('chatgpt:me@example.com')
    expect(await useUserCodexReset(same, 'Me@Example.com', 'rc_1')).toEqual({ outcome: 'reset' })
    // The sign-in is read afresh, not taken from a cached check.
    expect(same.status).toHaveBeenCalledWith({ force: true })
    expect(same.consumeResetCredit).toHaveBeenCalledWith('rc_1', undefined)
    const other = cli('chatgpt:other@example.com')
    await expect(useUserCodexReset(other, 'me@example.com', 'rc_1')).rejects.toThrow('another account')
    expect(other.consumeResetCredit).not.toHaveBeenCalled()
    // Workspace-scoped file credential tuple matches by normalized email.
    const workspaceTuple = cli(JSON.stringify(['chatgpt:terminal-workspace:ws_123', 'me@example.com']))
    expect(await useUserCodexReset(workspaceTuple, 'Me@Example.com', 'rc_2')).toEqual({ outcome: 'reset' })
    expect(workspaceTuple.consumeResetCredit).toHaveBeenCalledWith('rc_2', undefined)
    await expect(useUserCodexReset(undefined, 'me@example.com', undefined)).rejects.toThrow()
    await expect(useUserCodexReset(cli(undefined), null, undefined)).rejects.toThrow()
  })
})

describe("the plan's limits read now through the user's own Codex CLI", () => {
  const snapshot = { primary: window(10, 300, null), secondary: null }
  const cli = (subject: string | undefined, read: () => Promise<{ snapshot: typeof snapshot; at: number; live: boolean }>) =>
    ({ status: async () => ({}) as never, account: () => (subject ? { subject } : undefined), rateLimits: read })

  it('only for the same ChatGPT account, only a live read, and never a failure', async () => {
    expect(await userCodexLimits(cli('chatgpt:me@example.com', async () => ({ snapshot, at: 5, live: true })), ' Me@Example.com ')).toEqual({ snapshot, at: 5 })
    expect(await userCodexLimits(cli('chatgpt:other@example.com', async () => ({ snapshot, at: 5, live: true })), 'me@example.com')).toBeUndefined()
    expect(await userCodexLimits(cli('chatgpt:me@example.com', async () => ({ snapshot, at: 5, live: false })), 'me@example.com')).toBeUndefined()
    expect(await userCodexLimits(cli('chatgpt:me@example.com', async () => { throw new Error('offline') }), 'me@example.com')).toBeUndefined()
    expect(await userCodexLimits(cli(undefined, async () => ({ snapshot, at: 5, live: true })), 'me@example.com')).toBeUndefined()
    expect(await userCodexLimits(cli('chatgpt:me@example.com', async () => ({ snapshot, at: 5, live: true })), null)).toBeUndefined()
    expect(await userCodexLimits(undefined, 'me@example.com')).toBeUndefined()
    // Workspace tuple matches by email and returns explicit stale reasons on miss.
    const tuple = JSON.stringify(['chatgpt:terminal-workspace:ws_123', 'me@example.com'])
    expect(await userCodexLimitsWithReason(cli(tuple, async () => ({ snapshot, at: 9, live: true })), 'Me@Example.com')).toEqual({ ok: true, snapshot, at: 9 })
    expect(await userCodexLimitsWithReason(cli('chatgpt:other@example.com', async () => ({ snapshot, at: 5, live: true })), 'me@example.com')).toEqual({ ok: false, reason: 'other_account' })
    expect(await userCodexLimitsWithReason(undefined, 'me@example.com')).toEqual({ ok: false, reason: 'cli_missing' })
    expect(await userCodexLimitsWithReason({ status: async () => ({ state: 'missing_binary' }) as never, account: () => undefined, rateLimits: async () => ({ snapshot, at: 5, live: true }) }, 'me@example.com')).toEqual({ ok: false, reason: 'cli_missing' })
    expect(await userCodexLimitsWithReason(cli('chatgpt:me@example.com', async () => ({ snapshot, at: 5, live: false })), 'me@example.com')).toEqual({ ok: false, reason: 'read_failed' })
    expect(managedCodexUsage(true, { snapshot, at: 1000 }, 2000, { staleReason: 'other_account' })).toMatchObject({ staleReason: 'other_account', message: 'Codex CLI is signed in to another account.' })
  })

  it('does not rewrite expired reset windows to 100% left', () => {
    const past = Math.floor(Date.parse('2026-12-01T00:00:00.000Z') / 1000)
    const windows = reportedUsageWindows({ primary: window(85, 300, past), secondary: null }, Date.parse('2026-12-20T00:00:00.000Z'))
    expect(windows).toEqual([
      { id: 'five_hour', label: '5-hour limit', remainingPercent: 15, resetsAt: '2026-12-01T00:00:00.000Z' }
    ])
  })
})

describe('the usage page of the gateway', () => {
  const adapter = (driver: ProviderAdapter['driver']): ProviderAdapter =>
    ({ driver, capabilities: CODEX_CAPABILITIES, startTurn: async () => { throw new Error('unused') }, interrupt: async () => 'not_active' }) as unknown as ProviderAdapter
  const available: ProviderUsage = { id: '', label: '', status: 'available', windows: [{ id: 'five_hour', label: '5-hour limit', remainingPercent: 64 }] }
  const harnesses: Harness[] = []
  afterEach(() => {
    vi.useRealTimers()
    for (const harness of harnesses.splice(0)) harness.stop()
  })

  function profile(options: { codex?: () => Promise<Omit<ProviderUsage, 'id' | 'label'>>; configured?: boolean; entries?: Record<string, unknown>; resets?: boolean; proxyKey?: NonNullable<DriverRuntime['usageProxyKey']> } = {}) {
    const stored: Record<string, unknown> = options.entries ?? { codex: { driver: 'codex', enabled: true }, claude: { driver: 'claude', enabled: true }, 'pi:openai': { driver: 'pi', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: () => {} } })
    const harness = testHarness({
      instances,
      drivers: [
        adapterDriver(adapter('codex'), { runtime: { configured: () => options.configured ?? true, usage: options.codex ?? (async () => ({ status: 'available', windows: available.windows })), ...(options.resets ? { useLimitReset: async () => ({ outcome: 'reset' as const }) } : {}), ...(options.proxyKey ? { usageProxyKey: options.proxyKey } : {}) } }),
        adapterDriver(adapter('claude'), { runtime: { configured: () => true, usage: async () => { throw new Error('The usage endpoint answered 500') } } }),
        adapterDriver(adapter('pi'), { runtime: { configured: () => true } })
      ]
    })
    harnesses.push(harness)
    return harness
  }

  it("saves and clears a proxy key through the entry's own runtime; an entry without one has no proxy", async () => {
    const proxyKey = { set: vi.fn(async () => ({ ok: true as const })), clear: vi.fn() }
    const harness = profile({ proxyKey })
    expect(await harness.instances.setUsageProxyKey(device, 'codex', 'k')).toEqual({ ok: true })
    expect(proxyKey.set).toHaveBeenCalledWith('k', expect.any(AbortSignal))
    harness.instances.clearUsageProxyKey(device, 'codex')
    expect(proxyKey.clear).toHaveBeenCalledTimes(1)
    expect(await harness.instances.setUsageProxyKey(device, 'claude', 'k')).toEqual({ ok: false, reason: 'no_proxy' })
    expect(await harness.instances.setUsageProxyKey(device, 'nothing-here', 'k')).toEqual({ ok: false, reason: 'no_proxy' })
  })
})

describe('a Codex entry on a route reads ChatGPT plan limits through its CLIProxyAPI', () => {
  // A fake CLIProxyAPI on this computer: its root, the older management API (the newer one answers 404),
  // and ChatGPT's usage for its one Codex sign-in. It accepts only the management key `good`.
  const servers: Server[] = []
  const asked: Array<{ url: string; body: string }> = []
  async function fakeProxy(): Promise<string> {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        const json = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
        if (req.url === '/') return json(200, { message: 'CLI Proxy API Server' })
        if (!req.url?.startsWith('/v0/management/')) return json(404, { error: 'not found' })
        if (req.headers.authorization !== 'Bearer good') return json(401, { error: 'invalid management key' })
        asked.push({ url: req.url, body })
        if (req.url === '/v0/management/auth-files')
          return json(200, { files: [{ id: 'codex-me.json', provider: 'codex', type: 'codex', email: 'me@example.com', auth_index: 'c3d4', id_token: { chatgpt_account_id: 'ws-1' } }] })
        const call = JSON.parse(body) as { url: string }
        if (call.url.endsWith('/rate-limit-reset-credits/consume')) return json(200, { status_code: 200, header: {}, body: JSON.stringify({ code: 'reset', windows_reset: 2 }) })
        const usage = { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18_000, reset_at: 1_900_000_000 }, secondary_window: { used_percent: 50, limit_window_seconds: 604_800, reset_at: 1_900_100_000 } } }
        return json(200, { status_code: 200, header: {}, body: JSON.stringify(usage) })
      })
    })
    servers.push(server)
    await new Promise<void>((settle) => server.listen(0, '127.0.0.1', settle))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const homes: string[] = []
  afterEach(async () => {
    resetLocalProxyDetection()
    asked.length = 0
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
    await Promise.all(servers.splice(0).map((server) => new Promise((settle) => server.close(settle))))
  })
  /** The built-in Codex runtime on a route to `baseUrl`, with the proxy keys saved in `keys`. */
  function routed(baseUrl: string, keys: Map<string, string>, more: Partial<Record<'consumeResetCredit', unknown>> = {}) {
    const rateLimits = vi.fn(async () => { throw new Error('a routed entry has no ChatGPT sign-in to ask') })
    const service = { rateLimits, configured: () => true, customRoute: () => true, agreedRoute: () => ({ kind: 'custom', table: 'cliproxy', baseUrl }), ...more } as unknown as CodexProviderService
    const store = { get: (origin: string) => keys.get(origin), set: (origin: string, key: string) => { keys.set(origin, key) }, clear: (origin: string) => { keys.delete(origin) } }
    const driver = codexDriver({ builtIn: () => service, proxyKeys: () => store })
    const home = mkdtempSync(join(tmpdir(), 'mousse-codex-route-usage-'))
    homes.push(home)
    const context: DriverContext = {
      instanceId: 'codex', builtIn: true, config: { home: 'default' },
      env: instanceEnv({ instanceId: 'codex', driver: 'codex', configRevision: 0, home: undefined, searchPath: [], base: {} }),
      profileHome: home, installationHome: home, stateDir: join(home, 'harness', 'codex'), questions: new UserQuestionService(), findBinary: () => undefined, changed: () => {}
    }
    return { runtime: driver.create(context), rateLimits }
  }
  const signal = new AbortController().signal

  it("shows the proxy's ChatGPT plan limits with the key saved for that proxy, not the API-key note", async () => {
    const origin = await fakeProxy()
    const { runtime, rateLimits } = routed(`${origin}/v1`, new Map([[origin, 'good']]))
    const usage = await runtime.usage!(signal)
    expect(usage).toMatchObject({ status: 'available', plan: 'Pro', source: 'via local proxy', proxy: { address: origin.slice('http://'.length), key: 'saved' } })
    expect(usage.message).toBeUndefined()
    expect(usage.windows.map((window) => [window.id, window.remainingPercent])).toEqual([['five_hour', 75], ['seven_day', 50]])
    expect(JSON.parse(asked.find((call) => call.url === '/v0/management/api-call')!.body)).toMatchObject({ auth_index: 'c3d4', header: { 'Chatgpt-Account-Id': 'ws-1' } })
    expect(rateLimits).not.toHaveBeenCalled()
  })

  it('without a key it asks for one; a key the proxy accepts is saved for that proxy and the limits show', async () => {
    const origin = await fakeProxy()
    const keys = new Map<string, string>()
    const { runtime } = routed(`${origin}/v1`, keys)
    expect(await runtime.usage!(signal)).toMatchObject({ status: 'unavailable', windows: [], proxy: { key: 'none' } })
    expect(await runtime.usageProxyKey!.set('wrong')).toEqual({ ok: false, reason: 'rejected' })
    expect(keys.size).toBe(0)
    expect(await runtime.usageProxyKey!.set(' good ')).toEqual({ ok: true })
    expect([...keys]).toEqual([[origin, 'good']])
    expect(await runtime.usage!(signal)).toMatchObject({ status: 'available', proxy: { key: 'saved' } })
    runtime.usageProxyKey!.clear()
    expect(keys.size).toBe(0)
  })

  it("uses a banked reset through the proxy's ChatGPT sign-in, never through Codex's own; without a saved key it says so", async () => {
    const origin = await fakeProxy()
    const consumeResetCredit = vi.fn()
    const keys = new Map([[origin, 'good']])
    const { runtime } = routed(`${origin}/v1`, keys, { consumeResetCredit })
    expect(await runtime.useLimitReset!('rc_1', signal)).toEqual({ outcome: 'reset' })
    const consume = asked.map((call) => JSON.parse(call.body || '{}') as { url?: string; method?: string; data?: string }).find((call) => call.url?.endsWith('/consume'))
    expect(consume).toMatchObject({ method: 'POST' })
    expect(JSON.parse(consume!.data!)).toMatchObject({ credit_id: 'rc_1' })
    expect(consumeResetCredit).not.toHaveBeenCalled()
    keys.clear()
    await expect(runtime.useLimitReset!('rc_1', signal)).rejects.toThrow('Enter the proxy key first')
  })

  it('a route to anything but a CLIProxyAPI on this computer or the private network bills an API key: no limits, nothing asked', async () => {
    const keys = new Map([['https://api.openai.com', 'good']])
    expect(await routed('https://api.openai.com/v1', keys).runtime.usage!(signal)).toEqual({ status: 'unavailable', windows: [], message: 'This entry bills an API key, which has no plan limits here.' })
    // A local server that is not CLIProxyAPI is not one either.
    const other = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"message":"hello"}') })
    servers.push(other)
    await new Promise<void>((settle) => other.listen(0, '127.0.0.1', settle))
    const local = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
    expect(await routed(`${local}/v1`, new Map([[local, 'good']])).runtime.usage!(signal)).toMatchObject({ status: 'unavailable', message: 'This entry bills an API key, which has no plan limits here.' })
  })
})
