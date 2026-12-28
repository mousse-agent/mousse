import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { McpServerConfig } from '../../../shared/integrations'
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
type Transport = { fetch: typeof fetch; lifetime: AbortSignal }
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
  return url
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
    return fetch(request, { redirect: 'error', credentials: 'omit', signal: AbortSignal.any([request.signal, signal]) })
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
          /^[A-Za-z0-9._~+/-]+=*$/.test(tokens.access_token) && tokens.expires_in &&
          Number.isSafeInteger(tokens.expires_in) && tokens.expires_in > 0)
        const expires = Date.now() + tokens.expires_in * 1000
        requireValid(Number.isSafeInteger(expires))
        const grant: Grant = { binding, generation: randomUUID(), access: tokens.access_token, expires }
        const encrypted = codec.encrypt(JSON.stringify(grant))
        requireValid(encrypted?.length)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        requireValid(lstatSync(dir).isDirectory())
        writeFileSync(tmp, encrypted, { flag: 'wx', mode: 0o600 })
        check(active)
        renameSync(tmp, path)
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
            const current = read(active)
            requireValid(current.generation === generation)
            const headers = new Headers(request.headers)
            headers.set('Authorization', 'Bearer ' + current.access)
            const response = await fetch(request, {
              headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.any([request.signal, active])
            })
            check(active)
            requireValid(read(active).generation === generation && !response.redirected)
            return response
          } catch {
            return unavailable()
          }
        }
        return { fetch: authenticated, lifetime: active }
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
      } catch {
        return unavailable()
      }
    }
  }
}
