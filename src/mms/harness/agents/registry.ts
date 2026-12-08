/**
 * The ACP agent registry (https://agentclientprotocol.com/registry): fetched with hard caps,
 * cached in the installation, and decoded leniently, so one bad entry drops only itself. Every
 * value that later becomes a path, a download or a launch is validated here first.
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { RESERVED_AGENT_IDS, reservedAgentMessage, type RegistryAgentView, type RegistryChecksum } from '../../../shared/harness/types'

export { RESERVED_AGENT_IDS, reservedAgentMessage }
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import { HOME_VARIABLES, isInheritedCredential } from '../env'
import { ICON_MAX_BYTES, RegistryIconCache, registryIconSource, registryIconUrl, sanitizeRegistrySvg, type IconOutcome, type IconView } from './registryIcons'

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
export const REGISTRY_MAX_BYTES = 1024 * 1024
export const REGISTRY_TIMEOUT_MS = 30_000
export const REGISTRY_MAX_AGENTS = 512
/** The registry's host: the only place agent icons are fetched from. */
export const REGISTRY_HOST = new URL(REGISTRY_URL).host
/** One icon fetch's deadline. */
export const ICON_TIMEOUT_MS = 8_000
/** Icon fetches at once, so a first search does not open dozens of connections. */
export const ICON_CONCURRENCY = 4
const ICON_TOO_LARGE = 'The icon is larger than Mousse accepts.'

const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/
/** One release: three numbers, then any pre-release or build parts (`1.2.3`, `v0.4.0-beta.1+7`). */
const RELEASE = /^v?\d+\.\d+\.\d+([-+][0-9A-Za-z][0-9A-Za-z.-]*)*$/
/** An npm package name, with or without a scope. */
const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
/** A Python package name. */
const PYPI_NAME = /^[a-z0-9][\w.-]*$/i
const SHA256 = /^[a-f0-9]{64}$/i

/**
 * Whether a package runner spec names one release of one package: `name@1.2.3` for npm (scoped
 * names too), `name==1.2.3` or `name@1.2.3` for Python. A tag (`latest`) or a range never passes.
 */
export function pinnedPackage(spec: string, runner: 'npx' | 'uvx'): boolean {
  const separator = runner === 'uvx' && spec.includes('==') ? '==' : '@'
  const split = spec.lastIndexOf(separator)
  if (split <= 0) return false
  const name = spec.slice(0, split)
  const version = spec.slice(split + separator.length)
  return (runner === 'npx' ? NPM_NAME : PYPI_NAME).test(name) && RELEASE.test(version)
}

/** Registry platform keys. */
export type RegistryPlatform = 'darwin-aarch64' | 'darwin-x86_64' | 'linux-aarch64' | 'linux-x86_64' | 'windows-aarch64' | 'windows-x86_64'

export interface RegistryBinaryTarget {
  archive: string
  /** Relative to the archive root, `/`-separated; never absolute or with `..`. */
  cmd: string
  sha256?: string
  args: string[]
  env: Record<string, string>
}

export interface RegistryPackage {
  package: string
  args: string[]
  env: Record<string, string>
}

export interface RegistryAgent {
  id: string
  name: string
  version: string
  description: string
  authors: string[]
  license?: string
  website?: string
  repository?: string
  /** The agent's SVG icon on the registry's own host (`registryIconUrl`). */
  icon?: string
  distribution: {
    binary?: Partial<Record<RegistryPlatform, RegistryBinaryTarget>>
    npx?: RegistryPackage
    uvx?: RegistryPackage
  }
}

/**
 * Agents that have their own entry in Mousse (or must not be added as a generic agent): hidden
 * from search. Claude runs only through Claude Code.
 */
export const COVERED_AGENT_IDS: Readonly<Record<string, string>> = {
  // Grok's former CLI agent; Grok Build is its own entry (`cursor`).
  'grok-build': 'cursor',
  cursor: 'cursor',
  // OpenCode's registry entry is what Mousse installs for its OpenCode entry (`opencodeDriver`).
  opencode: 'opencode',
  // The registry's legacy alias of the same release.
  'opencode-v2': 'opencode',
  'antigravity-acp': 'antigravity',
  'claude-acp': 'claude',
  'codex-acp': 'codex'
}

/** What a registry agent installs as on one computer. */
export type ResolvedDistribution =
  | { kind: 'binary'; platform: RegistryPlatform; target: RegistryBinaryTarget; archive: ArchiveFormat | undefined }
  | { kind: 'npx'; spec: RegistryPackage; name: string; packageVersion: string }
  | { kind: 'uvx'; spec: RegistryPackage }

export type ArchiveFormat = 'zip' | 'tar.gz'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined
}

function httpsUrl(value: unknown): string | undefined {
  const text = boundedString(value, 2_048)
  if (!text) return undefined
  try {
    const url = new URL(text)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
}

/** A registry `cmd` as path segments: relative, `\` read as `/`, no `.`/`..`, drive or UNC form. */
export function commandSegments(command: string): string[] | undefined {
  const parts = command.trim().split(/[\\/]/)
  // A leading separator (`/x`, `\\server`) or a drive (`C:`) names a place outside the install.
  if (parts[0] === '' || /^[A-Za-z]:/.test(parts[0]!)) return undefined
  const segments: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..' || unsafeSegment(part)) return undefined
    segments.push(part)
  }
  return segments.length ? segments : undefined
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i

/**
 * A path segment Windows would read as something else, on every platform: `:` (an NTFS alternate
 * stream the receipt cannot see), `<>"|?*`, control characters, a trailing dot or space (dropped
 * by Windows, so two names meet), and reserved device names (`CON`, `NUL`, `COM1`…).
 */
export function unsafeSegment(segment: string): boolean {
  return /[<>:"|?*\x00-\x1f]/.test(segment) || /[. ]$/.test(segment) || WINDOWS_RESERVED.test(segment)
}

/** Names the registry may never set for an agent: the launch path, loaders, homes and credentials. */
export function droppedVariable(name: string): boolean {
  const upper = name.toUpperCase()
  if (upper === 'PATH' || upper === 'NODE_OPTIONS' || upper === 'NODE_PATH') return true
  if (upper.startsWith('LD_') || upper.startsWith('DYLD_') || upper.startsWith('ELECTRON_')) return true
  const homes = Object.values(HOME_VARIABLES).map((variable) => variable!.toUpperCase())
  return homes.includes(upper) || isInheritedCredential(upper) || upper === 'HOME' || upper === 'USERPROFILE'
}

/** Registry variables without the ones Mousse never passes on (`droppedVariable`). */
export function cleanEnv(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const env: Record<string, string> = {}
  for (const [name, entry] of Object.entries(value).slice(0, 64)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || droppedVariable(name)) continue
    const text = boundedString(entry, 1_024)
    if (text !== undefined) env[name] = text
  }
  return env
}

function cleanArgs(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 64) return undefined
  const args = value.filter((arg): arg is string => typeof arg === 'string' && arg.length <= 1_024)
  return args.length === value.length ? args : undefined
}

function decodeBinaryTarget(value: unknown): RegistryBinaryTarget | undefined {
  if (!isRecord(value)) return undefined
  const archive = httpsUrl(value.archive)
  const cmd = boundedString(value.cmd, 1_024)
  const args = cleanArgs(value.args)
  if (!archive || !cmd || !commandSegments(cmd) || !args) return undefined
  if (value.sha256 !== undefined && (typeof value.sha256 !== 'string' || !SHA256.test(value.sha256))) return undefined
  return { archive, cmd, ...(typeof value.sha256 === 'string' ? { sha256: value.sha256.toLowerCase() } : {}), args, env: cleanEnv(value.env) }
}

function decodePackage(value: unknown, runner: 'npx' | 'uvx'): RegistryPackage | undefined {
  if (!isRecord(value)) return undefined
  const spec = boundedString(value.package, 256)
  const args = cleanArgs(value.args)
  if (!spec || !pinnedPackage(spec, runner) || !args) return undefined
  return { package: spec, args, env: cleanEnv(value.env) }
}

const PLATFORMS: readonly RegistryPlatform[] = ['darwin-aarch64', 'darwin-x86_64', 'linux-aarch64', 'linux-x86_64', 'windows-aarch64', 'windows-x86_64']

/**
 * One registry entry, or undefined when any field that matters is invalid. An icon is kept only
 * on `registryHost` (the registry's own); one anywhere else is dropped, not the entry.
 */
export function decodeAgent(value: unknown, registryHost: string = REGISTRY_HOST): RegistryAgent | undefined {
  if (!isRecord(value)) return undefined
  const id = boundedString(value.id, 64)
  const version = boundedString(value.version, 64)
  const name = boundedString(value.name, 160)?.trim()
  if (!id || !AGENT_ID.test(id) || !version || !VERSION.test(version) || !name) return undefined
  const distribution = isRecord(value.distribution) ? value.distribution : {}
  const binary: Partial<Record<RegistryPlatform, RegistryBinaryTarget>> = {}
  if (isRecord(distribution.binary))
    for (const platform of PLATFORMS) {
      const target = decodeBinaryTarget(distribution.binary[platform])
      if (target) binary[platform] = target
    }
  const npx = distribution.npx === undefined ? undefined : decodePackage(distribution.npx, 'npx')
  const uvx = distribution.uvx === undefined ? undefined : decodePackage(distribution.uvx, 'uvx')
  if (!Object.keys(binary).length && !npx && !uvx) return undefined
  const authors = Array.isArray(value.authors) ? value.authors.filter((author): author is string => typeof author === 'string' && author.length <= 256).slice(0, 16) : []
  const license = boundedString(value.license, 128)
  const website = httpsUrl(value.website)
  const repository = httpsUrl(value.repository)
  const icon = registryIconUrl(value.icon, registryHost)
  return {
    id,
    name,
    version,
    description: boundedString(value.description, 1_024) ?? '',
    authors,
    ...(license ? { license } : {}),
    ...(website ? { website } : {}),
    ...(repository ? { repository } : {}),
    ...(icon ? { icon } : {}),
    distribution: {
      ...(Object.keys(binary).length ? { binary } : {}),
      ...(npx ? { npx } : {}),
      ...(uvx ? { uvx } : {})
    }
  }
}

/** The registry document: its valid entries (at most `REGISTRY_MAX_AGENTS`), the rest dropped. */
export function decodeRegistry(value: unknown, registryHost: string = REGISTRY_HOST): RegistryAgent[] {
  if (!isRecord(value) || !Array.isArray(value.agents)) throw new Error('The ACP registry is not in the expected format.')
  const agents: RegistryAgent[] = []
  const seen = new Set<string>()
  for (const entry of value.agents.slice(0, REGISTRY_MAX_AGENTS)) {
    const agent = decodeAgent(entry, registryHost)
    if (!agent || seen.has(agent.id)) continue
    seen.add(agent.id)
    agents.push(agent)
  }
  return agents
}

/** This computer's registry platform keys, best first: Windows on Arm also runs x64 builds. */
const REGISTRY_OS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'darwin', linux: 'linux', win32: 'windows' }
const REGISTRY_CPU: Readonly<Record<string, string>> = { arm64: 'aarch64', x64: 'x86_64' }

export function platformKeys(platform: NodeJS.Platform = process.platform, arch: string = process.arch): RegistryPlatform[] {
  const os = REGISTRY_OS[platform]
  const cpu = REGISTRY_CPU[arch]
  if (!os || !cpu) return []
  const keys = [`${os}-${cpu}` as RegistryPlatform]
  // Windows on Arm emulates x64 programs, so an x64 build serves when there is no Arm one.
  if (os === 'windows' && cpu === 'aarch64') keys.push('windows-x86_64')
  return keys
}

export function archiveFormat(url: string): ArchiveFormat | undefined {
  const path = new URL(url).pathname.toLowerCase()
  if (path.endsWith('.zip')) return 'zip'
  if (path.endsWith('.tar.gz') || path.endsWith('.tgz')) return 'tar.gz'
  return undefined
}

/** `name@1.2.3` (scoped names too) as name and version without a leading `v`. */
export function packageSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf('@')
  return { name: spec.slice(0, at), version: spec.slice(at + 1).replace(/^v/i, '') }
}

/** What Mousse installs for `agent` here: a binary when one fits, else npx, else uvx (not offered yet). */
export function resolveDistribution(agent: RegistryAgent, keys: readonly RegistryPlatform[] = platformKeys(), prefer?: 'binary' | 'npx'): ResolvedDistribution | undefined {
  const platform = keys.find((key) => agent.distribution.binary?.[key])
  const binary: ResolvedDistribution | undefined = platform
    ? { kind: 'binary', platform, target: agent.distribution.binary![platform]!, archive: archiveFormat(agent.distribution.binary![platform]!.archive) }
    : undefined
  const npm = agent.distribution.npx
  const npx: ResolvedDistribution | undefined = npm ? { kind: 'npx', spec: npm, ...(({ name, version }) => ({ name, packageVersion: version }))(packageSpec(npm.package)) } : undefined
  if (prefer === 'npx') return npx
  if (prefer === 'binary') return binary
  return binary ?? npx ?? (agent.distribution.uvx ? { kind: 'uvx', spec: agent.distribution.uvx } : undefined)
}

/** The search row of an agent for this computer. */
export function agentView(agent: RegistryAgent, keys: readonly RegistryPlatform[] = platformKeys()): RegistryAgentView | undefined {
  const resolved = resolveDistribution(agent, keys)
  if (!resolved) return undefined
  const base = {
    id: agent.id,
    name: agent.name,
    version: agent.version,
    description: agent.description,
    authors: agent.authors,
    ...(agent.license ? { license: agent.license } : {}),
    ...(agent.website ? { website: agent.website } : {}),
    ...(agent.repository ? { repository: agent.repository } : {})
  }
  // Listed, so a search for it finds why; never added.
  const reserved = RESERVED_AGENT_IDS.has(agent.id) ? { unsupported: reservedAgentMessage(agent.id) } : {}
  if (resolved.kind === 'uvx')
    return { ...base, distribution: 'uvx', checksum: 'none', package: resolved.spec.package, args: resolved.spec.args, env: resolved.spec.env, unsupported: `Python (uvx) agents are not supported yet. Add it as a Custom command running uvx ${resolved.spec.package}.` }
  if (resolved.kind === 'npx')
    // npm checks every package against the npm registry's integrity hashes.
    return { ...base, distribution: 'npx', checksum: 'registry', package: resolved.spec.package, args: resolved.spec.args, env: resolved.spec.env, ...reserved }
  const checksum: RegistryChecksum = resolved.target.sha256 ? 'registry' : 'none'
  return {
    ...base,
    distribution: 'binary',
    checksum,
    artifactUrl: resolved.target.archive,
    args: resolved.target.args,
    env: resolved.target.env,
    ...(resolved.archive ? {} : { unsupported: 'Mousse installs zip and tar.gz downloads only.' }),
    ...reserved
  }
}

/**
 * How well an agent matches a search, higher is better, or undefined when a word of the query is
 * found nowhere. Each word scores by where it is found: a whole word of the id or name, the start
 * of one, anywhere in them, or in the authors and description. The whole query naming the agent
 * exactly comes first.
 */
function matchScore(agent: RegistryAgent, query: string): number | undefined {
  const wanted = query.trim().toLowerCase()
  const words = wanted.split(/\s+/).filter(Boolean)
  if (!words.length) return 0
  const title = `${agent.id} ${agent.name}`.toLowerCase()
  const titleWords = title.split(/[^a-z0-9]+/).filter(Boolean)
  const other = `${agent.authors.join(' ')} ${agent.description}`.toLowerCase()
  let score = wanted === agent.id.toLowerCase() || wanted === agent.name.toLowerCase() ? 100 : 0
  for (const word of words) {
    if (titleWords.includes(word)) score += 4
    else if (titleWords.some((titleWord) => titleWord.startsWith(word))) score += 3
    else if (title.includes(word)) score += 2
    else if (other.includes(word)) score += 1
    else return undefined
  }
  return score
}

/** Matching agents for this computer, best first; agents with their own Mousse entry are left out. */
export function searchAgents(agents: readonly RegistryAgent[], query: string, keys: readonly RegistryPlatform[] = platformKeys()): RegistryAgentView[] {
  return agents
    .filter((agent) => !Object.prototype.hasOwnProperty.call(COVERED_AGENT_IDS, agent.id))
    .flatMap((agent) => {
      const score = matchScore(agent, query)
      const view = score === undefined ? undefined : agentView(agent, keys)
      return view && score !== undefined ? [{ score, view }] : []
    })
    .sort((a, b) => b.score - a.score || a.view.name.localeCompare(b.view.name))
    .map((entry) => entry.view)
}

/** Reads a response body up to `max` bytes; longer bodies fail. */
async function readCapped(response: Response, max: number): Promise<string> {
  return Buffer.from(await readCappedBytes(response, max, 'The ACP registry is larger than Mousse accepts.')).toString('utf8')
}

async function readCappedBytes(response: Response, max: number, tooLarge: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) throw new Error(tooLarge)
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      throw new Error(tooLarge)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

export interface RegistryOptions {
  /** `<installationHome>/agents/registry.json`. */
  cachePath: string
  url?: string
  fetch?: typeof fetch
  now?: () => number
  /** How long a fetched copy is reused before the network is asked again. */
  maxAgeMs?: number
  /** `<installationHome>/agents/icons`; by default next to `cachePath`. */
  iconsDir?: string
  /** Test seam: one icon fetch's deadline. */
  iconTimeoutMs?: number
}

/**
 * The registry, network first with the cached copy as the fallback. A fetched copy is reused for
 * a few minutes, so typing a search does not refetch it.
 */
export class AcpRegistry {
  private memory?: { agents: RegistryAgent[]; atMs: number }
  private loading?: Promise<RegistryAgent[]>
  /** The cached file as last decoded, by its modification time (snapshots ask often). */
  private disk?: { mtimeMs: number; agents: RegistryAgent[] }
  private readonly host: string
  private readonly icons: RegistryIconCache
  /** Icon fetches queued or under way, by agent id, so one agent's icon is fetched once at a time. */
  private readonly iconFetches = new Map<string, Promise<boolean>>()
  private readonly iconsQueued = new Set<string>()
  /** Agents whose icon was fetched since the list was last downloaded: a search retries a failure once per download. */
  private readonly iconsTried = new Set<string>()

  constructor(private readonly options: RegistryOptions) {
    this.host = new URL(options.url ?? REGISTRY_URL).host
    this.icons = new RegistryIconCache(options.iconsDir ?? join(dirname(options.cachePath), 'icons'))
  }

  async agents(signal?: AbortSignal): Promise<RegistryAgent[]> {
    const now = this.options.now?.() ?? Date.now()
    if (this.memory && now - this.memory.atMs < (this.options.maxAgeMs ?? 5 * 60_000)) return this.memory.agents
    this.loading ??= this.load(signal).finally(() => {
      this.loading = undefined
    })
    return this.loading
  }

  /** An agent at its current registry version, or undefined. */
  async agent(agentId: string, signal?: AbortSignal): Promise<RegistryAgent | undefined> {
    return (await this.agents(signal)).find((agent) => agent.id === agentId)
  }

  /** The cached copy only, without the network (launch-metadata advisories). */
  cached(): RegistryAgent[] {
    if (this.memory) return this.memory.agents
    try {
      const { mtimeMs } = statSync(this.options.cachePath)
      if (this.disk?.mtimeMs !== mtimeMs) this.disk = { mtimeMs, agents: decodeRegistry(JSON.parse(readFileSync(this.options.cachePath, 'utf8')), this.host) }
      return this.disk.agents
    } catch {
      return []
    }
  }

  /**
   * Matching agents with the icons already cached. Missing ones are fetched in the background (a
   * few at a time) and marked `iconPending`; the next search returns them. The search never waits
   * for an icon.
   */
  async search(query: string, signal?: AbortSignal): Promise<RegistryAgentView[]> {
    const agents = await this.agents(signal)
    const views = searchAgents(agents, query)
    const shown = new Set(views.map((view) => view.id))
    const missing = agents.filter((agent) => shown.has(agent.id) && this.wantsIcon(agent, true))
    if (missing.length) void this.fetchIcons(missing)
    return views.map((view) => {
      const icon = this.icon(view.id)
      if (icon) return { ...view, ...icon }
      return this.iconsQueued.has(view.id) || this.iconFetches.has(view.id) ? { ...view, iconPending: true } : view
    })
  }

  /** An agent's cached icon, from disk only (snapshots ask on every build). */
  icon(agentId: string): IconView | undefined {
    return this.icons.read(agentId)
  }

  /**
   * For a snapshot of an added agent: fetches its icon when the cached registry list names one
   * that was never fetched for this version of the agent. Never downloads the list, and never
   * tries again an icon that failed or was refused for the same version; a search does that. True
   * when a new icon was stored.
   */
  async cacheIcon(agentId: string): Promise<boolean> {
    const agent = this.cached().find((entry) => entry.id === agentId)
    return agent && this.wantsIcon(agent, false) ? this.fetchIcon(agent) : false
  }

  /**
   * Whether to fetch an agent's icon: it lists one, and no fetch for its current registry version
   * and icon URL is remembered, or the stored icon is gone. A failed fetch is tried again only by a
   * search (`userAsked`), once after each download of the list; a refused icon waits for a new
   * version or icon URL.
   */
  private wantsIcon(agent: RegistryAgent, userAsked: boolean): boolean {
    if (!agent.icon || !this.icons.pathOf(agent.id) || this.iconsQueued.has(agent.id) || this.iconFetches.has(agent.id)) return false
    const last = this.icons.attempt(agent.id)
    if (!last || last.source !== registryIconSource(agent)) return true
    if (last.outcome === 'stored') return !this.icons.read(agent.id)
    return last.outcome === 'failed' && userAsked && !this.iconsTried.has(agent.id)
  }

  /** Fetches `agents`' icons, `ICON_CONCURRENCY` at a time; one failure costs only its icon. */
  private async fetchIcons(agents: readonly RegistryAgent[]): Promise<void> {
    for (const agent of agents) this.iconsQueued.add(agent.id)
    const queue = [...agents]
    const worker = async () => {
      for (let agent = queue.shift(); agent; agent = queue.shift()) {
        this.iconsQueued.delete(agent.id)
        await this.fetchIcon(agent)
      }
    }
    await Promise.all(Array.from({ length: Math.min(ICON_CONCURRENCY, queue.length) }, worker))
  }

  /**
   * One icon: from the registry host only, no redirects, at most `ICON_MAX_BYTES`, cleaned before
   * it is stored. How it ended is remembered for this version of the agent.
   */
  private fetchIcon(agent: RegistryAgent): Promise<boolean> {
    const running = this.iconFetches.get(agent.id)
    if (running) return running
    const url = agent.icon
    if (!url) return Promise.resolve(false)
    this.iconsTried.add(agent.id)
    const fetched = (async () => {
      let outcome: IconOutcome = 'failed'
      try {
        // `decodeRegistry` keeps only icons on the registry host; checked again before the request.
        if (new URL(url).host !== this.host) return false
        const fetchFile = this.options.fetch ?? fetch
        const response = await fetchFile(url, { signal: AbortSignal.timeout(this.options.iconTimeoutMs ?? ICON_TIMEOUT_MS), redirect: 'error' })
        if (!response.ok) return false
        const icon = sanitizeRegistrySvg(await readCappedBytes(response, ICON_MAX_BYTES, ICON_TOO_LARGE))
        if (!icon) {
          outcome = 'rejected'
          return false
        }
        if (this.icons.write(agent.id, icon)) outcome = 'stored'
        return outcome === 'stored'
      } catch (error) {
        if (error instanceof Error && error.message === ICON_TOO_LARGE) outcome = 'rejected'
        return false
      } finally {
        this.icons.record(agent.id, { outcome, source: registryIconSource(agent) })
      }
    })().finally(() => this.iconFetches.delete(agent.id))
    this.iconFetches.set(agent.id, fetched)
    return fetched
  }

  private async load(signal?: AbortSignal): Promise<RegistryAgent[]> {
    const fetchFile = this.options.fetch ?? fetch
    const timeout = AbortSignal.timeout(REGISTRY_TIMEOUT_MS)
    try {
      const response = await fetchFile(this.options.url ?? REGISTRY_URL, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' })
      if (!response.ok) throw new Error(`The ACP registry answered ${response.status}.`)
      const raw: unknown = JSON.parse(await readCapped(response, REGISTRY_MAX_BYTES))
      const agents = decodeRegistry(raw, this.host)
      mkdirSync(dirname(this.options.cachePath), { recursive: true })
      atomicWriteJsonSync(this.options.cachePath, raw)
      this.memory = { agents, atMs: this.options.now?.() ?? Date.now() }
      // A new download of the list: a search may try a failed icon once more.
      this.iconsTried.clear()
      return agents
    } catch (error) {
      signal?.throwIfAborted()
      const cached = this.cached()
      if (cached.length) {
        this.memory = { agents: cached, atMs: this.options.now?.() ?? Date.now() }
        return cached
      }
      throw new Error(`Mousse could not load the ACP registry: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
