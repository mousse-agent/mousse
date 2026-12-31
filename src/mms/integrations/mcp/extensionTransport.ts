/**
 * The restricted launch path for MCP servers an installed extension declares (`source: 'extension'`), design §5.1.3.
 *
 * Unlike configured servers, nothing here reads the daemon's environment or the profile's general secrets:
 * - values expand only `${extensionRoot}` and `${secret:<slot>}` for a slot the manifest declares, read from the
 *   extension's private secret name `ext.<extensionId>.<slot>`; `$VAR`, `${VAR}` and `%VAR%` stay literal;
 * - a child process starts from a minimal OS allowlist (`PATH`, home, temp, `SYSTEMROOT`) with loader-injection
 *   variables removed;
 * - a remote server must be `https:` and its host one the manifest declares with `network:<host>`, on the first
 *   request and on every redirect.
 */
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'
import type { McpServerConfig } from '../../../shared/integrations'
import { extensionSecretName } from '../../../shared/extensions/manifest'

export type ExtensionTransportErrorCode =
  | 'undeclared_secret_slot'
  | 'remote_not_https'
  | 'remote_host_not_allowed'
  | 'too_many_redirects'
  | 'cross_origin_redirect'
  | 'command_outside_package'
  | 'extension_inactive'
  | 'crash_loop'

export class ExtensionTransportError extends Error {
  constructor(readonly code: ExtensionTransportErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionTransportError'
  }
}

/** An MCP server record projected from an installed extension. The launch data MMS trusts comes from `resolveLaunch`. */
export type ExtensionMcpServerConfig = McpServerConfig & {
  source: 'extension'
  extensionId: string
  extensionName: string
  /** The verified package folder, `blobs/<sha256>/`. */
  extensionRoot: string
  allowedSecretSlots: string[]
  /** Hosts from the manifest's `network:<host>` permissions. */
  allowedConnectHosts: string[]
  extensionGeneration: number
  /** Capability-only server: hidden from agent tool discovery and never started by ordinary tool listing. */
  privateOnly?: boolean
}

/** What MMS trusts when it launches an extension server: read from the active installed record, never from a config. */
export interface ExtensionMcpLaunch {
  extensionId: string
  generation: number
  extensionRoot: string
  declaredSecretSlots: readonly string[]
  allowedHosts: readonly string[]
  transport: 'stdio' | 'http' | 'sse'
  /** stdio: absolute command inside `extensionRoot`, `${extensionRoot}` already expanded. */
  command?: string
  args?: string[]
  /** Unexpanded manifest values. */
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  /**
   * Reads `ext.<extensionId>.<slot>` from the profile's secret store only (never the daemon's environment). Without
   * it every `${secret:…}` expands empty.
   */
  resolveSecret?: (name: string) => string | undefined
}

/** Who a call to an extension server is for, as the service knows it: never what the agent, window or payload says. */
export interface ExtensionMcpCaller {
  ownerKind: 'thread' | 'bot'
  ownerId: string
}

export interface ExtensionMcpLaunchResolver {
  /**
   * The current launch of an extension server, or `undefined` when its extension is no longer active. With `accounts`,
   * its secrets hold only those of the extension's accounts.
   */
  resolveLaunch(server: McpServerConfig, accounts?: readonly string[]): ExtensionMcpLaunch | undefined
  /**
   * The extension's accounts (emails) `caller` may use now, or `undefined` for every account. Without a caller (one
   * nobody can name, and the tool list all callers share): every account only while nobody is limited, else none.
   */
  accountsFor(server: McpServerConfig, caller?: ExtensionMcpCaller): readonly string[] | undefined
}

export interface ExtensionValueContext {
  extensionId: string
  extensionRoot: string
  declaredSecretSlots: readonly string[]
  /** Reads one profile secret by its full name (`ext.<extensionId>.<slot>`). */
  resolveSecret: (name: string) => string | undefined
}

/** Environment variables an extension may never set or inherit: they make a child process load foreign code. */
export const EXTENSION_FORBIDDEN_ENV_KEY = /^(?:NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_.*|ELECTRON_RUN_AS_NODE|ELECTRON_NO_ASAR|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|RUBYOPT|BASH_ENV|ENV)$/i

const EXPANSION = /\$\{(extensionRoot|secret:([^}]*))\}/g

/**
 * Expands one manifest value. `${extensionRoot}` → the package folder; `${secret:<slot>}` → the stored value of
 * `ext.<extensionId>.<slot>` (empty and reported missing when unset). A slot the manifest does not declare throws.
 * Anything else, including `$HOME`, `${HOME}` and `%HOME%`, stays as written.
 */
export function expandExtensionValue(value: string, ctx: ExtensionValueContext, missing?: Set<string>): string {
  return value.replace(EXPANSION, (_match, token: string, slot: string | undefined) => {
    if (token === 'extensionRoot') return ctx.extensionRoot
    const key = slot ?? ''
    if (!ctx.declaredSecretSlots.includes(key)) {
      throw new ExtensionTransportError('undeclared_secret_slot', `Extension ${ctx.extensionId} uses secret '${key}', which its manifest does not declare.`)
    }
    const secret = ctx.resolveSecret(extensionSecretName(ctx.extensionId, key))
    if (secret === undefined || secret === '') {
      missing?.add(key)
      return ''
    }
    return secret
  })
}

/** Expands every value of an env or header record (see `expandExtensionValue`) and drops forbidden env keys. */
export function resolveExtensionServerEnv(
  rawEnv: Record<string, string> | undefined,
  ctx: ExtensionValueContext
): { env: Record<string, string>; missingSecrets: string[] } {
  const missing = new Set<string>()
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawEnv ?? {})) {
    if (EXTENSION_FORBIDDEN_ENV_KEY.test(key)) continue
    env[key] = expandExtensionValue(String(value), ctx, missing)
  }
  return { env, missingSecrets: [...missing].sort() }
}

const POSIX_ALLOWED = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG']
const WINDOWS_ALLOWED = ['PATH', 'PATHEXT', 'USERPROFILE', 'TEMP', 'TMP', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC']

/**
 * The base environment of an extension child process: only the OS basics a program needs to start, copied from
 * `source`. Nothing Mousse- or provider-specific, no loader variables. On Windows names match case-insensitively.
 */
export function buildRestrictedChildEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const allowed = platform === 'win32' ? WINDOWS_ALLOWED : POSIX_ALLOWED
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value.startsWith('()')) continue
    const name = platform === 'win32' ? key.toUpperCase() : key
    if (!allowed.includes(name)) continue
    env[platform === 'win32' ? name : key] = value
  }
  return env
}

/** The full environment of an extension child process: the restricted base plus the extension's expanded values. */
export function buildExtensionChildEnv(
  rawEnv: Record<string, string> | undefined,
  ctx: ExtensionValueContext,
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { env: Record<string, string>; missingSecrets: string[] } {
  const resolved = resolveExtensionServerEnv(rawEnv, ctx)
  return { env: { ...buildRestrictedChildEnv(source, platform), ...resolved.env }, missingSecrets: resolved.missingSecrets }
}

/** Throws unless `command` (already expanded) is a path inside `extensionRoot`. */
export function assertCommandInsidePackage(command: string, extensionRoot: string): string {
  const absolute = resolvePath(extensionRoot, command)
  const rel = relative(resolvePath(extensionRoot), absolute)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ExtensionTransportError('command_outside_package', 'An extension command must be a file inside its package.')
  }
  return absolute
}

const JS_EXTENSION_COMMAND = /\.(?:mjs|cjs|js)$/i

export interface ExtensionStdioRuntime {
  execPath?: string
  electron?: boolean
}

/**
 * Resolves how Mousse spawns a verified package-internal stdio command.
 * JavaScript entrypoints (`.mjs`, `.cjs`, `.js`) run through Mousse's own Node/Electron runtime so universal
 * extensions work across Windows, macOS and Linux without a system Node install or executable shebang.
 */
export function resolveExtensionStdioCommand(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  extensionRoot: string,
  runtime: ExtensionStdioRuntime = {}
): { command: string; args: string[]; env: Record<string, string> } {
  const inside = assertCommandInsidePackage(command, extensionRoot)
  if (!JS_EXTENSION_COMMAND.test(inside)) {
    return { command: inside, args: [...args], env }
  }
  const execPath = runtime.execPath ?? process.execPath
  const isElectron = runtime.electron ?? Boolean(process.versions.electron)
  return {
    command: execPath,
    args: [inside, ...args],
    env: isElectron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env
  }
}

/** Parses `url` and throws unless it is `https:` to a host in `allowedHosts` (exact, case-insensitive). */
export function assertExtensionRemoteUrlAllowed(url: string | URL, allowedHosts: readonly string[]): URL {
  let parsed: URL
  try {
    parsed = url instanceof URL ? url : new URL(url)
  } catch {
    throw new ExtensionTransportError('remote_not_https', 'An extension MCP server URL must be a valid https: URL.')
  }
  if (parsed.protocol !== 'https:') {
    throw new ExtensionTransportError('remote_not_https', 'An extension MCP server may only be reached over https:.')
  }
  const host = parsed.hostname.toLowerCase()
  if (!allowedHosts.some((allowed) => allowed.toLowerCase() === host)) {
    throw new ExtensionTransportError('remote_host_not_allowed', `The extension did not declare network access to ${host}.`)
  }
  return parsed
}

const MAX_REDIRECTS = 5

/** Headers that always carry credentials. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key'])

/**
 * Headers the MCP transports or `fetch` set themselves and that carry no credential. Any other header on a request came
 * from the manifest (`headers`, typically `${secret:<slot>}` tokens under any name), so it is treated as a credential.
 */
const BENIGN_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'content-length',
  'last-event-id',
  'mcp-protocol-version',
  'mcp-session-id',
  'user-agent'
])

/** Names (lower-case) of manifest headers whose value expands a `${secret:<slot>}` reference. */
export function extensionSecretHeaderNames(rawHeaders: Record<string, string> | undefined): string[] {
  return Object.entries(rawHeaders ?? {})
    .filter(([, value]) => /\$\{secret:[^}]*\}/.test(value))
    .map(([name]) => name.toLowerCase())
}

export interface ExtensionFetchOptions {
  /** Extra header names (any case) that carry credentials, e.g. from `extensionSecretHeaderNames`. */
  sensitiveHeaders?: readonly string[]
}

function carriesCredentials(headers: Headers, sensitive: ReadonlySet<string>): boolean {
  for (const name of headers.keys()) {
    const lower = name.toLowerCase()
    if (CREDENTIAL_HEADERS.has(lower) || sensitive.has(lower) || !BENIGN_HEADERS.has(lower)) return true
  }
  return false
}

/**
 * A `fetch` that checks every URL (the first and each redirect) with `assertExtensionRemoteUrlAllowed` and follows
 * redirects itself, so a server cannot bounce Mousse to a host the extension never declared. A request carrying
 * credentials (`Authorization`, `Cookie`, `Proxy-Authorization`, `X-API-Key`, a `${secret:…}` header, or any header
 * the transport does not set itself) never follows a redirect to another origin (scheme, host or port): the expanded
 * secret would otherwise reach a recipient it was not written for. Redirect and refused bodies are cancelled.
 */
export function createExtensionFetch(
  allowedHosts: readonly string[],
  baseFetch: typeof fetch = fetch,
  options: ExtensionFetchOptions = {}
): typeof fetch {
  const sensitive = new Set((options.sensitiveHeaders ?? []).map((name) => name.toLowerCase()))
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url = assertExtensionRemoteUrlAllowed(typeof input === 'string' || input instanceof URL ? input : input.url, allowedHosts)
    const headers = new Headers(typeof input === 'string' || input instanceof URL ? undefined : input.headers)
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
    const credentialed = carriesCredentials(headers, sensitive)
    let request: RequestInit = { ...init, redirect: 'manual' }
    for (let hop = 0; ; hop++) {
      const response = await baseFetch(url, request)
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
      if (!location) return response
      await response.body?.cancel().catch(() => undefined)
      if (hop >= MAX_REDIRECTS) throw new ExtensionTransportError('too_many_redirects', 'The extension MCP server redirected too many times.')
      const next = assertExtensionRemoteUrlAllowed(new URL(location, url), allowedHosts)
      if (credentialed && next.origin !== url.origin) {
        throw new ExtensionTransportError(
          'cross_origin_redirect',
          `The extension MCP server redirected an authenticated request from ${url.host} to ${next.host}; Mousse does not forward its credentials to another origin.`
        )
      }
      url = next
      // 303 (and 301/302 after POST, as browsers do) turns into a GET without a body.
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && (request.method ?? 'GET').toUpperCase() === 'POST')) {
        request = { ...request, method: 'GET', body: undefined }
      }
    }
  }) as typeof fetch
}
