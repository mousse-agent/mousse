import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cappedFetch, checkProxyKey, claudeProxyAccounts, detectCliProxy, isLocalHost, localProxyOrigin, LOCAL_PROXY_SOURCE, proxyApiCallBody, readLocalProxyClaudeUsage, readLocalProxyCodexUsage, useLocalProxyCodexReset, resetLocalProxyDetection, type ProxyFetch } from '../src/mms/harness/vendors/claude/localProxyUsage'

/**
 * Claude limits through a local CLI-to-API proxy (CLIProxyAPI): found only on this computer or the
 * private network, recognised by its root reply, read through its management API with the key the
 * user set. Every request here goes to a fake: no network.
 */

const ROOT = { message: 'CLI Proxy API Server', endpoints: ['POST /v1/chat/completions', 'POST /v1/completions', 'GET /v1/models'] }
// `GET /v0/management/auth-files`, trimmed: one Claude sign-in and one Codex.
const AUTH_FILES = {
  files: [
    { id: 'claude-me.json', name: 'claude-me.json', provider: 'claude', type: 'claude', email: 'me@example.com', auth_index: 'a1b2', disabled: false },
    { id: 'codex-me.json', name: 'codex-me.json', provider: 'codex', type: 'codex', email: 'me@example.com', auth_index: 'c3d4' }
  ]
}
// Anthropic's account usage as the proxy relays it (`api-call`): the upstream body is a string.
const CLAUDE_USAGE = {
  five_hour: { utilization: 37, resets_at: '2026-11-08T17:00:00Z' },
  seven_day: { utilization: 12.5, resets_at: '2026-11-12T09:00:00Z' },
  seven_day_opus: null,
  extra_usage: { is_enabled: false, utilization: null }
}
const apiCall = (status: number, body: unknown) => ({ status_code: status, header: { 'Content-Type': ['application/json'] }, body: JSON.stringify(body) })

interface Route { status: number; body: unknown }
function fakeFetch(routes: Record<string, Route | (() => Route) | 'hang'>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string; redirect: string }> = []
  const fetch: ProxyFetch = vi.fn(async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}), redirect: init.redirect })
    const route = routes[`${init.method} ${url}`]
    if (route === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const answer = typeof route === 'function' ? route() : route ?? { status: 404, body: { error: 'not found' } }
    return { status: answer.status, text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)) }
  })
  return { fetch, calls }
}

const proxy = (origin = 'http://127.0.0.1:8317') => ({
  [`GET ${origin}/`]: { status: 200, body: ROOT },
  [`GET ${origin}/v0/management/auth-files`]: { status: 200, body: AUTH_FILES },
  [`POST ${origin}/v0/management/api-call`]: { status: 200, body: apiCall(200, CLAUDE_USAGE) }
})

afterEach(() => resetLocalProxyDetection())

describe('which addresses may be a local proxy', () => {
  it.each(['api.anthropic.com', 'example.com', '8.8.8.8', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '11.0.0.1', '2001:db8::1', 'localhost.example.com', '::ffff:8.8.8.8', '::ffff:808:808', 'api.localhost', '127.0.0.1.nip.io', 'proxy.internal', '0.0.0.0', '::'])('%s is not', (host) => {
    expect(isLocalHost(host)).toBe(false)
  })
  it('keeps the origin of an http(s) base URL on a local address only', () => {
    expect(localProxyOrigin('http://127.0.0.1:8317/v1')).toBe('http://127.0.0.1:8317')
    expect(localProxyOrigin(' https://localhost:8317 ')).toBe('https://localhost:8317')
    expect(localProxyOrigin('https://api.anthropic.com')).toBeUndefined()
    expect(localProxyOrigin('ftp://127.0.0.1')).toBeUndefined()
    expect(localProxyOrigin('http://user:pass@127.0.0.1:8317')).toBeUndefined()
    expect(localProxyOrigin('not a url')).toBeUndefined()
    expect(localProxyOrigin(undefined)).toBeUndefined()
  })
  it('judges the address a URL resolves to, never a name a DNS server answers', () => {
    // The URL parser writes these as hex IPv6 or as a plain IPv4 address.
    expect(localProxyOrigin('http://[::ffff:127.0.0.1]:8317')).toBe('http://[::ffff:7f00:1]:8317')
    expect(localProxyOrigin('http://0x7f.1:8317')).toBe('http://127.0.0.1:8317')
    expect(localProxyOrigin('http://[::ffff:8.8.8.8]:8317')).toBeUndefined()
    expect(localProxyOrigin('http://2130706433.example.com')).toBeUndefined()
    expect(localProxyOrigin('http://evil.localhost:8317')).toBeUndefined()
    expect(localProxyOrigin('http://localtest.me:8317')).toBeUndefined()
  })
})

describe('recognising CLIProxyAPI', () => {
  it('another server on the same port is not a proxy: other JSON, HTML, an error status', async () => {
    const origin = 'http://127.0.0.1:8317'
    for (const route of [{ status: 200, body: { message: 'hello' } }, { status: 200, body: '<html>dev server</html>' }, { status: 500, body: ROOT }])
      expect(await detectCliProxy(origin, fakeFetch({ [`GET ${origin}/`]: route }).fetch)).toBe(false)
  })
  it('gives up after a short timeout and never follows a redirect', async () => {
    const origin = 'http://127.0.0.1:8317'
    const { fetch, calls } = fakeFetch({ [`GET ${origin}/`]: 'hang' })
    const started = Date.now()
    expect(await detectCliProxy(origin, fetch, { timeoutMs: 30 })).toBe(false)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(calls[0]!.redirect).toBe('manual')
  })
})

describe('over a real socket', () => {
  const servers: Server[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((settle) => server.close(settle))))
  })
  async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>((settle) => server.listen(0, '127.0.0.1', settle))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('a redirect is not followed: the key never reaches where it points', async () => {
    let reached = 0
    const elsewhere = await serve((_req, res) => { reached += 1; res.end(JSON.stringify(ROOT)) })
    const origin = await serve((_req, res) => { res.writeHead(302, { Location: `${elsewhere}/` }); res.end() })
    expect(await detectCliProxy(origin, cappedFetch)).toBe(false)
    expect(reached).toBe(0)
  })
})

describe('parsing what the proxy returns', () => {
  it('lists its Claude sign-ins, not its other providers', () => {
    expect(claudeProxyAccounts(AUTH_FILES)).toEqual([{ id: 'claude-me.json', authIndex: 'a1b2', label: 'me@example.com', state: 'active' }])
    expect(claudeProxyAccounts({ credentials: [{ type: 'anthropic', auth_index: 7 }] })).toEqual([{ id: '7', authIndex: '7', state: 'active' }])
    expect(claudeProxyAccounts([{ provider: 'claude' }])).toEqual([])
    expect(claudeProxyAccounts({ files: 'nope' })).toEqual([])
    expect(claudeProxyAccounts(null)).toEqual([])
  })
  it('unwraps the upstream reply of an api-call, as text or JSON', () => {
    expect(proxyApiCallBody(apiCall(200, CLAUDE_USAGE))).toEqual({ status: 200, body: CLAUDE_USAGE })
    expect(proxyApiCallBody({ status_code: 401, body: 'unauthorized' })).toEqual({ status: 401, body: undefined })
    expect(proxyApiCallBody({ body: '{}' })).toBeUndefined()
  })
})

describe('reading Claude limits through a local proxy', () => {
  const baseUrl = 'http://127.0.0.1:8317'

  it('reads each Claude sign-in through api-call with the management key, labelled with its source', async () => {
    const { fetch, calls } = fakeFetch(proxy())
    const usage = await readLocalProxyClaudeUsage({ baseUrl, managementKey: 'mgmt', fetch })
    expect(usage).toEqual({
      status: 'available',
      source: LOCAL_PROXY_SOURCE,
      proxy: { address: '127.0.0.1:8317', key: 'environment' },
      windows: [
        { id: 'five_hour', label: '5-hour limit', remainingPercent: 63, resetsAt: '2026-11-08T17:00:00Z' },
        { id: 'seven_day', label: 'Weekly limit', remainingPercent: 87.5, resetsAt: '2026-11-12T09:00:00Z' }
      ]
    })
    // The current API first; the older one where it is missing.
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${baseUrl}/`,
      `GET ${baseUrl}/v8/management/credentials`,
      `GET ${baseUrl}/v0/management/auth-files`,
      `POST ${baseUrl}/v8/management/requests/api-call`,
      `POST ${baseUrl}/v0/management/api-call`
    ])
    expect(calls.slice(1).every((call) => call.headers.Authorization === 'Bearer mgmt' && call.redirect === 'manual')).toBe(true)
    expect(calls[0]!.headers.Authorization).toBeUndefined()
    // The proxy fills in its own credential: Mousse sends only the placeholder.
    expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({ auth_index: 'a1b2', method: 'GET', url: 'https://api.anthropic.com/api/oauth/usage', header: { Authorization: 'Bearer $TOKEN$' } })
  })

  it('no request at all for an address that is not local', async () => {
    const { fetch } = fakeFetch({})
    expect(await readLocalProxyClaudeUsage({ baseUrl: 'https://api.anthropic.com', managementKey: 'mgmt', fetch })).toBeUndefined()
    expect(await readLocalProxyClaudeUsage({ baseUrl: undefined, managementKey: 'mgmt', fetch })).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a local server that is not a proxy leaves the answer to the caller, and gets no key', async () => {
    const { fetch, calls } = fakeFetch({ [`GET ${baseUrl}/`]: { status: 200, body: { message: 'vite' } } })
    expect(await readLocalProxyClaudeUsage({ baseUrl, managementKey: 'mgmt', fetch })).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.headers.Authorization).toBeUndefined()
  })
})

describe('several Claude sign-ins through the proxy', () => {
  const baseUrl = 'http://127.0.0.1:8317'
  const two = { files: [
    { provider: 'claude', email: 'me@example.com', auth_index: 'a1' },
    { provider: 'claude', email: 'work@example.com', auth_index: 'b2' }
  ] }

  // Five Claude entries as the proxy lists them: two working sign-ins, one whose usage call fails, one
  // disabled in the proxy, one API key; plus a true duplicate (same credential id) and a Codex sign-in.
  const FIVE = { files: [
    { id: 'claude-1.json', provider: 'claude', type: 'claude', account_type: 'oauth', email: 'one@example.com', auth_index: 'i1', disabled: false, status: 'active' },
    { id: 'claude-2.json', provider: 'claude', type: 'claude', account_type: 'oauth', email: 'two@example.com', auth_index: 'i2', disabled: false, status: 'active' },
    { id: 'claude-3.json', provider: 'claude', type: 'claude', account_type: 'oauth', email: 'three@example.com', auth_index: 'i3', disabled: false, status: 'active' },
    { id: 'claude-4.json', provider: 'claude', type: 'claude', account_type: 'oauth', email: 'two@example.com', auth_index: 'i4', disabled: true, status: 'disabled' },
    { id: 'claude-key', provider: 'claude', type: 'claude', account_type: 'api_key', label: 'Team key', auth_index: 'i5', status: 'active' },
    { id: 'claude-1.json', provider: 'claude', type: 'claude', account_type: 'oauth', email: 'one@example.com', auth_index: 'i1' },
    { id: 'codex-1.json', provider: 'codex', type: 'codex', email: 'one@example.com', auth_index: 'c1' }
  ] }

  it('lists every Claude entry once by credential id: the same email twice is two accounts', () => {
    expect(claudeProxyAccounts(FIVE).map((account) => [account.id, account.state])).toEqual([
      ['claude-1.json', 'active'], ['claude-2.json', 'active'], ['claude-3.json', 'active'], ['claude-4.json', 'disabled'], ['claude-key', 'api_key']
    ])
  })
})

describe('checking a proxy key before it is saved', () => {
  const baseUrl = 'http://127.0.0.1:8317'

  it('one management call: ok on 200, rejected on 401 or 403, and the key goes to that proxy only', async () => {
    const accepted = fakeFetch(proxy())
    expect(await checkProxyKey({ baseUrl, key: ' mgmt ', fetch: accepted.fetch })).toEqual({ ok: true })
    expect(accepted.calls.every((call) => call.url.startsWith(baseUrl) && call.redirect === 'manual')).toBe(true)
    expect(accepted.calls.find((call) => call.headers.Authorization)?.headers.Authorization).toBe('Bearer mgmt')
    for (const status of [401, 403]) {
      resetLocalProxyDetection()
      expect(await checkProxyKey({ baseUrl, key: 'wrong', fetch: fakeFetch({ ...proxy(), [`GET ${baseUrl}/v0/management/auth-files`]: { status, body: {} } }).fetch })).toEqual({ ok: false, reason: 'rejected' })
    }
  })

  it('a proxy that does not answer is unreachable; an address that is not a local proxy gets nothing', async () => {
    expect(await checkProxyKey({ baseUrl, key: 'mgmt', timeoutMs: 20, fetch: fakeFetch({ ...proxy(), [`GET ${baseUrl}/v8/management/credentials`]: 'hang' }).fetch })).toEqual({ ok: false, reason: 'unreachable' })
    resetLocalProxyDetection()
    expect(await checkProxyKey({ baseUrl, key: 'mgmt', fetch: fakeFetch({ ...proxy(), [`GET ${baseUrl}/v0/management/auth-files`]: { status: 500, body: {} } }).fetch })).toEqual({ ok: false, reason: 'unreachable' })
    const remote = fakeFetch({})
    expect(await checkProxyKey({ baseUrl: 'https://api.anthropic.com', key: 'mgmt', fetch: remote.fetch })).toEqual({ ok: false, reason: 'no_proxy' })
    expect(remote.fetch).not.toHaveBeenCalled()
    resetLocalProxyDetection()
    const notProxy = fakeFetch({ [`GET ${baseUrl}/`]: { status: 200, body: { message: 'vite' } } })
    expect(await checkProxyKey({ baseUrl, key: 'mgmt', fetch: notProxy.fetch })).toEqual({ ok: false, reason: 'no_proxy' })
    expect(notProxy.calls.some((call) => call.headers.Authorization)).toBe(false)
  })

  it('a read the caller already gave up on sends nothing and is not remembered', async () => {
    const { fetch, calls } = fakeFetch(proxy())
    const aborted = AbortSignal.abort()
    expect(await readLocalProxyClaudeUsage({ baseUrl, managementKey: 'mgmt', fetch, signal: aborted })).toBeUndefined()
    expect(calls).toHaveLength(0)
    await readLocalProxyClaudeUsage({ baseUrl, managementKey: 'mgmt', fetch })
    expect(calls.filter((call) => call.url === `${baseUrl}/`)).toHaveLength(1)
  })
})

describe('fewer requests: the limits the proxy already lists', () => {
  const baseUrl = 'http://127.0.0.1:8317'
  const NOW = Date.parse('2026-11-09T12:00:00Z')
  const seconds = (iso: string) => String(Date.parse(iso) / 1000)
  // `quota` on a listing entry, as CLIProxyAPI writes it from the last reply the sign-in served.
  const quota = (observedAt: string, five = '0.37', seven = '0.125') => ({
    observed_at: observedAt,
    signals: {
      'Anthropic-Ratelimit-Unified-Status': 'allowed',
      'Anthropic-Ratelimit-Unified-5h-Utilization': five,
      'Anthropic-Ratelimit-Unified-5h-Reset': seconds('2026-11-09T14:00:00Z'),
      'Anthropic-Ratelimit-Unified-7d-Utilization': seven,
      'Anthropic-Ratelimit-Unified-7d-Reset': seconds('2026-11-12T09:00:00Z')
    }
  })
  const RECENT = '2026-11-09T11:55:00Z'
  const WINDOWS = [
    { id: 'five_hour', label: '5-hour limit', remainingPercent: 63, resetsAt: '2026-11-09T14:00:00.000Z' },
    { id: 'seven_day', label: 'Weekly limit', remainingPercent: 87.5, resetsAt: '2026-11-12T09:00:00.000Z' }
  ]

  /** A proxy whose listing is `files` and whose `api-call` answers `usage(authIndex)`; counts every request. */
  function fakeProxy(files: unknown[], usage: (authIndex: string) => unknown = () => apiCall(200, CLAUDE_USAGE)) {
    const asked: string[] = []
    let listed = 0
    let hold: Promise<void> | undefined
    const fetch: ProxyFetch = vi.fn(async (url, init) => {
      if (url === `${baseUrl}/`) return { status: 200, text: async () => JSON.stringify(ROOT) }
      if (url === `${baseUrl}/v8/management/credentials`) {
        listed++
        return { status: 200, text: async () => JSON.stringify({ files }) }
      }
      if (url === `${baseUrl}/v8/management/requests/api-call`) {
        const index = (JSON.parse(init.body!) as { auth_index: string }).auth_index
        asked.push(index)
        if (hold) await hold
        const answer = usage(index)
        // 'hang': no answer until the read's own deadline.
        if (answer === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
        return { status: 200, text: async () => JSON.stringify(answer) }
      }
      return { status: 404, text: async () => '{}' }
    })
    return { fetch, asked, listings: () => listed, holdReads: (until: Promise<void>) => { hold = until } }
  }
  const read = (fetch: ProxyFetch, at: number, extra: object = {}) => readLocalProxyClaudeUsage({ baseUrl, managementKey: 'mgmt', fetch, now: () => at, ...extra })

  // A sign-in's own read: the listing has no weekly limit per model, this has Fable's.
  const MODEL_USAGE = { ...CLAUDE_USAGE, five_hour: { utilization: 37, resets_at: '2026-11-09T14:00:00Z' }, seven_day_fable: { utilization: 40, resets_at: '2026-11-12T09:00:00Z' } }
  const FABLE = { id: 'seven_day_fable', label: 'Weekly · Fable', remainingPercent: 60, resetsAt: '2026-11-12T09:00:00Z' }
  const DIRECT = [
    { id: 'five_hour', label: '5-hour limit', remainingPercent: 63, resetsAt: '2026-11-09T14:00:00Z' },
    { id: 'seven_day', label: 'Weekly limit', remainingPercent: 87.5, resetsAt: '2026-11-12T09:00:00Z' },
    FABLE
  ]

  it('a sign-in the proxy marks as failing (invalid grant) shows its error, is not asked, and its stale full limits are not shown', async () => {
    const files = [
      { id: 'one.json', provider: 'claude', email: 'one@example.com', auth_index: 'i1', quota: quota(RECENT) },
      { id: 'bad.json', provider: 'claude', email: 'bad@example.com', auth_index: 'i2', status: 'error', status_message: 'invalid grant (retrying)', quota: quota(RECENT, '1', '1') }
    ]
    const proxyFake = fakeProxy(files, (index) => apiCall(200, index === 'i2' ? { five_hour: { utilization: 100 }, seven_day: { utilization: 100 } } : MODEL_USAGE))
    const usage = await read(proxyFake.fetch, NOW)
    expect(proxyFake.asked).toEqual(['i1'])
    expect(usage?.accounts?.[1]).toEqual({ id: 'bad.json', label: 'bad@example.com', windows: [], problem: 'invalid grant (retrying)' })
    expect(usage?.windows.some((window) => window.remainingPercent === 0)).toBe(false)
  })

  // What CLIProxyAPI lists for a sign-in Claude answered `rate_limit_error` for: longer than the 80 characters a failure keeps.
  const RATE_LIMITED = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_011CXyz"}'

  it('tells a sign-in that hit its limit (rate_limit_error) from one whose sign-in failed, reading the whole message', () => {
    const entry = (status_message: string, extra: object = {}) => ({ id: status_message.slice(0, 40), provider: 'claude', auth_index: status_message.slice(0, 40), status: 'error', status_message, ...extra })
    const [json, gateway, bareType, grant, unauthorized, authJson, disabled] = claudeProxyAccounts({ files: [
      entry(RATE_LIMITED, { quota: quota(RECENT, '1') }),
      entry("last upstream error: rate_limit_error: This request would exceed your account's rate limit. Please try again later."),
      entry('{"type":"rate_limit_error","message":"slow down"}'),
      entry('refresh failed: invalid_grant (retrying)'),
      entry('401 unauthorized: rate_limit_error was not the cause'),
      entry('{"type":"error","error":{"type":"authentication_error","message":"rate_limit_error is not this"}}'),
      entry(`disabled ${RATE_LIMITED}`, { disabled: true })
    ] })
    // Not a failure: its listed limits are kept, so the real exhausted window shows.
    expect(json).toMatchObject({ state: 'active', limitReached: true, observed: { signals: { '5h-utilization': '1' } } })
    expect(json!.failure).toBeUndefined()
    expect(gateway).toMatchObject({ limitReached: true })
    expect(bareType).toMatchObject({ limitReached: true })
    for (const failed of [grant, unauthorized, authJson]) {
      expect(failed!.limitReached).toBeUndefined()
      expect(failed!.failure).toBeTruthy()
    }
    expect(grant!.failure).toBe('refresh failed: invalid_grant (retrying)')
    expect(disabled).toMatchObject({ state: 'disabled' })
    expect(disabled!.limitReached).toBeUndefined()
  })

  it('a sign-in that hit its limit is still read: its listed and read limits show, the exhausted window at 0 % with its real reset', async () => {
    const files = [
      { id: 'one.json', provider: 'claude', email: 'one@example.com', auth_index: 'i1', quota: quota(RECENT) },
      { id: 'full.json', provider: 'claude', email: 'full@example.com', auth_index: 'i2', status: 'error', status_message: RATE_LIMITED, quota: quota(RECENT, '1') },
      { id: 'listed.json', provider: 'claude', email: 'listed@example.com', auth_index: 'i3', status: 'error', status_message: RATE_LIMITED, quota: quota(RECENT, '1') }
    ]
    const proxyFake = fakeProxy(files, (index) => (index === 'i3' ? apiCall(429, { error: 'slow down' }) : apiCall(200, index === 'i2' ? { ...MODEL_USAGE, five_hour: { utilization: 100, resets_at: '2026-11-09T14:00:00Z' } } : MODEL_USAGE)))
    const usage = await read(proxyFake.fetch, NOW)
    expect(proxyFake.asked).toEqual(['i1', 'i2', 'i3'])
    const [, full, listed] = usage?.accounts ?? []
    expect(full?.problem).toBeUndefined()
    expect(full?.windows).toEqual([{ ...DIRECT[0], remainingPercent: 0 }, DIRECT[1], FABLE])
    // Its own read refused: the limits the listing carries show instead.
    expect(listed?.problem).toBeUndefined()
    expect(listed?.windows).toEqual([{ ...WINDOWS[0], remainingPercent: 0 }, WINDOWS[1]])
    expect(JSON.stringify(usage)).not.toContain('rate_limit_error')
  })

  it('a sign-in that hit its limit with no limits to read shows "Limit reached", never the raw error or made-up 0 % windows', async () => {
    const files = [
      { id: 'busy.json', provider: 'claude', email: 'busy@example.com', auth_index: 'i1' },
      { id: 'full.json', provider: 'claude', email: 'full@example.com', auth_index: 'i2', status: 'error', status_message: RATE_LIMITED },
      { id: 'empty.json', provider: 'claude', email: 'empty@example.com', auth_index: 'i3', status: 'error', status_message: RATE_LIMITED }
    ]
    const proxyFake = fakeProxy(files, (index) => (index === 'i3' ? apiCall(200, { five_hour: null, seven_day: null }) : apiCall(429, { error: 'slow down' })))
    const usage = await read(proxyFake.fetch, NOW)
    expect(proxyFake.asked).toEqual(['i1', 'i2', 'i3'])
    expect(usage?.accounts).toEqual([
      // A 429 from the usage read alone does not say the limit was reached.
      { id: 'busy.json', label: 'busy@example.com', windows: [], problem: 'Rate limited' },
      { id: 'full.json', label: 'full@example.com', windows: [], problem: 'Limit reached' },
      { id: 'empty.json', label: 'empty@example.com', windows: [], problem: 'Limit reached' }
    ])
    expect(usage?.windows).toEqual([])
  })

  it('a usage read refused with 403 for a sign-in that hit its limit keeps its last limits or says "Limit reached"; a 401 still says expired', async () => {
    const files = ['i1', 'i2', 'i3'].map((index) => ({ id: `${index}.json`, provider: 'claude', email: `${index}@example.com`, auth_index: index, status: 'error', status_message: RATE_LIMITED }))
    // A token without `user:profile` serves requests but may not read usage.
    const refused = apiCall(403, { type: 'error', error: { type: 'permission_error', message: 'OAuth token does not meet scope requirement user:profile' } })
    let firstRead = true
    const proxyFake = fakeProxy(files, (index) => (index === 'i1' ? (firstRead ? apiCall(200, MODEL_USAGE) : refused) : index === 'i2' ? refused : apiCall(401, { error: 'expired' })))
    await read(proxyFake.fetch, NOW)
    firstRead = false
    const usage = await read(proxyFake.fetch, NOW + 6 * 60_000)
    expect(proxyFake.asked).toEqual(['i1', 'i2', 'i3', 'i1', 'i2', 'i3'])
    expect(usage?.accounts).toEqual([
      { id: 'i1.json', label: 'i1@example.com', windows: DIRECT },
      { id: 'i2.json', label: 'i2@example.com', windows: [], problem: 'Limit reached' },
      { id: 'i3.json', label: 'i3@example.com', windows: [], problem: 'Sign-in expired' }
    ])
  })

  it('another management key does not reuse what the last one read', async () => {
    const proxyFake = fakeProxy([{ id: 'one.json', provider: 'claude', auth_index: 'i1' }])
    await read(proxyFake.fetch, NOW)
    await read(proxyFake.fetch, NOW + 1_000, { managementKey: 'other' })
    expect(proxyFake.asked).toEqual(['i1', 'i1'])
  })

  it('reads the listing quota in any header case, and ignores other providers\' signals and a missing time', () => {
    const [withLimits, codexStyle, undated] = claudeProxyAccounts({ files: [
      { id: 'a', provider: 'claude', auth_index: 'a', quota: { observed_at: '2026-11-09T11:55:00.123456789Z', signals: { 'anthropic-ratelimit-unified-5h-utilization': '0.2', 'X-Other': '1' } } },
      { id: 'b', provider: 'claude', auth_index: 'b', quota: { observed_at: RECENT, signals: { 'X-Codex-Primary-Used-Percent': '90' } } },
      { id: 'c', provider: 'claude', auth_index: 'c', quota: { signals: { 'Anthropic-Ratelimit-Unified-5h-Utilization': '0.2' } } }
    ] })
    expect(withLimits!.observed).toEqual({ at: Date.parse('2026-11-09T11:55:00.123Z'), signals: { '5h-utilization': '0.2' } })
    expect(codexStyle!.observed).toBeUndefined()
    expect(undated!.observed).toBeUndefined()
  })
})

describe('ChatGPT (Codex) sign-ins read through the same proxy', () => {
  const origin = 'http://127.0.0.1:8317'
  // ChatGPT's plan usage as the proxy relays it (`wham/usage`), trimmed: a Plus plan's 5-hour and weekly windows.
  const CODEX_USAGE = {
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_after_seconds: 3_600, reset_at: 1_794_240_000 },
      secondary_window: { used_percent: 61, limit_window_seconds: 604_800, reset_after_seconds: 400_000, reset_at: 1_794_700_000 }
    }
  }
  // The listing names a Codex sign-in's workspace in its `id_token` claims.
  const LISTING = {
    files: [
      AUTH_FILES.files[0],
      { id: 'codex-me.json', provider: 'codex', type: 'codex', email: 'me@example.com', auth_index: 'c3d4', id_token: { chatgpt_account_id: 'ws-123', plan_type: 'plus' } }
    ]
  }
  const reads = (usage: unknown, listing: unknown = LISTING) => fakeFetch({
    [`GET ${origin}/`]: { status: 200, body: ROOT },
    [`GET ${origin}/v0/management/auth-files`]: { status: 200, body: listing },
    [`POST ${origin}/v0/management/api-call`]: { status: 200, body: apiCall(200, usage) }
  })

  it("reads each Codex sign-in's plan limits from ChatGPT, for its own workspace, and never asks for the Claude one", async () => {
    const { fetch, calls } = reads(CODEX_USAGE)
    const usage = await readLocalProxyCodexUsage({ baseUrl: `${origin}/v1`, managementKey: 'k', fetch })
    expect(usage).toMatchObject({ status: 'available', source: LOCAL_PROXY_SOURCE, plan: 'Plus', proxy: { address: '127.0.0.1:8317', key: 'environment' } })
    expect(usage!.windows.map((window) => [window.id, window.label, window.remainingPercent, window.resetsAt])).toEqual([
      ['five_hour', '5-hour limit', 80, new Date(1_794_240_000_000).toISOString()],
      ['seven_day', 'Weekly limit', 39, new Date(1_794_700_000_000).toISOString()]
    ])
    const asked = calls.filter((call) => call.url.endsWith('/v0/management/api-call')).map((call) => JSON.parse(call.body!) as { auth_index: string; url: string; header: Record<string, string> })
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ auth_index: 'c3d4', url: 'https://chatgpt.com/backend-api/wham/usage', header: { Authorization: 'Bearer $TOKEN$', 'Chatgpt-Account-Id': 'ws-123' } })
  })
})

describe("a ChatGPT plan's credits and banked resets through the proxy", () => {
  const origin = 'http://127.0.0.1:8317'
  const window = (used: number, seconds: number, reset: number) => ({ used_percent: used, limit_window_seconds: seconds, reset_at: reset })
  const usage = (resetsLeft: number) => ({
    plan_type: 'plus',
    rate_limit: { primary_window: window(65, 18_000, 1_794_240_000), secondary_window: window(62, 604_800, 1_794_700_000) },
    credits: { has_credits: true, unlimited: false, balance: '44836.4' },
    rate_limit_reset_credits: { available_count: resetsLeft }
  })
  // ChatGPT's list of banked resets, trimmed: one to use and one already used.
  const RESETS = {
    available_count: 1,
    credits: [
      { id: 'rc_1', reset_type: 'codex_rate_limits', status: 'available', granted_at: '2026-11-26T06:08:28Z', expires_at: '2026-12-26T06:08:28.572Z', title: 'Full reset (Weekly + 5 hr)', description: 'Ready to redeem' },
      { id: 'rc_0', reset_type: 'codex_rate_limits', status: 'redeemed', granted_at: '2026-10-01T00:00:00Z', expires_at: null }
    ]
  }
  const listing = (codexSignIns = 1) => ({ files: [AUTH_FILES.files[0], ...Array.from({ length: codexSignIns }, (_, i) => ({ id: `codex-${i}.json`, provider: 'codex', email: `me${i}@example.com`, auth_index: `c${i}`, id_token: { chatgpt_account_id: `ws-${i}` } }))] })
  /** A fake proxy whose `api-call` answers by the upstream URL the call names; every call is kept. */
  function proxyFor(answers: Record<string, () => { status: number; body: unknown }>, codexSignIns = 1) {
    const calls: Array<{ url: string; method: string; header: Record<string, string>; data?: string }> = []
    const fetch: ProxyFetch = vi.fn(async (url, init) => {
      const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) })
      if (url === `${origin}/`) return reply(200, ROOT)
      if (url === `${origin}/v0/management/auth-files`) return reply(200, listing(codexSignIns))
      if (url !== `${origin}/v0/management/api-call`) return reply(404, { error: 'not found' })
      const call = JSON.parse(init.body!) as { url: string; method: string; header: Record<string, string>; data?: string }
      calls.push(call)
      const answer = answers[`${call.method} ${call.url}`]?.() ?? { status: 404, body: {} }
      return reply(200, apiCall(answer.status, answer.body))
    })
    return { fetch, calls }
  }
  const USAGE_URL = 'GET https://chatgpt.com/backend-api/wham/usage'
  const LIST_URL = 'GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
  const CONSUME_URL = 'POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume'

  it('uses a banked reset with the request the Codex CLI sends, named so ChatGPT never spends two for it, and reads the limits again after', async () => {
    let left = 1
    const { fetch, calls } = proxyFor({
      [USAGE_URL]: () => ({ status: 200, body: usage(left) }),
      [LIST_URL]: () => ({ status: 200, body: RESETS }),
      [CONSUME_URL]: () => { left = 0; return { status: 200, body: { code: 'reset', windows_reset: 2 } } }
    })
    const options = { baseUrl: origin, managementKey: 'k', fetch }
    expect((await readLocalProxyCodexUsage(options))!.resets!.available).toBe(1)
    expect(await useLocalProxyCodexReset(options, 'rc_1', 'req-1')).toEqual({ outcome: 'reset' })
    const consume = calls.find((call) => call.method === 'POST')!
    expect(consume.header).toMatchObject({ Authorization: 'Bearer $TOKEN$', 'Chatgpt-Account-Id': 'ws-0', 'Content-Type': 'application/json' })
    expect(JSON.parse(consume.data!)).toEqual({ redeem_request_id: 'req-1', credit_id: 'rc_1' })
    // The next read asks ChatGPT again instead of reusing the one from before the reset.
    expect((await readLocalProxyCodexUsage(options))!.resets!.available).toBe(0)
    expect(calls.filter((call) => call.url.endsWith('/wham/usage'))).toHaveLength(2)
  })

  it('says why a reset could not be used: refused by ChatGPT, several sign-ins to choose from, no key', async () => {
    const refused = proxyFor({ [CONSUME_URL]: () => ({ status: 403, body: { detail: 'forbidden' } }) })
    await expect(useLocalProxyCodexReset({ baseUrl: origin, managementKey: 'k', fetch: refused.fetch }, undefined)).rejects.toThrow('ChatGPT refused the reset')
    resetLocalProxyDetection()
    const several = proxyFor({ [CONSUME_URL]: () => ({ status: 200, body: { code: 'reset' } }) }, 2)
    await expect(useLocalProxyCodexReset({ baseUrl: origin, managementKey: 'k', fetch: several.fetch }, undefined)).rejects.toThrow('Several ChatGPT sign-ins in the proxy')
    expect(several.calls).toHaveLength(0)
    resetLocalProxyDetection()
    await expect(useLocalProxyCodexReset({ baseUrl: origin, managementKey: undefined, fetch: proxyFor({}).fetch }, undefined)).rejects.toThrow('Enter the proxy key first')
  })
})
