import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { request as requestHttps } from 'node:https'
import { isIP } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import type { McpServerConfig } from '../../../shared/integrations'
import { fsyncDirectorySync } from '../../data/AtomicFs'
import { isPublicAddress } from '../../net-public/publicFetch'
import type { SecretCodec } from '../../providers/secretCodec'
import { mcpConfigRevision } from './connectionKey'
import { authorizeMcpOAuth, FileMcpOAuthProvider, type OpenExternalFn } from './McpOAuthProvider'

/** Trusted, signed installation and issuer from the isolated Group profile.
 * The owner UI alone invokes connect. Tool workers receive only load's result. */
export interface GroupMcpOAuthOptions {
  isolatedProfileRoot: string
  profileId: string
  groupId: string
  isolatedProfileId: string
  server: McpServerConfig
  issuer: string
  codec: SecretCodec
  lifetime: AbortSignal
  openExternal: OpenExternalFn
}

type Grant = { binding: string; generation: string; access: string; expires: number }
type Transport = { fetch: typeof fetch; lifetime: AbortSignal; grantId: string }
const sessions = new Map<string, AbortController>()

function unavailable(): never {
  throw new Error('Group sign-in unavailable')
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) unavailable()
}

function https(value: string) {
  const url = new URL(value)
  requireValid(url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search)
  requireValid(!isIP(url.hostname) && !url.hostname.startsWith('[') && url.hostname.includes('.') &&
    !/(?:^|\.)(?:localhost|local|internal|home|lan|arpa)\.?$/i.test(url.hostname) && !url.hostname.endsWith('.'))
  return url
}

async function publicAddress(url: URL, signal: AbortSignal) {
  requireValid(!signal.aborted)
  const addresses = await lookup(url.hostname, { all: true })
  requireValid(!signal.aborted && addresses.length && addresses.every(a => isPublicAddress(a.address)))
  return addresses[0]
}

// Pin the TLS connection to the approved resolution, retaining the signed host
// for SNI and certificate validation. publicFetch only supports GET and HEAD.
async function send(request: Request, signal: AbortSignal, authorize?: () => string): Promise<Response> {
  const url = https(request.url)
  const active = AbortSignal.any([signal, request.signal])
  const address = await publicAddress(url, active)
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
  requireValid(!active.aborted)
  const headers = new Headers(request.headers)
  for (const key of ['host', 'cookie', 'proxy-authorization', 'transfer-encoding', 'content-length', 'connection', 'upgrade'])
    requireValid(!headers.has(key))
  headers.set('accept-encoding', 'identity')
  if (body) headers.set('content-length', String(body.length))
  if (authorize) headers.set('authorization', 'Bearer ' + authorize())
  return new Promise((resolve, reject) => {
    const req = requestHttps(url, {
      agent: false, family: address.family, signal: active, method: request.method,
      headers: Object.fromEntries(headers), lookup: (_host, _opts, done) => done(null, address.address, address.family)
    }, response => {
      const status = response.statusCode ?? 0
      if (active.aborted || status < 200 || (status >= 300 && status < 400)) {
        response.destroy()
        reject(new Error('Group request unavailable'))
        return
      }
      try {
        const result = new Headers()
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value === 'string' && key !== 'set-cookie') result.set(key, value)
        }
        const empty = status === 204 || status === 205
        if (empty) response.resume()
        resolve(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers: result }))
      } catch (error) {
        response.destroy()
        reject(error)
      }
    })
    req.on('error', reject)
    req.end(body)
  })
}

function digest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function invalidate(path: string) {
  const previous = sessions.get(path)
  sessions.delete(path)
  previous?.abort()
}

function validate(server: McpServerConfig, profile: string) {
  requireValid(server.source === 'mousse' && server.managed === true && server.scope === 'global' &&
    server.profileId === profile && !server.projectId && server.enabled !== false && server.status === 'configured' &&
    server.transport === 'http' && server.authMode === 'oauth' && server.url && server.installationId &&
    (server.id === server.installationId || server.id === 'mousse:' + server.installationId) &&
    !server.command && !server.cwd && !server.args?.length && !Object.keys(server.headers ?? {}).length &&
    !Object.keys(server.env ?? {}).length && server.auth?.clientSecret === undefined)
  const config = { ...server, configRevision: undefined }
  const scopes = server.auth?.scopes ?? []
  requireValid(Array.isArray(scopes) && scopes.every(scope => typeof scope === 'string' && /^[!#-\[\]-~]+$/.test(scope)))
  requireValid(server.configRevision === mcpConfigRevision(config) ||
    server.configRevision === mcpConfigRevision({ ...config, authMode: undefined }))
  return https(server.url)
}

// Only SDK discovery at the two approved origins, then the exact discovered
// registration, authorization and token endpoints under the pinned issuer.
function signIn(server: McpServerConfig, endpoint: URL, issuer: URL, signal: AbortSignal, open: OpenExternalFn) {
  const scopes = server.auth?.scopes ?? []
  const discovery = new Set([
    endpoint.origin + '/.well-known/oauth-protected-resource',
    endpoint.origin + '/.well-known/oauth-protected-resource' + endpoint.pathname,
    issuer.origin + '/.well-known/oauth-authorization-server',
    issuer.origin + '/.well-known/openid-configuration'
  ])
  function endpoints() {
    const state = provider.discoveryState()
    const metadata = state?.authorizationServerMetadata
    requireValid(state && metadata && https(state.authorizationServerUrl).href === issuer.href &&
      https(metadata.issuer).href === issuer.href)
    const resource = state.resourceMetadata
    if (resource) {
      requireValid(https(resource.resource).href === endpoint.href)
      if (!scopes.length) requireValid(!resource.scopes_supported?.length)
    }
    function pinned(value: string) {
      const url = https(value)
      requireValid(url.origin === issuer.origin)
      return url.href
    }
    return {
      authorize: pinned(metadata.authorization_endpoint),
      token: pinned(metadata.token_endpoint),
      register: metadata.registration_endpoint && pinned(metadata.registration_endpoint)
    }
  }
  const provider: FileMcpOAuthProvider = FileMcpOAuthProvider.transient(server.id, endpoint.href, server.auth, async value => {
    const url = new URL(value)
    const params = url.searchParams
    requireValid(!signal.aborted && !url.username && !url.password && !url.hash &&
      url.origin + url.pathname === endpoints().authorize && provider.isOwnCallback(url) &&
      params.get('redirect_uri') === provider.redirectUrl && params.get('response_type') === 'code' &&
      params.get('code_challenge_method') === 'S256' && params.get('code_challenge') &&
      (params.get('scope') ?? '') === scopes.join(' '))
    await publicAddress(url, signal)
    await open(value)
  }, signal)
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = https(request.url)
    if (request.method === 'GET') requireValid(discovery.has(url.href))
    else {
      const { token, register } = endpoints()
      requireValid(request.method === 'POST' && (url.href === token || url.href === register))
    }
    requireValid(!signal.aborted)
    return send(request, signal)
  }
  return authorizeMcpOAuth(provider, { signal, fetchFn, scope: scopes.join(' ') })
}

export function groupMcpOAuth(options: GroupMcpOAuthOptions) {
  const { codec, lifetime, profileId, groupId, isolatedProfileId, isolatedProfileRoot, openExternal } = options
  const server = structuredClone(options.server)
  requireValid(profileId && groupId && isolatedProfileId && profileId !== isolatedProfileId && isAbsolute(isolatedProfileRoot))
  const endpoint = validate(server, isolatedProfileId)
  const issuer = https(options.issuer)
  requireValid(issuer.pathname === '/')
  const key = digest([profileId, groupId, isolatedProfileId, server.installationId])
  const binding = digest([key, endpoint.href, issuer.href, server.configRevision, server.auth?.scopes ?? []])
  const dir = join(isolatedProfileRoot, 'group-mcp-oauth')
  const path = join(dir, key + '.sealed')

  function check(signal: AbortSignal) {
    requireValid(!signal.aborted && !lifetime.aborted && codec.osProtected?.() === true &&
      !codec.plainAtRest && codec.canEncrypt())
  }

  function read(signal: AbortSignal): Grant {
    check(signal)
    requireValid(lstatSync(dir).isDirectory() && lstatSync(path).isFile())
    const plain = codec.decrypt(readFileSync(path))
    requireValid(plain)
    const grant: Grant = JSON.parse(plain)
    requireValid(grant.binding === binding && typeof grant.generation === 'string' && grant.generation &&
      typeof grant.access === 'string' && /^[A-Za-z0-9._~+/-]+=*$/.test(grant.access) &&
      Number.isSafeInteger(grant.expires) && grant.expires > Date.now())
    return grant
  }

  return {
    async connect(signal: AbortSignal): Promise<void> {
      check(signal)
      invalidate(path)
      const owner = new AbortController()
      sessions.set(path, owner)
      const active = AbortSignal.any([signal, lifetime, owner.signal, AbortSignal.timeout(300_000)])
      const tmp = join(dir, randomUUID() + '.tmp')
      try {
        const provider = await signIn(server, endpoint, issuer, active, openExternal)
        check(active)
        const tokens = provider.tokens()
        requireValid(tokens && tokens.token_type.toLowerCase() === 'bearer' &&
          (!tokens.scope || tokens.scope.split(' ').every(scope => server.auth?.scopes?.includes(scope))) &&
          /^[A-Za-z0-9._~+/-]+=*$/.test(tokens.access_token) && tokens.expires_in &&
          Number.isSafeInteger(tokens.expires_in) && tokens.expires_in > 0)
        const expires = Date.now() + tokens.expires_in * 1000
        requireValid(Number.isSafeInteger(expires))
        const grant: Grant = { binding, generation: randomUUID(), access: tokens.access_token, expires }
        const plain = JSON.stringify(grant)
        const encrypted = codec.encrypt(plain)
        requireValid(encrypted && encrypted.length > 0 && !encrypted.equals(Buffer.from(plain)) && codec.decrypt(encrypted) === plain)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        requireValid(lstatSync(dir).isDirectory())
        writeFileSync(tmp, encrypted, { flag: 'wx', mode: 0o600, flush: true })
        check(active)
        renameSync(tmp, path)
        fsyncDirectorySync(dir)
      } catch {
        return unavailable()
      } finally {
        if (sessions.get(path) === owner) invalidate(path)
        try { if (lstatSync(dir).isDirectory()) rmSync(tmp, { force: true }) } catch { /* encrypted temporary only */ }
      }
    },
    async load(signal: AbortSignal): Promise<Transport | undefined> {
      try {
        const { generation, expires } = read(signal)
        const owner = sessions.get(path) ?? new AbortController()
        sessions.set(path, owner)
        const active = AbortSignal.any([signal, lifetime, owner.signal, AbortSignal.timeout(Math.min(2_147_483_647, Math.max(0, expires - Date.now())))])
        const authenticated: typeof fetch = async (input, init) => {
          try {
            const request = new Request(input, init)
            requireValid(request.url === endpoint.href && ['GET', 'POST', 'DELETE'].includes(request.method) &&
              !['authorization', 'proxy-authorization', 'cookie', 'host'].some(name => request.headers.has(name)))
            const response = await send(request, active, () => {
              const current = read(active)
              requireValid(current.generation === generation)
              return current.access
            })
            check(active)
            requireValid(read(active).generation === generation && !response.redirected)
            if (response.status === 401) {
              invalidate(path)
              rmSync(path, { force: true })
              unavailable()
            }
            return response
          } catch {
            return unavailable()
          }
        }
        // A fresh grant must never silently inherit a previous account's tool selections.
        return { fetch: authenticated, lifetime: active, grantId: digest([binding, generation]) }
      } catch {
        return undefined
      }
    },
    async disconnect(): Promise<void> {
      invalidate(path)
      try {
        const folder = lstatSync(dir, { throwIfNoEntry: false })
        if (!folder) return
        requireValid(folder.isDirectory())
        rmSync(path, { force: true })
        fsyncDirectorySync(dir)
      } catch {
        return unavailable()
      }
    }
  }
}
