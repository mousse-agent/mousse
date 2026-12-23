import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { rm } from 'node:fs/promises'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { McpManager } from '../src/mms/integrations/mcp/McpManager'
import { FileMcpOAuthProvider } from '../src/mms/integrations/mcp/McpOAuthProvider'
import { getManagedMcpOAuthDir } from '../src/mms/integrations/nativePaths'
import type { IntegrationRuntimeContext } from '../src/mms/integrations/profileContext'
import { makeTempProfile, settingsStore, testServerConfig } from './fixtures/agent-platform/integrations/helpers'

// A real MCP server behind OAuth, over HTTP. It takes only the tokens in `good`; its sign-in answers at once, as when
// the person is still signed in there.
let site: Server
let origin = ''
let good: Set<string>
let grants: string[]
let refreshable: Set<string>
let profile: { root: string; context: IntegrationRuntimeContext }
let manager: McpManager
/** The pages opened in the browser, and what each showed in the end (the address the sign-in sends the browser back to). */
let pages: string[]

const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value), type: 'application/json' })

function answer(path: string, body: string, bearer: string): { status: number; body: string; type: string; location?: string } {
  if (path.startsWith('/.well-known/oauth-authorization-server')) {
    return json({ issuer: `${origin}/`, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], grant_types_supported: ['authorization_code', 'refresh_token'] })
  }
  if (path.startsWith('/authorize')) {
    const asked = new URL(path, origin)
    return { ...json({}), status: 302, location: `${asked.searchParams.get('redirect_uri')}?code=right&state=${asked.searchParams.get('state')}` }
  }
  if (path.startsWith('/token')) {
    const form = new URLSearchParams(body)
    grants.push(form.get('grant_type')!)
    if (form.get('grant_type') === 'refresh_token' && !refreshable.has(form.get('refresh_token')!)) return json({ error: 'invalid_grant' }, 400)
    good.add('fresh')
    return json({ access_token: 'fresh', token_type: 'bearer' })
  }
  if (path !== '/mcp') return json({}, 404)
  if (!good.has(bearer)) return json({ error: 'invalid_token' }, 401)
  const call = JSON.parse(body || '{}') as { id?: number; method?: string }
  if (call.id === undefined) return json({}, 202)
  if (call.method === 'initialize') return json({ jsonrpc: '2.0', id: call.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } } })
  return json({ jsonrpc: '2.0', id: call.id, result: { tools: [{ name: 'list_notes', inputSchema: { type: 'object' } }] } })
}

async function open(url: string): Promise<void> {
  const shown = fetch(url).then(async (page) => page.text(), (error: Error) => `can't be reached: ${(error.cause as { code?: string } | undefined)?.code ?? error.message}`)
  pages.push(await shown)
}

beforeEach(async () => {
  good = new Set(); refreshable = new Set(); grants = []; pages = []
  site = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/mcp') { res.writeHead(405).end(); return }
      const reply = answer(req.url ?? '', body, (req.headers.authorization ?? '').replace(/^Bearer /, ''))
      res.writeHead(reply.status, { 'Content-Type': reply.type, ...(reply.location ? { Location: reply.location } : {}) }).end(reply.body)
    })
  })
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`
  profile = await makeTempProfile()
  const server = testServerConfig({ id: 'mousse:notes', installationId: 'inst-notes', name: 'notes', url: `${origin}/mcp`, authMode: 'oauth', auth: { clientId: 'fixture-client' } })
  manager = new McpManager({ context: profile.context, discover: async () => ({ servers: [server], sources: [], diagnostics: [] }) } as never, settingsStore((settings) => {
    settings.integrations.mcp.enabled = true
    settings.integrations.mcp.enabledServers = ['inst-notes']
  }) as never, open, { oauthCallbackPort: await freePort() })
})

afterEach(async () => {
  await manager.shutdown()
  site.closeAllConnections()
  await new Promise<void>((resolve) => site.close(() => resolve()))
  await rm(profile.root, { recursive: true, force: true })
})

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** The sign-in of an earlier day: its token as it was saved. */
async function signedInBefore(tokens: { access_token: string; refresh_token?: string }): Promise<void> {
  const provider = await FileMcpOAuthProvider.create('inst-notes', `${origin}/mcp`, { clientId: 'fixture-client' }, async () => {}, { oauthDir: getManagedMcpOAuthDir(profile.root), profileId: profile.context.profileId })
  await provider.saveTokens({ token_type: 'bearer', ...tokens })
}

it.each([
  ['cannot be renewed', { access_token: 'old' }],
  ['is refused when it is renewed', { access_token: 'old', refresh_token: 'also old' }]
])('Sign in works again when the saved sign-in ended and %s', async (_name, tokens) => {
  await signedInBefore(tokens)
  expect(await manager.authenticateServer('inst-notes')).toEqual({ success: true })
  expect(pages).toEqual([expect.stringContaining('Authentication complete')])
  expect((await manager.testServer('inst-notes')).toolCount).toBe(1)
})

it('Sign in opens no page while the saved sign-in still works, or can be renewed', async () => {
  good.add('valid')
  await signedInBefore({ access_token: 'valid' })
  expect(await manager.authenticateServer('inst-notes')).toEqual({ success: true })
  expect(grants).toEqual([])
  good.clear()
  refreshable.add('renews')
  await manager.revokeServer('inst-notes')
  await signedInBefore({ access_token: 'old', refresh_token: 'renews' })
  expect(await manager.authenticateServer('inst-notes')).toEqual({ success: true })
  expect(grants).toEqual(['refresh_token'])
  expect(pages).toEqual([])
})
